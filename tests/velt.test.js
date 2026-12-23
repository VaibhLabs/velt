import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  tokenize,
  compile,
  formatSource,
  formatDiagnostic,
} from '../src/index.js';
import {
  extractJson,
  validate,
  toJsonSchema,
  createAgent,
  ask,
  chat,
  clearAgentCache,
  defineTool,
  parallel,
  parallelSettled,
  mapAsync,
  filterAsync,
  eachAsync,
  race,
  retry,
  route,
  startServer,
  resetServerState,
  std,
} from '../src/runtime.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'velt.js');

function runCli(args, env = {}, cwd = ROOT) {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1', ...env },
  });
}

function makeTempDir(prefix = 'velt-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// --- Lexer Tests ---

test('lexer: nested block comments, ranges vs floats, and interpolation with nested braces', () => {
  const src = `
    /* outer /* nested */ comment */
    let r = 0..=5
    let f = 3.14
    let n = 1_000
    let s = "hi {obj.a} and {JSON.stringify({ x: 1 })}"
    let raw = 'literal {not_interp}'
  `;
  const tokens = tokenize(src, 'lex.vt');
  assert.ok(tokens.some((t) => t.type === 'OP' && t.value === '..='));
  assert.ok(tokens.some((t) => t.type === 'NUMBER' && t.value === 3.14));
  assert.ok(tokens.some((t) => t.type === 'NUMBER' && t.value === 1000));
  const interp = tokens.find((t) => t.type === 'INTERP_STRING');
  assert.ok(interp);
  assert.equal(interp.value.filter((p) => p.kind === 'expr').length, 2);
  const rawStr = tokens.find((t) => t.type === 'STRING');
  assert.equal(rawStr.value, 'literal {not_interp}');
});

test('lexer: rejects unterminated string with Rust-style snippet', () => {
  assert.throws(
    () => tokenize('let x = "oops\n', 'bad.vt'),
    (err) => err.code === 'E101' && formatDiagnostic(err).includes('bad.vt:1:')
  );
});

// --- Parser, Analyzer & Codegen Tests ---

test('parser & codegen: ask concat, inline schema, chained fallback, match objects, block stmt, and pipe into fn', () => {
  const src = `
    agent a = "mock"
    let topic = "rust"
    let out = ask a "Compare " + topic -> { ok: bool, score: num } fallback { ok: false, score: 0 }
    let chain = parseJson("bad1") fallback parseJson("bad2") fallback { ok: true }
    {
      let scoped = 123
      print(scoped)
    }
    let label = match out.score {
      9..=10 => { tier: "S" },
      _ => { tier: "B" }
    }
    let piped = 5 |> fn(x) => x * 2
    let clean = "  Hi  "
      |> trim
      |> upper
  `;
  const res = compile(src, { file: 'parse.vt' });
  assert.equal(res.ok, true, JSON.stringify(res.diagnostics));
  assert.ok(res.code.includes('await __velt.ask('));
  assert.ok(res.code.includes('bad2'));
  assert.ok(res.code.includes('upper(trim("  Hi  "))'));
  // Ensure arrow fn pipe is properly parenthesized
  assert.match(res.code, /\(\(x\) => \{\s*return \(x \* 2\);\s*\}\)\(5\)/);
});

test('analyzer: rejects const reassignment, undefined ident with hint, bad control flow, and JS-reserved names', () => {
  const src = `
    const score = 10
    score = 20
    let y = scroe + 1
    const with = "bad"
    return y
    break
  `;
  const res = compile(src, { file: 'err.vt' });
  assert.equal(res.ok, false);
  const codes = new Set(res.errors.map((e) => e.code));
  assert.ok(codes.has('E307'), 'Expected E307 for const reassignment');
  assert.ok(codes.has('E306'), 'Expected E306 for undefined ident');
  assert.ok(codes.has('E308'), 'Expected E308 for JS reserved word');
  assert.ok(codes.has('E304'), 'Expected E304 for return outside fn');
  assert.ok(codes.has('E305'), 'Expected E305 for break outside loop');
  assert.match(res.errors.find((e) => e.code === 'E306').hint, /score/);
});

test('analyzer: warns on unknown AI provider and catches unknown schema type', () => {
  const src = `
    agent a = "gemni:fast"
    let x = ask a "hi" -> NonExistentType
  `;
  const res = compile(src, { file: 'warn.vt' });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => e.code === 'E302'));
  assert.ok(res.warnings.some((w) => w.code === 'W302'));
});

test('codegen: preserves declaration order to avoid TDZ errors and auto-awaits nested & var-fn closures', () => {
  const src = `
    let chosenModel = "mock"
    agent a = chosenModel
    let fnVar = fn(x) {
      return ask a x
    }
    fn outer() {
      fn inner() {
        return ask a "nested"
      }
      return inner()
    }
    let xs = ["one", "two"]
    let mapped = map(xs, fn(item) { return ask a item })
    let r1 = fnVar("hi")
    let r2 = outer()
  `;
  const res = compile(src, { file: 'closures.vt' });
  assert.equal(res.ok, true, JSON.stringify(res.diagnostics));
  // Declaration order preserved
  assert.ok(res.code.indexOf('let chosenModel') < res.code.indexOf('const a ='));
  // Async closure inference
  assert.match(res.code, /async function inner\(\)/);
  assert.match(res.code, /return \(await inner\(\)\);/);
  assert.match(res.code, /async function outer\(\)/);
  assert.match(res.code, /let r1 = \(await fnVar\("hi"\)\);/);
  assert.match(res.code, /let r2 = \(await outer\(\)\);/);
  // Auto-upgrade map() with async callback
  assert.match(res.code, /await __velt\.std\.mapAsync\(/);
});

// --- Formatter Tests ---

test('formatter: normalizes indentation idempotently while keeping comments and triple quotes', () => {
  const messy = `// header\nfn add(a,b){\nlet x=a+b\nreturn x\n}\nlet p = """\nline 1\n  indented\n"""\n`;
  const once = formatSource(messy, 'fmt.vt');
  const twice = formatSource(once, 'fmt.vt');
  assert.equal(once, twice);
  assert.ok(once.includes('  let x=a+b'));
  assert.ok(once.includes('  indented'));
});

// --- Runtime Tests ---

test('runtime: extractJson handles prose and fenced JSON; validate & toJsonSchema work', () => {
  const noisy = 'Sure! Here is the JSON:\n```json\n{"title":"Velt","score":10,"tags":["ai"]}\n```\nHope that helps!';
  const parsed = extractJson(noisy);
  const schema = {
    t: 'object',
    fields: {
      title: { optional: false, schema: { t: 'str' } },
      score: { optional: false, schema: { t: 'num' } },
      tags: { optional: false, schema: { t: 'array', item: { t: 'str' } } },
    },
  };
  assert.deepEqual(validate(parsed, schema), parsed);
  assert.deepEqual(toJsonSchema(schema).required, ['title', 'score', 'tags']);
  assert.throws(() => validate({ title: 123, score: 1, tags: [] }, schema));
});

test('runtime: fallback chain, tools, multi-turn chat, and TTL cache work properly', async () => {
  std.resetAgentStats();
  clearAgentCache();
  const savedMock = process.env.VELT_MOCK;
  const savedGemini = process.env.GEMINI_API_KEY;
  const savedGoogle = process.env.GOOGLE_API_KEY;
  delete process.env.VELT_MOCK;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;

  try {
    const getWeather = defineTool(
      'getWeather',
      'Weather lookup',
      [
        { name: 'city', optional: false, schema: { t: 'str' } },
        { name: 'unit', optional: true, schema: { t: 'str' } },
      ],
      async (city, unit = 'c') => ({ city, temp: 22, unit })
    );
    const ag = createAgent('tester', {
      model: 'gemini:gemini-2.5-flash',
      fallback: ['mock'],
      tools: [getWeather],
      cache: 60000,
    });
    const out1 = await ask(ag, 'Get weather for Tokyo');
    assert.match(out1, /getWeather/);
    assert.match(out1, /"unit":"c"/);

    const out2 = await ask(ag, 'Get weather for Tokyo'); // cache hit!
    assert.equal(out2, out1);

    const convo = await chat(ag, [
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello!' },
      { role: 'user', content: 'Follow up question' },
    ]);
    assert.match(convo, /Follow up question/);

    const st = std.agentStats();
    assert.equal(st.cacheHits, 1);
    assert.equal(st.toolCalls, 1);
    assert.ok(st.fallbacks >= 2);
  } finally {
    if (savedMock !== undefined) process.env.VELT_MOCK = savedMock;
    if (savedGemini !== undefined) process.env.GEMINI_API_KEY = savedGemini;
    if (savedGoogle !== undefined) process.env.GOOGLE_API_KEY = savedGoogle;
  }
});

test('runtime: JSON repair retry fixes broken LLM schema response against custom OpenAI-compatible server', async () => {
  std.resetAgentStats();
  clearAgentCache();
  let reqCount = 0;
  const mockApi = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    reqCount++;
    const content = reqCount === 1
      ? 'not valid json at all!'
      : JSON.stringify({ title: 'Repaired', score: 9 });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      })
    );
  });
  await new Promise((r) => mockApi.listen(0, r));
  const savedMock = process.env.VELT_MOCK;
  delete process.env.VELT_MOCK;
  try {
    const port = mockApi.address().port;
    const ag = createAgent('repair_test', {
      model: { provider: 'custom', model: 'local-test', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test-key' },
      retries: 0,
      repair: true,
    });
    const schema = {
      t: 'object',
      fields: {
        title: { optional: false, schema: { t: 'str' } },
        score: { optional: false, schema: { t: 'num' } },
      },
    };
    const result = await ask(ag, 'Return JSON', schema);
    assert.deepEqual(result, { title: 'Repaired', score: 9 });
    assert.equal(reqCount, 2);
    const st = std.agentStats();
    assert.equal(st.repairs, 1);
    assert.equal(st.totalTokens, 30);
  } finally {
    mockApi.close();
    if (savedMock !== undefined) process.env.VELT_MOCK = savedMock;
  }
});

test('runtime: concurrency helpers (parallel, parallelSettled, mapAsync, filterAsync, eachAsync, race, retry)', async () => {
  const start = Date.now();
  const [a, b] = await parallel([
    async () => { await std.sleep(60); return 1; },
    async () => { await std.sleep(60); return 2; },
  ]);
  assert.deepEqual([a, b], [1, 2]);
  assert.ok(Date.now() - start < 140);

  const settled = await parallelSettled([
    async () => 'ok',
    async () => { throw new Error('boom'); },
  ]);
  assert.equal(settled[0].ok, true);
  assert.equal(settled[0].value, 'ok');
  assert.equal(settled[1].ok, false);
  assert.match(settled[1].error, /boom/);

  const mapped = await mapAsync([1, 2, 3, 4], async (n) => { await std.sleep(10); return n * 10; }, 2);
  assert.deepEqual(mapped, [10, 20, 30, 40]);

  const filtered = await filterAsync([1, 2, 3, 4], async (n) => n % 2 === 0);
  assert.deepEqual(filtered, [2, 4]);

  const seen = [];
  await eachAsync([1, 2], async (n) => seen.push(n));
  assert.deepEqual(seen, [1, 2]);

  let tries = 0;
  const recovered = await retry(async () => {
    tries++;
    if (tries < 3) throw new Error('transient');
    return 'ok';
  }, 3, 5);
  assert.equal(recovered, 'ok');
  assert.equal(tries, 3);

  const fast = await race([
    async () => { await std.sleep(80); return 'slow'; },
    async () => { await std.sleep(5); return 'fast'; },
  ]);
  assert.equal(fast, 'fast');

  await assert.rejects(() => parallel([async () => { await std.sleep(150); return 1; }], 25), /timed out/);
});

test('runtime: hardened HTTP server handles params, query, POST JSON, 400 bad JSON, 413 payload limit, custom response, headers, and 404', async () => {
  resetServerState();
  const prevMax = process.env.VELT_MAX_BODY_BYTES;
  process.env.VELT_MAX_BODY_BYTES = '64';
  route('GET', '/api/items/:id', (req) => ({ id: req.params.id, q: req.query.q }));
  route('POST', '/api/echo', (req) => std.response({ echoed: req.body.msg }, 201));

  const srv = await startServer(0);
  try {
    const port = srv.address().port;
    const hRes = await fetch(`http://127.0.0.1:${port}/_velt/health`);
    assert.equal(hRes.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(hRes.headers.get('x-request-id'));
    assert.equal((await hRes.json()).ok, true);

    const g = await fetch(`http://127.0.0.1:${port}/api/items/42?q=hi`).then((r) => r.json());
    assert.deepEqual(g, { id: '42', q: 'hi' });

    const pRes = await fetch(`http://127.0.0.1:${port}/api/echo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg: 'velt' }),
    });
    assert.equal(pRes.status, 201);
    assert.deepEqual(await pRes.json(), { echoed: 'velt' });

    const badJson = await fetch(`http://127.0.0.1:${port}/api/echo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);

    const bigBody = await fetch(`http://127.0.0.1:${port}/api/echo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg: 'x'.repeat(200) }),
    });
    assert.equal(bigBody.status, 413);

    const miss = await fetch(`http://127.0.0.1:${port}/nope`);
    assert.equal(miss.status, 404);
  } finally {
    resetServerState();
    if (prevMax === undefined) delete process.env.VELT_MAX_BODY_BYTES;
    else process.env.VELT_MAX_BODY_BYTES = prevMax;
  }
});

// --- End-to-End Self-Contained CLI Tests ---

test('cli: init, run, argv forwarding, multi-file imports, circular import E402, fmt --check, check --strict/--json, test, build --standalone --minify', () => {
  assert.equal(runCli(['--version']).trim(), 'velt 0.1.0');
  assert.ok(runCli(['spec']).includes('Velt (`.vt`) Language Specification'));
  assert.ok(runCli(['doctor']).includes('Node.js'));

  const tmp = makeTempDir();
  try {
    // 1. velt init + run --mock + native test
    const proj = path.join(tmp, 'app');
    runCli(['init', proj]);
    const initOut = runCli(['run', path.join(proj, 'main.vt'), '--mock'], {}, proj);
    assert.match(initOut, /Score:/);

    const testOut = runCli(['test', proj], {}, proj);
    assert.match(testOut, /1 passed, 0 failed/);

    // 2. Clean argv forwarding (should NOT leak --mock into script argv!)
    const argFile = path.join(tmp, 'args.vt');
    fs.writeFileSync(argFile, 'agent a = "mock"\nprint(json(argv()))\n', 'utf8');
    const argOut = runCli(['run', argFile, '--mock', 'hello', 'world']).trim();
    assert.deepEqual(JSON.parse(argOut), ['hello', 'world']);

    // 3. Multi-file .vt module import + standalone minified build
    const helperFile = path.join(tmp, 'math.vt');
    const entryFile = path.join(tmp, 'entry.vt');
    fs.writeFileSync(helperFile, 'export fn triple(n: num) -> num {\n  return n * 3\n}\n', 'utf8');
    fs.writeFileSync(entryFile, 'use { triple } from "./math.vt"\nprint(triple(7))\n', 'utf8');
    assert.equal(runCli(['run', entryFile]).trim(), '21');

    const singleFile = path.join(tmp, 'single.vt');
    fs.writeFileSync(
      singleFile,
      'agent a = "mock"\nlet out = ask a "hello" -> { title: str, score: num }\nprint(out.title)\n',
      'utf8'
    );
    const built = path.join(tmp, 'dist.mjs');
    runCli(['build', singleFile, '-o', built, '--standalone', '--minify']);
    const standaloneOut = execFileSync(process.execPath, [built], {
      encoding: 'utf8',
      env: { ...process.env, VELT_MOCK: '1' },
    });
    assert.ok(standaloneOut.trim().length > 0);

    // 4. Circular import detection (E402)
    const cycA = path.join(tmp, 'a.vt');
    const cycB = path.join(tmp, 'b.vt');
    fs.writeFileSync(cycA, 'use "./b.vt" as b\nexport const x = 1\n', 'utf8');
    fs.writeFileSync(cycB, 'use "./a.vt" as a\nexport const y = 2\n', 'utf8');
    assert.throws(
      () => runCli(['build', cycA, '-o', path.join(tmp, 'cyc.mjs')]),
      (err) => String(err.stderr).includes('E402')
    );

    // 5. fmt --check & check --strict --json
    const messyFile = path.join(tmp, 'messy.vt');
    fs.writeFileSync(messyFile, 'fn hi(){\nprint("yo")\n}\n', 'utf8');
    assert.throws(() => runCli(['fmt', messyFile, '--check']));
    runCli(['fmt', messyFile, '--write']);
    runCli(['fmt', messyFile, '--check']);

    const warnFile = path.join(tmp, 'warn.vt');
    fs.writeFileSync(warnFile, 'agent a = "gemni:fast"\nprint(a.name)\n', 'utf8');
    assert.throws(() => runCli(['check', warnFile, '--strict', '--json']));
    const nonStrict = JSON.parse(runCli(['check', warnFile, '--json']));
    assert.equal(nonStrict.ok, true);
    assert.equal(nonStrict.diagnostics.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
