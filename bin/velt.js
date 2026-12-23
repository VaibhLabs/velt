#!/usr/bin/env node
/**
 * Velt CLI (`velt`) — single zero-config toolchain for Velt (.vt).
 *
 * Commands:
 *   velt run <file.vt> [--mock] [--watch] [--emit-js]
 *   velt build <file.vt> [-o out.mjs] [--standalone]
 *   velt check <file.vt> [--json]
 *   velt fmt <file.vt> [--write]
 *   velt test [file-or-dir]
 *   velt init [dir]
 *   velt repl
 *   velt doctor
 *   velt spec
 *   velt ast <file.vt>
 *   velt help | --version
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import {
  VERSION,
  compile,
  parse,
  formatSource,
  formatDiagnostic,
  VeltError,
} from '../src/index.js';
import { loadEnv, PROVIDER_DEFAULTS } from '../src/runtime.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const RUNTIME_PATH = path.join(ROOT_DIR, 'src', 'runtime.js');
const RUNTIME_URL = pathToFileURL(RUNTIME_PATH).href;

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') {
      flags.out = argv[++i];
    } else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      flags[k] = v === undefined ? true : v;
    } else if (a === '-v') {
      flags.version = true;
    } else if (a === '-h') {
      flags.help = true;
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function readSource(filePath) {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    console.error(`error: file not found: ${filePath}`);
    process.exit(1);
  }
  return { abs, source: fs.readFileSync(abs, 'utf8') };
}

/**
 * Recursively compile a `.vt` entry file and any imported local `.vt` modules
 * into a temporary directory (or target build directory).
 */
function compileProject(entryAbs, outDir, opts = {}) {
  const compiled = new Map(); // absPath -> emitted mjs path
  const visiting = new Set(); // cycle detection stack

  function compileOne(absPath, isEntry) {
    if (compiled.has(absPath)) return compiled.get(absPath);
    if (visiting.has(absPath)) {
      throw new VeltError(`Circular import detected involving \`${path.basename(absPath)}\``, {
        code: 'E402',
        phase: 'compiler',
        file: absPath,
        line: 1,
        col: 1,
        hint: 'Move shared functions/types into a separate third `.vt` module.',
      });
    }
    visiting.add(absPath);
    try {
      const source = fs.readFileSync(absPath, 'utf8');
      const ast = parse(source, absPath);

      // Map local `.vt` and `npm:` imports cleanly
      const moduleMap = {};
      for (const stmt of ast.body) {
        if (stmt.kind !== 'UseStmt') continue;
        if (stmt.source.startsWith('npm:')) {
          moduleMap[stmt.source] = stmt.source.slice(4);
        } else if (stmt.source.endsWith('.vt')) {
          const depAbs = path.resolve(path.dirname(absPath), stmt.source);
          if (!fs.existsSync(depAbs)) {
            throw new VeltError(`Imported Velt module not found: \`${stmt.source}\``, {
              code: 'E401',
              phase: 'compiler',
              file: absPath,
              line: stmt.line,
              col: stmt.col,
              source,
              hint: `Resolved path: ${depAbs}`,
            });
          }
          const depOut = compileOne(depAbs, false);
          moduleMap[stmt.source] = pathToFileURL(depOut).href;
        } else if (stmt.source.startsWith('./') || stmt.source.startsWith('../')) {
          moduleMap[stmt.source] = pathToFileURL(path.resolve(path.dirname(absPath), stmt.source)).href;
        }
      }

      const res = compile(source, {
        file: absPath,
        runtimeImport: RUNTIME_URL,
        moduleMap,
        isEntry,
        isTestMode: Boolean(opts.isTestMode),
        inlineRuntimeSource: isEntry && opts.standalone ? getInlinedRuntime() : null,
      });

      if (!res.ok) {
        const err = new Error('Compilation failed');
        err.veltDiagnostics = res.diagnostics;
        err.veltSource = source;
        throw err;
      }

      const safeName =
        path.basename(absPath, path.extname(absPath)) +
        '_' +
        Buffer.from(absPath).toString('base64url').slice(-8) +
        '.mjs';
      const targetPath = isEntry && opts.exactOutPath ? opts.exactOutPath : path.join(outDir, safeName);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const finalCode = isEntry && opts.minify ? minifyOutput(res.code) : res.code;
      fs.writeFileSync(targetPath, finalCode, 'utf8');
      compiled.set(absPath, targetPath);
      return targetPath;
    } finally {
      visiting.delete(absPath);
    }
  }

  const entryOut = compileOne(entryAbs, true);
  return { entryOut, files: [...compiled.values()] };
}

function minifyOutput(code) {
  let inBacktick = false;
  const out = [];
  for (const line of code.split('\n')) {
    if (!inBacktick) {
      const t = line.trim();
      if (t === '' || t.startsWith('//')) continue;
    }
    out.push(line);
    // Toggle backtick state for unescaped backticks (preserves multiline strings verbatim)
    for (let i = 0; i < line.length; i++) {
      if (line[i] === '\\') { i++; continue; }
      if (line[i] === '`') inBacktick = !inBacktick;
    }
  }
  return out.join('\n') + '\n';
}

function getInlinedRuntime() {
  const raw = fs.readFileSync(RUNTIME_PATH, 'utf8');
  // Strip `export ` keywords and wrap in a module-scoped namespace object `__velt`
  const transformed = raw
    .replace(/^import .*$/gm, '')
    .replace(/\bexport\s+(async\s+)?function\s+/g, '$1function ')
    .replace(/\bexport\s+const\s+/g, 'const ');
  const nodeImports = [
    `import http from 'node:http';`,
    `import fs from 'node:fs';`,
    `import fsp from 'node:fs/promises';`,
    `import path from 'node:path';`,
    `import crypto from 'node:crypto';`,
  ].join('\n');
  return `${nodeImports}\nconst __velt = (() => {\n${transformed}\nreturn { loadEnv, clearAgentCache, validate, toJsonSchema, extractJson, defineTool, PROVIDER_DEFAULTS, createAgent, chat, ask, parallel, parallelSettled, race, retry, mapAsync, filterAsync, eachAsync, range, isIn, route, isServerStarted, startServer, resetServerState, registerTest, runTests, std };\n})();`;
}

function printVeltFailure(err, fallbackSource = null, jsonMode = false) {
  if (err && Array.isArray(err.veltDiagnostics)) {
    if (jsonMode) {
      console.log(JSON.stringify({ ok: false, diagnostics: err.veltDiagnostics.map((d) => d.toJSON()) }, null, 2));
    } else {
      for (const d of err.veltDiagnostics) {
        console.error(formatDiagnostic(d, err.veltSource ?? fallbackSource));
      }
    }
    process.exitCode = 1;
    return;
  }
  if (err instanceof VeltError) {
    if (jsonMode) {
      console.log(JSON.stringify({ ok: false, diagnostics: [err.toJSON()] }, null, 2));
    } else {
      console.error(formatDiagnostic(err, fallbackSource));
    }
    process.exitCode = 1;
    return;
  }
  if (jsonMode) {
    console.log(JSON.stringify({ ok: false, diagnostics: [{ severity: 'error', message: err.message }] }, null, 2));
  } else {
    console.error(`error: ${err.message}`);
  }
  process.exitCode = 1;
}

// --- Commands ---

function cmdHelp() {
  console.log(`
⚡ Velt v${VERSION} — Zero-Config, AI-Native Programming Language (.vt)

USAGE
  velt <command> [options]

COMMANDS
  init [dir]             Scaffold a new Velt project (velt.json, main.vt, .env.example)
  run <file.vt>          Check, compile, and run a Velt program
  build <file.vt>        Compile to clean ESM JS (-o file, --standalone, --minify)
  check <file.vt>        Static check (--json for AI agents, --strict for CI)
  fmt <file.vt>          Format a Velt file (--write, --check)
  test [file-or-dir]     Run native \`test "..." { ... }\` blocks
  repl                   Start an interactive Velt REPL
  doctor                 Inspect environment, Node version, and API key status
  spec                   Print AI-ready language specification (llms.txt)
  ast <file.vt>          Print parsed AST as JSON
  help                   Show this help message

FLAGS
  --mock                 Force offline schema-aware mock AI mode (zero API keys)
  --watch                Re-run automatically when <file.vt> changes
  --emit-js              Print generated JavaScript before running
  --standalone           Inline runtime into build output (runs anywhere via node)
  --minify               Strip blank lines and comments from build output
  --strict               Treat warnings as errors in \`velt check\`
  --check                Exit non-zero if file needs formatting in \`velt fmt\`
  --json                 Emit machine-readable diagnostics for AI tools & editors
  --version, -v          Show Velt version
`);
}

function cmdInit(targetDir = '.') {
  const abs = path.resolve(targetDir);
  fs.mkdirSync(abs, { recursive: true });
  const name = path.basename(abs);

  const files = {
    'velt.json': JSON.stringify(
      { name, version: '0.1.0', entry: 'main.vt', velt: `^${VERSION}` },
      null,
      2
    ) + '\n',
    'main.vt': `// ${name} — Powered by Velt (.vt)
// Run with real AI:   velt run main.vt
// Run offline/free:   velt run main.vt --mock

type LaunchPlan = {
  title: str,
  why: str,
  score: num,
  steps: [str]
}

agent architect = {
  model: "gemini:gemini-2.5-flash",
  fallback: ["openai:gpt-4o-mini", "groq:llama-3.3-70b-versatile", "mock"],
  system: "You are a sharp product strategist. Keep responses concise."
}

let plan = ask architect "Design a viral dev tool launch plan" -> LaunchPlan

print("🚀 {plan.title} (Score: {plan.score}/10)")
print(plan.why)
for i, step in plan.steps {
  print("  {i + 1}. {step}")
}

test "sanity check" {
  assert len(plan.steps) > 0
  assert plan.score >= 1
}
`,
    '.env.example': `# Add any providers you use (Velt auto-loads .env and falls back automatically!)
GEMINI_API_KEY=
OPENAI_API_KEY=
ANTHROPIC_API_KEY=
GROQ_API_KEY=
OPENROUTER_API_KEY=
DEEPSEEK_API_KEY=
XAI_API_KEY=
PORT=3000
`,
    '.gitignore': `.env\nnode_modules/\ndist/\n*.mjs\n`,
  };

  for (const [filename, content] of Object.entries(files)) {
    const dest = path.join(abs, filename);
    if (!fs.existsSync(dest)) {
      fs.writeFileSync(dest, content, 'utf8');
      console.log(`  created ${path.relative(process.cwd(), dest) || filename}`);
    } else {
      console.log(`  skipped ${filename} (already exists)`);
    }
  }
  console.log(`\nDone! Try:\n  cd ${targetDir}\n  velt run main.vt --mock\n`);
}

function extractScriptArgs(argv) {
  const dashDash = argv.indexOf('--');
  if (dashDash >= 0) return argv.slice(dashDash + 1);
  const veltFlags = new Set(['--mock', '--watch', '--emit-js', '--json', '--strict', '--standalone', '--minify', '--write', '--check']);
  // Skip command (index 0) and script path (index 1)
  const start = argv[0] === 'run' || argv[0] === 'test' ? 2 : 1;
  return argv.slice(start).filter((a) => !veltFlags.has(a));
}

async function runFileOnce(abs, flags, isTestMode = false, onSpawn = null) {
  if (flags.mock) process.env.VELT_MOCK = '1';
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'velt-run-'));
  try {
    const { entryOut } = compileProject(abs, tmpDir, { isTestMode });
    if (flags['emit-js']) {
      console.log(fs.readFileSync(entryOut, 'utf8'));
    }
    const userArgs = extractScriptArgs(process.argv.slice(2));
    const child = spawn(process.execPath, [entryOut, ...userArgs], {
      stdio: 'inherit',
      env: process.env,
    });
    if (onSpawn) onSpawn(child);
    const code = await new Promise((resolve) => child.on('exit', resolve));
    return code ?? 0;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function cmdRun(filePath, flags) {
  if (!filePath) {
    console.error('error: missing file. Usage: velt run <file.vt>');
    process.exit(1);
  }
  const { abs, source } = readSource(filePath);
  if (!flags.watch) {
    try {
      process.exitCode = await runFileOnce(abs, flags, false);
    } catch (err) {
      printVeltFailure(err, source, Boolean(flags.json));
    }
    return;
  }

  console.log(`Watching ${filePath} (Ctrl+C to stop)...`);
  let activeChild = null;
  const trigger = async () => {
    if (activeChild) {
      try { activeChild.kill(); } catch { /* ignore */ }
      activeChild = null;
    }
    try {
      await runFileOnce(abs, flags, false, (c) => { activeChild = c; });
    } catch (err) {
      printVeltFailure(err, fs.readFileSync(abs, 'utf8'));
    }
  };
  await trigger();
  let debounce = null;
  fs.watch(abs, () => {
    clearTimeout(debounce);
    debounce = setTimeout(trigger, 120);
  });
}

function cmdBuild(filePath, flags) {
  if (!filePath) {
    console.error('error: missing file. Usage: velt build <file.vt> [-o out.mjs] [--standalone] [--minify]');
    process.exit(1);
  }
  const { abs, source } = readSource(filePath);
  const outPath = path.resolve(
    flags.out || path.join(path.dirname(abs), path.basename(abs, path.extname(abs)) + '.mjs')
  );
  try {
    const { entryOut } = compileProject(abs, path.dirname(outPath), {
      standalone: Boolean(flags.standalone),
      minify: Boolean(flags.minify),
      exactOutPath: outPath,
    });
    const sizeKb = (fs.statSync(entryOut).size / 1024).toFixed(1);
    const tags = [flags.standalone ? 'standalone' : null, flags.minify ? 'minified' : null].filter(Boolean).join(', ');
    console.log(
      `✓ Built ${path.relative(process.cwd(), entryOut)} (${sizeKb} KB${tags ? `, ${tags}` : ''})`
    );
  } catch (err) {
    printVeltFailure(err, source, Boolean(flags.json));
  }
}

function cmdCheck(filePath, flags) {
  if (!filePath) {
    console.error('error: missing file. Usage: velt check <file.vt> [--json] [--strict]');
    process.exit(1);
  }
  const { abs, source } = readSource(filePath);
  try {
    const res = compile(source, { file: abs });
    const failed = !res.ok || (Boolean(flags.strict) && res.warnings.length > 0);
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ok: !failed,
            file: abs,
            diagnostics: res.diagnostics.map((d) => d.toJSON()),
          },
          null,
          2
        )
      );
      if (failed) process.exitCode = 1;
      return;
    }
    for (const d of res.diagnostics) {
      console.error(formatDiagnostic(d, source));
    }
    if (!failed) {
      console.log(
        `✓ ${filePath}: OK${res.warnings.length ? ` (${res.warnings.length} warning(s))` : ''}`
      );
    } else {
      console.error(`✗ ${filePath}: ${res.errors.length} error(s), ${res.warnings.length} warning(s)${flags.strict ? ' (--strict)' : ''}`);
      process.exitCode = 1;
    }
  } catch (err) {
    printVeltFailure(err, source, Boolean(flags.json));
  }
}

function cmdFmt(filePath, flags) {
  if (!filePath) {
    console.error('error: missing file. Usage: velt fmt <file.vt> [--write] [--check]');
    process.exit(1);
  }
  const { abs, source } = readSource(filePath);
  try {
    const formatted = formatSource(source, abs);
    if (flags.check) {
      const normalized = source.replace(/\r\n/g, '\n');
      if (normalized !== formatted) {
        console.error(`✗ ${filePath}: needs formatting (run \`velt fmt ${filePath} --write\`)`);
        process.exitCode = 1;
      } else {
        console.log(`✓ ${filePath}: formatted`);
      }
      return;
    }
    if (flags.write) {
      fs.writeFileSync(abs, formatted, 'utf8');
      console.log(`✓ Formatted ${filePath}`);
    } else {
      process.stdout.write(formatted);
    }
  } catch (err) {
    printVeltFailure(err, source, Boolean(flags.json));
  }
}

async function cmdTest(target = '.', flags = {}) {
  const abs = path.resolve(target);
  const files = [];
  if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
    for (const entry of fs.readdirSync(abs)) {
      if (entry.endsWith('.vt')) files.push(path.join(abs, entry));
    }
  } else if (fs.existsSync(abs)) {
    files.push(abs);
  } else {
    console.error(`error: path not found: ${target}`);
    process.exit(1);
  }

  let ranAny = false;
  let anyFailed = false;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    if (!/\btest\s+"/.test(src)) continue;
    ranAny = true;
    console.log(`\nRunning ${path.relative(process.cwd(), f) || f}`);
    try {
      const code = await runFileOnce(f, { ...flags, mock: true }, true);
      if (code !== 0) anyFailed = true;
    } catch (err) {
      anyFailed = true;
      printVeltFailure(err, src);
    }
  }
  if (!ranAny) {
    console.log('No `test "..." { ... }` blocks found.');
  } else if (anyFailed) {
    process.exitCode = 1;
  }
}

async function cmdRepl() {
  console.log(`⚡ Velt v${VERSION} REPL — type Velt code, or \`.exit\` to quit`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'velt> ' });
  const runtime = await import(RUNTIME_URL);
  runtime.loadEnv();
  const history = [];

  rl.prompt();
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) { rl.prompt(); return; }
    if (trimmed === '.exit' || trimmed === '.quit') { rl.close(); return; }
    if (trimmed === '.clear') { history.length = 0; console.log('cleared'); rl.prompt(); return; }

    try {
      const snippet = [...history, trimmed].join('\n');
      const res = compile(snippet, { file: '<repl>', runtimeImport: RUNTIME_URL, isEntry: false });
      if (!res.ok) {
        for (const d of res.diagnostics) console.error(formatDiagnostic(d, snippet));
      } else {
        const tmpFile = path.join(os.tmpdir(), `velt-repl-${Date.now()}.mjs`);
        // Wrap last line print if pure expression
        const ast = parse(trimmed, '<repl>');
        const last = ast.body[ast.body.length - 1];
        const printSnippet =
          last && last.kind === 'ExprStmt' && !trimmed.startsWith('print(')
            ? [...history, `print(${trimmed})`].join('\n')
            : snippet;
        const finalRes = compile(printSnippet, { file: '<repl>', runtimeImport: RUNTIME_URL, isEntry: false });
        fs.writeFileSync(tmpFile, finalRes.code, 'utf8');
        try {
          await import(pathToFileURL(tmpFile).href);
          if (!last || last.kind !== 'ExprStmt') history.push(trimmed);
        } finally {
          fs.rmSync(tmpFile, { force: true });
        }
      }
    } catch (err) {
      printVeltFailure(err, trimmed);
    }
    rl.prompt();
  });
}

function cmdDoctor() {
  loadEnv([process.cwd(), ROOT_DIR]);
  console.log(`\n⚡ Velt v${VERSION} Doctor\n`);
  console.log(`  Node.js      : ${process.version} ${Number(process.versions.node.split('.')[0]) >= 20 ? '(OK)' : '(needs >= 20)'}`);
  console.log(`  Velt Home    : ${ROOT_DIR}`);
  console.log(`  OS / Arch    : ${process.platform} / ${os.arch()}`);
  console.log('\n  AI Provider API Keys (values never printed):');
  const checked = new Set();
  for (const [provider, info] of Object.entries(PROVIDER_DEFAULTS)) {
    if (provider === 'google' || provider === 'claude' || provider === 'grok' || provider === 'mock') continue;
    if (provider === 'ollama') {
      console.log(`    ${provider.padEnd(12)}: local (${process.env.OLLAMA_HOST || 'http://localhost:11434'})`);
      continue;
    }
    const keys = info.env || [];
    const found = keys.find((k) => Boolean(process.env[k]));
    const label = keys.join(' / ');
    if (checked.has(label)) continue;
    checked.add(label);
    console.log(`    ${provider.padEnd(12)}: ${found ? `SET (${found})` : `missing (${label})`}`);
  }
  console.log('\n  Tip: Use `--mock` on any command to run offline with zero API keys.\n');
}

function cmdSpec() {
  const specPath = path.join(ROOT_DIR, 'llms.txt');
  if (fs.existsSync(specPath)) {
    process.stdout.write(fs.readFileSync(specPath, 'utf8'));
  } else {
    console.error('error: llms.txt not found.');
    process.exit(1);
  }
}

function cmdAst(filePath) {
  if (!filePath) {
    console.error('error: missing file. Usage: velt ast <file.vt>');
    process.exit(1);
  }
  const { abs, source } = readSource(filePath);
  try {
    console.log(JSON.stringify(parse(source, abs), null, 2));
  } catch (err) {
    printVeltFailure(err, source);
  }
}

// --- Entrypoint ---

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];

  if (flags.version || cmd === 'version') {
    console.log(`velt ${VERSION}`);
    return;
  }
  if (flags.help || !cmd || cmd === 'help') {
    cmdHelp();
    return;
  }

  switch (cmd) {
    case 'init': cmdInit(positionals[1]); break;
    case 'run': await cmdRun(positionals[1], flags); break;
    case 'build': cmdBuild(positionals[1], flags); break;
    case 'check': cmdCheck(positionals[1], flags); break;
    case 'fmt': cmdFmt(positionals[1], flags); break;
    case 'test': await cmdTest(positionals[1], flags); break;
    case 'repl': await cmdRepl(); break;
    case 'doctor': cmdDoctor(); break;
    case 'spec': cmdSpec(); break;
    case 'ast': cmdAst(positionals[1]); break;
    default:
      // Convenience: allow `velt main.vt` as shorthand for `velt run main.vt`!
      if (cmd.endsWith('.vt') && fs.existsSync(cmd)) {
        await cmdRun(cmd, flags);
      } else {
        console.error(`error: unknown command \`${cmd}\`. Run \`velt help\` for usage.`);
        process.exit(1);
      }
  }
}

main();
