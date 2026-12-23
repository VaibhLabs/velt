# Velt Architecture & Roadmap

## Compiler Pipeline

```text
  .vt source
      │
      ▼
  ┌──────────┐   Exact line/col/endCol spans, interpolated strings,
  │  Lexer   │   triple quotes, nestable block comments, ranges, ops
  └────┬─────┘
       ▼
  ┌──────────┐   Recursive-descent LL(1)-friendly parser,
  │  Parser  │   full expression precedence, postfix fallback, match
  └────┬─────┘
       ▼
  ┌──────────┐   Scope & const-mutability checks, schema/type validation,
  │ Analyzer │   fixed-point async inference, provider/route/arity warnings
  └────┬─────┘   ──► Rust-style diagnostics & `--json` for AI agents
       ▼
  ┌──────────┐   Emits clean ESM JS, auto `await`, concurrent parallel/race,
  │ Codegen  │   tree-shaken stdlib imports, recursive `.vt` modules,
  └────┬─────┘   optional single-file `--standalone` runtime inlining
       ▼
  ┌──────────┐   Zero-dependency Node >= 20 runtime: multi-provider AI,
  │ Runtime  │   fallback chains, schema validation, tool loop, HTTP server,
  └──────────┘   .env loader, test runner, batteries-included stdlib
```

## Module Map

| File | Responsibility |
| :--- | :--- |
| `src/errors.js` | `VeltError`, Rust-style snippet formatter, edit-distance "did you mean?" hints |
| `src/lexer.js` | Tokenizer with balanced `{...}` interpolation and accurate source positions |
| `src/parser.js` | Recursive-descent parser building the Velt AST |
| `src/analyzer.js` | Static semantic checks + fixed-point async function inference |
| `src/codegen.js` | ESM JavaScript generator with runtime binding & schema serialization |
| `src/formatter.js` | Canonical `velt fmt` formatter preserving comments & triple-quoted strings |
| `src/runtime.js` | Zero-dependency production runtime (AI providers, tools, HTTP, stdlib, tests) |
| `src/index.js` | Programmatic compiler API (`import { compile } from 'velt-lang'`) |
| `bin/velt.js` | Full CLI toolchain (`init`, `run`, `build`, `check`, `fmt`, `test`, `repl`, `doctor`, `spec`, `ast`) |

## Why This Design Avoids Classic Failure Modes

1. **No Cold Start:** Compiles straight to ESM JS so the entire Node.js and npm ecosystem works unmodified.
2. **Real Compiler, Not Regex:** Every error points to the exact line/column with a source frame and hint; formatter & analyzer share the exact same parser.
3. **Zero Dependencies:** No `node_modules` supply-chain risk, instant install, tiny footprint (~100 KB total).
4. **Offline-First Testing:** `--mock` generates schema-accurate synthetic data and even triggers matching `tool` functions so CI pipelines, tutorials, and contributors work without API keys.
5. **Closed-Loop AI Ergonomics:** Small, regular grammar + `llms.txt` + `velt check --json` means AI coding tools can write, inspect, and fix Velt code reliably.

## Roadmap

- **v0.2 — Developer Experience:** Full Language Server Protocol (LSP) for VS Code autocomplete & hover types, interactive web playground (browser-side transpiler + mock mode).
- **v0.3 — Agent Observability & Memory:** Built-in tracing (`trace`), cost budget caps (`budget: "$0.05"`), caching (`cache: "1h"`), streaming responses (`stream ask`), and structured memory primitives.
- **v0.4 — Ecosystem:** `velt add <pkg>` wrapper over npm + curated `@velt/*` templates (Telegram bots, REST APIs, MCP servers, multi-agent councils).
- **v1.0 — Native Speed Option:** Optional single-binary packaging / Go-or-Rust native runner backend alongside the JS/Node target for instant cold-start CLI binaries.
