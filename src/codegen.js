/**
 * Velt Code Generator — transpiles a validated Velt AST into clean,
 * readable, modern ESM JavaScript (`.mjs`).
 *
 * Key magic:
 *   - Automatic `async` / `await` inference (zero missing-await bugs)
 *   - True concurrent `parallel [...]` and `race [...]`
 *   - Schema compilation into runtime validators & JSON Schema for LLMs
 *   - Zero-boilerplate `serve`, `agent`, `tool`, `retry`, `fallback`, `test`
 *   - Optional `standalone` mode that inlines the Velt runtime!
 */

import { STDLIB_NAMES, ASYNC_STDLIB } from './analyzer.js';

export function generate(ast, analysis, opts = {}) {
  const runtimeImport = opts.runtimeImport || '__VELT_RUNTIME__';
  const asyncFns = analysis?.asyncFns || new Set();
  const asyncLocalFns = analysis?.asyncLocalFns || new WeakSet();
  const isEntry = opts.isEntry !== false;
  const isTestMode = Boolean(opts.isTestMode);

  // Collect all user-declared top-level identifiers so we don't re-declare stdlib names that are shadowed
  const shadowed = new Set();
  for (const raw of ast.body) {
    const s = raw.kind === 'ExportDecl' ? raw.decl : raw;
    if (s.kind === 'FnDecl' || s.kind === 'ToolDecl' || s.kind === 'AgentDecl') shadowed.add(s.name);
    else if (s.kind === 'VarDecl') {
      if (s.pattern.kind === 'IdentPattern') shadowed.add(s.pattern.name);
      else if (s.pattern.kind === 'ObjectPattern') s.pattern.fields.forEach((f) => shadowed.add(f.alias));
      else if (s.pattern.kind === 'ArrayPattern') s.pattern.elements.forEach((e) => shadowed.add(e.name));
    } else if (s.kind === 'UseStmt') {
      if (s.alias) shadowed.add(s.alias);
      if (s.defaultImport) shadowed.add(s.defaultImport);
      s.specifiers.forEach((sp) => shadowed.add(sp.local));
    }
  }

  // Only import the stdlib helpers actually referenced (keeps emitted JS super clean!)
  const usedStdlib = new Set();
  const hasTests = ast.body.some((s) => s.kind === 'TestStmt');
  const hasServes = ast.body.some((s) => s.kind === 'ServeStmt');

  function collectUsedStdlib(node) {
    if (!node || typeof node !== 'object') return;
    if (node.kind === 'Ident' && STDLIB_NAMES.has(node.name) && !shadowed.has(node.name)) {
      // Skip JS built-ins so we keep native Math, JSON, Date, etc.
      const nativeJs = new Set([
        'Math', 'Date', 'JSON', 'Array', 'Object', 'String', 'Number', 'Boolean', 'RegExp', 'Map', 'Set',
        'Error', 'Promise', 'URL', 'URLSearchParams', 'console', 'process', 'Buffer',
      ]);
      if (!nativeJs.has(node.name)) usedStdlib.add(node.name);
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'kind' || k === 'line' || k === 'col' || k === 'endCol' || k === 'file') continue;
      if (Array.isArray(v)) v.forEach(collectUsedStdlib);
      else if (v && typeof v === 'object') collectUsedStdlib(v);
    }
  }
  collectUsedStdlib(ast);

  // Also detect local fn/tool asyncness inside nested blocks
  function isNodeAsync(node) {
    if (!node || typeof node !== 'object') return false;
    switch (node.kind) {
      case 'AskExpr':
      case 'ParallelExpr':
      case 'RetryExpr':
        return true;
      case 'CallExpr':
        if (asyncLocalFns.has(node)) return true;
        if (node.callee.kind === 'Ident') {
          if (ASYNC_STDLIB.has(node.callee.name) || asyncFns.has(node.callee.name)) return true;
          if ((node.callee.name === 'map' || node.callee.name === 'filter') &&
              node.args[1]?.kind === 'FnExpr' && isNodeAsync(node.args[1].body)) {
            return true;
          }
        }
        return isNodeAsync(node.callee) || node.args.some((a) => isNodeAsync(a.kind === 'Spread' ? a.arg : a));
      case 'FnDecl':
      case 'ToolDecl':
      case 'FnExpr':
        return false;
      default:
        for (const [k, v] of Object.entries(node)) {
          if (k === 'kind' || k === 'line' || k === 'col' || k === 'endCol' || k === 'file') continue;
          if (Array.isArray(v) && v.some(isNodeAsync)) return true;
          if (v && typeof v === 'object' && isNodeAsync(v)) return true;
        }
        return false;
    }
  }

  let tempCounter = 0;
  const freshVar = (prefix = '_v') => `${prefix}${tempCounter++}`;

  const indent = (depth) => '  '.repeat(depth);

  // Convert a Velt schema AST into a compact JS object literal representation
  function emitSchema(schema) {
    if (!schema) return 'null';
    switch (schema.kind) {
      case 'PrimitiveSchema':
        return `{ t: ${JSON.stringify(schema.name)} }`;
      case 'LiteralSchema':
        return `{ t: "literal", value: ${JSON.stringify(schema.value)} }`;
      case 'ArraySchema':
        return `{ t: "array", item: ${emitSchema(schema.element)} }`;
      case 'OptionalSchema':
        return `{ t: "optional", inner: ${emitSchema(schema.inner)} }`;
      case 'UnionSchema':
        return `{ t: "union", variants: [${schema.variants.map(emitSchema).join(', ')}] }`;
      case 'RefSchema':
        return `{ t: "ref", name: ${JSON.stringify(schema.name)} }`;
      case 'ObjectSchema':
        return `{ t: "object", fields: { ${schema.fields
          .map(
            (f) =>
              `${JSON.stringify(f.name)}: { optional: ${f.optional}, schema: ${emitSchema(f.schema)} }`
          )
          .join(', ')} } }`;
      default:
        return '{ t: "any" }';
    }
  }

  function emitParams(params) {
    return params
      .map((p) => {
        const prefix = p.rest ? '...' : '';
        const def = p.defaultVal ? ` = ${emitExpr(p.defaultVal, 0)}` : '';
        return `${prefix}${p.name}${def}`;
      })
      .join(', ');
  }

  function emitPattern(pat) {
    if (pat.kind === 'IdentPattern') return pat.name;
    if (pat.kind === 'ObjectPattern') {
      return `{ ${pat.fields.map((f) => (f.key === f.alias ? f.key : `${f.key}: ${f.alias}`)).join(', ')} }`;
    }
    if (pat.kind === 'ArrayPattern') {
      return `[${pat.elements.map((e) => (e.rest ? `...${e.name}` : e.name)).join(', ')}]`;
    }
    return '_';
  }

  function emitBlock(block, depth, implicitReturn = false) {
    if (!block.body.length) return '{}';
    const lines = block.body.map((s, idx) => {
      const isLast = idx === block.body.length - 1;
      if (implicitReturn && isLast && s.kind === 'ExprStmt') {
        return `${indent(depth + 1)}return ${emitExpr(s.expr, depth + 1)};`;
      }
      return emitStmt(s, depth + 1);
    });
    return `{\n${lines.join('\n')}\n${indent(depth)}}`;
  }

  function emitStmt(stmt, depth = 0, isExported = false) {
    const pad = indent(depth);
    switch (stmt.kind) {
      case 'Block':
        return `${pad}${emitBlock(stmt, depth)}`;
      case 'ExportDecl':
        return emitStmt(stmt.decl, depth, true);
      case 'UseStmt':
        // Hoisted to module top
        return '';
      case 'TypeDecl': {
        const code = `${pad}__velt_types[${JSON.stringify(stmt.name)}] = ${emitSchema(stmt.schema)};`;
        return isExported ? `${code}\n${pad}export const ${stmt.name} = __velt_types[${JSON.stringify(stmt.name)}];` : code;
      }
      case 'VarDecl': {
        const kw = stmt.mutable ? 'let' : 'const';
        const pat = emitPattern(stmt.pattern);
        const val = emitExpr(stmt.init, depth);
        if (stmt.typeAnn && stmt.pattern.kind === 'IdentPattern') {
          return `${pad}${isExported ? 'export ' : ''}${kw} ${pat} = __velt.validate(${val}, ${emitSchema(stmt.typeAnn)}, ${JSON.stringify(stmt.pattern.name)}, __velt_types);`;
        }
        return `${pad}${isExported ? 'export ' : ''}${kw} ${pat} = ${val};`;
      }
      case 'FnDecl': {
        const isAsync = asyncFns.has(stmt.name) || asyncLocalFns.has(stmt) || isNodeAsync(stmt.body);
        const asyncKw = isAsync ? 'async ' : '';
        return `${pad}${isExported ? 'export ' : ''}${asyncKw}function ${stmt.name}(${emitParams(stmt.params)}) ${emitBlock(stmt.body, depth)}`;
      }
      case 'ToolDecl': {
        const isAsync = asyncFns.has(stmt.name) || asyncLocalFns.has(stmt) || isNodeAsync(stmt.body);
        const asyncKw = isAsync ? 'async ' : '';
        const paramMeta = stmt.params.map(
          (p) =>
            `{ name: ${JSON.stringify(p.name)}, optional: ${p.optional}, schema: ${p.typeAnn ? emitSchema(p.typeAnn) : '{ t: "any" }'} }`
        );
        return `${pad}${isExported ? 'export ' : ''}const ${stmt.name} = __velt.defineTool(${JSON.stringify(stmt.name)}, ${JSON.stringify(stmt.description || stmt.name)}, [${paramMeta.join(', ')}], ${asyncKw}function ${stmt.name}(${emitParams(stmt.params)}) ${emitBlock(stmt.body, depth)});`;
      }
      case 'AgentDecl': {
        return `${pad}${isExported ? 'export ' : ''}const ${stmt.name} = __velt.createAgent(${JSON.stringify(stmt.name)}, ${emitExpr(stmt.config, depth)});`;
      }
      case 'ServeStmt': {
        const handlerCode =
          stmt.handler.kind === 'FnExpr'
            ? emitExpr(stmt.handler, depth)
            : `async () => (${emitExpr(stmt.handler, depth)})`;
        return `${pad}__velt.route(${JSON.stringify(stmt.method)}, ${emitExpr(stmt.path, depth)}, ${handlerCode});`;
      }
      case 'TestStmt': {
        const asyncKw = isNodeAsync(stmt.body) ? 'async ' : '';
        return `${pad}__velt.registerTest(${JSON.stringify(stmt.name)}, ${asyncKw}() => ${emitBlock(stmt.body, depth)});`;
      }
      case 'IfStmt': {
        let out = `${pad}if (${emitExpr(stmt.condition, depth)}) ${emitBlock(stmt.consequent, depth)}`;
        for (const el of stmt.elifs) {
          out += ` else if (${emitExpr(el.condition, depth)}) ${emitBlock(el.body, depth)}`;
        }
        if (stmt.alternate) {
          out += ` else ${emitBlock(stmt.alternate, depth)}`;
        }
        return out;
      }
      case 'ForStmt': {
        const iter = emitExpr(stmt.iterable, depth);
        if (stmt.indexName) {
          const arrVar = freshVar('_arr');
          return `${pad}{ const ${arrVar} = Array.from(${iter}); for (let ${stmt.indexName} = 0; ${stmt.indexName} < ${arrVar}.length; ${stmt.indexName}++) { const ${stmt.itemName} = ${arrVar}[${stmt.indexName}]; ${emitBlock(stmt.body, depth)} } }`;
        }
        return `${pad}for (const ${stmt.itemName} of ${iter}) ${emitBlock(stmt.body, depth)}`;
      }
      case 'WhileStmt':
        return `${pad}while (${emitExpr(stmt.condition, depth)}) ${emitBlock(stmt.body, depth)}`;
      case 'ReturnStmt':
        return stmt.value ? `${pad}return ${emitExpr(stmt.value, depth)};` : `${pad}return;`;
      case 'BreakStmt':
        return `${pad}break;`;
      case 'ContinueStmt':
        return `${pad}continue;`;
      case 'TryStmt':
        return `${pad}try ${emitBlock(stmt.body, depth)} catch (${stmt.errName}) ${emitBlock(stmt.handler, depth)}`;
      case 'ThrowStmt':
        return `${pad}throw ${emitExpr(stmt.value, depth)};`;
      case 'ExprStmt':
        return `${pad}${emitExpr(stmt.expr, depth)};`;
      default:
        return '';
    }
  }

  function emitExpr(expr, depth = 0) {
    switch (expr.kind) {
      case 'NumberLit':
        return String(expr.value);
      case 'StringLit':
        return JSON.stringify(expr.value);
      case 'BoolLit':
        return expr.value ? 'true' : 'false';
      case 'NullLit':
        return 'null';
      case 'Ident':
        return expr.name;
      case 'InterpString': {
        const out = expr.parts
          .map((p) => {
            if (p.kind === 'text') {
              return p.value.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
            }
            return `\${${emitExpr(p.expr, depth)}}`;
          })
          .join('');
        return `\`${out}\``;
      }
      case 'ArrayLit':
        return `[${expr.elements.map((e) => (e.kind === 'Spread' ? `...${emitExpr(e.arg, depth)}` : emitExpr(e.arg || e, depth))).join(', ')}]`;
      case 'ObjectLit': {
        const parts = expr.props.map((p) => {
          if (p.spread) return `...${emitExpr(p.value, depth)}`;
          const validId = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(p.key);
          const k = validId ? p.key : JSON.stringify(p.key);
          if (validId && p.value.kind === 'Ident' && p.value.name === p.key) return p.key;
          return `${k}: ${emitExpr(p.value, depth)}`;
        });
        return `{ ${parts.join(', ')} }`;
      }
      case 'MemberExpr':
        return `${emitExpr(expr.object, depth)}${expr.optional ? '?.' : '.'}${expr.property}`;
      case 'IndexExpr':
        return `${emitExpr(expr.object, depth)}[${emitExpr(expr.index, depth)}]`;
      case 'UnaryExpr': {
        if (expr.op === 'not') return `(!${emitExpr(expr.arg, depth)})`;
        return `(-${emitExpr(expr.arg, depth)})`;
      }
      case 'BinaryExpr': {
        const opMap = { and: '&&', or: '||', '==': '===', '!=': '!==' };
        if (expr.op === 'in') {
          return `__velt.isIn(${emitExpr(expr.left, depth)}, ${emitExpr(expr.right, depth)})`;
        }
        const jsOp = opMap[expr.op] || expr.op;
        return `(${emitExpr(expr.left, depth)} ${jsOp} ${emitExpr(expr.right, depth)})`;
      }
      case 'RangeExpr':
        return `__velt.range(${emitExpr(expr.start, depth)}, ${emitExpr(expr.end, depth)}, 1, ${expr.inclusive})`;
      case 'AssignExpr':
        return `(${emitExpr(expr.left, depth)} ${expr.op} ${emitExpr(expr.right, depth)})`;
      case 'PipeExpr': {
        const lhs = emitExpr(expr.left, depth);
        if (expr.right.kind === 'CallExpr') {
          const callee = emitExpr(expr.right.callee, depth);
          const args = [lhs, ...expr.right.args.map((a) => (a.kind === 'Spread' ? `...${emitExpr(a.arg, depth)}` : emitExpr(a, depth)))];
          const shouldAwait =
            asyncLocalFns.has(expr.right) ||
            (expr.right.callee.kind === 'Ident' &&
              (ASYNC_STDLIB.has(expr.right.callee.name) || asyncFns.has(expr.right.callee.name)));
          return shouldAwait ? `(await ${callee}(${args.join(', ')}))` : `${callee}(${args.join(', ')})`;
        }
        const rawFn = emitExpr(expr.right, depth);
        const fn = expr.right.kind === 'FnExpr' ? `(${rawFn})` : rawFn;
        const shouldAwait =
          (expr.right.kind === 'FnExpr' && isNodeAsync(expr.right.body)) ||
          (expr.right.kind === 'Ident' &&
            (ASYNC_STDLIB.has(expr.right.name) || asyncFns.has(expr.right.name)));
        return shouldAwait ? `(await ${fn}(${lhs}))` : `${fn}(${lhs})`;
      }
      case 'CallExpr': {
        // Auto-upgrade `map(arr, async fn)` and `filter(arr, async fn)` to await all results!
        if (
          expr.callee.kind === 'Ident' &&
          (expr.callee.name === 'map' || expr.callee.name === 'filter') &&
          !shadowed.has(expr.callee.name) &&
          expr.args.length >= 2 &&
          expr.args[1].kind === 'FnExpr' &&
          isNodeAsync(expr.args[1].body)
        ) {
          const asyncHelper = expr.callee.name === 'map' ? '__velt.std.mapAsync' : '__velt.std.filterAsync';
          const args = expr.args.map((a) => (a.kind === 'Spread' ? `...${emitExpr(a.arg, depth)}` : emitExpr(a, depth)));
          return `(await ${asyncHelper}(${args.join(', ')}))`;
        }
        const callee = emitExpr(expr.callee, depth);
        const args = expr.args.map((a) => (a.kind === 'Spread' ? `...${emitExpr(a.arg, depth)}` : emitExpr(a, depth)));
        const shouldAwait =
          asyncLocalFns.has(expr) ||
          (expr.callee.kind === 'Ident' &&
            (ASYNC_STDLIB.has(expr.callee.name) || asyncFns.has(expr.callee.name)));
        const call = `${callee}(${args.join(', ')})`;
        return shouldAwait ? `(await ${call})` : call;
      }
      case 'AskExpr': {
        const agent = emitExpr(expr.agent, depth);
        const prompt = emitExpr(expr.prompt, depth);
        const schema = expr.schema ? emitSchema(expr.schema) : 'null';
        const options = expr.options ? emitExpr(expr.options, depth) : 'null';
        return `(await __velt.ask(${agent}, ${prompt}, ${schema}, ${options}, __velt_types))`;
      }
      case 'ParallelExpr': {
        const tasks = expr.items.map((item) => `async () => (${emitExpr(item, depth)})`);
        const timeout = expr.timeout ? emitExpr(expr.timeout, depth) : 'null';
        const fn = expr.mode === 'race' ? '__velt.race' : '__velt.parallel';
        return `(await ${fn}([${tasks.join(', ')}], ${timeout}))`;
      }
      case 'RetryExpr': {
        const attempts = emitExpr(expr.attempts, depth);
        const delay = expr.delay ? emitExpr(expr.delay, depth) : '200';
        return `(await __velt.retry(async () => ${emitBlock(expr.body, depth, true)}, ${attempts}, ${delay}))`;
      }
      case 'FallbackExpr': {
        const tryExpr = emitExpr(expr.expr, depth);
        const fbExpr = emitExpr(expr.fallback, depth);
        const isAsync = isNodeAsync(expr.expr) || isNodeAsync(expr.fallback);
        if (isAsync) {
          return `(await (async () => { try { return ${tryExpr}; } catch { return ${fbExpr}; } })())`;
        }
        return `(() => { try { return ${tryExpr}; } catch { return ${fbExpr}; } })()`;
      }
      case 'MatchExpr': {
        const subjVar = freshVar('_m');
        const isAsync = isNodeAsync(expr.subject) || expr.arms.some((a) => isNodeAsync(a.value));
        const armsCode = expr.arms.map((arm) => {
          let cond;
          if (arm.pattern.kind === 'Wildcard') cond = 'true';
          else if (arm.pattern.kind === 'RangeExpr') {
            const cmp = arm.pattern.inclusive ? '<=' : '<';
            cond = `(${subjVar} >= ${emitExpr(arm.pattern.start, depth)} && ${subjVar} ${cmp} ${emitExpr(arm.pattern.end, depth)})`;
          } else {
            cond = `(${subjVar} === ${emitExpr(arm.pattern, depth)})`;
          }
          const body =
            arm.value.kind === 'Block'
              ? emitBlock(arm.value, depth, true)
              : `{ return ${emitExpr(arm.value, depth)}; }`;
          return `if (${cond}) ${body}`;
        });
        const fn = `${isAsync ? 'async ' : ''}() => { const ${subjVar} = ${emitExpr(expr.subject, depth)}; ${armsCode.join(' else ')}; return null; }`;
        return isAsync ? `(await (${fn})())` : `(${fn})()`;
      }
      case 'FnExpr': {
        const asyncKw = isNodeAsync(expr.body) ? 'async ' : '';
        return `${asyncKw}(${emitParams(expr.params)}) => ${emitBlock(expr.body, depth)}`;
      }
      default:
        return 'null';
    }
  }

  // --- Emit Module Imports ---
  const imports = [];
  if (opts.inlineRuntimeSource) {
    imports.push(opts.inlineRuntimeSource);
  } else {
    imports.push(`import * as __velt from ${JSON.stringify(runtimeImport)};`);
  }
  imports.push(`__velt.loadEnv();`);
  imports.push(`const __velt_types = Object.create(null);`);

  if (usedStdlib.size > 0) {
    imports.push(`const { ${[...usedStdlib].sort().join(', ')} } = __velt.std;`);
  }

  // Hoist `use` statements (resolving any mapped module path passed by CLI compiler)
  const moduleMap = opts.moduleMap || {};
  for (const stmt of ast.body) {
    if (stmt.kind !== 'UseStmt') continue;
    const rawSource = moduleMap[stmt.source] || stmt.source;
    const spec = JSON.stringify(rawSource);
    if (stmt.specifiers.length > 0) {
      const list = stmt.specifiers.map((s) => (s.imported === s.local ? s.imported : `${s.imported} as ${s.local}`)).join(', ');
      imports.push(`import { ${list} } from ${spec};`);
    } else if (stmt.alias) {
      imports.push(`import * as ${stmt.alias} from ${spec};`);
    } else if (stmt.defaultImport) {
      imports.push(`import ${stmt.defaultImport} from ${spec};`);
    } else {
      imports.push(`import ${spec};`);
    }
  }

  // Preserve exact source declaration order to avoid TDZ bugs (e.g. `let m = "mock"; agent a = m`).
  // Only `use` imports are hoisted to the top.
  const orderedBody = [];
  for (const stmt of ast.body) {
    if (stmt.kind === 'UseStmt') continue;
    const emitted = emitStmt(stmt, 0);
    if (emitted) orderedBody.push(emitted);
  }

  const header = [
    `// Generated by Velt v0.1.0 from ${ast.file || '<input>'}`,
    ...imports,
    '',
  ];

  const body = orderedBody;

  const footer = [];
  if (isEntry && isTestMode && hasTests) {
    footer.push('');
    footer.push('await __velt.runTests();');
  } else if (isEntry && hasServes) {
    footer.push('');
    footer.push('if (!__velt.isServerStarted()) { await __velt.startServer(); }');
  }

  return [...header, ...body, ...footer, ''].join('\n');
}
