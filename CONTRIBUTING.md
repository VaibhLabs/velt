# Contributing to Velt

Thanks for helping build Velt!

## Local Setup
```bash
git clone https://github.com/VaibhLabs/velt.git
cd velt
npm test
npm link   # optional: installs `velt` globally
```

## Guidelines
- Keep **zero external runtime dependencies** — Velt runs on Node.js >= 20 built-ins only.
- Add tests in `tests/velt.test.js` for every bug fix or new language feature.
- Update `llms.txt` and `VELT_SPEC.md` whenever syntax or stdlib changes.
- Run `npm test` and confirm all tests pass before opening a pull request.
