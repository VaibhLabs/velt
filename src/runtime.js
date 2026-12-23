/**
 * Velt Runtime v0.1.0 — zero external dependencies (Node.js >= 20 built-ins only).
 *
 * Provides:
 *   - Multi-provider AI engine (`gemini`, `openai`, `anthropic`, `groq`, `openrouter`,
 *     `deepseek`, `xai`, `ollama`, `custom` OpenAI-compatible, and offline `mock`)
 *   - Automatic fallback chains, retries with exponential backoff, timeouts, & usage stats
 *   - Runtime schema validation, JSON Schema generation, JSON extraction & repair retries
 *   - Autonomous tool-calling loop with max-step protection
 *   - Zero-config HTTP server (`serve GET/POST/PUT/PATCH/DELETE "/path/:id" => ...`)
 *   - Concurrency helpers (`parallel`, `race`, `retry`)
 *   - Built-in `.env` loader, test runner, and batteries-included standard library
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// --- Global Runtime State ---

const _routes = [];
const _tests = [];
let _serverStarted = false;
let _serverInstance = null;
const _loadedEnvFiles = new Set();
const _responseCache = new Map(); // cacheKey -> { expiresAt, value }
const _MAX_CACHE_ENTRIES = 500;
let _shutdownHooked = false;

const _stats = {
  calls: 0,
  succeeded: 0,
  failed: 0,
  fallbacks: 0,
  repairs: 0,
  cacheHits: 0,
  toolCalls: 0,
  totalLatencyMs: 0,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  byProvider: {},
};

// --- `.env` Loader (zero dependencies, never overwrites existing env vars) ---

export function loadEnv(dirs = [process.cwd()]) {
  for (const dir of dirs) {
    const envPath = path.resolve(dir, '.env');
    if (_loadedEnvFiles.has(envPath) || !fs.existsSync(envPath)) continue;
    _loadedEnvFiles.add(envPath);
    try {
      const content = fs.readFileSync(envPath, 'utf8');
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
        const eq = cleaned.indexOf('=');
        if (eq === -1) continue;
        const key = cleaned.slice(0, eq).trim();
        let val = cleaned.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (process.env[key] === undefined) {
          process.env[key] = val;
        }
      }
    } catch {
      // Ignore unreadable .env files
    }
  }
}

export function clearAgentCache() {
  _responseCache.clear();
}

function cacheGet(key) {
  const entry = _responseCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    _responseCache.delete(key);
    return undefined;
  }
  return entry.value;
}

function cacheSet(key, value, ttlMs) {
  if (!ttlMs || ttlMs <= 0) return;
  if (_responseCache.size >= _MAX_CACHE_ENTRIES) {
    const firstKey = _responseCache.keys().next().value;
    if (firstKey !== undefined) _responseCache.delete(firstKey);
  }
  _responseCache.set(key, { expiresAt: Date.now() + ttlMs, value });
}

function recordUsage(promptTokens = 0, completionTokens = 0) {
  const p = Number(promptTokens) || 0;
  const c = Number(completionTokens) || 0;
  _stats.promptTokens += p;
  _stats.completionTokens += c;
  _stats.totalTokens += p + c;
}

// --- Schema Engine (Validation + JSON Schema Export + Mock Generation) ---

export function validate(value, schema, label = 'value', types = {}) {
  const err = checkSchema(value, schema, label, types);
  if (err) {
    throw new Error(`Schema validation failed at ${err}`);
  }
  return value;
}

function resolveRef(schema, types) {
  let cur = schema;
  const seen = new Set();
  while (cur && cur.t === 'ref') {
    if (seen.has(cur.name)) throw new Error(`Circular schema reference: ${cur.name}`);
    seen.add(cur.name);
    const next = types && types[cur.name];
    if (!next) throw new Error(`Unknown schema type: ${cur.name}`);
    cur = next;
  }
  return cur;
}

function checkSchema(value, rawSchema, label, types) {
  if (!rawSchema) return null;
  const schema = resolveRef(rawSchema, types);
  if (!schema || schema.t === 'any') return null;

  switch (schema.t) {
    case 'null':
      return value === null ? null : `${label}: expected null, got ${typeof value}`;
    case 'str':
      return typeof value === 'string' ? null : `${label}: expected str, got ${typeof value}`;
    case 'num':
    case 'float':
      return typeof value === 'number' && Number.isFinite(value) ? null : `${label}: expected num, got ${typeof value}`;
    case 'int':
      return typeof value === 'number' && Number.isInteger(value) ? null : `${label}: expected int, got ${value}`;
    case 'bool':
      return typeof value === 'boolean' ? null : `${label}: expected bool, got ${typeof value}`;
    case 'list':
      return Array.isArray(value) ? null : `${label}: expected list, got ${typeof value}`;
    case 'obj':
    case 'map':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? null
        : `${label}: expected object, got ${typeof value}`;
    case 'literal':
      return value === schema.value
        ? null
        : `${label}: expected ${JSON.stringify(schema.value)}, got ${JSON.stringify(value)}`;
    case 'optional':
      if (value === undefined || value === null) return null;
      return checkSchema(value, schema.inner, label, types);
    case 'union': {
      const errs = schema.variants.map((v) => checkSchema(value, v, label, types));
      if (errs.some((e) => e === null)) return null;
      return `${label}: did not match any union variant (${errs.join(' | ')})`;
    }
    case 'array': {
      if (!Array.isArray(value)) return `${label}: expected array, got ${typeof value}`;
      for (let i = 0; i < value.length; i++) {
        const e = checkSchema(value[i], schema.item, `${label}[${i}]`, types);
        if (e) return e;
      }
      return null;
    }
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return `${label}: expected object, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`;
      }
      for (const [key, field] of Object.entries(schema.fields)) {
        const present = Object.prototype.hasOwnProperty.call(value, key) && value[key] !== undefined;
        if (!present) {
          if (field.optional || field.schema?.t === 'optional') continue;
          return `${label}.${key}: missing required field`;
        }
        const e = checkSchema(value[key], field.schema, `${label}.${key}`, types);
        if (e) return e;
      }
      return null;
    }
    default:
      return null;
  }
}

export function toJsonSchema(rawSchema, types = {}) {
  if (!rawSchema) return { type: 'object' };
  const schema = resolveRef(rawSchema, types);
  switch (schema.t) {
    case 'str': return { type: 'string' };
    case 'num':
    case 'float': return { type: 'number' };
    case 'int': return { type: 'integer' };
    case 'bool': return { type: 'boolean' };
    case 'null': return { type: 'null' };
    case 'list': return { type: 'array' };
    case 'obj':
    case 'map': return { type: 'object' };
    case 'literal': return { enum: [schema.value] };
    case 'optional': return toJsonSchema(schema.inner, types);
    case 'union': return { anyOf: schema.variants.map((v) => toJsonSchema(v, types)) };
    case 'array': return { type: 'array', items: toJsonSchema(schema.item, types) };
    case 'object': {
      const properties = {};
      const required = [];
      for (const [k, f] of Object.entries(schema.fields)) {
        properties[k] = toJsonSchema(f.schema, types);
        if (!f.optional && f.schema?.t !== 'optional') required.push(k);
      }
      const out = { type: 'object', properties };
      if (required.length) out.required = required;
      return out;
    }
    default: return {};
  }
}

function mockValueForSchema(rawSchema, prompt, types = {}, seed = 0) {
  const schema = resolveRef(rawSchema, types);
  const short = String(prompt).replace(/\s+/g, ' ').trim().slice(0, 48);
  switch (schema.t) {
    case 'str': return `[mock] ${short || 'response'}`;
    case 'num':
    case 'float': return 8.5;
    case 'int': return 8;
    case 'bool': return true;
    case 'null': return null;
    case 'literal': return schema.value;
    case 'optional': return mockValueForSchema(schema.inner, prompt, types, seed);
    case 'union': return mockValueForSchema(schema.variants[0], prompt, types, seed);
    case 'list': return ['alpha', 'beta', 'gamma'];
    case 'array': {
      if (schema.item?.t === 'str') {
        return [`Step 1 for ${short || 'task'}`, `Step 2: Validate & ship`, `Step 3: Scale worldwide`];
      }
      return [mockValueForSchema(schema.item, prompt, types, seed + 1), mockValueForSchema(schema.item, prompt, types, seed + 2)];
    }
    case 'obj':
    case 'map':
      return { ok: true, summary: `[mock] ${short}` };
    case 'object': {
      const out = {};
      for (const [k, f] of Object.entries(schema.fields)) {
        const fs = resolveRef(f.schema, types);
        if (fs.t === 'str') {
          if (/title|name/i.test(k)) out[k] = `Velt Concept: ${short.slice(0, 28) || 'Nova'}`;
          else if (/why|reason|summary|desc/i.test(k)) out[k] = `[mock] Clear, high-leverage answer for: ${short}`;
          else out[k] = `[mock:${k}] ${short.slice(0, 32)}`;
        } else if (fs.t === 'num' || fs.t === 'float') {
          out[k] = /score|rating/i.test(k) ? 9 : /priority/i.test(k) ? 1 : 42;
        } else if (fs.t === 'int') {
          out[k] = /score|rating/i.test(k) ? 9 : 1;
        } else if (fs.t === 'bool') {
          out[k] = true;
        } else if (fs.t === 'array' && resolveRef(fs.item, types).t === 'str') {
          if (/tag/i.test(k)) out[k] = ['velt', 'ai-native', 'fast'];
          else out[k] = [`First item for ${k}`, `Second item for ${k}`, `Third item for ${k}`];
        } else {
          out[k] = mockValueForSchema(f.schema, prompt, types, seed + 1);
        }
      }
      return out;
    }
    default: return { ok: true, text: `[mock] ${short}` };
  }
}

/** Extract JSON robustly even if an LLM wraps it in prose or ```json fences. */
export function extractJson(raw) {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  try { return JSON.parse(trimmed); } catch { /* continue */ }

  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try { return JSON.parse(fence[1].trim()); } catch { /* continue */ }
  }

  // Find first balanced {...} or [...]
  const startObj = trimmed.indexOf('{');
  const startArr = trimmed.indexOf('[');
  let start = -1;
  if (startObj >= 0 && startArr >= 0) start = Math.min(startObj, startArr);
  else start = Math.max(startObj, startArr);

  if (start >= 0) {
    const open = trimmed[start];
    const close = open === '{' ? '}' : ']';
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === open) depth++;
      else if (ch === close) {
        depth--;
        if (depth === 0) {
          const candidate = trimmed.slice(start, i + 1);
          return JSON.parse(candidate);
        }
      }
    }
  }

  throw new Error(`Model did not return valid JSON. Received: ${trimmed.slice(0, 180)}`);
}

// --- Tool & Agent Definitions ---

export function defineTool(name, description, paramsMeta, fn) {
  const properties = {};
  const required = [];
  for (const p of paramsMeta) {
    properties[p.name] = toJsonSchema(p.schema);
    if (!p.optional) required.push(p.name);
  }
  const wrapper = (...args) => fn(...args);
  Object.defineProperty(wrapper, '__veltTool', {
    value: {
      name,
      description: description || name,
      paramsMeta,
      fn,
      jsonSchema: {
        type: 'object',
        properties,
        ...(required.length ? { required } : {}),
      },
    },
    enumerable: false,
  });
  return wrapper;
}

export const PROVIDER_DEFAULTS = {
  gemini: { env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], model: 'gemini-2.5-flash' },
  google: { env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], model: 'gemini-2.5-flash' },
  openai: { env: ['OPENAI_API_KEY'], model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
  anthropic: { env: ['ANTHROPIC_API_KEY'], model: 'claude-3-5-sonnet-latest', baseUrl: 'https://api.anthropic.com/v1' },
  claude: { env: ['ANTHROPIC_API_KEY'], model: 'claude-3-5-sonnet-latest', baseUrl: 'https://api.anthropic.com/v1' },
  groq: { env: ['GROQ_API_KEY'], model: 'llama-3.3-70b-versatile', baseUrl: 'https://api.groq.com/openai/v1' },
  openrouter: { env: ['OPENROUTER_API_KEY'], model: 'openai/gpt-4o-mini', baseUrl: 'https://openrouter.ai/api/v1' },
  deepseek: { env: ['DEEPSEEK_API_KEY'], model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1' },
  xai: { env: ['XAI_API_KEY'], model: 'grok-2-latest', baseUrl: 'https://api.x.ai/v1' },
  grok: { env: ['XAI_API_KEY'], model: 'grok-2-latest', baseUrl: 'https://api.x.ai/v1' },
  ollama: { env: [], model: 'llama3.2', baseUrl: 'http://localhost:11434/v1' },
  custom: { env: ['CUSTOM_API_KEY'], model: 'default', baseUrl: '' },
  mock: { env: [], model: 'velt-mock-v1' },
};

function parseModelSpec(spec) {
  if (typeof spec === 'object' && spec !== null) {
    return {
      provider: (spec.provider || 'custom').toLowerCase(),
      model: spec.model || 'default',
      baseUrl: spec.baseUrl || null,
      apiKey: spec.apiKey || null,
      apiKeyEnv: spec.apiKeyEnv || null,
    };
  }
  const s = String(spec || 'mock').trim();
  const idx = s.indexOf(':');
  if (idx === -1) {
    const provider = s.toLowerCase();
    const def = PROVIDER_DEFAULTS[provider] || PROVIDER_DEFAULTS.custom;
    return { provider, model: def.model };
  }
  const provider = s.slice(0, idx).toLowerCase();
  const model = s.slice(idx + 1).trim();
  const def = PROVIDER_DEFAULTS[provider] || PROVIDER_DEFAULTS.custom;
  return { provider, model: model || def.model };
}

function resolveApiKey(target, agentCfg) {
  if (target.apiKey) return target.apiKey;
  if (target.apiKeyEnv && process.env[target.apiKeyEnv]) return process.env[target.apiKeyEnv];
  if (agentCfg.apiKey) return agentCfg.apiKey;
  if (agentCfg.apiKeyEnv && process.env[agentCfg.apiKeyEnv]) return process.env[agentCfg.apiKeyEnv];
  const def = PROVIDER_DEFAULTS[target.provider];
  if (def && def.env) {
    for (const k of def.env) {
      if (process.env[k]) return process.env[k];
    }
  }
  return null;
}

export function createAgent(name, config) {
  const cfg = typeof config === 'string' ? { model: config } : { ...(config || {}) };
  return {
    __veltAgent: true,
    name: name || 'agent',
    model: cfg.model || 'mock',
    fallback: Array.isArray(cfg.fallback) ? cfg.fallback : cfg.fallback ? [cfg.fallback] : [],
    system: cfg.system || '',
    tools: Array.isArray(cfg.tools) ? cfg.tools : [],
    temperature: cfg.temperature ?? 0.5,
    maxTokens: cfg.maxTokens === undefined ? 1024 : cfg.maxTokens,
    retries: cfg.retries ?? 1,
    timeout: cfg.timeout ?? 25000,
    maxToolSteps: cfg.maxToolSteps ?? 5,
    cache: cfg.cache ?? 0,
    repair: cfg.repair ?? true,
    headers: cfg.headers || null,
    baseUrl: cfg.baseUrl || null,
    apiKey: cfg.apiKey || null,
    apiKeyEnv: cfg.apiKeyEnv || null,
  };
}

// --- Provider Adapters ---

async function fetchWithTimeout(url, init, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function runMockProvider(agent, prompt, schema, types, tools) {
  // Simulate realistic tool-calling if tools are attached & prompt mentions matching keywords
  const toolOutputs = [];
  if (tools.length > 0) {
    for (const t of tools) {
      const meta = t.__veltTool;
      if (!meta) continue;
      const tokens = meta.name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[\s_]+/);
      const matches = tokens.some((tok) => tok.length > 2 && String(prompt).toLowerCase().includes(tok));
      if (matches) {
        const args = meta.paramsMeta.map((p) => {
          if (p.optional) return undefined;
          const m = String(prompt).match(/(?:for|in|of)\s+([A-Z][a-zA-Z]+)/);
          if (p.schema?.t === 'str') return m ? m[1] : 'Tokyo';
          if (p.schema?.t === 'num' || p.schema?.t === 'int') return 1;
          if (p.schema?.t === 'bool') return true;
          return null;
        });
        _stats.toolCalls++;
        const result = await meta.fn(...args);
        toolOutputs.push({ tool: meta.name, args, result });
      }
    }
  }

  if (schema) {
    return mockValueForSchema(schema, prompt, types);
  }
  const suffix = toolOutputs.length
    ? ` | tools used: ${toolOutputs.map((t) => `${t.tool} => ${JSON.stringify(t.result)}`).join('; ')}`
    : '';
  return `[mock:${agent.name}] ${String(prompt).trim()}${suffix}`;
}

async function callOpenAICompatible(target, agent, inputMessages, schema, types, tools, apiKey) {
  const def = PROVIDER_DEFAULTS[target.provider] || PROVIDER_DEFAULTS.custom;
  const baseUrl = (target.baseUrl || agent.baseUrl || def.baseUrl || '').replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error(`Provider \`${target.provider}\` requires a \`baseUrl\` (e.g. "https://api.example.com/v1").`);
  }
  if (!apiKey && target.provider !== 'ollama') {
    throw new Error(`Missing API key for provider \`${target.provider}\` (set ${(def.env || ['CUSTOM_API_KEY']).join(' or ')}).`);
  }

  const messages = [];
  let sysText = agent.system || '';
  if (schema) {
    sysText += `${sysText ? '\n\n' : ''}Respond ONLY with valid JSON matching this JSON Schema:\n${JSON.stringify(toJsonSchema(schema, types))}`;
  }
  if (sysText) messages.push({ role: 'system', content: sysText });
  for (const m of inputMessages) messages.push({ ...m });

  const openAITools = tools.map((t) => ({
    type: 'function',
    function: {
      name: t.__veltTool.name,
      description: t.__veltTool.description,
      parameters: t.__veltTool.jsonSchema,
    },
  }));

  const headers = { 'Content-Type': 'application/json', ...(agent.headers || {}) };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  for (let step = 0; step <= agent.maxToolSteps; step++) {
    const body = {
      model: target.model,
      messages,
      temperature: agent.temperature,
    };
    if (agent.maxTokens !== null) body.max_tokens = agent.maxTokens;
    if (schema && !openAITools.length) {
      body.response_format = { type: 'json_object' };
    }
    if (openAITools.length && step < agent.maxToolSteps) {
      body.tools = openAITools;
    }

    const res = await fetchWithTimeout(
      `${baseUrl}/chat/completions`,
      { method: 'POST', headers, body: JSON.stringify(body) },
      agent.timeout
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`${target.provider} HTTP ${res.status}: ${txt.slice(0, 240)}`);
    }
    const data = await res.json();
    if (data.usage) recordUsage(data.usage.prompt_tokens, data.usage.completion_tokens);
    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error(`${target.provider} returned empty choices`);

    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0 && step < agent.maxToolSteps) {
      messages.push(msg);
      for (const tc of msg.tool_calls) {
        const found = tools.find((t) => t.__veltTool.name === tc.function?.name);
        if (!found) continue;
        const parsedArgs = JSON.parse(tc.function.arguments || '{}');
        const orderedArgs = found.__veltTool.paramsMeta.map((p) => parsedArgs[p.name]);
        _stats.toolCalls++;
        const toolResult = await found.__veltTool.fn(...orderedArgs);
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(toolResult),
        });
      }
      continue;
    }

    return typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
  }

  throw new Error(`Agent \`${agent.name}\` exceeded maxToolSteps (${agent.maxToolSteps})`);
}

async function callGemini(target, agent, inputMessages, schema, types, tools, apiKey) {
  if (!apiKey) {
    throw new Error('Missing API key for Gemini (set GEMINI_API_KEY or GOOGLE_API_KEY).');
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(target.model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const contents = inputMessages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: String(m.content) }],
  }));
  const generationConfig = {
    temperature: agent.temperature,
  };
  if (agent.maxTokens !== null) generationConfig.maxOutputTokens = agent.maxTokens;
  let sysText = agent.system || '';
  if (schema) {
    generationConfig.responseMimeType = 'application/json';
    sysText += `${sysText ? '\n\n' : ''}Respond ONLY with valid JSON matching this JSON Schema:\n${JSON.stringify(toJsonSchema(schema, types))}`;
  }

  const functionDeclarations = tools.map((t) => ({
    name: t.__veltTool.name,
    description: t.__veltTool.description,
    parameters: t.__veltTool.jsonSchema,
  }));

  for (let step = 0; step <= agent.maxToolSteps; step++) {
    const body = { contents, generationConfig };
    if (sysText) body.systemInstruction = { parts: [{ text: sysText }] };
    if (functionDeclarations.length && step < agent.maxToolSteps) {
      body.tools = [{ functionDeclarations }];
    }

    const res = await fetchWithTimeout(
      url,
      { method: 'POST', headers: { 'Content-Type': 'application/json', ...(agent.headers || {}) }, body: JSON.stringify(body) },
      agent.timeout
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`gemini HTTP ${res.status}: ${txt.slice(0, 240)}`);
    }
    const data = await res.json();
    if (data.usageMetadata) {
      recordUsage(data.usageMetadata.promptTokenCount, data.usageMetadata.candidatesTokenCount);
    }
    if (data.promptFeedback?.blockReason) {
      throw new Error(`gemini blocked prompt: ${data.promptFeedback.blockReason}`);
    }
    const candidate = data.candidates?.[0];
    if (!candidate) throw new Error('gemini returned no candidates');
    const parts = candidate.content?.parts || [];
    const fnCalls = parts.filter((p) => p.functionCall);
    if (fnCalls.length > 0 && step < agent.maxToolSteps) {
      contents.push({ role: 'model', parts });
      const responseParts = [];
      for (const p of fnCalls) {
        const fc = p.functionCall;
        const found = tools.find((t) => t.__veltTool.name === fc.name);
        if (!found) continue;
        const argsObj = fc.args || {};
        const orderedArgs = found.__veltTool.paramsMeta.map((pm) => argsObj[pm.name]);
        _stats.toolCalls++;
        const toolResult = await found.__veltTool.fn(...orderedArgs);
        responseParts.push({
          functionResponse: { name: fc.name, response: { result: toolResult } },
        });
      }
      contents.push({ role: 'user', parts: responseParts });
      continue;
    }

    const text = parts.map((p) => p.text || '').join('').trim();
    if (!text && candidate.finishReason && candidate.finishReason !== 'STOP') {
      throw new Error(`gemini stopped early: ${candidate.finishReason}`);
    }
    return text;
  }

  throw new Error(`Agent \`${agent.name}\` exceeded maxToolSteps (${agent.maxToolSteps})`);
}

async function callAnthropic(target, agent, inputMessages, schema, types, tools, apiKey) {
  if (!apiKey) {
    throw new Error('Missing API key for Anthropic (set ANTHROPIC_API_KEY).');
  }
  const messages = inputMessages.map((m) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content),
  }));
  let sysText = agent.system || '';
  if (schema) {
    sysText += `${sysText ? '\n\n' : ''}Respond ONLY with valid JSON matching this JSON Schema:\n${JSON.stringify(toJsonSchema(schema, types))}`;
  }
  const anthropicTools = tools.map((t) => ({
    name: t.__veltTool.name,
    description: t.__veltTool.description,
    input_schema: t.__veltTool.jsonSchema,
  }));

  for (let step = 0; step <= agent.maxToolSteps; step++) {
    const body = {
      model: target.model,
      max_tokens: agent.maxTokens ?? 1024,
      temperature: agent.temperature,
      messages,
    };
    if (sysText) body.system = sysText;
    if (anthropicTools.length && step < agent.maxToolSteps) body.tools = anthropicTools;

    const res = await fetchWithTimeout(
      'https://api.anthropic.com/v1/messages',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          ...(agent.headers || {}),
        },
        body: JSON.stringify(body),
      },
      agent.timeout
    );
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new Error(`anthropic HTTP ${res.status}: ${txt.slice(0, 240)}`);
    }
    const data = await res.json();
    if (data.usage) recordUsage(data.usage.input_tokens, data.usage.output_tokens);
    const content = data.content || [];
    const uses = content.filter((b) => b.type === 'tool_use');
    if (uses.length > 0 && step < agent.maxToolSteps) {
      messages.push({ role: 'assistant', content });
      const results = [];
      for (const u of uses) {
        const found = tools.find((t) => t.__veltTool.name === u.name);
        if (!found) continue;
        const argsObj = u.input || {};
        const orderedArgs = found.__veltTool.paramsMeta.map((pm) => argsObj[pm.name]);
        _stats.toolCalls++;
        const toolResult = await found.__veltTool.fn(...orderedArgs);
        results.push({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(toolResult) });
      }
      messages.push({ role: 'user', content: results });
      continue;
    }

    return content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  }

  throw new Error(`Agent \`${agent.name}\` exceeded maxToolSteps (${agent.maxToolSteps})`);
}

async function invokeSingleModel(target, merged, inputMessages, schema, types, tools) {
  if (target.provider === 'mock') {
    const lastUser = [...inputMessages].reverse().find((m) => m.role === 'user');
    return runMockProvider(merged, lastUser?.content ?? '', schema, types, tools);
  }
  const key = resolveApiKey(target, merged);
  if (target.provider === 'gemini' || target.provider === 'google') {
    return callGemini(target, merged, inputMessages, schema, types, tools, key);
  }
  if (target.provider === 'anthropic' || target.provider === 'claude') {
    return callAnthropic(target, merged, inputMessages, schema, types, tools, key);
  }
  return callOpenAICompatible(target, merged, inputMessages, schema, types, tools, key);
}

/**
 * Multi-turn chat entry point: `chat(agent, [{ role, content }, ...], schema?, opts?)`.
 */
export async function chat(agentInput, inputMessages, schema = null, options = null, types = {}) {
  const agent = agentInput && agentInput.__veltAgent ? agentInput : createAgent('inline', agentInput);
  const merged = options ? { ...agent, ...options } : agent;
  const normalized = (Array.isArray(inputMessages) ? inputMessages : [{ role: 'user', content: String(inputMessages) }])
    .map((m) => (typeof m === 'string' ? { role: 'user', content: m } : { role: m.role || 'user', content: String(m.content ?? '') }));

  const forceMock = process.env.VELT_MOCK === '1';
  const chain = forceMock
    ? ['mock']
    : [merged.model, ...(Array.isArray(merged.fallback) ? merged.fallback : [])];

  // Response TTL cache
  const cacheTtl = Number(merged.cache || 0);
  let cacheKey = null;
  if (cacheTtl > 0) {
    cacheKey = crypto
      .createHash('sha256')
      .update(JSON.stringify({ chain, system: merged.system, messages: normalized, schema, temp: merged.temperature }))
      .digest('hex');
    const hit = cacheGet(cacheKey);
    if (hit !== undefined) {
      _stats.calls++;
      _stats.succeeded++;
      _stats.cacheHits++;
      return hit;
    }
  }

  const tools = (merged.tools || []).filter((t) => t && t.__veltTool);
  const errors = [];
  const startAll = Date.now();
  _stats.calls++;

  for (let i = 0; i < chain.length; i++) {
    const target = parseModelSpec(chain[i]);
    if (i > 0) _stats.fallbacks++;

    const attempts = Math.max(1, (merged.retries ?? 1) + 1);
    for (let a = 0; a < attempts; a++) {
      try {
        let raw = await invokeSingleModel(target, merged, normalized, schema, types, tools);
        let result = raw;

        if (schema) {
          try {
            const parsed = typeof raw === 'string' ? extractJson(raw) : raw;
            validate(parsed, schema, 'output', types);
            result = parsed;
          } catch (schemaErr) {
            if (merged.repair && target.provider !== 'mock') {
              _stats.repairs++;
              const repairMsgs = [
                ...normalized,
                { role: 'assistant', content: String(raw) },
                {
                  role: 'user',
                  content: `Your previous output failed JSON schema validation: ${schemaErr.message}. Reply ONLY with corrected valid JSON matching:\n${JSON.stringify(toJsonSchema(schema, types))}`,
                },
              ];
              const repairedRaw = await invokeSingleModel(target, merged, repairMsgs, schema, types, []);
              const repairedParsed = typeof repairedRaw === 'string' ? extractJson(repairedRaw) : repairedRaw;
              validate(repairedParsed, schema, 'output', types);
              result = repairedParsed;
            } else {
              throw schemaErr;
            }
          }
        }

        const dt = Date.now() - startAll;
        _stats.succeeded++;
        _stats.totalLatencyMs += dt;
        _stats.byProvider[target.provider] = (_stats.byProvider[target.provider] || 0) + 1;
        if (cacheKey) cacheSet(cacheKey, result, cacheTtl);
        return result;
      } catch (err) {
        errors.push(`${target.provider}:${target.model} (try ${a + 1}): ${err.message}`);
        if (/Missing API key|blocked prompt/i.test(err.message)) break;
        if (a < attempts - 1) {
          await sleep(150 * Math.pow(2, a));
        }
      }
    }
  }

  _stats.failed++;
  throw new Error(`Agent \`${merged.name}\` failed across all models:\n  - ${errors.join('\n  - ')}`);
}

/**
 * Primary AI entry point called by compiled `ask <agent> <prompt> -> <schema>`.
 */
export async function ask(agentInput, prompt, schema = null, options = null, types = {}) {
  return chat(agentInput, [{ role: 'user', content: String(prompt) }], schema, options, types);
}

// --- Concurrency & Resilience ---

export async function parallel(tasks, timeoutMs = null) {
  const work = Promise.all(tasks.map((fn) => Promise.resolve().then(fn)));
  if (!timeoutMs) return work;
  return withTimeout(work, timeoutMs, 'parallel');
}

export async function race(tasks, timeoutMs = null) {
  const work = Promise.race(tasks.map((fn) => Promise.resolve().then(fn)));
  if (!timeoutMs) return work;
  return withTimeout(work, timeoutMs, 'race');
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function retry(fn, attempts = 3, delayMs = 200) {
  let lastErr;
  const n = Math.max(1, attempts);
  for (let i = 0; i < n; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < n - 1 && delayMs > 0) {
        await sleep(delayMs * Math.pow(2, i));
      }
    }
  }
  throw lastErr;
}

export function range(start, end, step = 1, inclusive = false) {
  const out = [];
  const s = step === 0 ? 1 : step;
  if (s > 0) {
    for (let i = start; inclusive ? i <= end : i < end; i += s) out.push(i);
  } else {
    for (let i = start; inclusive ? i >= end : i > end; i += s) out.push(i);
  }
  return out;
}

export function isIn(item, container) {
  if (Array.isArray(container) || typeof container === 'string') return container.includes(item);
  if (container instanceof Set || container instanceof Map) return container.has(item);
  if (container && typeof container === 'object') return Object.prototype.hasOwnProperty.call(container, item);
  return false;
}

// --- Zero-Config HTTP Server (`serve`) ---

function compileRoutePattern(pattern) {
  const paramNames = [];
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regexStr = escaped.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_, name) => {
    paramNames.push(name);
    return '([^/]+)';
  });
  return { regex: new RegExp(`^${regexStr}$`), paramNames };
}

export function route(method, routePath, handler) {
  const compiled = compileRoutePattern(routePath);
  _routes.push({ method: method.toUpperCase(), path: routePath, ...compiled, handler });
}

export function isServerStarted() {
  return _serverStarted;
}

export async function parallelSettled(tasks, timeoutMs = null) {
  const work = Promise.allSettled(tasks.map((fn) => Promise.resolve().then(fn)));
  const settled = timeoutMs ? await withTimeout(work, timeoutMs, 'parallelSettled') : await work;
  return settled.map((r) =>
    r.status === 'fulfilled'
      ? { ok: true, value: r.value, error: null }
      : { ok: false, value: null, error: r.reason?.message || String(r.reason) }
  );
}

export async function mapAsync(arr, fn, concurrency = 0) {
  if (!concurrency || concurrency <= 0 || concurrency >= arr.length) {
    return Promise.all(arr.map((item, i) => Promise.resolve().then(() => fn(item, i))));
  }
  const results = new Array(arr.length);
  let nextIdx = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (nextIdx < arr.length) {
      const idx = nextIdx++;
      results[idx] = await fn(arr[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function filterAsync(arr, fn) {
  const flags = await Promise.all(arr.map((item, i) => Promise.resolve().then(() => fn(item, i))));
  return arr.filter((_, i) => Boolean(flags[i]));
}

export async function eachAsync(arr, fn) {
  for (let i = 0; i < arr.length; i++) {
    await fn(arr[i], i);
  }
}

export async function startServer(portArg = null) {
  if (_serverStarted && _serverInstance) return _serverInstance;
  _serverStarted = true;
  const port = Number(portArg ?? process.env.PORT ?? 3000);
  const maxBodyBytes = Number(process.env.VELT_MAX_BODY_BYTES ?? 1024 * 1024); // 1 MB default
  const isProd = process.env.NODE_ENV === 'production';

  const server = http.createServer(async (req, res) => {
    const requestId = crypto.randomUUID();
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Request-Id');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // Built-in health endpoint
    if (req.method === 'GET' && pathname === '/_velt/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          ok: true,
          runtime: 'velt/0.1.0',
          routes: _routes.map((r) => `${r.method} ${r.path}`),
          stats: _stats,
        })
      );
      return;
    }

    let matched = null;
    let params = {};
    for (const r of _routes) {
      if (r.method !== 'ALL' && r.method !== req.method) continue;
      const m = pathname.match(r.regex);
      if (m) {
        matched = r;
        r.paramNames.forEach((n, i) => {
          params[n] = decodeURIComponent(m[i + 1]);
        });
        break;
      }
    }

    if (!matched) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: `Route not found: ${req.method} ${pathname}`, requestId }));
      return;
    }

    try {
      const chunks = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > maxBodyBytes) {
          res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: `Payload too large (max ${maxBodyBytes} bytes)`, requestId }));
          return;
        }
        chunks.push(chunk);
      }
      const rawBody = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
      let body = null;
      if (rawBody) {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (ct.includes('application/json')) {
          try {
            body = JSON.parse(rawBody);
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Invalid JSON request body', requestId }));
            return;
          }
        } else if (/^[\s]*[\[{]/.test(rawBody)) {
          try { body = JSON.parse(rawBody); } catch { body = rawBody; }
        } else {
          body = rawBody;
        }
      }
      const query = Object.fromEntries(url.searchParams.entries());
      const ip = req.socket?.remoteAddress || null;
      const veltReq = { id: requestId, method: req.method, path: pathname, params, query, headers: req.headers, ip, body, rawBody };

      const result = await matched.handler(veltReq);
      if (result && typeof result === 'object' && result.__veltResponse) {
        res.writeHead(result.status || 200, result.headers || { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(typeof result.body === 'string' ? result.body : JSON.stringify(result.body));
      } else if (typeof result === 'string') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(result);
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(result ?? { ok: true }));
      }
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          error: isProd ? 'Internal Server Error' : err.message || String(err),
          requestId,
        })
      );
    }
  });

  server.requestTimeout = 30000;
  server.headersTimeout = 15000;

  await new Promise((resolve) => server.listen(port, resolve));
  _serverInstance = server;

  if (!_shutdownHooked) {
    _shutdownHooked = true;
    const shutdown = () => {
      if (_serverInstance) {
        _serverInstance.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 3000).unref();
      }
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  console.log(`\n⚡ Velt Server live on http://localhost:${actualPort}`);
  for (const r of _routes) {
    console.log(`   ${r.method.padEnd(6)} http://localhost:${actualPort}${r.path}`);
  }
  console.log(`   GET    http://localhost:${actualPort}/_velt/health\n`);
  return server;
}

export function resetServerState() {
  _routes.length = 0;
  _serverStarted = false;
  if (_serverInstance) {
    _serverInstance.close();
    _serverInstance = null;
  }
}

// --- Built-in Test Runner ---

export function registerTest(name, fn) {
  _tests.push({ name, fn });
}

export async function runTests() {
  let passed = 0;
  let failed = 0;
  for (const t of _tests) {
    const start = Date.now();
    try {
      await t.fn();
      passed++;
      console.log(`  PASS  ${t.name} (${Date.now() - start}ms)`);
    } catch (err) {
      failed++;
      console.error(`  FAIL  ${t.name}\n        ${err.message}`);
    }
  }
  console.log(`\nTests: ${passed} passed, ${failed} failed, ${_tests.length} total`);
  if (failed > 0) process.exitCode = 1;
  return { passed, failed, total: _tests.length };
}

// --- Batteries-Included Standard Library ---

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export const std = {
  // I/O
  print: (...args) => console.log(...args),
  log: (...args) => console.log(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
  table: (rows) => console.table(rows),

  // Introspection & conversion
  len: (x) => (x == null ? 0 : x.length ?? x.size ?? Object.keys(x).length),
  typeOf: (x) => (x === null ? 'null' : Array.isArray(x) ? 'list' : typeof x),
  str: (x) => (typeof x === 'object' && x !== null ? JSON.stringify(x) : String(x)),
  num: (x) => Number(x),
  bool: (x) => Boolean(x),
  keys: (obj) => Object.keys(obj || {}),
  values: (obj) => Object.values(obj || {}),
  entries: (obj) => Object.entries(obj || {}),

  // Strings
  trim: (s) => String(s).trim(),
  upper: (s) => String(s).toUpperCase(),
  lower: (s) => String(s).toLowerCase(),
  split: (s, sep = ' ') => String(s).split(sep),
  join: (arr, sep = '') => arr.join(sep),
  replace: (s, a, b) => String(s).replaceAll(a, b),
  includes: (x, v) => (typeof x === 'string' || Array.isArray(x) ? x.includes(v) : false),
  startsWith: (s, p) => String(s).startsWith(p),
  endsWith: (s, p) => String(s).endsWith(p),

  // Collections & math
  range,
  map: (arr, fn) => arr.map(fn),
  mapAsync,
  filter: (arr, fn) => arr.filter(fn),
  filterAsync,
  eachAsync,
  reduce: (arr, fn, init) => (init === undefined ? arr.reduce(fn) : arr.reduce(fn, init)),
  sort: (arr, fn) => [...arr].sort(fn || ((a, b) => (a < b ? -1 : a > b ? 1 : 0))),
  unique: (arr) => [...new Set(arr)],
  chunk: (arr, n) => {
    const out = [];
    for (let i = 0; i < arr.length; i += Math.max(1, n)) out.push(arr.slice(i, i + n));
    return out;
  },
  first: (arr) => arr[0] ?? null,
  last: (arr) => arr[arr.length - 1] ?? null,
  sum: (arr) => arr.reduce((a, b) => a + b, 0),
  min: (...xs) => Math.min(...(Array.isArray(xs[0]) ? xs[0] : xs)),
  max: (...xs) => Math.max(...(Array.isArray(xs[0]) ? xs[0] : xs)),
  round: (n, d = 0) => {
    const f = Math.pow(10, d);
    return Math.round(n * f) / f;
  },
  floor: Math.floor,
  ceil: Math.ceil,
  abs: Math.abs,
  random: (a = 0, b = 1) => (b === 1 && a === 0 ? Math.random() : a + Math.random() * (b - a)),

  // JSON, env, time, crypto
  json: (x, pretty = false) => JSON.stringify(x, null, pretty ? 2 : 0),
  parseJson: (s) => JSON.parse(s),
  env: (key, fallback = null) => process.env[key] ?? fallback,
  sleep,
  now: () => Date.now(),
  uuid: () => crypto.randomUUID(),
  hash: (s, algo = 'sha256') => crypto.createHash(algo).update(String(s)).digest('hex'),
  base64: (s) => Buffer.from(String(s), 'utf8').toString('base64'),
  unbase64: (s) => Buffer.from(String(s), 'base64').toString('utf8'),

  // HTTP & Files
  fetch: (...args) => globalThis.fetch(...args),
  fetchJson: async (url, opts = {}) => {
    const res = await globalThis.fetch(url, opts);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
    return res.json();
  },
  httpPost: async (url, body, opts = {}) => {
    const res = await globalThis.fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
      body: JSON.stringify(body),
      ...opts,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} posting to ${url}`);
    const ct = res.headers.get('content-type') || '';
    return ct.includes('application/json') ? res.json() : res.text();
  },
  response: (body, status = 200, headers = null) => ({
    __veltResponse: true,
    status,
    headers: headers || {
      'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    },
    body,
  }),
  readFile: (p) => fsp.readFile(p, 'utf8'),
  writeFile: (p, content) => fsp.writeFile(p, typeof content === 'string' ? content : String(content), 'utf8'),
  readJson: async (p) => JSON.parse(await fsp.readFile(p, 'utf8')),
  writeJson: (p, data) => fsp.writeFile(p, JSON.stringify(data, null, 2) + '\n', 'utf8'),
  fileExists: (p) => fs.existsSync(p),

  // Concurrency & AI
  parallelSettled,
  chat,
  // Server & Runtime
  listen: (port) => startServer(port),
  argv: () => process.argv.slice(2),
  exit: (code = 0) => process.exit(code),
  agentStats: () => ({ ..._stats, byProvider: { ..._stats.byProvider } }),
  resetAgentStats: () => {
    _stats.calls = 0;
    _stats.succeeded = 0;
    _stats.failed = 0;
    _stats.fallbacks = 0;
    _stats.repairs = 0;
    _stats.cacheHits = 0;
    _stats.toolCalls = 0;
    _stats.totalLatencyMs = 0;
    _stats.promptTokens = 0;
    _stats.completionTokens = 0;
    _stats.totalTokens = 0;
    _stats.byProvider = {};
  },
  clearAgentCache,
  createAgent,
  defineTool,
  validate,

  // Testing assertions
  assert: (cond, msg = 'Assertion failed') => {
    if (!cond) throw new Error(msg);
  },
  assertEq: (actual, expected, msg = null) => {
    const a = JSON.stringify(actual);
    const b = JSON.stringify(expected);
    if (a !== b) throw new Error(msg || `Expected ${b}, got ${a}`);
  },
  assertThrows: async (fn, msg = 'Expected function to throw') => {
    let threw = false;
    try { await fn(); } catch { threw = true; }
    if (!threw) throw new Error(msg);
  },
};
