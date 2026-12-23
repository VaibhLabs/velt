# Velt Language Specification (`VELT_SPEC.md`)

**Version:** `0.1.0`  
**Extension:** `.vt`  
**Target:** Clean ESM JavaScript (Node.js `>= 20`)

Velt is designed to be learned in **3 minutes** by both humans and AI coding agents. For the compact prompt-ready version, run `velt spec` or feed [`llms.txt`](./llms.txt) directly to any LLM.

## 1. Core Design Guarantees
1. **Zero Cold Start:** Full interoperability with Node.js built-ins, `npm` packages, JS/ESM modules, and local `.vt` modules via `use`.
2. **Automatic Async Inference:** You never write `async` or `await`. The compiler computes the async call graph with a fixed-point pass and emits `await` automatically (and keeps `parallel [...]` / `race [...]` truly concurrent).
3. **Structured AI By Construction:** `type`, `tool`, `agent`, and `ask ... -> Schema` validate responses at runtime, repair fenced/noisy JSON, automatically retry, and fall back across provider chains.
4. **Zero-Boilerplate Reliability:** Postfix `fallback`, `retry N delay M { ... }`, and `match` replace nested `try/catch` pyramids.
5. **AI-Friendly Tooling:** `velt check --json` outputs machine-readable diagnostics with exact spans and fix hints so AI agents self-correct in one pass.

## 2. Lexical Structure
- **Comments:** `// single line` and `/* block (nestable) */`.
- **Strings:**
  - Double-quoted `"hello {name}"` — supports escapes (`\n`, `\t`, `\r`, `\\`, `\"`, `\{`, `\uXXXX`, `\u{...}`) and `{expr}` interpolation.
  - Triple-quoted `"""..."""` — multiline with `{expr}` interpolation (ideal for prompts).
  - Single-quoted `'raw'` — no interpolation.
- **Numbers:** Integers (`42`), floats (`3.14`), separators (`1_000`), hex (`0xff`), binary (`0b1010`), scientific (`1e6`).
- **Ranges:** `0..5` (exclusive: `0,1,2,3,4`), `0..=5` (inclusive: `0,1,2,3,4,5`).
- **Operators:** `|>`, `->`, `=>`, `??`, `?.`, `==`, `!=`, `<`, `<=`, `>`, `>=`, `+`, `-`, `*`, `/`, `%`, `=`, `+=`, `-=`, `*=`, `/=`, `and`/`&&`, `or`/`||`, `not`/`!`, `in`, `...`.
- **Keywords:** `let`, `const`, `fn`, `agent`, `tool`, `type`, `use`, `export`, `serve`, `test`, `if`, `elif`, `else`, `for`, `in`, `while`, `match`, `return`, `break`, `continue`, `try`, `catch`, `throw`, `ask`, `parallel`, `race`, `retry`, `fallback`, `true`, `false`, `null`, `and`, `or`, `not`.

## 3. Grammar Summary
- `use` imports:
  - `use { a, b as c } from "module"`
  - `use defaultName from "module"`
  - `use "module" as ns`
  - `use "./local.vt"` (recursive compile!)
  - `use pkg from "npm:pkg"` (strips `npm:` prefix)
- Declarations: `let`/`const` (with destructuring & optional `: Schema`), `type Name = Schema`, `fn name(params) -> RetType { body }`, `tool name(params) { "doc" body }`, `agent name = "provider:model" | { ... }`, `export <decl>`.
- Endpoints: `serve GET|POST|PUT|PATCH|DELETE|ALL "/path/:param" => expr | fn(req) { ... }`.
- Tests: `test "description" { assert ... }`.
- Expressions:
  - `ask <agent> <prompt> [-> <Schema>] [with <opts>]`
  - `parallel [timeout <ms>] [e1, e2, ...]`
  - `race [timeout <ms>] [e1, e2, ...]`
  - `retry <n> [delay <ms>] { block }`
  - `<expr> fallback <defaultExpr>`
  - `<expr> |> <fnOrCall>`
  - `match <expr> { pat => val, start..end => val, _ => val }`

## 4. Provider Configuration & Keys
Velt automatically loads `.env` from the working directory (never overriding existing env vars and never printing key values).

| Provider | Env Var(s) | Default Model |
| :--- | :--- | :--- |
| `gemini` / `google` | `GEMINI_API_KEY`, `GOOGLE_API_KEY` | `gemini-2.5-flash` |
| `openai` | `OPENAI_API_KEY` | `gpt-4o-mini` |
| `anthropic` / `claude` | `ANTHROPIC_API_KEY` | `claude-3-5-sonnet-latest` |
| `groq` | `GROQ_API_KEY` | `llama-3.3-70b-versatile` |
| `openrouter` | `OPENROUTER_API_KEY` | `openai/gpt-4o-mini` |
| `deepseek` | `DEEPSEEK_API_KEY` | `deepseek-chat` |
| `xai` / `grok` | `XAI_API_KEY` | `grok-2-latest` |
| `ollama` | `OLLAMA_HOST` (optional) | `llama3.2` |
| `custom` | `apiKeyEnv` + `baseUrl` | any OpenAI-compatible API |
| `mock` | none (offline!) | `velt-mock-v1` |

Pass `--mock` or set `VELT_MOCK=1` to run any program offline with schema-accurate synthetic outputs.

## 5. Error & Diagnostic Codes
- `E100–E106`: Lexer errors (unexpected character, unterminated string/comment/interpolation, invalid number/escape)
- `E200–E210`: Parser errors (unexpected token, invalid assignment/export/schema)
- `E301–E308`: Static analyzer errors (duplicate type, unknown type/field, `return`/`break`/`continue` outside scope, undefined identifier, mutating `const`, JS-reserved identifier)
- `E401–E402`: Module resolution errors (missing local `.vt` import, circular `.vt` import)
- `W301–W304`: Warnings (shadowing, unknown provider, duplicate route, function arity mismatch)

## 6. Teaching Any AI Worldwide
Simply include `llms.txt` in your prompt, system instructions, or `.cursorrules` / `AGENTS.md` — or run:
```bash
velt spec
```
Because Velt's grammar is small, regular, and strictly validated by `velt check --json`, modern LLMs achieve near-100% first-try accuracy.
