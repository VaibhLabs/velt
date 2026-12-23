# ⚡ Velt (`.vt`)

[![CI](https://github.com/VaibhLabs/velt/actions/workflows/ci.yml/badge.svg)](https://github.com/VaibhLabs/velt/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-0.1.0-7c3aed)](https://github.com/VaibhLabs/velt/releases)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-10b981)](https://github.com/VaibhLabs/velt)
[![Node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

> **The zero-config, AI-native programming language for agents, APIs, and multi-model automation.**  
> Write 10 lines instead of 120. Validate outputs by construction. Fail over across multiple AI APIs automatically. Access 100% of Node.js & npm from Day 1.

---

## Why Velt Exists (And Why Most New Languages Fail)

99% of new programming languages die because of **four traps**:
1. **Zero libraries (Cold Start)** — Great syntax still loses to Python/npm ecosystems.
2. **No niche / "Slightly better" trap** — Devs only switch for a 10× jump in a real crisis.
3. **Heavy setup & bad tooling** — If Hello World takes 3 hours, devs walk away.
4. **AI blindness** — Over 70% of devs code with AI daily; if LLMs hallucinate your syntax, nobody adopts it.

**Velt solves all four by design:**

| Problem | How Velt Solves It |
| :--- | :--- |
| Cold Start / No Libraries | Compiles to clean ESM JavaScript — import any `node:*`, `npm:*`, `.js`, or `.vt` module on Day 1. |
| 10× Niche Gap | First-class `agent`, `tool`, `type`, `ask -> Schema`, multi-model `fallback` chains, `parallel`, `retry`, `serve`, and `test`. |
| Boilerplate & Async Hell | Zero config, zero semicolons, automatic `async`/`await` inference, built-in `.env`, formatter (`velt fmt`), and test runner (`velt test`). |
| AI Blindness | Ships [`llms.txt`](./llms.txt), [`VELT_SPEC.md`](./VELT_SPEC.md), `velt spec`, and `velt check --json` so any AI writes & self-fixes valid `.vt` code in one shot. |
| Dependency Bloat | **0 external dependencies.** Pure Node.js ≥ 20 built-ins. |

---

## See the Difference (12 Lines of Velt)

```vt
type Idea = { title: str, why: str, score: num, tags: [str] }

agent brain = {
  model: "gemini:gemini-2.5-flash",
  fallback: ["openai:gpt-4o-mini", "groq:llama-3.3-70b-versatile", "mock"],
  system: "Be sharp and concise."
}

let idea = ask brain "One breakthrough dev tool idea" -> Idea

let [pros, risks] = parallel [
  ask brain "Top 2 pros of {idea.title}",
  ask brain "Top 2 risks of {idea.title}"
]

serve GET "/api/idea" => { idea, pros, risks }
```

No SDK imports. No manual `await`. No `try/catch` pyramid. No JSON-repair regex. No Express boilerplate. No CORS setup. No dotenv package.

---

## Quick Start

```bash
# Clone & link globally
git clone https://github.com/VaibhLabs/velt.git
cd velt
npm link

# Scaffold a new project
velt init my-ai-app
cd my-ai-app

# Run offline with zero API keys (schema-aware mock mode!)
velt run main.vt --mock

# Run with real API keys (auto-loads .env and fails over automatically)
velt run main.vt

# Run built-in tests
velt test

# Static check with Rust-style diagnostics (or --json for AI agents)
velt check main.vt
velt check main.vt --json

# Build a single standalone .mjs file (runs anywhere with plain `node`!)
velt build main.vt -o dist/app.mjs --standalone
node dist/app.mjs
```

---

## All CLI Commands

| Command | Description |
| :--- | :--- |
| `velt init [dir]` | Scaffold `velt.json`, `main.vt`, `.env.example`, `.gitignore` |
| `velt run <file.vt>` | Check, compile, and run (`--mock`, `--watch`, `--emit-js`) |
| `velt build <file.vt>` | Emit clean ESM JS (`-o out.mjs`, `--standalone`, `--minify`) |
| `velt check <file.vt>` | Static analyzer with Rust-style snippets (`--json`, `--strict`) |
| `velt fmt <file.vt>` | Canonical formatter (`--write`, `--check`) |
| `velt test [target]` | Run native `test "..." { ... }` blocks |
| `velt repl` | Interactive Velt REPL |
| `velt doctor` | Check Node version, environment, and API keys (values masked) |
| `velt spec` | Output compact AI spec (`llms.txt`) to stdout |
| `velt ast <file.vt>` | Dump parsed AST as JSON |

---

## Using Your Own AI APIs (Any Number of Providers!)

Velt natively supports **Gemini**, **OpenAI**, **Anthropic (Claude)**, **Groq**, **OpenRouter**, **DeepSeek**, **xAI (Grok)**, **Ollama (local)**, **any custom OpenAI-compatible endpoint**, and offline **`mock`**.

```vt
agent custom_ai = {
  model: {
    provider: "custom",
    model: "my-model-name",
    baseUrl: "https://your-endpoint.example/v1",
    apiKeyEnv: "MY_API_KEY"
  },
  fallback: ["gemini:gemini-2.5-flash", "groq:llama-3.3-70b-versatile", "mock"]
}
```

If provider #1 rate-limits, times out, lacks a key, or returns broken JSON, Velt automatically retries and fails over to the next provider in the chain.

---

## VS Code Extension

A ready-to-use syntax highlighting & snippet extension is included in [`vscode-velt/`](./vscode-velt/).  
Copy `vscode-velt` to `~/.vscode/extensions/velt-lang` and reload VS Code to get full `.vt` highlighting, bracket auto-closing, comment toggling, and snippets (`agent`, `tool`, `type`, `ask`, `serve`, `test`, `parallel`, `retry`, `match`).

---

## Teaching Any AI to Write Velt

Share [`llms.txt`](./llms.txt) (or output of `velt spec`) with Gemini, Claude, ChatGPT, Cursor, or Antigravity. Combine it with `velt check --json` for a closed-loop self-healing coding agent.

---

## Publishing Worldwide

1. Fork or clone [`VaibhLabs/velt`](https://github.com/VaibhLabs/velt).
2. Run `npm login` and `npm publish` — anyone on Earth can then run `npm install -g velt-lang`.
3. Optionally publish `vscode-velt/` to the VS Code Marketplace (free with `vsce publish`).
4. See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for compiler internals and roadmap (LSP, package registry, native binary target).

---

## Contributing

Contributions welcome! See [`CONTRIBUTING.md`](./CONTRIBUTING.md) and feel free to open an issue or PR.

## License

MIT © [VaibhLabs](https://github.com/VaibhLabs)
