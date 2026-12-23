/**
 * Velt Canonical Formatter (`velt fmt`) — inspired by `gofmt`.
 * Ensures every `.vt` file worldwide shares one clean, consistent style.
 */

import { parse } from './parser.js';

export function formatSource(source, file = '<input>') {
  // Validate syntax first so we never destroy a broken file
  parse(source, file);

  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const out = [];
  let indent = 0;
  let inTriple = false;
  let prevBlank = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];

    // Preserve content inside triple-quoted strings verbatim
    if (inTriple) {
      out.push(raw);
      const count = (raw.match(/"""/g) || []).length;
      if (count % 2 === 1) inTriple = false;
      prevBlank = false;
      continue;
    }

    const trimmed = raw.trim();

    if (trimmed === '') {
      if (!prevBlank && out.length > 0) {
        out.push('');
        prevBlank = true;
      }
      continue;
    }
    prevBlank = false;

    // Count leading closing braces / brackets
    const startsWithClose = /^[}\]]/.test(trimmed);
    if (startsWithClose && indent > 0) indent--;

    // Normalize simple spacing around `=>` / `->` / `|>` outside strings
    const cleaned = normalizeLine(trimmed);
    out.push(`${'  '.repeat(indent)}${cleaned}`);

    // Track triple quotes opening on this line
    const tripleMatches = (cleaned.match(/"""/g) || []).length;
    if (tripleMatches % 2 === 1) {
      inTriple = true;
      continue;
    }

    // Compute net brace/bracket delta outside strings & comments
    const delta = computeBracketDelta(cleaned);
    if (startsWithClose) {
      indent = Math.max(0, indent + 1 + delta);
    } else {
      indent = Math.max(0, indent + delta);
    }
  }

  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n') + '\n';
}

function stripStringsAndComments(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < line.length) {
        if (line[i] === '\\') { i += 2; continue; }
        if (line[i] === q) { i++; break; }
        i++;
      }
      out += '""';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function computeBracketDelta(line) {
  const code = stripStringsAndComments(line);
  let delta = 0;
  for (const ch of code) {
    if (ch === '{' || ch === '[') delta++;
    else if (ch === '}' || ch === ']') delta--;
  }
  return delta;
}

function normalizeLine(line) {
  // Split off trailing inline comment and preserve strings
  let result = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '/' && line[i + 1] === '/') {
      result += line.slice(i);
      break;
    }
    if (ch === '"' || ch === "'") {
      const isTriple = ch === '"' && line[i + 1] === '"' && line[i + 2] === '"';
      const q = isTriple ? '"""' : ch;
      result += q;
      i += q.length;
      while (i < line.length) {
        if (line[i] === '\\') {
          result += line.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (isTriple && line.slice(i, i + 3) === '"""') {
          result += '"""';
          i += 3;
          break;
        }
        if (!isTriple && line[i] === ch) {
          result += ch;
          i++;
          break;
        }
        result += line[i++];
      }
      continue;
    }
    result += ch;
    i++;
  }
  return result.replace(/\s+$/, '');
}
