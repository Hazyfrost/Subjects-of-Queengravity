#!/usr/bin/env node
/**
 * Contract v1 §4 & §6 — self-describing stdio MCP gateway for the unified subagent hub.
 *
 * - Reads `<dataDir>/hub/runtime.json` (no symlinks, <= 8192 bytes, validated).
 * - Connects SSE `GET /_hub/events` with backoff 1s..15s and debounces (300 ms)
 *   `schema_dirty` events into `server.sendToolListChanged()`.
 * - Advertises a static tool schema (cached host schemas never reject routing args).
 * - Proxies tool calls to `/_hub/offload`, `/_hub/delegate` and `/_hub/abort`
 *   with an AbortSignal that combines the client signal and a timeout.
 * - Preserves structured Hub HTTP error payloads and appends a live
 *   `[Hub Routing: ...]` status line to tool responses.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { buildHubInstructions, buildHubTools, formatHubRoutingStatus } from './hub-mcp-schema.mjs';

const MAX_RUNTIME_BYTES = 8192;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 600000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 15000;
const SCHEMA_DEBOUNCE_MS = 300;
const MAX_PROMPT_BYTES = 65536;
const TOKEN = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const WORKBUDDY_PERMISSION_MODES = ['acceptEdits', 'bypassPermissions', 'default', 'plan', 'dontAsk', 'auto'];

class HubError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'HubError';
    if (typeof details.status === 'number') this.status = details.status;
    if (typeof details.code === 'string') this.code = details.code;
    if (details.payload !== undefined) this.payload = details.payload;
  }
}
const fail = (message, details) => new HubError(message, details);
const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError } : {}) });

function redactSecret(value, token) {
  let out = typeof value === 'string' ? value : '';
  if (typeof token === 'string' && token.length >= 8) out = out.split(token).join('[redacted]');
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[redacted]');
  return out;
}

function sanitizeHubValue(value, token, depth = 0) {
  if (depth > 6) return undefined;
  if (typeof value === 'string') {
    const safe = redactSecret(value, token);
    return safe.length > 4000 ? `${safe.slice(0, 4000)}...` : safe;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) {
    return value
      .slice(0, 100)
      .map((item) => sanitizeHubValue(item, token, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (/(?:token|api[_-]?key|secret|password|authorization|credential)/i.test(key)) continue;
      const safe = sanitizeHubValue(item, token, depth + 1);
      if (safe !== undefined) out[key] = safe;
    }
    return out;
  }
  return undefined;
}

function normalizeHubErrorPayload(parsed, token) {
  const sanitized = sanitizeHubValue(parsed, token);
  if (!sanitized || typeof sanitized !== 'object' || Array.isArray(sanitized)) return sanitized;
  const nested =
    sanitized.details && typeof sanitized.details === 'object' && !Array.isArray(sanitized.details)
      ? sanitized.details
      : undefined;
  return nested ? { ...nested, ...sanitized } : sanitized;
}

export function parseHubOptions(args) {
  const options = { dataDirectory: path.join(os.homedir(), '.gemini', 'antigravity') };
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '--data-dir' || !args[i + 1] || args[i + 1].startsWith('--'))
      throw fail('Usage: node scripts/hub-mcp-server.mjs [--data-dir DIRECTORY]');
    options.dataDirectory = path.resolve(args[++i]);
  }
  return options;
}

/** Read and validate `<dataDir>/hub/runtime.json` without following symlinks. */
export function readRuntime(dataDirectory) {
  const directory = path.join(dataDirectory, 'hub');
  const filename = path.join(directory, 'runtime.json');
  let fd;
  try {
    for (const entry of [dataDirectory, directory, filename]) {
      if (fs.lstatSync(entry).isSymbolicLink()) throw fail('Linked hub runtime state is not supported.');
    }
    fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_RUNTIME_BYTES) throw fail('Invalid hub runtime state.');
    const buffer = Buffer.alloc(MAX_RUNTIME_BYTES + 1);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (bytes > MAX_RUNTIME_BYTES) throw fail('Invalid hub runtime state.');
    const value = JSON.parse(buffer.subarray(0, bytes).toString('utf8'));
    if (
      value?.version !== 1 || typeof value.token !== 'string' || !TOKEN.test(value.token) ||
      typeof value.instance !== 'string' || !UUID.test(value.instance) ||
      !Number.isInteger(value.port) || value.port < 1 || value.port > 65535 ||
      !Number.isInteger(value.pid) || value.pid < 1
    ) throw fail('Invalid hub runtime state.');
    return value;
  } catch (error) {
    if (error instanceof HubError) throw error;
    if (error?.code === 'ENOENT') throw fail('The subagent hub is not running. Start Antigravity with the hub enabled.');
    throw fail('Cannot read valid hub runtime state.');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function requestJson(runtime, route, { signal, body, limit = MAX_RESPONSE_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(fail('Hub request cancelled or timed out.'));
    let settled = false;
    let response;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      if (error) reject(error); else resolve(value);
    };
    const req = http.request({
      hostname: '127.0.0.1', port: runtime.port, path: route,
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
    }, (res) => {
      response = res;
      if (res.statusCode !== 200) {
        const status = res.statusCode || 0;
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          const remaining = limit - size;
          if (remaining <= 0) return;
          chunks.push(chunk.length <= remaining ? chunk : chunk.subarray(0, remaining));
          size += Math.min(chunk.length, remaining);
        });
        res.on('end', () => {
          const rawText = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try { parsed = rawText ? JSON.parse(rawText) : undefined; } catch { parsed = undefined; }
          const isObject = parsed && typeof parsed === 'object' && !Array.isArray(parsed);
          const payload = isObject ? normalizeHubErrorPayload(parsed, runtime.token) : undefined;
          const rawMessage = isObject
            ? (typeof parsed.error === 'string' ? parsed.error : typeof parsed.message === 'string' ? parsed.message : undefined)
            : undefined;
          const safeMessage = rawMessage ? redactSecret(rawMessage, runtime.token) : '';
          const code = payload && typeof payload.code === 'string' && payload.code ? payload.code : undefined;
          const message = safeMessage
            ? `Hub request failed (HTTP ${status}): ${safeMessage}`
            : `Hub request failed (HTTP ${status}). Check that Antigravity is running with the hub enabled.`;
          finish(fail(message, { status, ...(code ? { code } : {}), ...(payload !== undefined ? { payload } : {}) }));
        });
        res.on('error', () => finish(fail('Hub response was interrupted.')));
        res.on('aborted', () => finish(fail('Hub response was interrupted.')));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > limit) { finish(fail('Hub response exceeds the allowed size.')); res.destroy(); req.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('end', () => {
        try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { finish(fail('Hub returned invalid JSON.')); }
      });
      res.on('error', () => finish(fail('Hub response was interrupted.')));
      res.on('aborted', () => finish(fail('Hub response was interrupted.')));
    });
    const abort = () => { finish(fail('Hub request cancelled or timed out.')); response?.destroy(); req.destroy(); };
    signal?.addEventListener('abort', abort, { once: true });
    req.on('error', () => finish(fail('Cannot reach the subagent hub. Start Antigravity with the hub enabled.')));
    if (signal?.aborted) abort(); else req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function fetchSnapshot(options, signal) {
  const runtime = readRuntime(options.dataDirectory);
  const snapshot = await requestJson(runtime, '/_hub/state', { signal, limit: MAX_STATE_BYTES });
  if (snapshot?.version !== 1 || typeof snapshot.state !== 'object') throw fail('Hub returned an unexpected state snapshot.');
  return { runtime, snapshot };
}

function validateArguments(name, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw fail('Tool arguments must be an object.');
  if (name === 'abort_subagent') {
    const allowed = ['task_id'];
    if (Object.keys(args).some((key) => !allowed.includes(key))) throw fail('Unsupported tool argument.');
    if (typeof args.task_id !== 'string' || !args.task_id.trim() || args.task_id.length > 256)
      throw fail('Provide the exact task_id returned by a previous hub call.');
    return;
  }
  const allowed = ['prompt', 'context', 'files', 'tier', 'engine', 'thinking_level', 'cwd', 'workbuddy_model', 'session_id', 'permission_mode'];
  if (Object.keys(args).some((key) => !allowed.includes(key))) throw fail('Unsupported tool argument. Credentials and URLs cannot be supplied.');
  if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw fail('Provide a non-empty prompt.');
  if (args.context !== undefined && typeof args.context !== 'string') throw fail('context must be a string.');
  if (args.files !== undefined && (!Array.isArray(args.files) || args.files.some((file) => typeof file !== 'string')))
    throw fail('files must be an array of absolute path strings.');
  for (const key of ['tier', 'engine', 'thinking_level', 'cwd', 'workbuddy_model', 'session_id', 'permission_mode']) {
    if (args[key] !== undefined && typeof args[key] !== 'string') throw fail(`${key} must be a string.`);
  }
  if (args.permission_mode !== undefined && !WORKBUDDY_PERMISSION_MODES.includes(args.permission_mode))
    throw fail(`permission_mode must be one of ${WORKBUDDY_PERMISSION_MODES.join(', ')}.`);
  if (Buffer.byteLength(args.prompt, 'utf8') + Buffer.byteLength(args.context || '', 'utf8') > MAX_PROMPT_BYTES)
    throw fail('Prompt and context together must not exceed 65536 UTF-8 bytes.');
}

function toolText(value, snapshot = null) {
  if (typeof value?.text !== 'string') throw fail('The hub returned no text result.');
  const parts = [value.text];
  if (typeof value?.metaLine === 'string' && value.metaLine.trim() && !value.text.includes(value.metaLine.trim())) {
    parts.push(value.metaLine.trim());
  }
  parts.push(formatHubRoutingStatus(snapshot, value));
  return textResult(parts.join('\n'));
}

function structuredErrorText(error, snapshot = null) {
  if (!(error instanceof HubError)) {
    return 'Hub delegation failed. Check that Antigravity is running with the hub enabled.';
  }
  if (typeof error.status !== 'number' && !error.payload) return error.message;
  const payload = error.payload && typeof error.payload === 'object' ? error.payload : {};
  const httpStatus = typeof error.status === 'number' ? error.status : 0;
  const body = {
    ok: false,
    error: error.message,
    ...(error.code ? { code: error.code } : {}),
    ...payload,
    http_status: httpStatus,
  };
  body.ok = false;
  body.error = error.message;
  if (error.code) body.code = error.code;
  if (httpStatus && typeof body.status !== 'number') body.status = httpStatus;
  if (snapshot) body.routing_status = formatHubRoutingStatus(snapshot);
  return JSON.stringify(body);
}

/**
 * Start the SSE watcher. Returns `{ close(), connectionCount }`.
 * Backoff doubles from 1s up to 15s and resets after a successful `ready` event.
 */
export function startEventWatcher(server, options, { onDirty } = {}) {
  let closed = false;
  let attempt = 0;
  let timer;
  let request;
  let debounce;
  const controller = new AbortController();
  const notify = () => {
    if (closed) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      if (closed) return;
      if (typeof onDirty === 'function') onDirty();
      try { void server.sendToolListChanged?.(); } catch { /* transport already closed */ }
    }, SCHEMA_DEBOUNCE_MS);
    debounce.unref?.();
  };

  const schedule = () => {
    if (closed) return;
    const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** attempt);
    attempt = Math.min(attempt + 1, 10);
    timer = setTimeout(connect, delay);
    timer.unref?.();
  };

  function connect() {
    if (closed) return;
    let runtime;
    try { runtime = readRuntime(options.dataDirectory); }
    catch { schedule(); return; }
    let buffer = '';
    request = http.request({
      hostname: '127.0.0.1', port: runtime.port, path: '/_hub/events', method: 'GET',
      headers: { Authorization: `Bearer ${runtime.token}`, Accept: 'text/event-stream' },
    }, (res) => {
      if (res.statusCode !== 200) { res.destroy(); schedule(); return; }
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        if (buffer.length > 65536) buffer = '';
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const event = /^event:\s*(.+)$/m.exec(frame)?.[1]?.trim();
          if (event === 'ready') attempt = 0;
          else if (event === 'schema_dirty') notify();
        }
      });
      res.on('end', () => { if (!closed) schedule(); });
      res.on('error', () => { if (!closed) schedule(); });
    });
    request.on('error', () => { if (!closed) schedule(); });
    request.end();
  }

  connect();
  return {
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(debounce);
      controller.abort();
      try { request?.destroy(); } catch { /* already destroyed */ }
    },
  };
}

export function createHubServer(options, { timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const server = new Server({ name: 'antigravity-subagent-hub', version: '1.0.0' }, {
    capabilities: { tools: { listChanged: true } },
    instructions: buildHubInstructions(null),
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    let snapshot = null;
    try {
      snapshot = (await fetchSnapshot(options, AbortSignal.timeout(5000))).snapshot;
    } catch { snapshot = null; } // Graceful offline fallback: advertise the unlocked schema.
    return { tools: buildHubTools(snapshot) };
  });

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    let snapshot = null;
    try {
      if (!['offload_fast_task', 'delegate_heavy_subagent', 'abort_subagent'].includes(params.name))
        throw fail('Unknown hub tool.');
      const args = params.arguments || {};
      validateArguments(params.name, args);
      const signals = [AbortSignal.timeout(Math.min(timeoutMs, REQUEST_TIMEOUT_MS))];
      if (extra?.signal) signals.push(extra.signal);
      const signal = AbortSignal.any(signals);
      const fetched = await fetchSnapshot(options, signal);
      const runtime = fetched.runtime;
      snapshot = fetched.snapshot;
      if (params.name === 'abort_subagent') {
        const result = await requestJson(runtime, '/_hub/abort', { signal, body: { task_id: args.task_id }, limit: 65536 });
        const text = JSON.stringify({ ok: Boolean(result?.ok), taskId: result?.taskId ?? args.task_id, status: result?.status ?? 'unknown' });
        return textResult(`${text}\n${formatHubRoutingStatus(snapshot)}`);
      }
      const route = params.name === 'offload_fast_task' ? '/_hub/offload' : '/_hub/delegate';
      const body = { ...args };
      return toolText(await requestJson(runtime, route, { signal, body }), snapshot);
    } catch (error) {
      return textResult(structuredErrorText(error, snapshot), true);
    }
  });

  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = parseHubOptions(process.argv.slice(2));
    const server = createHubServer(options);
    server.onerror = () => process.stderr.write('MCP protocol error.\n');
    const watcher = startEventWatcher(server, options);
    const close = () => { watcher.close(); void server.close(); };
    process.stdin.once('end', close);
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
    await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: MAX_RESPONSE_BYTES }));
  } catch (error) {
    process.stderr.write(`${error instanceof HubError ? error.message : 'Unable to start the subagent hub MCP server.'}\n`);
    process.exitCode = 1;
  }
}
