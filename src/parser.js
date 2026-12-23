/**
 * Velt Parser — recursive-descent parser transforming tokens into a clean AST.
 * Produces Rust-style diagnostics on syntax errors.
 */

import { VeltError, findClosest } from './errors.js';
import { tokenize, KEYWORDS } from './lexer.js';

const CONTINUATION_PREV_OPS = new Set([
  '|>', '->', '=>', '??', '?.', '..', '..=', '...',
  '==', '!=', '<=', '>=', '&&', '||',
  '+', '-', '*', '/', '%', '=', '+=', '-=', '*=', '/=', '<', '>', '!',
]);

const CONTINUATION_PREV_TYPES = new Set(['COMMA', 'DOT', 'COLON', 'LPAREN', 'LBRACKET', 'LBRACE']);

const CONTINUATION_NEXT_OPS = new Set(['|>']);
const CONTINUATION_NEXT_TYPES = new Set(['DOT', 'RPAREN', 'RBRACKET', 'RBRACE']);
const CONTINUATION_NEXT_KEYWORDS = new Set(['fallback', 'catch', 'elif', 'else', 'and', 'or']);

export function parse(source, file = '<input>', opts = {}) {
  const tokens = tokenize(source, file, opts);
  let pos = 0;

  const peek = (offset = 0) => tokens[pos + offset] || tokens[tokens.length - 1];
  const prev = () => tokens[Math.max(0, pos - 1)];

  const is = (type, value = undefined) => {
    const t = peek();
    return t.type === type && (value === undefined || t.value === value);
  };

  const skipNewlines = () => {
    while (is('NEWLINE')) pos++;
  };

  const skipSeparators = () => {
    while (is('NEWLINE') || is('SEMI')) pos++;
  };

  const advance = () => tokens[pos++];

  const fail = (code, msg, tok = peek(), hint = null) => {
    throw new VeltError(msg, {
      code,
      phase: 'parser',
      file,
      line: tok.line,
      col: tok.col,
      endCol: tok.endCol || tok.col + 1,
      source,
      hint,
    });
  };

  const expect = (type, value, hint = null) => {
    const t = peek();
    if (t.type === type && (value === undefined || t.value === value)) {
      return advance();
    }
    const want = value !== undefined ? `\`${value}\`` : type;
    const got = t.type === 'EOF' ? 'end of file' : `\`${t.value}\``;
    fail('E200', `Expected ${want}, found ${got}`, t, hint);
  };

  const locOf = (tok) => ({ line: tok.line, col: tok.col, endCol: tok.endCol || tok.col + 1 });

  /** Check if a property name token is valid (allows keywords too: e.g. obj.type, obj.from). */
  const isPropNameToken = (t) => t.type === 'IDENT' || t.type === 'KEYWORD';

  const expectPropName = (hint = 'Expected a property name.') => {
    const t = peek();
    if (isPropNameToken(t)) return advance();
    fail('E201', `Expected identifier, found \`${t.value}\``, t, hint);
  };

  const peekPastNewlines = () => {
    let i = pos;
    while (tokens[i] && tokens[i].type === 'NEWLINE') i++;
    return tokens[i] || tokens[tokens.length - 1];
  };

  const isStmtEnd = () => {
    const t = peek();
    return t.type === 'EOF' || t.type === 'RBRACE' || t.type === 'SEMI' || t.type === 'NEWLINE';
  };

  /** Should we ignore NEWLINE right now because the expression continues? */
  const shouldContinueNewline = () => {
    if (!is('NEWLINE')) return false;
    const p = prev();
    const n = peekPastNewlines();
    if (CONTINUATION_PREV_TYPES.has(p.type)) return true;
    if (p.type === 'OP' && CONTINUATION_PREV_OPS.has(p.value)) return true;
    if (p.type === 'KEYWORD' && (p.value === 'and' || p.value === 'or')) return true;
    if (CONTINUATION_NEXT_TYPES.has(n.type)) return true;
    if (n.type === 'OP' && CONTINUATION_NEXT_OPS.has(n.value)) return true;
    if (n.type === 'KEYWORD' && CONTINUATION_NEXT_KEYWORDS.has(n.value)) return true;
    return false;
  };

  const consumeOptionalNewlines = () => {
    while (shouldContinueNewline()) pos++;
  };

  // --- Program & Statements ---

  function parseProgram() {
    const body = [];
    skipSeparators();
    while (!is('EOF')) {
      body.push(parseStatement());
      skipSeparators();
    }
    return { kind: 'Program', file, body, line: 1, col: 1 };
  }

  function parseBlock() {
    const open = expect('LBRACE', '{', 'Expected `{` to open block.');
    const body = [];
    skipSeparators();
    while (!is('RBRACE') && !is('EOF')) {
      body.push(parseStatement());
      skipSeparators();
    }
    expect('RBRACE', '}', `Unclosed \`{\` opened at line ${open.line}.`);
    return { kind: 'Block', body, ...locOf(open) };
  }

  function parseStatement() {
    skipSeparators();
    const t = peek();

    if (t.type === 'KEYWORD') {
      switch (t.value) {
        case 'export': return parseExport();
        case 'use': return parseUse();
        case 'let':
        case 'const': return parseVarDecl();
        case 'fn': return parseFnDecl();
        case 'tool': return parseToolDecl();
        case 'agent': return parseAgentDecl();
        case 'type': return parseTypeDecl();
        case 'serve': return parseServeStmt();
        case 'test': return parseTestStmt();
        case 'if': return parseIfStmt();
        case 'for': return parseForStmt();
        case 'while': return parseWhileStmt();
        case 'return': return parseReturnStmt();
        case 'break': advance(); return { kind: 'BreakStmt', ...locOf(t) };
        case 'continue': advance(); return { kind: 'ContinueStmt', ...locOf(t) };
        case 'try': return parseTryStmt();
        case 'throw': return parseThrowStmt();
      }
    }

    if (t.type === 'LBRACE') {
      return parseBlock();
    }

    const expr = parseExpression();
    return { kind: 'ExprStmt', expr, ...locOf(t) };
  }

  function parseExport() {
    const tok = expect('KEYWORD', 'export');
    const next = peek();
    if (next.type === 'KEYWORD' && ['let', 'const', 'fn', 'tool', 'agent', 'type'].includes(next.value)) {
      const decl = parseStatement();
      return { kind: 'ExportDecl', decl, ...locOf(tok) };
    }
    fail(
      'E202',
      `Cannot export \`${next.value}\``,
      next,
      'You can export `fn`, `tool`, `agent`, `type`, `const`, or `let` declarations.'
    );
  }

  function parseUse() {
    const tok = expect('KEYWORD', 'use');
    // Forms:
    //   use "node:fs" as fs
    //   use "./math.vt"
    //   use { add, sub as s } from "./math.vt"
    //   use fs from "node:fs"
    if (is('STRING')) {
      const sourceTok = advance();
      let alias = null;
      if (is('IDENT', 'as')) {
        advance();
        alias = expect('IDENT').value;
      }
      return { kind: 'UseStmt', source: sourceTok.value, alias, specifiers: [], defaultImport: null, ...locOf(tok) };
    }

    if (is('LBRACE')) {
      advance();
      const specifiers = [];
      skipNewlines();
      while (!is('RBRACE') && !is('EOF')) {
        const nameTok = expect('IDENT');
        let local = nameTok.value;
        if (is('IDENT', 'as')) {
          advance();
          local = expect('IDENT').value;
        }
        specifiers.push({ imported: nameTok.value, local });
        skipNewlines();
        if (is('COMMA')) {
          advance();
          skipNewlines();
        } else {
          break;
        }
      }
      expect('RBRACE', '}');
      if (is('IDENT', 'from')) advance();
      else fail('E203', 'Expected `from` after import list', peek(), 'Example: `use { readFile } from "node:fs/promises"`');
      const sourceTok = expect('STRING', undefined, 'Expected module path string after `from`.');
      return { kind: 'UseStmt', source: sourceTok.value, alias: null, specifiers, defaultImport: null, ...locOf(tok) };
    }

    if (is('IDENT')) {
      const nameTok = advance();
      let sourceVal = null;
      if (is('IDENT', 'from')) {
        advance();
        sourceVal = expect('STRING', undefined, 'Expected module path string after `from`.').value;
      } else {
        // Shorthand: `use fs` -> node:fs (or module name)
        sourceVal = nameTok.value;
      }
      return { kind: 'UseStmt', source: sourceVal, alias: null, specifiers: [], defaultImport: nameTok.value, ...locOf(tok) };
    }

    fail('E203', 'Invalid `use` statement', peek(), 'Examples: `use { readFile } from "node:fs/promises"` or `use "./helper.vt" as h`');
  }

  function parsePattern() {
    if (is('LBRACE')) {
      const tok = advance();
      const fields = [];
      skipNewlines();
      while (!is('RBRACE') && !is('EOF')) {
        const keyTok = expectPropName();
        let alias = keyTok.value;
        if (is('COLON')) {
          advance();
          alias = expect('IDENT').value;
        }
        fields.push({ key: keyTok.value, alias });
        skipNewlines();
        if (is('COMMA')) {
          advance();
          skipNewlines();
        } else {
          break;
        }
      }
      expect('RBRACE', '}');
      return { kind: 'ObjectPattern', fields, ...locOf(tok) };
    }
    if (is('LBRACKET')) {
      const tok = advance();
      const elements = [];
      skipNewlines();
      while (!is('RBRACKET') && !is('EOF')) {
        if (is('OP', '...')) {
          advance();
          elements.push({ rest: true, name: expect('IDENT').value });
        } else {
          elements.push({ rest: false, name: expect('IDENT').value });
        }
        skipNewlines();
        if (is('COMMA')) {
          advance();
          skipNewlines();
        } else {
          break;
        }
      }
      expect('RBRACKET', ']');
      return { kind: 'ArrayPattern', elements, ...locOf(tok) };
    }
    const id = expect('IDENT', undefined, 'Expected variable name.');
    return { kind: 'IdentPattern', name: id.value, ...locOf(id) };
  }

  function parseVarDecl() {
    const tok = advance(); // let or const
    const mutable = tok.value === 'let';
    const pattern = parsePattern();
    let typeAnn = null;
    if (is('COLON')) {
      advance();
      typeAnn = parseSchema();
    }
    expect('OP', '=', 'Variables in Velt must be initialized with `=`.');
    consumeOptionalNewlines();
    const init = parseExpression();
    return { kind: 'VarDecl', mutable, pattern, typeAnn, init, ...locOf(tok) };
  }

  function parseParams() {
    expect('LPAREN', '(');
    const params = [];
    skipNewlines();
    while (!is('RPAREN') && !is('EOF')) {
      let rest = false;
      if (is('OP', '...')) {
        advance();
        rest = true;
      }
      const nameTok = expect('IDENT', undefined, 'Expected parameter name.');
      let optional = false;
      if (is('QUESTION')) {
        advance();
        optional = true;
      }
      let typeAnn = null;
      if (is('COLON')) {
        advance();
        typeAnn = parseSchema();
      }
      let defaultVal = null;
      if (is('OP', '=')) {
        advance();
        defaultVal = parseExpression();
        optional = true;
      }
      params.push({ name: nameTok.value, typeAnn, defaultVal, optional, rest, ...locOf(nameTok) });
      skipNewlines();
      if (is('COMMA')) {
        advance();
        skipNewlines();
      } else {
        break;
      }
    }
    expect('RPAREN', ')');
    return params;
  }

  function parseFnDecl() {
    const tok = expect('KEYWORD', 'fn');
    const nameTok = expect('IDENT', undefined, 'Expected function name after `fn`.');
    const params = parseParams();
    let returnType = null;
    if (is('OP', '->')) {
      advance();
      returnType = parseSchema({ allowObject: false });
    }
    skipNewlines();
    const body = parseBlock();
    return { kind: 'FnDecl', name: nameTok.value, params, returnType, body, ...locOf(tok) };
  }

  function parseToolDecl() {
    const tok = expect('KEYWORD', 'tool');
    const nameTok = expect('IDENT', undefined, 'Expected tool name after `tool`.');
    const params = parseParams();
    let returnType = null;
    if (is('OP', '->')) {
      advance();
      returnType = parseSchema({ allowObject: false });
    }
    skipNewlines();
    const body = parseBlock();
    // Optional leading string literal acts as the tool description for AI function calling!
    let description = '';
    if (body.body.length > 0 && body.body[0].kind === 'ExprStmt' && body.body[0].expr.kind === 'StringLit') {
      description = body.body[0].expr.value;
      body.body.shift();
    }
    return { kind: 'ToolDecl', name: nameTok.value, params, returnType, description, body, ...locOf(tok) };
  }

  function parseAgentDecl() {
    const tok = expect('KEYWORD', 'agent');
    const nameTok = expect('IDENT', undefined, 'Expected agent name after `agent`.');
    expect('OP', '=', 'Use `agent name = "gemini"` or `agent name = { model: "...", fallback: [...] }`.');
    skipNewlines();
    const config = parseExpression();
    return { kind: 'AgentDecl', name: nameTok.value, config, ...locOf(tok) };
  }

  function parseTypeDecl() {
    const tok = expect('KEYWORD', 'type');
    const nameTok = expect('IDENT', undefined, 'Expected type name after `type`.');
    expect('OP', '=', 'Example: `type Summary = { title: str, score: num }`');
    skipNewlines();
    const schema = parseSchema();
    return { kind: 'TypeDecl', name: nameTok.value, schema, ...locOf(tok) };
  }

  function parseServeStmt() {
    const tok = expect('KEYWORD', 'serve');
    let method = 'GET';
    let pathExpr = null;

    if (is('IDENT') && ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'ALL'].includes(peek().value.toUpperCase())) {
      method = advance().value.toUpperCase();
      pathExpr = parseExpression({ stopAtArrow: true });
    } else {
      pathExpr = parseExpression({ stopAtArrow: true });
    }

    expect('OP', '=>', 'Example: `serve GET "/api/hello" => { ok: true }`');
    skipNewlines();
    const handler = parseExpression();
    return { kind: 'ServeStmt', method, path: pathExpr, handler, ...locOf(tok) };
  }

  function parseTestStmt() {
    const tok = expect('KEYWORD', 'test');
    const nameTok = expect('STRING', undefined, 'Example: `test "addition works" { assert 1 + 1 == 2 }`');
    skipNewlines();
    const body = parseBlock();
    return { kind: 'TestStmt', name: nameTok.value, body, ...locOf(tok) };
  }

  function parseIfStmt() {
    const tok = expect('KEYWORD', 'if');
    const condition = parseExpression();
    skipNewlines();
    const consequent = parseBlock();
    const elifs = [];
    skipNewlines();
    while (is('KEYWORD', 'elif')) {
      advance();
      const eCond = parseExpression();
      skipNewlines();
      const eBody = parseBlock();
      elifs.push({ condition: eCond, body: eBody });
      skipNewlines();
    }
    let alternate = null;
    if (is('KEYWORD', 'else')) {
      advance();
      skipNewlines();
      if (is('KEYWORD', 'if')) {
        alternate = { kind: 'Block', body: [parseIfStmt()], ...locOf(peek()) };
      } else {
        alternate = parseBlock();
      }
    }
    return { kind: 'IfStmt', condition, consequent, elifs, alternate, ...locOf(tok) };
  }

  function parseForStmt() {
    const tok = expect('KEYWORD', 'for');
    const first = expect('IDENT', undefined, 'Expected loop variable name.');
    let indexName = null;
    let itemName = first.value;
    if (is('COMMA')) {
      advance();
      indexName = first.value;
      itemName = expect('IDENT', undefined, 'Expected item variable name after `,`.').value;
    }
    expect('KEYWORD', 'in', 'Example: `for item in list { ... }` or `for i in 0..5 { ... }`');
    const iterable = parseExpression();
    skipNewlines();
    const body = parseBlock();
    return { kind: 'ForStmt', itemName, indexName, iterable, body, ...locOf(tok) };
  }

  function parseWhileStmt() {
    const tok = expect('KEYWORD', 'while');
    const condition = parseExpression();
    skipNewlines();
    const body = parseBlock();
    return { kind: 'WhileStmt', condition, body, ...locOf(tok) };
  }

  function parseReturnStmt() {
    const tok = expect('KEYWORD', 'return');
    let value = null;
    if (!isStmtEnd()) {
      value = parseExpression();
    }
    return { kind: 'ReturnStmt', value, ...locOf(tok) };
  }

  function parseTryStmt() {
    const tok = expect('KEYWORD', 'try');
    skipNewlines();
    const body = parseBlock();
    skipNewlines();
    expect('KEYWORD', 'catch', 'A `try` block must be followed by `catch`.');
    let errName = 'err';
    if (is('IDENT')) {
      errName = advance().value;
    } else if (is('LPAREN')) {
      advance();
      errName = expect('IDENT').value;
      expect('RPAREN', ')');
    }
    skipNewlines();
    const handler = parseBlock();
    return { kind: 'TryStmt', body, errName, handler, ...locOf(tok) };
  }

  function parseThrowStmt() {
    const tok = expect('KEYWORD', 'throw');
    const value = parseExpression();
    return { kind: 'ThrowStmt', value, ...locOf(tok) };
  }

  // --- Schema / Type Annotations ---

  function parseSchema({ allowObject = true } = {}) {
    let base = parseSchemaPrimary({ allowObject });
    if (is('QUESTION')) {
      advance();
      base = { kind: 'OptionalSchema', inner: base };
    }
    if (is('OP', '|')) {
      const variants = [base];
      while (is('OP', '|')) {
        advance();
        skipNewlines();
        variants.push(parseSchemaPrimary({ allowObject }));
      }
      return { kind: 'UnionSchema', variants };
    }
    return base;
  }

  function parseSchemaPrimary({ allowObject = true } = {}) {
    const t = peek();
    if (t.type === 'KEYWORD' && t.value === 'null') {
      advance();
      return { kind: 'PrimitiveSchema', name: 'null', ...locOf(t) };
    }
    if (t.type === 'STRING') {
      advance();
      return { kind: 'LiteralSchema', value: t.value, ...locOf(t) };
    }
    if (t.type === 'NUMBER') {
      advance();
      return { kind: 'LiteralSchema', value: t.value, ...locOf(t) };
    }
    if (t.type === 'KEYWORD' && (t.value === 'true' || t.value === 'false')) {
      advance();
      return { kind: 'LiteralSchema', value: t.value === 'true', ...locOf(t) };
    }
    if (is('LBRACKET')) {
      advance();
      skipNewlines();
      const element = parseSchema();
      skipNewlines();
      expect('RBRACKET', ']');
      return { kind: 'ArraySchema', element, ...locOf(t) };
    }
    if (is('LBRACE') && allowObject) {
      advance();
      const fields = [];
      skipNewlines();
      while (!is('RBRACE') && !is('EOF')) {
        const keyTok = expectPropName('Expected field name in schema `{ ... }`.');
        let optional = false;
        if (is('QUESTION')) {
          advance();
          optional = true;
        }
        let fieldSchema = { kind: 'PrimitiveSchema', name: 'any', ...locOf(keyTok) };
        if (is('COLON')) {
          advance();
          skipNewlines();
          fieldSchema = parseSchema();
        }
        fields.push({ name: keyTok.value, optional, schema: fieldSchema, ...locOf(keyTok) });
        skipNewlines();
        if (is('COMMA') || is('SEMI')) {
          advance();
          skipNewlines();
        } else {
          break;
        }
      }
      expect('RBRACE', '}');
      return { kind: 'ObjectSchema', fields, ...locOf(t) };
    }
    if (t.type === 'IDENT') {
      advance();
      const primitives = new Set(['str', 'string', 'num', 'number', 'int', 'float', 'bool', 'boolean', 'any', 'list', 'map', 'obj', 'object', 'void']);
      if (primitives.has(t.value)) {
        const norm = {
          string: 'str',
          number: 'num',
          boolean: 'bool',
          object: 'obj',
        }[t.value] || t.value;
        return { kind: 'PrimitiveSchema', name: norm, ...locOf(t) };
      }
      return { kind: 'RefSchema', name: t.value, ...locOf(t) };
    }

    fail('E210', `Expected schema type, found \`${t.value}\``, t, 'Valid types: `str`, `num`, `bool`, `any`, `[str]`, `{ title: str, score?: num }`, or a `type` name.');
  }

  // --- Expressions (Precedence Climbing) ---

  function parseExpression(ctx = {}) {
    let expr = parseAssignment(ctx);
    // Postfix `fallback <expr>` works on ANY expression and chains cleanly (A fallback B fallback C)
    consumeOptionalNewlines();
    if (!ctx.noFallback && is('KEYWORD', 'fallback')) {
      const fbTok = advance();
      skipNewlines();
      const fallbackExpr = parseExpression(ctx);
      expr = { kind: 'FallbackExpr', expr, fallback: fallbackExpr, ...locOf(fbTok) };
    }
    return expr;
  }

  function parseAssignment(ctx = {}) {
    const left = parsePipe(ctx);
    const t = peek();
    if (t.type === 'OP' && ['=', '+=', '-=', '*=', '/='].includes(t.value)) {
      if (left.kind !== 'Ident' && left.kind !== 'MemberExpr' && left.kind !== 'IndexExpr') {
        fail('E204', 'Invalid assignment target', t, 'You can only assign to variables, properties, or array indexes.');
      }
      advance();
      consumeOptionalNewlines();
      const right = parseAssignment(ctx);
      return { kind: 'AssignExpr', op: t.value, left, right, ...locOf(t) };
    }
    return left;
  }

  function parsePipe(ctx = {}) {
    let left = parseNullish(ctx);
    consumeOptionalNewlines();
    while (is('OP', '|>')) {
      const opTok = advance();
      skipNewlines();
      const right = parseNullish(ctx);
      left = { kind: 'PipeExpr', left, right, ...locOf(opTok) };
      consumeOptionalNewlines();
    }
    return left;
  }

  function parseNullish(ctx = {}) {
    let left = parseOr(ctx);
    while (is('OP', '??')) {
      const tok = advance();
      skipNewlines();
      const right = parseOr(ctx);
      left = { kind: 'BinaryExpr', op: '??', left, right, ...locOf(tok) };
    }
    return left;
  }

  function parseOr(ctx = {}) {
    let left = parseAnd(ctx);
    consumeOptionalNewlines();
    while (is('OP', '||') || is('KEYWORD', 'or')) {
      const tok = advance();
      skipNewlines();
      const right = parseAnd(ctx);
      left = { kind: 'BinaryExpr', op: 'or', left, right, ...locOf(tok) };
      consumeOptionalNewlines();
    }
    return left;
  }

  function parseAnd(ctx = {}) {
    let left = parseEquality(ctx);
    consumeOptionalNewlines();
    while (is('OP', '&&') || is('KEYWORD', 'and')) {
      const tok = advance();
      skipNewlines();
      const right = parseEquality(ctx);
      left = { kind: 'BinaryExpr', op: 'and', left, right, ...locOf(tok) };
      consumeOptionalNewlines();
    }
    return left;
  }

  function parseEquality(ctx = {}) {
    let left = parseComparison(ctx);
    while (is('OP', '==') || is('OP', '!=')) {
      const tok = advance();
      const right = parseComparison(ctx);
      left = { kind: 'BinaryExpr', op: tok.value, left, right, ...locOf(tok) };
    }
    return left;
  }

  function parseComparison(ctx = {}) {
    let left = parseRange(ctx);
    while (
      is('OP', '<') || is('OP', '>') || is('OP', '<=') || is('OP', '>=') ||
      is('KEYWORD', 'in')
    ) {
      const tok = advance();
      const right = parseRange(ctx);
      left = { kind: 'BinaryExpr', op: tok.value, left, right, ...locOf(tok) };
    }
    return left;
  }

  function parseRange(ctx = {}) {
    let left = parseAddSub(ctx);
    if (is('OP', '..') || is('OP', '..=')) {
      const tok = advance();
      const right = parseAddSub(ctx);
      return { kind: 'RangeExpr', inclusive: tok.value === '..=', start: left, end: right, ...locOf(tok) };
    }
    return left;
  }

  function parseAddSub(ctx = {}) {
    let left = parseMulDiv(ctx);
    while (is('OP', '+') || is('OP', '-')) {
      const tok = advance();
      const right = parseMulDiv(ctx);
      left = { kind: 'BinaryExpr', op: tok.value, left, right, ...locOf(tok) };
    }
    return left;
  }

  function parseMulDiv(ctx = {}) {
    let left = parseUnary(ctx);
    while (is('OP', '*') || is('OP', '/') || is('OP', '%')) {
      const tok = advance();
      const right = parseUnary(ctx);
      left = { kind: 'BinaryExpr', op: tok.value, left, right, ...locOf(tok) };
    }
    return left;
  }

  function parseUnary(ctx = {}) {
    const t = peek();
    if (t.type === 'OP' && (t.value === '!' || t.value === '-')) {
      advance();
      const arg = parseUnary(ctx);
      return { kind: 'UnaryExpr', op: t.value === '!' ? 'not' : '-', arg, ...locOf(t) };
    }
    if (t.type === 'KEYWORD' && t.value === 'not') {
      advance();
      const arg = parseUnary(ctx);
      return { kind: 'UnaryExpr', op: 'not', arg, ...locOf(t) };
    }
    return parsePostfix(ctx);
  }

  function parsePostfix(ctx = {}) {
    let expr = parsePrimary(ctx);
    while (true) {
      if (is('DOT') || is('OP', '?.')) {
        const optional = advance().value === '?.';
        const prop = expectPropName('Expected property name after `.`.');
        expr = { kind: 'MemberExpr', object: expr, property: prop.value, optional, ...locOf(prop) };
      } else if (!ctx.noIndex && is('LBRACKET')) {
        const tok = advance();
        skipNewlines();
        const index = parseExpression();
        skipNewlines();
        expect('RBRACKET', ']');
        expr = { kind: 'IndexExpr', object: expr, index, ...locOf(tok) };
      } else if (is('LPAREN')) {
        const tok = advance();
        const args = [];
        skipNewlines();
        while (!is('RPAREN') && !is('EOF')) {
          if (is('OP', '...')) {
            const spTok = advance();
            args.push({ kind: 'Spread', arg: parseExpression(), ...locOf(spTok) });
          } else {
            args.push(parseExpression());
          }
          skipNewlines();
          if (is('COMMA')) {
            advance();
            skipNewlines();
          } else {
            break;
          }
        }
        expect('RPAREN', ')');
        expr = { kind: 'CallExpr', callee: expr, args, ...locOf(tok) };
      } else {
        break;
      }
    }
    return expr;
  }

  function parsePrimary(ctx = {}) {
    const t = peek();

    if (t.type === 'NUMBER') {
      advance();
      return { kind: 'NumberLit', value: t.value, ...locOf(t) };
    }
    if (t.type === 'STRING') {
      advance();
      return { kind: 'StringLit', value: t.value, ...locOf(t) };
    }
    if (t.type === 'INTERP_STRING') {
      advance();
      const parts = t.value.map((part) => {
        if (part.kind === 'text') return part;
        const subAst = parseExpressionOnly(part.value, file, { baseLine: part.line, baseCol: part.col }, source);
        return { kind: 'expr', expr: subAst, line: part.line, col: part.col };
      });
      return { kind: 'InterpString', parts, ...locOf(t) };
    }
    if (t.type === 'KEYWORD') {
      switch (t.value) {
        case 'true': advance(); return { kind: 'BoolLit', value: true, ...locOf(t) };
        case 'false': advance(); return { kind: 'BoolLit', value: false, ...locOf(t) };
        case 'null': advance(); return { kind: 'NullLit', ...locOf(t) };
        case 'ask': return parseAskExpr();
        case 'parallel': return parseParallelExpr('parallel');
        case 'race': return parseParallelExpr('race');
        case 'retry': return parseRetryExpr();
        case 'match': return parseMatchExpr();
        case 'fn': return parseFnExpr();
      }
    }
    if (t.type === 'LBRACKET') {
      return parseArrayLit();
    }
    if (t.type === 'LBRACE') {
      return parseObjectLit();
    }
    if (t.type === 'LPAREN') {
      advance();
      skipNewlines();
      const inner = parseExpression();
      skipNewlines();
      expect('RPAREN', ')');
      return inner;
    }
    if (t.type === 'IDENT') {
      advance();
      return { kind: 'Ident', name: t.value, ...locOf(t) };
    }

    const maybeKw = findClosest(String(t.value || ''), [...KEYWORDS]);
    fail(
      'E205',
      t.type === 'EOF' ? 'Unexpected end of file while parsing expression' : `Unexpected token \`${t.value}\``,
      t,
      maybeKw && t.type === 'IDENT' ? `Did you mean \`${maybeKw}\`?` : 'Expected a value, variable, string, array, object, or expression.'
    );
  }

  function looksLikeObjectLit() {
    if (!is('LBRACE')) return false;
    const t1 = peek(1);
    const t2 = peek(2);
    if (t1.type === 'RBRACE') return true; // {}
    if (t1.type === 'OP' && t1.value === '...') return true; // { ...x }
    if ((t1.type === 'IDENT' || t1.type === 'KEYWORD' || t1.type === 'STRING') && t2.type === 'COLON') return true; // { a: 1 }
    // Skip newlines inside { \n a: 1 }
    let i = pos + 1;
    while (tokens[i] && tokens[i].type === 'NEWLINE') i++;
    const n1 = tokens[i];
    const n2 = tokens[i + 1];
    if (!n1) return false;
    if (n1.type === 'RBRACE') return true;
    if (n1.type === 'OP' && n1.value === '...') return true;
    if ((n1.type === 'IDENT' || n1.type === 'KEYWORD' || n1.type === 'STRING') && n2 && n2.type === 'COLON') return true;
    return false;
  }

  function parseAskExpr() {
    const tok = expect('KEYWORD', 'ask');
    const agentExpr = parsePostfix();
    const promptExpr = parseAddSub({ noFallback: true });
    let schema = null;
    let options = null;
    consumeOptionalNewlines();
    if (is('OP', '->')) {
      advance();
      skipNewlines();
      schema = parseSchema();
      consumeOptionalNewlines();
    }
    if (is('IDENT', 'with')) {
      advance();
      skipNewlines();
      options = parseExpression({ noFallback: true });
    }
    return { kind: 'AskExpr', agent: agentExpr, prompt: promptExpr, schema, options, ...locOf(tok) };
  }

  function parseParallelExpr(mode) {
    const tok = expect('KEYWORD', mode);
    let timeoutExpr = null;
    if (is('IDENT', 'timeout')) {
      advance();
      timeoutExpr = parseUnary({ noIndex: true });
    }
    skipNewlines();
    expect('LBRACKET', '[', `Example: \`${mode} [ ask a "hi", ask b "bye" ]\``);
    const items = [];
    skipNewlines();
    while (!is('RBRACKET') && !is('EOF')) {
      items.push(parseExpression());
      skipNewlines();
      if (is('COMMA')) {
        advance();
        skipNewlines();
      } else {
        break;
      }
    }
    expect('RBRACKET', ']');
    return { kind: 'ParallelExpr', mode, timeout: timeoutExpr, items, ...locOf(tok) };
  }

  function parseRetryExpr() {
    const tok = expect('KEYWORD', 'retry');
    const attempts = parseUnary();
    let delayExpr = null;
    if (is('IDENT', 'delay')) {
      advance();
      delayExpr = parseUnary();
    }
    skipNewlines();
    const body = parseBlock();
    return { kind: 'RetryExpr', attempts, delay: delayExpr, body, ...locOf(tok) };
  }

  function parseMatchExpr() {
    const tok = expect('KEYWORD', 'match');
    const subject = parseExpression({ noFallback: true });
    skipNewlines();
    expect('LBRACE', '{', 'Expected `{` after `match` subject.');
    const arms = [];
    skipNewlines();
    while (!is('RBRACE') && !is('EOF')) {
      let pattern;
      if (is('IDENT', '_')) {
        const w = advance();
        pattern = { kind: 'Wildcard', ...locOf(w) };
      } else {
        pattern = parseRange();
      }
      expect('OP', '=>', 'Match arms use `pattern => result`.');
      skipNewlines();
      const value = (is('LBRACE') && !looksLikeObjectLit()) ? parseBlock() : parseExpression();
      arms.push({ pattern, value });
      skipNewlines();
      if (is('COMMA') || is('SEMI')) {
        advance();
        skipNewlines();
      }
    }
    expect('RBRACE', '}');
    return { kind: 'MatchExpr', subject, arms, ...locOf(tok) };
  }

  function parseFnExpr() {
    const tok = expect('KEYWORD', 'fn');
    const params = parseParams();
    let returnType = null;
    if (is('OP', '->')) {
      advance();
      returnType = parseSchema({ allowObject: false });
    }
    skipNewlines();
    let body;
    if (is('OP', '=>')) {
      advance();
      skipNewlines();
      const expr = parseExpression();
      body = { kind: 'Block', body: [{ kind: 'ReturnStmt', value: expr, ...locOf(expr) }], ...locOf(expr) };
    } else {
      body = parseBlock();
    }
    return { kind: 'FnExpr', params, returnType, body, ...locOf(tok) };
  }

  function parseArrayLit() {
    const tok = expect('LBRACKET', '[');
    const elements = [];
    skipNewlines();
    while (!is('RBRACKET') && !is('EOF')) {
      if (is('OP', '...')) {
        const sp = advance();
        elements.push({ kind: 'Spread', arg: parseExpression(), ...locOf(sp) });
      } else {
        elements.push(parseExpression());
      }
      skipNewlines();
      if (is('COMMA')) {
        advance();
        skipNewlines();
      } else {
        break;
      }
    }
    expect('RBRACKET', ']');
    return { kind: 'ArrayLit', elements, ...locOf(tok) };
  }

  function parseObjectLit() {
    const tok = expect('LBRACE', '{');
    const props = [];
    skipNewlines();
    while (!is('RBRACE') && !is('EOF')) {
      if (is('OP', '...')) {
        const sp = advance();
        props.push({ spread: true, value: parseExpression(), ...locOf(sp) });
      } else {
        const keyTok = peek();
        let key;
        let computed = false;
        if (keyTok.type === 'STRING') {
          advance();
          key = keyTok.value;
        } else if (isPropNameToken(keyTok)) {
          advance();
          key = keyTok.value;
        } else {
          fail('E206', `Expected object key, found \`${keyTok.value}\``, keyTok);
        }
        let value;
        if (is('COLON')) {
          advance();
          skipNewlines();
          value = parseExpression();
        } else {
          // Shorthand `{ city, temp }`
          if (keyTok.type !== 'IDENT') {
            fail('E206', `Expected \`:\` after object key \`${key}\``, peek());
          }
          value = { kind: 'Ident', name: key, ...locOf(keyTok) };
        }
        props.push({ spread: false, key, value, computed, ...locOf(keyTok) });
      }
      skipNewlines();
      if (is('COMMA')) {
        advance();
        skipNewlines();
      } else {
        break;
      }
    }
    expect('RBRACE', '}');
    return { kind: 'ObjectLit', props, ...locOf(tok) };
  }

  return parseProgram();
}

function parseExpressionOnly(exprSrc, file, opts, fullSource) {
  // Parse inside a tiny wrapper so exact baseLine/baseCol are preserved
  const ast = parse(exprSrc, file, opts);
  if (ast.body.length !== 1 || ast.body[0].kind !== 'ExprStmt') {
    throw new VeltError(`Invalid expression inside string interpolation: \`{${exprSrc}}\``, {
      code: 'E207',
      phase: 'parser',
      file,
      line: opts.baseLine || 1,
      col: opts.baseCol || 1,
      source: fullSource,
      hint: 'Use a single expression inside `{...}`, e.g. `"Hello {name}"` or `"Total: {a + b}"`.',
    });
  }
  return ast.body[0].expr;
}
