/**
 * Velt Diagnostics — Rust-inspired human-readable errors and
 * machine-readable JSON diagnostics for AI coding agents.
 */

export class VeltError extends Error {
  /**
   * @param {string} message
   * @param {object} opts
   * @param {string} [opts.code]
   * @param {string} [opts.file]
   * @param {number} [opts.line]
   * @param {number} [opts.col]
   * @param {number} [opts.endCol]
   * @param {string} [opts.source]
   * @param {string} [opts.hint]
   * @param {'error'|'warning'} [opts.severity]
   * @param {'lexer'|'parser'|'analyzer'|'codegen'|'runtime'} [opts.phase]
   */
  constructor(message, opts = {}) {
    super(message);
    this.name = 'VeltError';
    this.code = opts.code || 'E000';
    this.file = opts.file || '<input>';
    this.line = opts.line || 1;
    this.col = opts.col || 1;
    this.endCol = opts.endCol || this.col + 1;
    this.source = opts.source ?? null;
    this.hint = opts.hint || null;
    this.severity = opts.severity || 'error';
    this.phase = opts.phase || 'compiler';
  }

  toJSON() {
    return {
      severity: this.severity,
      code: this.code,
      phase: this.phase,
      message: this.message,
      file: this.file,
      line: this.line,
      col: this.col,
      endCol: this.endCol,
      hint: this.hint,
    };
  }
}

const useColor = () =>
  process.stdout.isTTY !== false &&
  process.stderr.isTTY !== false &&
  !process.env.NO_COLOR &&
  process.env.TERM !== 'dumb';

function c(code, text, enabled) {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : text;
}

/**
 * Format a single diagnostic with a source code snippet and caret underline.
 */
export function formatDiagnostic(diag, sourceOverride = null, color = useColor()) {
  const isWarn = diag.severity === 'warning';
  const label = isWarn
    ? c('1;33', `warning[${diag.code}]`, color)
    : c('1;31', `error[${diag.code}]`, color);
  const header = `${label}${c('1', `: ${diag.message}`, color)}`;
  const location = `  ${c('36', '-->', color)} ${diag.file || '<input>'}:${diag.line || 1}:${diag.col || 1}`;

  const src = sourceOverride ?? diag.source;
  const lines = [header, location];

  if (typeof src === 'string' && diag.line >= 1) {
    const allLines = src.replace(/\r\n/g, '\n').split('\n');
    const idx = diag.line - 1;
    if (idx >= 0 && idx < allLines.length) {
      const gutterWidth = String(Math.min(allLines.length, diag.line + 1)).length;
      const pad = (n) => String(n).padStart(gutterWidth, ' ');
      const bar = c('36', '|', color);

      lines.push(`  ${' '.repeat(gutterWidth)} ${bar}`);
      if (idx > 0) {
        lines.push(`  ${c('90', pad(idx), color)} ${bar} ${allLines[idx - 1]}`);
      }
      const lineText = allLines[idx];
      lines.push(`  ${c('36', pad(diag.line), color)} ${bar} ${lineText}`);

      const start = Math.max(0, (diag.col || 1) - 1);
      const rawLen = Math.max(1, (diag.endCol || diag.col + 1) - (diag.col || 1));
      const len = Math.min(rawLen, Math.max(1, lineText.length - start + 1));
      const carets = '^'.repeat(len);
      const caretColor = isWarn ? '1;33' : '1;31';
      lines.push(
        `  ${' '.repeat(gutterWidth)} ${bar} ${' '.repeat(start)}${c(caretColor, carets, color)}`
      );
      if (idx + 1 < allLines.length && allLines[idx + 1].trim() !== '') {
        lines.push(`  ${c('90', pad(idx + 2), color)} ${bar} ${allLines[idx + 1]}`);
      }
      lines.push(`  ${' '.repeat(gutterWidth)} ${bar}`);
    }
  }

  if (diag.hint) {
    lines.push(`  ${c('1;32', 'hint:', color)} ${diag.hint}`);
  }

  return lines.join('\n');
}

/**
 * Simple Levenshtein distance for "did you mean?" hints.
 */
export function editDistance(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i][0] = i;
  for (let j = 0; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
    }
  }
  return dp[a.length][b.length];
}

export function findClosest(name, candidates, maxDist = 2) {
  let best = null;
  let bestDist = maxDist + 1;
  for (const cand of candidates) {
    if (cand === name) continue;
    const d = editDistance(name, cand);
    if (d < bestDist && d <= maxDist) {
      bestDist = d;
      best = cand;
    }
  }
  return best;
}
