"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.ApiAgentError = void 0;
exports.applyThinkingLevel = applyThinkingLevel;
exports.packContextFiles = packContextFiles;
exports.runApiAgentTask = runApiAgentTask;
/**
 * API agent driver: thinking-level mapping, context packing, and a single
 * provider-agnostic chat completion call (Contract v1 §3-§4).
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const requestOptions_1 = require("../../proxy/requestOptions");
const contextCompactor_1 = require("../contextCompactor");
class ApiAgentError extends Error {
    constructor(code, message, options = {}) {
        super(message);
        this.name = 'ApiAgentError';
        this.code = code;
        if (options.status !== undefined)
            this.status = options.status;
        if (options.retryAfterSec !== undefined)
            this.retryAfterSec = options.retryAfterSec;
    }
}
exports.ApiAgentError = ApiAgentError;
// ───────────────────────────── Thinking mapping ─────────────────────────────
function setDotPath(target, dotted, value) {
    const parts = dotted.split('.').filter(Boolean);
    if (!parts.length)
        return;
    let cursor = target;
    for (let i = 0; i < parts.length - 1; i += 1) {
        const key = parts[i];
        const existing = cursor[key];
        if (!existing || typeof existing !== 'object' || Array.isArray(existing))
            cursor[key] = {};
        cursor = cursor[key];
    }
    cursor[parts[parts.length - 1]] = value;
}
/**
 * Apply a thinking level to a request body. Returns the (possibly new) model id
 * for `model_switch` mappings and mutates `body` for `field` mappings.
 *
 * For `api_format === 'google'`, `field` mappings are placed under
 * `generationConfig` (e.g. `thinkingConfig.thinkingBudget`) rather than at the
 * root of the body. For `api_format === 'openai'`, an `extra_body.` prefix is
 * stripped so the field lands at the root (OpenAI-compatible providers).
 */
function applyThinkingLevel(mapping, level, body, modelId, apiFormat = 'openai') {
    if (!mapping || mapping.kind === 'none')
        return modelId;
    if (mapping.kind === 'model_switch') {
        if (level === 'off')
            return mapping.off;
        if (level === 'low')
            return mapping.low ?? mapping.off;
        if (level === 'medium')
            return mapping.medium ?? mapping.high;
        return mapping.high;
    }
    const value = mapping.map[level];
    if (value === undefined)
        return modelId;
    let field = mapping.field;
    if (apiFormat === 'google') {
        // Google expects thinking config under generationConfig.
        field = field.replace(/^extra_body\./, '');
        if (!field.startsWith('generationConfig.'))
            field = `generationConfig.${field}`;
    }
    else {
        field = field.replace(/^extra_body\./, '');
    }
    setDotPath(body, field, value);
    return modelId;
}
// ───────────────────────────── Context packing ─────────────────────────────
const DEFAULT_CONTEXT_CAP = 192 * 1024;
const SECRET_NAME = /(^|[._-])(env|secret|secrets|key|keys|credential|credentials|token|tokens|pem|p12|pfx)([._-]|$)/i;
const SECRET_DIR = /(^|[\\/])(\.ssh|\.aws|\.gnupg|secrets?|credentials?|private)([\\/]|$)/i;
const BINARY_EXT = /\.(png|jpe?g|gif|bmp|webp|ico|pdf|zip|gz|tgz|tar|7z|rar|exe|dll|so|dylib|bin|woff2?|ttf|otf|mp[34]|mov|avi|wav|class|jar|wasm)$/i;
function isInside(root, candidate) {
    const rel = path.relative(root, candidate);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
function safeRealpath(file) {
    try {
        return fs.realpathSync(file);
    }
    catch {
        return undefined;
    }
}
function looksBinary(buffer) {
    const sample = buffer.subarray(0, 8000);
    for (const byte of sample)
        if (byte === 0)
            return true;
    return false;
}
/** True when any path segment (file or parent dir) looks secret-like. */
function isSecretPath(relativePath) {
    const normalized = relativePath.replace(/\\/g, '/');
    if (SECRET_DIR.test(normalized))
        return true;
    const segments = normalized.split('/').filter(Boolean);
    for (const segment of segments) {
        if (SECRET_NAME.test(segment))
            return true;
    }
    return false;
}
/**
 * Read and concatenate context files, bound to `cwd` (or process.cwd()), with a
 * byte cap. Rejects secret-like names (including parent directories such as
 * `secrets/`, `credentials/`, `.ssh/`, `.aws/`), binary files, and paths
 * escaping the root.
 */
function packContextFiles(files, options = {}) {
    if (!files || !files.length)
        return '';
    const root = safeRealpath(options.cwd ?? process.cwd()) ?? path.resolve(options.cwd ?? process.cwd());
    const cap = options.maxBytes ?? DEFAULT_CONTEXT_CAP;
    const chunks = [];
    let used = 0;
    for (const file of files) {
        if (used >= cap)
            break;
        const base = path.basename(file);
        if (BINARY_EXT.test(base))
            continue;
        const resolved = safeRealpath(path.resolve(root, file));
        if (!resolved || !isInside(root, resolved))
            continue;
        const relative = path.relative(root, resolved) || base;
        // Test the full normalized relative path (parents included), not just the basename.
        if (isSecretPath(relative))
            continue;
        let stat;
        try {
            stat = fs.statSync(resolved);
        }
        catch {
            continue;
        }
        if (!stat.isFile())
            continue;
        const remaining = cap - used;
        const readSize = Math.min(stat.size, remaining);
        let buffer;
        try {
            const fd = fs.openSync(resolved, 'r');
            try {
                buffer = Buffer.alloc(readSize);
                fs.readSync(fd, buffer, 0, readSize, 0);
            }
            finally {
                fs.closeSync(fd);
            }
        }
        catch {
            continue;
        }
        if (looksBinary(buffer))
            continue;
        const text = buffer.toString('utf8');
        used += Buffer.byteLength(text, 'utf8');
        const label = relative.replace(/\\/g, '/');
        chunks.push(`--- ${label} ---\n${text}`);
    }
    return chunks.join('\n\n');
}
function buildBody(format, modelId, prompt, context) {
    const userText = context ? `${context}\n\n${prompt}` : prompt;
    if (format === 'anthropic') {
        return {
            model: modelId,
            max_tokens: 4096,
            messages: [{ role: 'user', content: userText }],
        };
    }
    if (format === 'google') {
        return {
            contents: [{ role: 'user', parts: [{ text: userText }] }],
            generationConfig: {},
        };
    }
    return {
        model: modelId,
        messages: [{ role: 'user', content: userText }],
    };
}
function toWireMessage(message) {
    const wire = {
        role: message.role,
        content: message.content ?? '',
    };
    if (typeof message.name === 'string' && message.name)
        wire.name = message.name;
    if (typeof message.tool_call_id === 'string' && message.tool_call_id) {
        wire.tool_call_id = message.tool_call_id;
    }
    if (Array.isArray(message.tool_calls))
        wire.tool_calls = message.tool_calls;
    if (typeof message.target === 'string' && message.target)
        wire.target = message.target;
    return wire;
}
function messageTextForProvider(message) {
    if (typeof message.content === 'string')
        return message.content;
    if (Array.isArray(message.content)) {
        const parts = [];
        for (const item of message.content) {
            if (typeof item === 'string') {
                parts.push(item);
            }
            else if (item && typeof item === 'object') {
                const block = item;
                if (typeof block.text === 'string')
                    parts.push(block.text);
                else if (typeof block.content === 'string')
                    parts.push(block.content);
            }
        }
        return parts.join('\n');
    }
    return (0, contextCompactor_1.stringifyValue)(message.content);
}
function buildMessagesBody(format, modelId, messages) {
    const systemTexts = [];
    const conversational = [];
    for (const message of messages) {
        const role = String(message.role || '').toLowerCase();
        if (role === 'system' || role === 'developer') {
            const text = messageTextForProvider(message);
            if (text)
                systemTexts.push(text);
        }
        else {
            conversational.push(message);
        }
    }
    if (format === 'anthropic') {
        return {
            model: modelId,
            max_tokens: 4096,
            ...(systemTexts.length ? { system: systemTexts.join('\n\n') } : {}),
            messages: conversational.map((message) => ({
                role: message.role === 'assistant' ? 'assistant' : 'user',
                content: messageTextForProvider(message),
            })),
        };
    }
    if (format === 'google') {
        return {
            contents: conversational.map((message) => ({
                role: message.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: messageTextForProvider(message) }],
            })),
            generationConfig: {},
            ...(systemTexts.length
                ? { systemInstruction: { parts: [{ text: systemTexts.join('\n\n') }] } }
                : {}),
        };
    }
    return {
        model: modelId,
        messages: messages.map(toWireMessage),
    };
}
function endpointFor(provider, format, modelId) {
    const base = (provider.base_url || '').replace(/\/+$/, '');
    if (format === 'anthropic')
        return `${base}/v1/messages`;
    if (format === 'google')
        return `${base}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`;
    return `${base}/chat/completions`;
}
function headersFor(provider, format, apiKey) {
    const headers = { 'content-type': 'application/json' };
    if (format === 'anthropic') {
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
    }
    else if (format === 'google') {
        headers['x-goog-api-key'] = apiKey;
    }
    else {
        headers.authorization = `Bearer ${apiKey}`;
    }
    return headers;
}
function parseUsage(format, json) {
    if (format === 'anthropic') {
        const usage = json.usage;
        if (!usage)
            return undefined;
        return {
            input: Number(usage.input_tokens) || 0,
            output: Number(usage.output_tokens) || 0,
            ...(typeof usage.cache_read_input_tokens === 'number' ? { cached: usage.cache_read_input_tokens } : {}),
        };
    }
    if (format === 'google') {
        const usage = json.usageMetadata;
        if (!usage)
            return undefined;
        return {
            input: Number(usage.promptTokenCount) || 0,
            output: Number(usage.candidatesTokenCount) || 0,
            ...(typeof usage.cachedContentTokenCount === 'number' ? { cached: usage.cachedContentTokenCount } : {}),
            ...(typeof usage.thoughtsTokenCount === 'number' ? { reasoning: usage.thoughtsTokenCount } : {}),
        };
    }
    const usage = json.usage;
    if (!usage)
        return undefined;
    return {
        input: Number(usage.prompt_tokens) || 0,
        output: Number(usage.completion_tokens) || 0,
        ...(typeof usage.prompt_tokens_details === 'object' && usage.prompt_tokens_details
            ? { cached: Number(usage.prompt_tokens_details.cached_tokens) || 0 }
            : {}),
        ...(typeof usage.completion_tokens_details === 'object' && usage.completion_tokens_details
            ? { reasoning: Number(usage.completion_tokens_details.reasoning_tokens) || 0 }
            : {}),
    };
}
function extractText(format, json) {
    if (format === 'anthropic') {
        const content = json.content;
        return (content ?? [])
            .filter((part) => part.type === 'text' && typeof part.text === 'string')
            .map((part) => part.text)
            .join('');
    }
    if (format === 'google') {
        const candidates = json.candidates;
        const parts = candidates?.[0]?.content?.parts;
        return (parts ?? [])
            .filter((part) => typeof part.text === 'string')
            .map((part) => part.text)
            .join('');
    }
    const choices = json.choices;
    const message = choices?.[0]?.message;
    return typeof message?.content === 'string' ? message.content : '';
}
function collectRateLimit(headers) {
    const out = {};
    headers.forEach((value, key) => {
        if (key.toLowerCase().startsWith('x-ratelimit-'))
            out[key.toLowerCase()] = value;
    });
    return Object.keys(out).length ? out : undefined;
}
function classifyStatus(status) {
    if (status === 429)
        return 'rate_limit';
    if (status === 402)
        return 'quota_exhausted';
    if (status === 408)
        return 'timeout';
    if (status === 413)
        return 'context';
    return 'http';
}
/** Run a single API-agent completion. Never includes the API key in errors. */
async function runApiAgentTask(options) {
    const { provider, model, apiKey, prompt, context, thinkingLevel, signal } = options;
    const format = provider.api_format ?? 'openai';
    if (!provider.base_url)
        throw new ApiAgentError('config', `Provider ${provider.id} has no base_url.`);
    // Contract UI v3.6 §1 — fold tool outputs, run 4-layer compaction and inject
    // the concise return directive for multi-turn API driver turns.
    const compactionConfig = (0, contextCompactor_1.normalizeCompactionConfig)(options.compaction ?? {});
    let body;
    let finalMessages;
    let compactionCount = 0;
    let savedTokensEst = 0;
    let compactionPhase = 'none';
    if (Array.isArray(options.messages) && options.messages.length > 0) {
        const originalMessages = options.messages.map((message) => ({ ...message }));
        const beforeFoldTokens = (0, contextCompactor_1.estimateMessagesTokens)(originalMessages);
        const folded = (0, contextCompactor_1.foldMessageToolOutputs)(originalMessages, {
            maxChars: compactionConfig.toolOutputMaxChars,
            maxLines: contextCompactor_1.DEFAULT_TOOL_OUTPUT_MAX_LINES,
        });
        const compaction = await (0, contextCompactor_1.compactMessagesIfNeeded)(folded.messages, {
            config: compactionConfig,
            ...(options.summarize ? { summarize: options.summarize } : {}),
        });
        let nextMessages = compaction.messages;
        if (options.injectReturnDirective !== false) {
            nextMessages = (0, contextCompactor_1.injectCompactReturnDirective)(nextMessages, {
                maxTokens: contextCompactor_1.DEFAULT_COMPACT_RETURN_MAX_TOKENS,
            });
        }
        finalMessages = nextMessages;
        const afterTokens = (0, contextCompactor_1.estimateMessagesTokens)(nextMessages);
        compactionCount = compaction.compactionCount + folded.foldedCount;
        compactionPhase = compaction.phase;
        savedTokensEst = Math.max(compaction.savedTokensEst + folded.savedTokensEst, Math.max(0, beforeFoldTokens - afterTokens));
        body = buildMessagesBody(format, model.id, nextMessages);
    }
    else {
        const singleMessages = [
            { role: 'user', content: context ? `${context}\n\n${prompt}` : prompt },
        ];
        const compaction = await (0, contextCompactor_1.compactMessagesIfNeeded)(singleMessages, {
            config: compactionConfig,
            ...(options.summarize ? { summarize: options.summarize } : {}),
        });
        compactionCount = compaction.compactionCount;
        savedTokensEst = compaction.savedTokensEst;
        compactionPhase = compaction.phase;
        if (options.injectReturnDirective === true) {
            const directivePrompt = (0, contextCompactor_1.buildCompactReturnDirective)({ prompt });
            body = buildBody(format, model.id, directivePrompt, context);
        }
        else {
            body = buildBody(format, model.id, prompt, context);
        }
    }
    const effectiveModel = thinkingLevel
        ? applyThinkingLevel(provider.thinking_mapping, thinkingLevel, body, model.id, format)
        : model.id;
    if (effectiveModel !== model.id)
        body.model = effectiveModel;
    const doFetch = options.fetch ?? fetch;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
        if (signal.aborted)
            throw new ApiAgentError('aborted', 'Request aborted.');
        signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = options.timeoutMs ? setTimeout(() => controller.abort(), options.timeoutMs) : undefined;
    timer?.unref?.();
    let response;
    try {
        response = await doFetch(endpointFor(provider, format, effectiveModel), {
            method: 'POST',
            headers: headersFor(provider, format, apiKey),
            body: JSON.stringify(body),
            signal: controller.signal,
        });
    }
    catch (error) {
        if (signal?.aborted)
            throw new ApiAgentError('aborted', 'Request aborted.');
        if (controller.signal.aborted)
            throw new ApiAgentError('timeout', 'Request timed out.');
        const message = error instanceof Error ? error.message : 'Network error';
        throw new ApiAgentError('network', message);
    }
    finally {
        if (timer)
            clearTimeout(timer);
        if (signal)
            signal.removeEventListener('abort', onAbort);
    }
    if (!response.ok) {
        const retryAfterSec = Math.ceil((0, requestOptions_1.parseRetryAfter)(response.headers.get('retry-after') ?? undefined) / 1000);
        let detail = '';
        try {
            detail = (await response.text()).slice(0, 500);
        }
        catch {
            /* ignore body read errors */
        }
        throw new ApiAgentError(classifyStatus(response.status), `HTTP ${response.status}${detail ? `: ${detail}` : ''}`, {
            status: response.status,
            ...(retryAfterSec > 0 ? { retryAfterSec } : {}),
        });
    }
    let json;
    try {
        json = (await response.json());
    }
    catch {
        throw new ApiAgentError('http', 'Invalid JSON response from provider.', { status: response.status });
    }
    const parsed = { text: extractText(format, json), usage: parseUsage(format, json) };
    return {
        text: parsed.text,
        model: effectiveModel,
        ...(parsed.usage ? { usage: parsed.usage } : {}),
        ...(collectRateLimit(response.headers) ? { rateLimit: collectRateLimit(response.headers) } : {}),
        compactionCount,
        savedTokensEst,
        compactionPhase,
        ...(finalMessages ? { messages: finalMessages } : {}),
    };
}
//# sourceMappingURL=apiAgent.js.map