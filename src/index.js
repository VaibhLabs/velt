/**
 * Public programmatic API for the Velt compiler (`import { compile } from 'velt-lang'`).
 */

import { tokenize } from './lexer.js';
import { parse } from './parser.js';
import { analyze } from './analyzer.js';
import { generate } from './codegen.js';
import { formatSource } from './formatter.js';
import { VeltError, formatDiagnostic } from './errors.js';

export const VERSION = '0.1.0';

/**
 * Compile Velt source code to ESM JavaScript.
 * @param {string} source
 * @param {object} [opts]
 * @returns {{ ok: boolean, code: string|null, ast: object, diagnostics: Array<object>, errors: Array<object>, warnings: Array<object> }}
 */
export function compile(source, opts = {}) {
  const file = opts.file || '<input>';
  const ast = parse(source, file);
  const analysis = analyze(ast, source, file);
  if (!analysis.ok) {
    return {
      ok: false,
      code: null,
      ast,
      diagnostics: analysis.diagnostics,
      errors: analysis.errors,
      warnings: analysis.warnings,
    };
  }
  const code = generate(ast, analysis, opts);
  return {
    ok: true,
    code,
    ast,
    diagnostics: analysis.diagnostics,
    errors: [],
    warnings: analysis.warnings,
  };
}

export { tokenize, parse, analyze, generate, formatSource, VeltError, formatDiagnostic };
