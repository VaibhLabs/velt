/**
 * Velt Lexer — converts `.vt` source code into a stream of positioned tokens.
 * Supports:
 *   - Line (`//`) and nested block (`/* ... *\/`) comments
 *   - Double-quoted & triple-quoted strings with `{expr}` interpolation
 *   - Single-quoted raw literal strings
 *   - Integers, floats, scientific notation, numeric separators (`1_000`)
 *   - Operators: `|>`, `->`, `=>`, `??`, `?.`, `..`, `..=`, `...`, `==`, `!=`, `<=`, `>=`, `&&`, `||`, `+=`, `-=`, `*=`, `/=`
 *   - Exact `line`, `col`, `endCol` spans for Rust-style diagnostics
 */

import { VeltError } from './errors.js';

export const KEYWORDS = new Set([
  'let',
  'const',
  'fn',
  'agent',
  'tool',
  'type',
  'use',
  'export',
  'serve',
  'test',
  'if',
  'elif',
  'else',
  'for',
  'in',
  'while',
  'match',
  'return',
  'break',
  'continue',
  'try',
  'catch',
  'throw',
  'ask',
  'parallel',
  'race',
  'retry',
  'fallback',
  'true',
  'false',
  'null',
  'and',
  'or',
  'not',
]);

// Contextual keywords allowed as property names / object keys and sometimes identifiers
export const CONTEXTUAL_KEYWORDS = new Set(['from', 'as', 'with', 'delay', 'timeout']);

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || isDigit(ch);
}

/**
 * Tokenize Velt source code.
 * @param {string} source
 * @param {string} [file='<input>']
 * @param {object} [opts]
 * @param {number} [opts.baseLine=1]
 * @param {number} [opts.baseCol=1]
 * @returns {Array<object>}
 */
export function tokenize(source, file = '<input>', opts = {}) {
  const input = source.replace(/\r\n/g, '\n');
  const len = input.length;
  const tokens = [];
  let pos = 0;
  let line = opts.baseLine || 1;
  let col = opts.baseCol || 1;

  const peek = (offset = 0) => input[pos + offset] ?? '';
  const advance = () => {
    const ch = input[pos++];
    if (ch === '\n') {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  };

  const push = (type, value, sLine, sCol, extra = {}) => {
    tokens.push({ type, value, line: sLine, col: sCol, endCol: col, ...extra });
  };

  const fail = (code, msg, sLine = line, sCol = col, hint = null) => {
    throw new VeltError(msg, {
      code,
      phase: 'lexer',
      file,
      line: sLine,
      col: sCol,
      endCol: sCol + 1,
      source: input,
      hint,
    });
  };

  function readEscape(sLine, sCol) {
    const next = advance();
    switch (next) {
      case 'n': return '\n';
      case 't': return '\t';
      case 'r': return '\r';
      case '\\': return '\\';
      case '"': return '"';
      case "'": return "'";
      case '{': return '{';
      case '}': return '}';
      case '0': return '\0';
      case 'u': {
        if (peek() === '{') {
          advance();
          let hex = '';
          while (pos < len && peek() !== '}') hex += advance();
          if (peek() !== '}') fail('E104', 'Unterminated unicode escape sequence', sLine, sCol);
          advance();
          const cp = parseInt(hex, 16);
          if (Number.isNaN(cp)) fail('E104', `Invalid unicode escape \\u{${hex}}`, sLine, sCol);
          return String.fromCodePoint(cp);
        }
        const hex = input.slice(pos, pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          fail('E104', 'Invalid unicode escape sequence (expected 4 hex digits)', sLine, sCol);
        }
        for (let i = 0; i < 4; i++) advance();
        return String.fromCharCode(parseInt(hex, 16));
      }
      default:
        return next;
    }
  }

  function readInterpolatedExpr() {
    const exprStartLine = line;
    const exprStartCol = col;
    const startPos = pos;
    let depth = 1;

    while (pos < len && depth > 0) {
      const ch = peek();
      if (ch === '{') {
        depth++;
        advance();
      } else if (ch === '}') {
        depth--;
        if (depth === 0) break;
        advance();
      } else if (ch === '"' || ch === "'") {
        const quote = advance();
        while (pos < len) {
          const inner = peek();
          if (inner === '\\') {
            advance();
            if (pos < len) advance();
          } else if (inner === quote) {
            advance();
            break;
          } else {
            advance();
          }
        }
      } else if (ch === '/' && peek(1) === '/') {
        while (pos < len && peek() !== '\n') advance();
      } else {
        advance();
      }
    }

    if (depth !== 0) {
      fail('E102', 'Unterminated `{` interpolation in string', exprStartLine, exprStartCol);
    }
    const exprSrc = input.slice(startPos, pos);
    advance(); // consume closing '}'
    if (!exprSrc.trim()) {
      fail('E103', 'Empty `{}` interpolation in string', exprStartLine, exprStartCol, 'Remove `{}` or put an expression inside it.');
    }
    return { kind: 'expr', value: exprSrc, line: exprStartLine, col: exprStartCol };
  }

  function readString(quote, isTriple = false) {
    const sLine = line;
    const sCol = col;
    const allowInterp = quote === '"';
    const parts = [];
    let buf = '';
    let hasInterp = false;

    if (isTriple) {
      advance(); advance(); advance();
    } else {
      advance();
    }

    let closed = false;
    while (pos < len) {
      const ch = peek();

      if (isTriple && ch === '"' && peek(1) === '"' && peek(2) === '"') {
        advance(); advance(); advance();
        closed = true;
        break;
      }
      if (!isTriple && ch === quote) {
        advance();
        closed = true;
        break;
      }
      if (!isTriple && ch === '\n') {
        fail(
          'E101',
          'Unterminated string literal',
          sLine,
          sCol,
          'Close the string with a matching quote, or use triple quotes `"""..."""` for multiline strings.'
        );
      }
      if (ch === '\\') {
        advance();
        buf += readEscape(line, col);
        continue;
      }
      if (allowInterp && ch === '{') {
        advance();
        if (buf.length > 0) {
          parts.push({ kind: 'text', value: buf });
          buf = '';
        }
        hasInterp = true;
        parts.push(readInterpolatedExpr());
        continue;
      }
      buf += advance();
    }

    if (!closed) {
      fail('E101', 'Unterminated string literal', sLine, sCol);
    }

    if (isTriple) {
      // Strip a single leading newline after opening """ for clean formatting
      const firstPart = parts.length > 0 ? parts[0] : null;
      if (firstPart && firstPart.kind === 'text' && firstPart.value.startsWith('\n')) {
        firstPart.value = firstPart.value.slice(1);
      } else if (!firstPart && buf.startsWith('\n')) {
        buf = buf.slice(1);
      }
    }

    if (hasInterp) {
      if (buf.length > 0) parts.push({ kind: 'text', value: buf });
      push('INTERP_STRING', parts, sLine, sCol);
    } else {
      push('STRING', buf, sLine, sCol);
    }
  }

  function readNumber() {
    const sLine = line;
    const sCol = col;
    let raw = '';
    if (peek() === '0' && (peek(1) === 'x' || peek(1) === 'X')) {
      raw += advance() + advance();
      while (/[0-9a-fA-F_]/.test(peek())) raw += advance();
      push('NUMBER', Number(raw.replace(/_/g, '')), sLine, sCol, { raw });
      return;
    }
    if (peek() === '0' && (peek(1) === 'b' || peek(1) === 'B')) {
      raw += advance() + advance();
      while (/[01_]/.test(peek())) raw += advance();
      push('NUMBER', parseInt(raw.slice(2).replace(/_/g, ''), 2), sLine, sCol, { raw });
      return;
    }
    while (isDigit(peek()) || peek() === '_') raw += advance();
    // Fractional part only if followed by a digit (so `0..5` stays range operator!)
    if (peek() === '.' && isDigit(peek(1))) {
      raw += advance();
      while (isDigit(peek()) || peek() === '_') raw += advance();
    }
    if (peek() === 'e' || peek() === 'E') {
      raw += advance();
      if (peek() === '+' || peek() === '-') raw += advance();
      if (!isDigit(peek())) fail('E105', `Invalid number exponent in \`${raw}\``, sLine, sCol);
      while (isDigit(peek()) || peek() === '_') raw += advance();
    }
    push('NUMBER', Number(raw.replace(/_/g, '')), sLine, sCol, { raw });
  }

  while (pos < len) {
    const ch = peek();

    // Spaces & tabs
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      advance();
      continue;
    }

    // Newlines (significant for statement termination)
    if (ch === '\n') {
      const sLine = line;
      const sCol = col;
      advance();
      if (tokens.length > 0 && tokens[tokens.length - 1].type !== 'NEWLINE') {
        push('NEWLINE', '\n', sLine, sCol);
      }
      continue;
    }

    // Comments
    if (ch === '/' && peek(1) === '/') {
      while (pos < len && peek() !== '\n') advance();
      continue;
    }
    if (ch === '/' && peek(1) === '*') {
      const sLine = line;
      const sCol = col;
      advance(); advance();
      let depth = 1;
      while (pos < len && depth > 0) {
        if (peek() === '/' && peek(1) === '*') {
          advance(); advance(); depth++;
        } else if (peek() === '*' && peek(1) === '/') {
          advance(); advance(); depth--;
        } else {
          advance();
        }
      }
      if (depth !== 0) fail('E106', 'Unterminated block comment `/*`', sLine, sCol);
      continue;
    }

    // Strings
    if (ch === '"') {
      const isTriple = peek(1) === '"' && peek(2) === '"';
      readString('"', isTriple);
      continue;
    }
    if (ch === "'") {
      readString("'", false);
      continue;
    }

    // Numbers
    if (isDigit(ch)) {
      readNumber();
      continue;
    }

    // Identifiers & Keywords
    if (isIdentStart(ch)) {
      const sLine = line;
      const sCol = col;
      let word = '';
      while (isIdentPart(peek())) word += advance();
      if (KEYWORDS.has(word)) {
        push('KEYWORD', word, sLine, sCol);
      } else {
        push('IDENT', word, sLine, sCol);
      }
      continue;
    }

    // Multi-character operators
    const sLine = line;
    const sCol = col;
    const three = input.slice(pos, pos + 3);
    if (three === '..=' || three === '...') {
      advance(); advance(); advance();
      push('OP', three, sLine, sCol);
      continue;
    }
    const two = input.slice(pos, pos + 2);
    const TWO_CHAR_OPS = new Set([
      '|>', '->', '=>', '??', '?.', '..', '==', '!=', '<=', '>=', '&&', '||', '+=', '-=', '*=', '/=',
    ]);
    if (TWO_CHAR_OPS.has(two)) {
      advance(); advance();
      push('OP', two, sLine, sCol);
      continue;
    }

    // Single-character punctuation & operators
    const SINGLE_PUNCT = {
      '(': 'LPAREN',
      ')': 'RPAREN',
      '{': 'LBRACE',
      '}': 'RBRACE',
      '[': 'LBRACKET',
      ']': 'RBRACKET',
      ',': 'COMMA',
      ':': 'COLON',
      ';': 'SEMI',
      '.': 'DOT',
      '?': 'QUESTION',
    };
    if (SINGLE_PUNCT[ch]) {
      advance();
      push(SINGLE_PUNCT[ch], ch, sLine, sCol);
      continue;
    }
    const SINGLE_OPS = new Set(['+', '-', '*', '/', '%', '=', '<', '>', '!', '&', '|']);
    if (SINGLE_OPS.has(ch)) {
      advance();
      push('OP', ch, sLine, sCol);
      continue;
    }

    fail(
      'E100',
      `Unexpected character \`${ch}\``,
      sLine,
      sCol,
      'Check for typos, unsupported symbols, or unclosed strings.'
    );
  }

  push('EOF', '', line, col);
  return tokens;
}
