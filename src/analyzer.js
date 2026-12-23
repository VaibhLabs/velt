/**
 * Velt Static Analyzer — catches real bugs before running code,
 * produces warnings/errors with Rust-style hints, and computes
 * async-inference sets so users never have to write manual `await`.
 */

import { VeltError, findClosest } from './errors.js';

export const STDLIB_NAMES = new Set([
  // I/O & logging
  'print', 'log', 'warn', 'error', 'table',
  // Types & introspection
  'len', 'typeOf', 'str', 'num', 'bool', 'keys', 'values', 'entries',
  // Strings
  'trim', 'upper', 'lower', 'split', 'join', 'replace', 'includes', 'startsWith', 'endsWith',
  // Collections & math
  'range', 'map', 'mapAsync', 'filter', 'filterAsync', 'eachAsync', 'reduce', 'sort', 'unique', 'chunk', 'first', 'last',
  'sum', 'min', 'max', 'round', 'floor', 'ceil', 'abs', 'random',
  // Encoding, crypto, env, time
  'json', 'parseJson', 'env', 'sleep', 'now', 'uuid', 'hash', 'base64', 'unbase64',
  // HTTP & Files
  'fetch', 'fetchJson', 'httpPost', 'response', 'readFile', 'writeFile', 'readJson', 'writeJson', 'fileExists',
  // Concurrency & AI
  'parallelSettled', 'chat',
  // Server & runtime
  'listen', 'argv', 'exit', 'agentStats', 'resetAgentStats', 'clearAgentCache', 'createAgent', 'defineTool', 'validate',
  // Testing
  'assert', 'assertEq', 'assertThrows',
  // Standard JS globals users might legitimately touch
  'Math', 'Date', 'JSON', 'Array', 'Object', 'String', 'Number', 'Boolean', 'RegExp', 'Map', 'Set',
  'Error', 'Promise', 'URL', 'URLSearchParams', 'console', 'process', 'Buffer',
]);

// Built-in functions that return Promises (auto-awaited!)
export const ASYNC_STDLIB = new Set([
  'sleep', 'fetch', 'fetchJson', 'httpPost', 'readFile', 'writeFile', 'readJson', 'writeJson',
  'listen', 'assertThrows', 'mapAsync', 'filterAsync', 'eachAsync', 'parallelSettled', 'chat',
]);

// Reserved JavaScript target words that cannot be used as Velt variable/function names
const JS_RESERVED = new Set([
  'with', 'class', 'default', 'switch', 'case', 'delete', 'void', 'typeof', 'instanceof',
  'new', 'this', 'super', 'extends', 'implements', 'interface', 'package', 'private',
  'protected', 'public', 'static', 'yield', 'await', 'async', 'enum', 'debugger', 'do',
  'finally', 'function', 'import', 'var', 'arguments', 'eval',
]);

const KNOWN_PROVIDERS = new Set([
  'gemini', 'google', 'openai', 'anthropic', 'claude', 'groq',
  'openrouter', 'deepseek', 'xai', 'grok', 'ollama', 'custom', 'mock',
]);

class Scope {
  constructor(parent = null, kind = 'block') {
    this.parent = parent;
    this.kind = kind;
    this.bindings = new Map(); // name -> { kind, mutable, line, col, params? }
  }
  define(name, info) {
    this.bindings.set(name, info);
  }
  lookup(name) {
    if (this.bindings.has(name)) return this.bindings.get(name);
    return this.parent ? this.parent.lookup(name) : null;
  }
  allNames() {
    const out = new Set(STDLIB_NAMES);
    let cur = this;
    while (cur) {
      for (const k of cur.bindings.keys()) out.add(k);
      cur = cur.parent;
    }
    return out;
  }
}

export function analyze(ast, source = '', file = ast.file || '<input>') {
  const diagnostics = [];
  const types = new Map();
  const routes = new Map();
  const asyncFns = new Set(); // Top-level fn/tool names inferred as async

  const emit = (severity, code, message, node, hint = null) => {
    diagnostics.push(
      new VeltError(message, {
        severity,
        code,
        phase: 'analyzer',
        file,
        line: node?.line || 1,
        col: node?.col || 1,
        endCol: node?.endCol || (node?.col || 1) + 1,
        source,
        hint,
      })
    );
  };

  // --- Pass 1: Collect top-level declarations & types ---
  const rootScope = new Scope(null, 'module');
  const fnDecls = new Map();

  for (const raw of ast.body) {
    const stmt = raw.kind === 'ExportDecl' ? raw.decl : raw;
    if (stmt.kind === 'TypeDecl') {
      if (types.has(stmt.name)) {
        emit('error', 'E301', `Duplicate type \`${stmt.name}\``, stmt, 'Rename or remove the duplicate `type` declaration.');
      }
      types.set(stmt.name, stmt.schema);
      rootScope.define(stmt.name, { kind: 'type', mutable: false, line: stmt.line, col: stmt.col });
    } else if (stmt.kind === 'FnDecl' || stmt.kind === 'ToolDecl') {
      rootScope.define(stmt.name, {
        kind: stmt.kind === 'ToolDecl' ? 'tool' : 'fn',
        mutable: false,
        line: stmt.line,
        col: stmt.col,
        params: stmt.params,
      });
      fnDecls.set(stmt.name, stmt);
    } else if (stmt.kind === 'AgentDecl') {
      rootScope.define(stmt.name, { kind: 'agent', mutable: false, line: stmt.line, col: stmt.col });
    } else if (stmt.kind === 'VarDecl') {
      bindPattern(stmt.pattern, rootScope, stmt.mutable, stmt, 'var', false);
    } else if (stmt.kind === 'UseStmt') {
      if (stmt.alias) rootScope.define(stmt.alias, { kind: 'import', mutable: false, line: stmt.line, col: stmt.col });
      if (stmt.defaultImport) rootScope.define(stmt.defaultImport, { kind: 'import', mutable: false, line: stmt.line, col: stmt.col });
      for (const sp of stmt.specifiers) {
        rootScope.define(sp.local, { kind: 'import', mutable: false, line: stmt.line, col: stmt.col });
      }
    }
  }

  function checkReserved(name, node) {
    if (JS_RESERVED.has(name)) {
      emit(
        'error',
        'E308',
        `\`${name}\` is a reserved keyword in the JavaScript runtime target`,
        node,
        `Rename \`${name}\` (e.g. \`${name}_val\` or a more descriptive identifier).`
      );
    }
  }

  function bindPattern(pattern, scope, mutable, node, kind = 'var', checkDup = true) {
    const add = (name) => {
      checkReserved(name, node);
      if (checkDup && scope.bindings.has(name)) {
        emit('warning', 'W301', `Shadowing existing variable \`${name}\` in the same scope`, node);
      }
      scope.define(name, { kind, mutable, line: node?.line || 1, col: node?.col || 1 });
    };
    if (pattern.kind === 'IdentPattern') add(pattern.name);
    else if (pattern.kind === 'ObjectPattern') pattern.fields.forEach((f) => add(f.alias));
    else if (pattern.kind === 'ArrayPattern') pattern.elements.forEach((e) => add(e.name));
  }

  // --- Pass 2: Fixed-point Async Inference for top-level & local fn/tool/var-fn declarations ---
  const asyncLocalFns = new WeakSet(); // AST nodes (FnDecl/ToolDecl/VarDecl) inferred as async
  const fnExprs = new Map(); // top-level var name -> FnExpr

  for (const raw of ast.body) {
    const stmt = raw.kind === 'ExportDecl' ? raw.decl : raw;
    if (stmt.kind === 'VarDecl' && stmt.pattern.kind === 'IdentPattern' && stmt.init.kind === 'FnExpr') {
      fnExprs.set(stmt.pattern.name, stmt.init);
    }
  }

  function nodeContainsAsync(node) {
    if (!node || typeof node !== 'object') return false;
    switch (node.kind) {
      case 'AskExpr':
      case 'ParallelExpr':
      case 'RetryExpr':
        return true;
      case 'CallExpr':
        if (node.callee.kind === 'Ident') {
          if (ASYNC_STDLIB.has(node.callee.name) || asyncFns.has(node.callee.name)) return true;
        }
        if (nodeContainsAsync(node.callee)) return true;
        return node.args.some((a) => nodeContainsAsync(a.kind === 'Spread' ? a.arg : a));
      case 'FnExpr':
        return false;
      case 'FnDecl':
      case 'ToolDecl':
        return false;
      default:
        for (const [k, v] of Object.entries(node)) {
          if (k === 'kind' || k === 'line' || k === 'col' || k === 'endCol' || k === 'file') continue;
          if (Array.isArray(v)) {
            if (v.some((item) => nodeContainsAsync(item))) return true;
          } else if (v && typeof v === 'object') {
            if (nodeContainsAsync(v)) return true;
          }
        }
        return false;
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, decl] of fnDecls.entries()) {
      if (!asyncFns.has(name) && nodeContainsAsync(decl.body)) {
        asyncFns.add(name);
        asyncLocalFns.add(decl);
        changed = true;
      }
    }
    for (const [name, fnExpr] of fnExprs.entries()) {
      if (!asyncFns.has(name) && nodeContainsAsync(fnExpr.body)) {
        asyncFns.add(name);
        asyncLocalFns.add(fnExpr);
        changed = true;
      }
    }
  }

  // --- Pass 3: Validate schemas, scopes, mutability, routes, and agents ---
  function validateSchema(schema) {
    if (!schema) return;
    if (schema.kind === 'RefSchema') {
      if (!types.has(schema.name) && !rootScope.lookup(schema.name)) {
        const closest = findClosest(schema.name, [...types.keys()]);
        emit(
          'error',
          'E302',
          `Unknown type \`${schema.name}\``,
          schema,
          closest ? `Did you mean \`${closest}\`?` : `Define it with \`type ${schema.name} = { ... }\`.`
        );
      }
    } else if (schema.kind === 'ArraySchema') {
      validateSchema(schema.element);
    } else if (schema.kind === 'OptionalSchema') {
      validateSchema(schema.inner);
    } else if (schema.kind === 'UnionSchema') {
      schema.variants.forEach(validateSchema);
    } else if (schema.kind === 'ObjectSchema') {
      const seen = new Set();
      for (const f of schema.fields) {
        if (seen.has(f.name)) {
          emit('error', 'E303', `Duplicate field \`${f.name}\` in schema`, f);
        }
        seen.add(f.name);
        validateSchema(f.schema);
      }
    }
  }

  function validateAgentConfig(expr) {
    if (expr.kind === 'StringLit') {
      const provider = expr.value.split(':')[0].toLowerCase();
      if (!KNOWN_PROVIDERS.has(provider)) {
        const closest = findClosest(provider, [...KNOWN_PROVIDERS]);
        emit(
          'warning',
          'W302',
          `Unknown AI provider \`${provider}\``,
          expr,
          closest
            ? `Did you mean \`${closest}\`?`
            : `Known providers: ${[...KNOWN_PROVIDERS].join(', ')}. Use \`model: "custom:..."\` with \`baseUrl\` for any OpenAI-compatible API.`
        );
      }
    } else if (expr.kind === 'ObjectLit') {
      const modelProp = expr.props.find((p) => !p.spread && p.key === 'model');
      if (modelProp) validateAgentConfig(modelProp.value);
      const fbProp = expr.props.find((p) => !p.spread && p.key === 'fallback');
      if (fbProp && fbProp.value.kind === 'ArrayLit') {
        for (const el of fbProp.value.elements) {
          if (el.kind === 'StringLit') validateAgentConfig(el);
        }
      }
    }
  }

  function checkBlock(block, scope, ctx) {
    const inner = new Scope(scope, ctx.scopeKind || 'block');
    // Pre-register nested fn/tool/type declarations so mutual/self recursion works
    for (const stmt of block.body) {
      if (stmt.kind === 'FnDecl' || stmt.kind === 'ToolDecl') {
        checkReserved(stmt.name, stmt);
        const isAsync = nodeContainsAsync(stmt.body);
        if (isAsync) asyncLocalFns.add(stmt);
        inner.define(stmt.name, {
          kind: stmt.kind === 'ToolDecl' ? 'tool' : 'fn',
          mutable: false,
          line: stmt.line,
          col: stmt.col,
          params: stmt.params,
          isAsync,
        });
      } else if (stmt.kind === 'TypeDecl') {
        types.set(stmt.name, stmt.schema);
        inner.define(stmt.name, { kind: 'type', mutable: false, line: stmt.line, col: stmt.col });
      }
    }
    for (const stmt of block.body) {
      checkStmt(stmt, inner, ctx);
    }
  }

  function checkStmt(stmt, scope, ctx) {
    switch (stmt.kind) {
      case 'Block':
        checkBlock(stmt, scope, ctx);
        break;
      case 'ExportDecl':
        checkStmt(stmt.decl, scope, ctx);
        break;
      case 'UseStmt':
        break;
      case 'TypeDecl':
        validateSchema(stmt.schema);
        break;
      case 'VarDecl':
        validateSchema(stmt.typeAnn);
        checkExpr(stmt.init, scope, ctx);
        if (scope !== rootScope) {
          bindPattern(stmt.pattern, scope, stmt.mutable, stmt, 'var', true);
          if (stmt.pattern.kind === 'IdentPattern' && stmt.init.kind === 'FnExpr' && nodeContainsAsync(stmt.init.body)) {
            const b = scope.bindings.get(stmt.pattern.name);
            if (b) b.isAsync = true;
          }
        }
        break;
      case 'FnDecl':
      case 'ToolDecl': {
        checkReserved(stmt.name, stmt);
        validateSchema(stmt.returnType);
        if (scope !== rootScope && !scope.bindings.has(stmt.name)) {
          const isAsync = nodeContainsAsync(stmt.body);
          if (isAsync) asyncLocalFns.add(stmt);
          scope.define(stmt.name, {
            kind: stmt.kind === 'ToolDecl' ? 'tool' : 'fn',
            mutable: false,
            line: stmt.line,
            col: stmt.col,
            params: stmt.params,
            isAsync,
          });
        }
        const fnScope = new Scope(scope, 'fn');
        for (const p of stmt.params) {
          checkReserved(p.name, p);
          validateSchema(p.typeAnn);
          if (p.defaultVal) checkExpr(p.defaultVal, fnScope, ctx);
          fnScope.define(p.name, { kind: 'param', mutable: true, line: p.line, col: p.col });
        }
        const prevSize = asyncLocalFns.has(stmt);
        const fnStack = [...(ctx.fnStack || []), stmt];
        checkBlock(stmt.body, fnScope, { ...ctx, inFn: true, inLoop: false, fnStack });
        if (!prevSize && asyncLocalFns.has(stmt) && scope.lookup(stmt.name)) {
          scope.lookup(stmt.name).isAsync = true;
        }
        break;
      }
      case 'AgentDecl':
        validateAgentConfig(stmt.config);
        checkExpr(stmt.config, scope, ctx);
        if (scope !== rootScope) {
          scope.define(stmt.name, { kind: 'agent', mutable: false, line: stmt.line, col: stmt.col });
        }
        break;
      case 'ServeStmt': {
        checkExpr(stmt.path, scope, ctx);
        checkExpr(stmt.handler, scope, ctx);
        if (stmt.path.kind === 'StringLit') {
          const key = `${stmt.method} ${stmt.path.value}`;
          if (routes.has(key)) {
            emit('warning', 'W303', `Duplicate route \`${key}\` (later definition will override)`, stmt);
          }
          routes.set(key, stmt);
        }
        break;
      }
      case 'TestStmt':
        checkBlock(stmt.body, new Scope(scope, 'test'), { ...ctx, inFn: true, inLoop: false });
        break;
      case 'IfStmt':
        checkExpr(stmt.condition, scope, ctx);
        checkBlock(stmt.consequent, scope, ctx);
        for (const el of stmt.elifs) {
          checkExpr(el.condition, scope, ctx);
          checkBlock(el.body, scope, ctx);
        }
        if (stmt.alternate) checkBlock(stmt.alternate, scope, ctx);
        break;
      case 'ForStmt': {
        checkExpr(stmt.iterable, scope, ctx);
        const loopScope = new Scope(scope, 'loop');
        if (stmt.indexName) loopScope.define(stmt.indexName, { kind: 'var', mutable: false, line: stmt.line, col: stmt.col });
        loopScope.define(stmt.itemName, { kind: 'var', mutable: false, line: stmt.line, col: stmt.col });
        checkBlock(stmt.body, loopScope, { ...ctx, inLoop: true });
        break;
      }
      case 'WhileStmt':
        checkExpr(stmt.condition, scope, ctx);
        checkBlock(stmt.body, scope, { ...ctx, inLoop: true });
        break;
      case 'ReturnStmt':
        if (!ctx.inFn) {
          emit('error', 'E304', '`return` used outside of a function or tool', stmt, 'Wrap this code in a `fn` or remove `return`.');
        }
        if (stmt.value) checkExpr(stmt.value, scope, ctx);
        break;
      case 'BreakStmt':
      case 'ContinueStmt':
        if (!ctx.inLoop) {
          emit('error', 'E305', `\`${stmt.kind === 'BreakStmt' ? 'break' : 'continue'}\` used outside of a loop`, stmt);
        }
        break;
      case 'TryStmt': {
        checkBlock(stmt.body, scope, ctx);
        const catchScope = new Scope(scope, 'catch');
        catchScope.define(stmt.errName, { kind: 'var', mutable: false, line: stmt.line, col: stmt.col });
        checkBlock(stmt.handler, catchScope, ctx);
        break;
      }
      case 'ThrowStmt':
        checkExpr(stmt.value, scope, ctx);
        break;
      case 'ExprStmt':
        checkExpr(stmt.expr, scope, ctx);
        break;
    }
  }

  function checkExpr(expr, scope, ctx) {
    if (!expr) return;
    switch (expr.kind) {
      case 'NumberLit':
      case 'StringLit':
      case 'BoolLit':
      case 'NullLit':
        break;
      case 'InterpString':
        for (const p of expr.parts) {
          if (p.kind === 'expr') checkExpr(p.expr, scope, ctx);
        }
        break;
      case 'Ident': {
        if (!scope.lookup(expr.name) && !STDLIB_NAMES.has(expr.name)) {
          const closest = findClosest(expr.name, [...scope.allNames()]);
          emit(
            'error',
            'E306',
            `Undefined identifier \`${expr.name}\``,
            expr,
            closest ? `Did you mean \`${closest}\`?` : `Declare it with \`let ${expr.name} = ...\` or import it with \`use\`.`
          );
        }
        break;
      }
      case 'AssignExpr': {
        if (expr.left.kind === 'Ident') {
          const binding = scope.lookup(expr.left.name);
          if (!binding) {
            const closest = findClosest(expr.left.name, [...scope.allNames()]);
            emit(
              'error',
              'E306',
              `Cannot assign to undefined variable \`${expr.left.name}\``,
              expr.left,
              closest ? `Did you mean \`${closest}\`?` : `Declare it first with \`let ${expr.left.name} = ...\`.`
            );
          } else if (!binding.mutable) {
            emit(
              'error',
              'E307',
              `Cannot reassign immutable ${binding.kind} \`${expr.left.name}\``,
              expr.left,
              `Change \`const ${expr.left.name}\` to \`let ${expr.left.name}\` if you want to modify it.`
            );
          }
        } else {
          checkExpr(expr.left, scope, ctx);
        }
        checkExpr(expr.right, scope, ctx);
        break;
      }
      case 'BinaryExpr':
      case 'PipeExpr':
        checkExpr(expr.left, scope, ctx);
        checkExpr(expr.right, scope, ctx);
        break;
      case 'UnaryExpr':
        checkExpr(expr.arg, scope, ctx);
        break;
      case 'RangeExpr':
        checkExpr(expr.start, scope, ctx);
        checkExpr(expr.end, scope, ctx);
        break;
      case 'MemberExpr':
        checkExpr(expr.object, scope, ctx);
        break;
      case 'IndexExpr':
        checkExpr(expr.object, scope, ctx);
        checkExpr(expr.index, scope, ctx);
        break;
      case 'CallExpr': {
        checkExpr(expr.callee, scope, ctx);
        for (const a of expr.args) checkExpr(a.kind === 'Spread' ? a.arg : a, scope, ctx);
        // Helpful arity check + mark calls to local async functions
        if (expr.callee.kind === 'Ident') {
          const b = scope.lookup(expr.callee.name);
          if (b && b.isAsync) {
            asyncLocalFns.add(expr);
            for (const enclosingFn of ctx.fnStack || []) {
              asyncLocalFns.add(enclosingFn);
            }
          }
          if (b && b.params && !expr.args.some((a) => a.kind === 'Spread')) {
            const hasRest = b.params.some((p) => p.rest);
            const minArgs = b.params.filter((p) => !p.optional && !p.rest).length;
            const maxArgs = hasRest ? Infinity : b.params.length;
            if (expr.args.length < minArgs || expr.args.length > maxArgs) {
              emit(
                'warning',
                'W304',
                `\`${expr.callee.name}\` expects ${hasRest ? `at least ${minArgs}` : minArgs === maxArgs ? minArgs : `${minArgs}..${maxArgs}`} argument(s), got ${expr.args.length}`,
                expr
              );
            }
          }
        }
        break;
      }
      case 'AskExpr':
        checkExpr(expr.agent, scope, ctx);
        checkExpr(expr.prompt, scope, ctx);
        validateSchema(expr.schema);
        if (expr.options) checkExpr(expr.options, scope, ctx);
        break;
      case 'ParallelExpr':
        if (expr.timeout) checkExpr(expr.timeout, scope, ctx);
        for (const item of expr.items) checkExpr(item, scope, ctx);
        break;
      case 'RetryExpr':
        checkExpr(expr.attempts, scope, ctx);
        if (expr.delay) checkExpr(expr.delay, scope, ctx);
        checkBlock(expr.body, scope, ctx);
        break;
      case 'FallbackExpr':
        checkExpr(expr.expr, scope, ctx);
        checkExpr(expr.fallback, scope, ctx);
        break;
      case 'MatchExpr':
        checkExpr(expr.subject, scope, ctx);
        for (const arm of expr.arms) {
          if (arm.pattern.kind !== 'Wildcard') checkExpr(arm.pattern, scope, ctx);
          if (arm.value.kind === 'Block') checkBlock(arm.value, scope, ctx);
          else checkExpr(arm.value, scope, ctx);
        }
        break;
      case 'FnExpr': {
        validateSchema(expr.returnType);
        const fnScope = new Scope(scope, 'fn');
        for (const p of expr.params) {
          validateSchema(p.typeAnn);
          if (p.defaultVal) checkExpr(p.defaultVal, fnScope, ctx);
          fnScope.define(p.name, { kind: 'param', mutable: true, line: p.line, col: p.col });
        }
        checkBlock(expr.body, fnScope, { ...ctx, inFn: true, inLoop: false });
        break;
      }
      case 'ArrayLit':
        for (const el of expr.elements) checkExpr(el.kind === 'Spread' ? el.arg : el, scope, ctx);
        break;
      case 'ObjectLit':
        for (const p of expr.props) checkExpr(p.value, scope, ctx);
        break;
    }
  }

  for (const stmt of ast.body) {
    checkStmt(stmt, rootScope, { inFn: false, inLoop: false });
  }

  const errors = diagnostics.filter((d) => d.severity === 'error');
  const warnings = diagnostics.filter((d) => d.severity === 'warning');

  return {
    ok: errors.length === 0,
    diagnostics,
    errors,
    warnings,
    asyncFns,
    asyncLocalFns,
    types,
    nodeContainsAsync,
  };
}
