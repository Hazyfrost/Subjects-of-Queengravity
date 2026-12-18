"use strict";
/**
 * Contract UI v3.6 §1 — 4-Layer Context Compactor & Anti-Stutter Engine.
 *
 * Pure Node stdlib only; no I/O, no Electron.
 *
 * Layers:
 *   1. Fast token estimate (utf8 bytes / 3.2) with high/low watermark hysteresis
 *      so turns below `highWaterTokens` are returned untouched for 100% KV
 *      prompt-cache prefix preservation.
 *   2. Deterministic tool-output folding (`foldToolOutput`) + Phase A
 *      single-line tombstones for middle tool messages (0 LLM tokens).
 *   3. Phase B lightweight semantic summary (`max_tokens: 600`, `8000ms`
 *      timeout) wrapped in `<compacted_context>`, with graceful fallback to
 *      Phase A + dropping oldest middle turns.
 *   4. Concise return directive + zero-body SSE/history guard utilities.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.DEFAULT_CONTEXT_COMPACTION_CONFIG = exports.COMPACTED_CONTEXT_SECTIONS = exports.DEFAULT_COMPACT_RETURN_MAX_TOKENS = exports.DEFAULT_SEMANTIC_SUMMARY_TIMEOUT_MS = exports.DEFAULT_SEMANTIC_SUMMARY_MAX_TOKENS = exports.DEFAULT_MAX_LINE_CHARS = exports.DEFAULT_TOOL_OUTPUT_TAIL_LINES = exports.DEFAULT_TOOL_OUTPUT_HEAD_LINES = exports.DEFAULT_TOOL_OUTPUT_MAX_LINES = exports.DEFAULT_TOOL_OUTPUT_MAX_CHARS = exports.DEFAULT_TOKEN_DIVISOR = void 0;
exports.normalizeCompactionConfig = normalizeCompactionConfig;
exports.createDefaultCompactionConfig = createDefaultCompactionConfig;
exports.estimateTokens = estimateTokens;
exports.stringifyValue = stringifyValue;
exports.estimateMessageTokens = estimateMessageTokens;
exports.estimateMessagesTokens = estimateMessagesTokens;
exports.stripAnsi = stripAnsi;
exports.foldToolOutput = foldToolOutput;
exports.buildToolTombstone = buildToolTombstone;
exports.foldMessageToolOutputs = foldMessageToolOutputs;
exports.compactMessagesIfNeeded = compactMessagesIfNeeded;
exports.buildCompactReturnDirective = buildCompactReturnDirective;
exports.injectCompactReturnDirective = injectCompactReturnDirective;
exports.isRawStreamJsonChunk = isRawStreamJsonChunk;
exports.sanitizeHistoryLogLine = sanitizeHistoryLogLine;
exports.sanitizeZeroBodyPayload = sanitizeZeroBodyPayload;
exports.DEFAULT_TOKEN_DIVISOR = 3.2;
exports.DEFAULT_TOOL_OUTPUT_MAX_CHARS = 3200;
exports.DEFAULT_TOOL_OUTPUT_MAX_LINES = 80;
exports.DEFAULT_TOOL_OUTPUT_HEAD_LINES = 30;
exports.DEFAULT_TOOL_OUTPUT_TAIL_LINES = 50;
exports.DEFAULT_MAX_LINE_CHARS = 1000;
exports.DEFAULT_SEMANTIC_SUMMARY_MAX_TOKENS = 600;
exports.DEFAULT_SEMANTIC_SUMMARY_TIMEOUT_MS = 8000;
exports.DEFAULT_COMPACT_RETURN_MAX_TOKENS = 800;
exports.COMPACTED_CONTEXT_SECTIONS = [
    '已修改文件与关键改动',
    '已验证事实与测试结论',
    '当前阻塞点与下一步待办',
];
exports.DEFAULT_CONTEXT_COMPACTION_CONFIG = Object.freeze({
    enabled: true,
    highWaterTokens: 28000,
    lowWaterTokens: 12000,
    preserveRecentMessages: 6,
    toolOutputMaxChars: exports.DEFAULT_TOOL_OUTPUT_MAX_CHARS,
    cliSegmentMaxTurns: 12,
    semanticSummaryEnabled: true,
});
function positiveNumber(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}
function positiveInt(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 1
        ? Math.floor(value)
        : fallback;
}
function nonNegativeInt(value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? Math.floor(value)
        : fallback;
}
/**
 * Merge an untrusted/partial compaction config object onto safe defaults.
 */
function normalizeCompactionConfig(raw, base = {}) {
    const defaults = { ...exports.DEFAULT_CONTEXT_COMPACTION_CONFIG, ...base };
    const highWaterTokens = positiveNumber(defaults.highWaterTokens, exports.DEFAULT_CONTEXT_COMPACTION_CONFIG.highWaterTokens);
    const rawLow = positiveNumber(defaults.lowWaterTokens, exports.DEFAULT_CONTEXT_COMPACTION_CONFIG.lowWaterTokens);
    const normalizedDefaults = {
        enabled: typeof defaults.enabled === 'boolean' ? defaults.enabled : exports.DEFAULT_CONTEXT_COMPACTION_CONFIG.enabled,
        highWaterTokens,
        lowWaterTokens: Math.min(rawLow, highWaterTokens),
        preserveRecentMessages: nonNegativeInt(defaults.preserveRecentMessages, exports.DEFAULT_CONTEXT_COMPACTION_CONFIG.preserveRecentMessages),
        toolOutputMaxChars: positiveInt(defaults.toolOutputMaxChars, exports.DEFAULT_CONTEXT_COMPACTION_CONFIG.toolOutputMaxChars),
        cliSegmentMaxTurns: positiveInt(defaults.cliSegmentMaxTurns, exports.DEFAULT_CONTEXT_COMPACTION_CONFIG.cliSegmentMaxTurns),
        semanticSummaryEnabled: typeof defaults.semanticSummaryEnabled === 'boolean'
            ? defaults.semanticSummaryEnabled
            : exports.DEFAULT_CONTEXT_COMPACTION_CONFIG.semanticSummaryEnabled,
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return normalizedDefaults;
    }
    const r = raw;
    const nextHigh = typeof r.highWaterTokens === 'number' && Number.isFinite(r.highWaterTokens) && r.highWaterTokens > 0
        ? r.highWaterTokens
        : normalizedDefaults.highWaterTokens;
    const nextLowCandidate = typeof r.lowWaterTokens === 'number' && Number.isFinite(r.lowWaterTokens) && r.lowWaterTokens > 0
        ? r.lowWaterTokens
        : normalizedDefaults.lowWaterTokens;
    return {
        enabled: typeof r.enabled === 'boolean' ? r.enabled : normalizedDefaults.enabled,
        highWaterTokens: nextHigh,
        lowWaterTokens: Math.min(nextLowCandidate, nextHigh),
        preserveRecentMessages: typeof r.preserveRecentMessages === 'number' &&
            Number.isFinite(r.preserveRecentMessages) &&
            r.preserveRecentMessages >= 0
            ? Math.floor(r.preserveRecentMessages)
            : normalizedDefaults.preserveRecentMessages,
        toolOutputMaxChars: typeof r.toolOutputMaxChars === 'number' &&
            Number.isFinite(r.toolOutputMaxChars) &&
            r.toolOutputMaxChars >= 1
            ? Math.floor(r.toolOutputMaxChars)
            : normalizedDefaults.toolOutputMaxChars,
        cliSegmentMaxTurns: typeof r.cliSegmentMaxTurns === 'number' &&
            Number.isFinite(r.cliSegmentMaxTurns) &&
            r.cliSegmentMaxTurns >= 1
            ? Math.floor(r.cliSegmentMaxTurns)
            : normalizedDefaults.cliSegmentMaxTurns,
        semanticSummaryEnabled: typeof r.semanticSummaryEnabled === 'boolean'
            ? r.semanticSummaryEnabled
            : normalizedDefaults.semanticSummaryEnabled,
    };
}
function createDefaultCompactionConfig(overrides = {}) {
    return normalizeCompactionConfig(overrides);
}
function extractConfigOverrides(opts) {
    const out = {};
    if (typeof opts.enabled === 'boolean')
        out.enabled = opts.enabled;
    if (typeof opts.highWaterTokens === 'number')
        out.highWaterTokens = opts.highWaterTokens;
    if (typeof opts.lowWaterTokens === 'number')
        out.lowWaterTokens = opts.lowWaterTokens;
    if (typeof opts.preserveRecentMessages === 'number')
        out.preserveRecentMessages = opts.preserveRecentMessages;
    if (typeof opts.toolOutputMaxChars === 'number')
        out.toolOutputMaxChars = opts.toolOutputMaxChars;
    if (typeof opts.cliSegmentMaxTurns === 'number')
        out.cliSegmentMaxTurns = opts.cliSegmentMaxTurns;
    if (typeof opts.semanticSummaryEnabled === 'boolean')
        out.semanticSummaryEnabled = opts.semanticSummaryEnabled;
    return out;
}
// ───────────────────────────── Token estimation ─────────────────────────────
/** Fast token estimate: `Math.ceil(utf8Bytes / 3.2)`. */
function estimateTokens(text) {
    if (typeof text !== 'string' || text.length === 0)
        return 0;
    return Math.ceil(Buffer.byteLength(text, 'utf8') / exports.DEFAULT_TOKEN_DIVISOR);
}
function stringifyValue(value) {
    if (typeof value === 'string')
        return value;
    if (value === undefined || value === null)
        return '';
    try {
        return JSON.stringify(value);
    }
    catch {
        return String(value);
    }
}
function messageCoreText(message) {
    if (!message || typeof message !== 'object')
        return '';
    if (typeof message.content === 'string')
        return message.content;
    if (message.content !== undefined)
        return stringifyValue(message.content);
    const rest = { ...message };
    delete rest.role;
    return stringifyValue(rest);
}
function estimateMessageTokens(message) {
    return estimateTokens(messageCoreText(message));
}
function estimateMessagesTokens(messages) {
    if (!Array.isArray(messages) || messages.length === 0)
        return 0;
    let total = 0;
    for (const message of messages)
        total += estimateMessageTokens(message);
    return total;
}
// ───────────────────────────── Tool-output folding ─────────────────────────────
function stripAnsi(text) {
    if (typeof text !== 'string' || !text)
        return '';
    return text
        .replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g, '')
        .replace(/\u001B[@-Z\\-_]/g, '');
}
function foldMiddlePlaceholder(omittedLines, omittedChars) {
    return `\n... [已自动折叠中间 ${omittedLines} 行 / ${omittedChars} 字符以节省上下文；如需细节请按行号范围分段读取] ...\n`;
}
/**
 * Fold potentially huge tool output while keeping head/tail context:
 *  - Strip ANSI escape codes.
 *  - Truncate single minified/base64 lines >1000 chars with
 *    `[minified/binary content truncated]`.
 *  - If > `toolOutputMaxChars` (default 3200) or >80 lines, keep first 30 +
 *    last 50 lines with a middle placeholder.
 */
function foldToolOutput(text, opts = {}) {
    if (typeof text !== 'string' || !text)
        return '';
    const maxChars = Math.max(256, Math.floor(opts.maxChars ?? opts.toolOutputMaxChars ?? exports.DEFAULT_TOOL_OUTPUT_MAX_CHARS));
    const maxLines = Math.max(10, Math.floor(opts.maxLines ?? exports.DEFAULT_TOOL_OUTPUT_MAX_LINES));
    const maxLineLength = Math.max(64, Math.floor(opts.maxLineLength ?? exports.DEFAULT_MAX_LINE_CHARS));
    const firstLines = Math.max(1, Math.floor(opts.firstLines ?? exports.DEFAULT_TOOL_OUTPUT_HEAD_LINES));
    const lastLines = Math.max(1, Math.floor(opts.lastLines ?? exports.DEFAULT_TOOL_OUTPUT_TAIL_LINES));
    const stripped = stripAnsi(text);
    let lines = stripped.split('\n');
    lines = lines.map((line) => {
        if (line.length > maxLineLength) {
            return `${line.slice(0, maxLineLength)} [minified/binary content truncated]`;
        }
        return line;
    });
    const normalized = lines.join('\n');
    const charLen = normalized.length;
    const byteLen = Buffer.byteLength(normalized, 'utf8');
    if (lines.length <= maxLines && charLen <= maxChars && byteLen <= maxChars) {
        return normalized;
    }
    // Line-based fold: keep first 30 + last 50 lines with middle placeholder.
    if (lines.length > maxLines) {
        const head = lines.slice(0, firstLines);
        const tailCount = Math.min(lastLines, Math.max(0, lines.length - head.length));
        const tail = tailCount > 0 ? lines.slice(lines.length - tailCount) : [];
        const middle = lines.slice(head.length, lines.length - tailCount);
        const omittedLines = middle.length;
        const omittedChars = middle.join('\n').length;
        const placeholder = foldMiddlePlaceholder(omittedLines, omittedChars);
        const headText = head.join('\n');
        const tailText = tail.join('\n');
        const folded = `${headText}${placeholder}${tailText}`;
        if (folded.length <= maxChars && Buffer.byteLength(folded, 'utf8') <= maxChars) {
            return folded;
        }
        // Even after keeping head/tail lines the result exceeds maxChars: trim
        // excess chars from the retained head/tail while keeping the placeholder
        // (and its omitted middle counts) exact.
        let headPart = headText;
        let tailPart = tailText;
        let shrunk = `${headPart}${placeholder}${tailPart}`;
        let trimGuard = 0;
        while ((shrunk.length > maxChars || Buffer.byteLength(shrunk, 'utf8') > maxChars) &&
            (headPart.length > 0 || tailPart.length > 0) &&
            trimGuard < 16) {
            trimGuard += 1;
            const excess = Math.max(1, Math.max(shrunk.length - maxChars, Buffer.byteLength(shrunk, 'utf8') - maxChars));
            const shrink = Math.max(8, Math.ceil(excess / 2));
            const newHeadLen = Math.max(0, headPart.length - Math.ceil(shrink * 0.4));
            const newTailLen = Math.max(0, tailPart.length - Math.floor(shrink * 0.6));
            headPart = newHeadLen > 0 ? headPart.slice(0, newHeadLen) : '';
            tailPart = newTailLen > 0 ? tailPart.slice(tailPart.length - newTailLen) : '';
            shrunk = `${headPart}${placeholder}${tailPart}`;
        }
        return shrunk;
    }
    // Char/byte-based fold (e.g. a few very long lines below the 80-line cap).
    return foldByCharBudget(normalized, maxChars);
}
function foldByCharBudget(fullText, maxChars, forcedHead, forcedTail, forcedPlaceholder) {
    const placeholderLen = forcedPlaceholder
        ? forcedPlaceholder.length
        : foldMiddlePlaceholder(999999, 9999999).length;
    const available = Math.max(32, maxChars - placeholderLen - 4);
    const headBudget = Math.max(16, Math.floor(available * 0.55));
    const tailBudget = Math.max(16, available - headBudget);
    let headText = forcedHead !== undefined ? forcedHead : fullText.slice(0, headBudget);
    let tailText = forcedTail !== undefined ? forcedTail : fullText.slice(Math.max(0, fullText.length - tailBudget));
    let removed = forcedHead !== undefined || forcedTail !== undefined
        ? fullText
        : fullText.slice(headBudget, Math.max(headBudget, fullText.length - tailBudget));
    if (forcedHead !== undefined || forcedTail !== undefined) {
        // Trim head/tail proportionally if forced pieces alone exceed budget.
        if (headText.length > headBudget)
            headText = `${headText.slice(0, headBudget)}…`;
        if (tailText.length > tailBudget)
            tailText = `…${tailText.slice(tailText.length - tailBudget)}`;
        removed = fullText;
    }
    else {
        // Handle surrogate pairs minimally so we do not leave broken halves.
        headText = safeHeadSlice(fullText, headBudget);
        tailText = safeTailSlice(fullText, tailBudget);
        const tailStart = Math.max(headText.length, fullText.length - tailText.length);
        removed = fullText.slice(headText.length, tailStart);
    }
    // Re-check byte length for multibyte content; shrink head/tail if needed.
    let placeholder = forcedPlaceholder ?? foldMiddlePlaceholder(countNewlines(removed), removed.length);
    let combined = `${headText}${placeholder}${tailText}`;
    let guard = 0;
    while (Buffer.byteLength(combined, 'utf8') > maxChars && guard < 4 && (headText.length > 0 || tailText.length > 0)) {
        guard += 1;
        const excess = Buffer.byteLength(combined, 'utf8') - maxChars;
        const shrink = Math.max(8, Math.ceil(excess / 2));
        const newHeadLen = Math.max(0, headText.length - Math.ceil(shrink * 0.5));
        const newTailLen = Math.max(0, tailText.length - Math.floor(shrink * 0.5));
        headText = headText.slice(0, newHeadLen);
        tailText = newTailLen > 0 ? tailText.slice(tailText.length - newTailLen) : '';
        placeholder = forcedPlaceholder ?? foldMiddlePlaceholder(countNewlines(removed), removed.length);
        combined = `${headText}${placeholder}${tailText}`;
    }
    return combined;
}
function countNewlines(text) {
    if (!text)
        return 0;
    let count = 0;
    for (let i = 0; i < text.length; i += 1) {
        if (text.charCodeAt(i) === 10)
            count += 1;
    }
    return count;
}
function safeHeadSlice(text, max) {
    let slice = text.slice(0, Math.max(0, max));
    const lastCode = slice.charCodeAt(slice.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff)
        slice = slice.slice(0, -1);
    return slice;
}
function safeTailSlice(text, max) {
    if (max <= 0)
        return '';
    let slice = text.slice(Math.max(0, text.length - max));
    const firstCode = slice.charCodeAt(0);
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff)
        slice = slice.slice(1);
    return slice;
}
// ───────────────────────────── Tool tombstones & folding ─────────────────────────────
function buildToolTombstone(toolName, targetArg, status, origTokens) {
    const safeName = (toolName || 'tool').replace(/\s+/g, ' ').trim() || 'tool';
    const safeTarget = (targetArg || '').replace(/\s+/g, ' ').trim();
    const safeStatus = (status || 'ok').replace(/\s+/g, ' ').trim() || 'ok';
    return `[Compacted Tool Result: ${safeName}(${safeTarget}) -> ${safeStatus}, ~${origTokens} tokens]`;
}
function extractTextFromContent(content) {
    if (typeof content === 'string')
        return content;
    if (Array.isArray(content)) {
        const parts = [];
        for (const item of content) {
            if (typeof item === 'string') {
                parts.push(item);
            }
            else if (item && typeof item === 'object') {
                const obj = item;
                if (typeof obj.text === 'string')
                    parts.push(obj.text);
                else if (typeof obj.content === 'string')
                    parts.push(obj.content);
            }
        }
        return parts.length ? parts.join('') : undefined;
    }
    if (content && typeof content === 'object') {
        const obj = content;
        if (typeof obj.content === 'string')
            return obj.content;
        if (typeof obj.text === 'string')
            return obj.text;
    }
    return undefined;
}
function isToolResultBlock(block) {
    if (!block || typeof block !== 'object')
        return false;
    const b = block;
    if (b.type === 'tool_result' || b.type === 'function_response' || b.type === 'tool-response')
        return true;
    return b.role === 'tool' && b.result !== undefined;
}
function isToolMessage(message) {
    if (!message || typeof message !== 'object')
        return false;
    const role = String(message.role || '').toLowerCase();
    if (role === 'tool' || role === 'function')
        return true;
    if (Array.isArray(message.content) && message.content.some(isToolResultBlock))
        return true;
    return false;
}
/**
 * Layer 2 input hygiene: fold oversized tool outputs inside a message list.
 * Never mutates input objects; returns the original array when nothing changed.
 */
function foldMessageToolOutputs(messages, opts = {}) {
    if (!Array.isArray(messages) || messages.length === 0) {
        return { messages, foldedCount: 0, savedTokensEst: 0, changed: false };
    }
    let foldedCount = 0;
    let savedTokensEst = 0;
    let changed = false;
    const out = messages.map((message) => {
        if (!message || typeof message !== 'object')
            return message;
        const role = String(message.role || '').toLowerCase();
        if (role === 'tool' || role === 'function') {
            const rawText = extractTextFromContent(message.content) ?? stringifyValue(message.content);
            const folded = foldToolOutput(rawText, opts);
            if (folded !== rawText) {
                changed = true;
                foldedCount += 1;
                savedTokensEst += Math.max(0, estimateTokens(rawText) - estimateTokens(folded));
                return { ...message, content: folded, compacted: true, compactionPhase: 'A' };
            }
            return message;
        }
        if (Array.isArray(message.content) && message.content.some(isToolResultBlock)) {
            let blockChanged = false;
            let messageSaved = 0;
            const nextContent = message.content.map((block) => {
                if (!isToolResultBlock(block))
                    return block;
                const rawText = extractTextFromContent(block.content) ??
                    (block.response !== undefined ? stringifyValue(block.response) : '');
                const folded = foldToolOutput(rawText, opts);
                if (folded !== rawText) {
                    blockChanged = true;
                    foldedCount += 1;
                    messageSaved += Math.max(0, estimateTokens(rawText) - estimateTokens(folded));
                    return {
                        ...block,
                        content: folded,
                        ...(block.response !== undefined ? { response: folded } : {}),
                        compacted: true,
                    };
                }
                return block;
            });
            if (blockChanged) {
                changed = true;
                savedTokensEst += messageSaved;
                return { ...message, content: nextContent, compacted: true, compactionPhase: 'A' };
            }
        }
        return message;
    });
    return {
        messages: changed ? out : messages,
        foldedCount,
        savedTokensEst,
        changed,
    };
}
function extractToolNameAndTarget(message, prevAssistant) {
    let toolName = (typeof message.toolName === 'string' && message.toolName) ||
        (typeof message.name === 'string' && message.name) ||
        '';
    let targetArg = '';
    let status = typeof message.status === 'string' && message.status ? message.status : '';
    if (typeof message.target === 'string')
        targetArg = message.target;
    else if (typeof message.targetArg === 'string')
        targetArg = message.targetArg;
    if (message.metadata && typeof message.metadata === 'object') {
        const md = message.metadata;
        if (!targetArg && typeof md.target === 'string')
            targetArg = md.target;
        if (!targetArg && typeof md.path === 'string')
            targetArg = md.path;
        if (!status && typeof md.status === 'string')
            status = md.status;
    }
    if (Array.isArray(message.content)) {
        for (const item of message.content) {
            if (!item || typeof item !== 'object')
                continue;
            const b = item;
            if (!toolName && typeof b.name === 'string' && b.name)
                toolName = b.name;
            if (!toolName && typeof b.tool_name === 'string' && b.tool_name)
                toolName = b.tool_name;
            const input = b.input && typeof b.input === 'object' && !Array.isArray(b.input)
                ? b.input
                : b;
            if (!targetArg) {
                for (const key of ['target', 'file_path', 'path', 'command', 'url', 'query', 'pattern', 'args']) {
                    const val = input[key];
                    if (typeof val === 'string' && val) {
                        targetArg = val;
                        break;
                    }
                }
            }
            if (!status && b.is_error === true)
                status = 'error';
            if (!status && b.status === 'error')
                status = 'error';
        }
    }
    // Lookup matching assistant tool_call by tool_call_id/name.
    if (prevAssistant && Array.isArray(prevAssistant.tool_calls)) {
        const callId = typeof message.tool_call_id === 'string' ? message.tool_call_id : undefined;
        const matched = (callId
            ? prevAssistant.tool_calls.find((c) => c && typeof c === 'object' && c.id === callId)
            : undefined) ??
            prevAssistant.tool_calls.find((c) => c &&
                typeof c === 'object' &&
                ((typeof toolName === 'string' && toolName && (c.name === toolName || c.function?.name === toolName)) ||
                    !toolName));
        if (matched && typeof matched === 'object') {
            const fn = matched.function;
            const matchedName = (typeof fn?.name === 'string' ? fn.name : undefined) ??
                (typeof matched.name === 'string' ? matched.name : undefined);
            if (matchedName)
                toolName = matchedName;
            if (!targetArg) {
                const rawArgs = (typeof fn?.arguments === 'string' ? fn.arguments : undefined) ??
                    (typeof matched.arguments === 'string' ? matched.arguments : undefined) ??
                    (typeof matched.args === 'string' ? matched.args : undefined);
                if (rawArgs) {
                    try {
                        const parsed = JSON.parse(rawArgs);
                        for (const key of ['target', 'file_path', 'path', 'command', 'url', 'query', 'pattern']) {
                            if (typeof parsed?.[key] === 'string' && parsed[key]) {
                                targetArg = parsed[key];
                                break;
                            }
                        }
                    }
                    catch {
                        targetArg = rawArgs;
                    }
                }
            }
        }
    }
    if (!toolName)
        toolName = 'tool';
    if (!status)
        status = 'ok';
    targetArg = targetArg.replace(/\s+/g, ' ').trim();
    if (targetArg.length > 96)
        targetArg = `${targetArg.slice(0, 93)}...`;
    return { toolName, targetArg, status };
}
function isLockedAnchor(message) {
    if (!message || typeof message !== 'object')
        return false;
    const role = String(message.role || '').toLowerCase();
    return role === 'system' || role === 'developer';
}
function cloneMessage(message) {
    if (!message || typeof message !== 'object')
        return message;
    const copy = { ...message };
    if (Array.isArray(message.content)) {
        copy.content = message.content.map((block) => block && typeof block === 'object' && !Array.isArray(block) ? { ...block } : block);
    }
    return copy;
}
function applyPhaseA(messages, lockedIndices) {
    const beforeTokens = estimateMessagesTokens(messages);
    let working;
    let tombstonedCount = 0;
    const tombstonedMessageIndices = new Set();
    // Track the latest assistant tool_calls for argument/name lookup.
    const assistantToolCalls = [];
    for (let i = 0; i < messages.length; i += 1) {
        const msg = messages[i];
        if (!msg || typeof msg !== 'object')
            continue;
        if (lockedIndices.has(i)) {
            // Still allow prior assistant tool calls in locked anchors to inform lookup.
            if (msg.role === 'assistant' && Array.isArray(msg.tool_calls))
                assistantToolCalls.push(msg);
            continue;
        }
        if (isToolMessage(msg)) {
            const current = working ?? (working = messages.map(cloneMessage));
            const origTokens = estimateMessageTokens(msg);
            const prevAssistant = assistantToolCalls[assistantToolCalls.length - 1];
            const role = String(msg.role || '').toLowerCase();
            if (role === 'tool' || role === 'function') {
                const { toolName, targetArg, status } = extractToolNameAndTarget(msg, prevAssistant);
                const tombstone = buildToolTombstone(toolName, targetArg, status, origTokens);
                const next = {
                    role: msg.role,
                    content: tombstone,
                    compacted: true,
                    compactionPhase: 'A',
                    ...(typeof msg.name === 'string' ? { name: msg.name } : {}),
                    ...(typeof msg.toolName === 'string' ? { toolName: msg.toolName } : {}),
                    ...(typeof msg.tool_call_id === 'string' ? { tool_call_id: msg.tool_call_id } : {}),
                };
                current[i] = next;
                tombstonedCount += 1;
                tombstonedMessageIndices.add(i);
            }
            else if (Array.isArray(msg.content)) {
                let replacedBlocks = 0;
                const nextBlocks = msg.content.map((block) => {
                    if (!isToolResultBlock(block))
                        return block;
                    const blockTokens = estimateTokens(extractTextFromContent(block.content) ??
                        (block.response !== undefined ? stringifyValue(block.response) : stringifyValue(block)));
                    const { toolName, targetArg, status } = extractToolNameAndTarget({ ...msg, content: [block] }, prevAssistant);
                    // Prefer the specific block's name/input when available.
                    const blockMeta = extractToolNameAndTarget({
                        role: 'tool',
                        content: [block],
                        ...(typeof block.name === 'string' ? { toolName: block.name } : {}),
                        ...(typeof block.tool_name === 'string' ? { toolName: block.tool_name } : {}),
                    }, prevAssistant);
                    const finalToolName = blockMeta.toolName !== 'tool' ? blockMeta.toolName : toolName;
                    const finalTarget = blockMeta.targetArg || targetArg;
                    const finalStatus = block.is_error === true ? 'error' : status;
                    const tombstone = buildToolTombstone(finalToolName, finalTarget, finalStatus, blockTokens);
                    replacedBlocks += 1;
                    return {
                        ...block,
                        content: tombstone,
                        ...(block.response !== undefined ? { response: tombstone } : {}),
                        compacted: true,
                    };
                });
                if (replacedBlocks > 0) {
                    current[i] = {
                        ...cloneMessage(msg),
                        content: nextBlocks,
                        compacted: true,
                        compactionPhase: 'A',
                    };
                    tombstonedCount += replacedBlocks;
                    tombstonedMessageIndices.add(i);
                }
            }
        }
        if (msg.role === 'assistant' && Array.isArray(msg.tool_calls))
            assistantToolCalls.push(msg);
    }
    const resultMessages = working ?? messages;
    const afterTokens = working ? estimateMessagesTokens(working) : beforeTokens;
    return {
        messages: resultMessages,
        tombstonedCount,
        tombstonedMessageIndices,
        savedTokens: Math.max(0, beforeTokens - afterTokens),
    };
}
// ───────────────────────────── Semantic summary (Phase B) ─────────────────────────────
function buildSemanticSummaryPrompt(messages) {
    const transcript = messages
        .map((m) => `[${m?.role ?? 'unknown'}] ${stringifyValue(m?.content ?? m).slice(0, 2000)}`)
        .join('\n');
    return [
        'You are compacting earlier middle turns of an ongoing task. Produce a concise summary (<= 600 tokens) with these three headings:',
        `1. ${exports.COMPACTED_CONTEXT_SECTIONS[0]}`,
        `2. ${exports.COMPACTED_CONTEXT_SECTIONS[1]}`,
        `3. ${exports.COMPACTED_CONTEXT_SECTIONS[2]}`,
        'Do not invent facts; omit huge raw logs or full files.',
        '',
        '--- MIDDLE TURNS ---',
        transcript,
    ].join('\n');
}
function formatCompactedContext(rawSummary, maxTokens) {
    const maxChars = Math.max(128, Math.floor(maxTokens * exports.DEFAULT_TOKEN_DIVISOR));
    let body = stripAnsi(rawSummary || '').trim();
    if (body.startsWith('<compacted_context>') && body.endsWith('</compacted_context>')) {
        body = body.slice('<compacted_context>'.length, -'</compacted_context>'.length).trim();
    }
    const hasAnyHeading = exports.COMPACTED_CONTEXT_SECTIONS.some((heading) => body.includes(heading));
    if (!hasAnyHeading) {
        const safeBody = body || '（无摘要内容）';
        body = [
            exports.COMPACTED_CONTEXT_SECTIONS[0],
            safeBody,
            '',
            exports.COMPACTED_CONTEXT_SECTIONS[1],
            '（无）',
            '',
            exports.COMPACTED_CONTEXT_SECTIONS[2],
            '（无）',
        ].join('\n');
    }
    else {
        for (const heading of exports.COMPACTED_CONTEXT_SECTIONS) {
            if (!body.includes(heading)) {
                body = `${body}\n\n${heading}\n（无）`;
            }
        }
    }
    const openTag = '<compacted_context>\n';
    const closeTag = '\n</compacted_context>';
    const overheadTokens = estimateTokens(openTag + closeTag);
    const bodyBudgetTokens = Math.max(32, maxTokens - overheadTokens);
    const bodyBudgetChars = Math.max(64, Math.floor(bodyBudgetTokens * exports.DEFAULT_TOKEN_DIVISOR));
    if (Buffer.byteLength(body, 'utf8') > bodyBudgetChars) {
        // Preserve every required heading even when truncating.
        const presentHeadings = exports.COMPACTED_CONTEXT_SECTIONS.filter((h) => body.includes(h));
        const marker = '\n... [summary truncated to fit token budget]\n';
        const remainingChars = Math.max(32, bodyBudgetChars - marker.length - presentHeadings.join('\n').length - 16);
        const head = safeHeadSlice(body, Math.max(32, Math.floor(remainingChars * 0.7)));
        const tail = safeTailSlice(body, Math.max(16, remainingChars - head.length));
        body = `${head}${marker}${tail}`;
        for (const heading of exports.COMPACTED_CONTEXT_SECTIONS) {
            if (!body.includes(heading))
                body = `${heading}\n${body}`;
        }
        if (Buffer.byteLength(body, 'utf8') > bodyBudgetChars) {
            body = safeHeadSlice(body, Math.max(64, bodyBudgetChars));
            for (const heading of exports.COMPACTED_CONTEXT_SECTIONS) {
                if (!body.includes(heading))
                    body = `${heading}\n${body}`;
            }
        }
    }
    return `${openTag}${body}${closeTag}`;
}
function withTimeout(promise, timeoutMs) {
    return new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => {
            if (done)
                return;
            done = true;
            reject(new Error(`semantic summary timed out after ${timeoutMs}ms`));
        }, Math.max(1, timeoutMs));
        timer.unref?.();
        promise.then((value) => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            resolve(value);
        }, (error) => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            reject(error);
        });
    });
}
function dropOldestMiddleMessages(messages, lockedIndices, lowWaterTokens) {
    const entries = messages.map((msg, idx) => ({ msg, locked: lockedIndices.has(idx) }));
    let dropped = 0;
    let middleIdx = entries.findIndex((entry) => !entry.locked);
    while (middleIdx !== -1 && estimateMessagesTokens(entries.map((e) => e.msg)) > lowWaterTokens) {
        entries.splice(middleIdx, 1);
        dropped += 1;
        middleIdx = entries.findIndex((entry) => !entry.locked);
    }
    return { messages: entries.map((e) => e.msg), dropped };
}
/**
 * Compact a multi-turn message list if estimated tokens exceed `highWaterTokens`.
 *
 * - `<= highWaterTokens`: returns the original array reference untouched (100%
 *   KV prompt-cache prefix preservation).
 * - Phase A (0 tokens): locks system + first user + last `preserveRecentMessages`,
 *   replaces middle tool messages / tool-result blocks with single-line tombstones.
 * - Phase B: if still > `lowWaterTokens` and `semanticSummaryEnabled`, calls the
 *   lightweight summarizer (<=600 tokens, 8000ms timeout) and replaces the middle
 *   zone with `<compacted_context>`; falls back gracefully to Phase A + dropping
 *   oldest middle turns on error/timeout.
 */
async function compactMessagesIfNeeded(messages, opts = {}) {
    const rawConfig = {
        ...(opts.config ?? {}),
        ...(opts.compaction ?? {}),
        ...extractConfigOverrides(opts),
    };
    const config = normalizeCompactionConfig(rawConfig);
    const beforeTokens = estimateMessagesTokens(messages);
    if (!Array.isArray(messages) || messages.length === 0) {
        return {
            messages: messages ?? [],
            compacted: false,
            compactionCount: 0,
            savedTokensEst: 0,
            phase: 'none',
            beforeTokens: 0,
            afterTokens: 0,
        };
    }
    if (!config.enabled || beforeTokens <= config.highWaterTokens) {
        return {
            messages,
            compacted: false,
            compactionCount: 0,
            savedTokensEst: 0,
            phase: 'none',
            beforeTokens,
            afterTokens: beforeTokens,
        };
    }
    // Build anchor map: all system messages + first user message + last N messages.
    const lockedIndices = new Set();
    for (let i = 0; i < messages.length; i += 1) {
        if (isLockedAnchor(messages[i]))
            lockedIndices.add(i);
    }
    const firstUserIdx = messages.findIndex((m) => m && String(m.role || '').toLowerCase() === 'user');
    if (firstUserIdx >= 0)
        lockedIndices.add(firstUserIdx);
    const preserveRecent = Math.max(0, Math.floor(config.preserveRecentMessages));
    if (preserveRecent > 0) {
        for (let i = Math.max(0, messages.length - preserveRecent); i < messages.length; i += 1) {
            lockedIndices.add(i);
        }
    }
    const middleIndices = [];
    for (let i = 0; i < messages.length; i += 1) {
        if (!lockedIndices.has(i))
            middleIndices.push(i);
    }
    if (middleIndices.length === 0) {
        return {
            messages,
            compacted: false,
            compactionCount: 0,
            savedTokensEst: 0,
            phase: 'none',
            beforeTokens,
            afterTokens: beforeTokens,
        };
    }
    // ── Phase A (deterministic, 0 LLM tokens) ──
    const phaseA = applyPhaseA(messages, lockedIndices);
    let currentMessages = phaseA.messages;
    const afterATokens = estimateMessagesTokens(currentMessages);
    const phaseACompactionCount = phaseA.tombstonedCount;
    const phaseASaved = Math.max(0, beforeTokens - afterATokens);
    if (afterATokens <= config.lowWaterTokens || !config.semanticSummaryEnabled) {
        return {
            messages: phaseACompactionCount > 0 ? currentMessages : messages,
            compacted: phaseACompactionCount > 0,
            compactionCount: phaseACompactionCount,
            savedTokensEst: phaseACompactionCount > 0 ? phaseASaved : 0,
            phase: phaseACompactionCount > 0 ? 'A' : 'none',
            beforeTokens,
            afterTokens: phaseACompactionCount > 0 ? afterATokens : beforeTokens,
        };
    }
    // ── Phase B (semantic summary) ──
    const middleMessages = currentMessages.filter((_, idx) => !lockedIndices.has(idx));
    if (middleMessages.length === 0) {
        return {
            messages: phaseACompactionCount > 0 ? currentMessages : messages,
            compacted: phaseACompactionCount > 0,
            compactionCount: phaseACompactionCount,
            savedTokensEst: phaseACompactionCount > 0 ? phaseASaved : 0,
            phase: phaseACompactionCount > 0 ? 'A' : 'none',
            beforeTokens,
            afterTokens: phaseACompactionCount > 0 ? afterATokens : beforeTokens,
        };
    }
    const summarize = opts.summarize ?? opts.summarizer;
    const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0
        ? opts.timeoutMs
        : exports.DEFAULT_SEMANTIC_SUMMARY_TIMEOUT_MS;
    const maxSummaryTokens = typeof opts.maxSummaryTokens === 'number' && opts.maxSummaryTokens > 0
        ? Math.floor(opts.maxSummaryTokens)
        : exports.DEFAULT_SEMANTIC_SUMMARY_MAX_TOKENS;
    let summaryText;
    let fallbackUsed = false;
    if (summarize) {
        try {
            const request = {
                messages: middleMessages.map(cloneMessage),
                prompt: buildSemanticSummaryPrompt(middleMessages),
                maxTokens: maxSummaryTokens,
                timeoutMs,
                targetTokens: config.lowWaterTokens,
            };
            const rawSummary = await withTimeout(Promise.resolve().then(() => summarize(middleMessages, request)), timeoutMs);
            if (typeof rawSummary === 'string' && rawSummary.trim()) {
                summaryText = rawSummary;
            }
            else {
                fallbackUsed = true;
            }
        }
        catch {
            fallbackUsed = true;
        }
    }
    else {
        fallbackUsed = true;
    }
    if (summaryText !== undefined && !fallbackUsed) {
        const formatted = formatCompactedContext(summaryText, maxSummaryTokens);
        const summaryMessage = {
            role: 'user',
            content: formatted,
            compacted: true,
            compactionPhase: 'B',
        };
        const nextMessages = [];
        let inserted = false;
        for (let i = 0; i < currentMessages.length; i += 1) {
            if (lockedIndices.has(i)) {
                nextMessages.push(currentMessages[i]);
            }
            else if (!inserted) {
                nextMessages.push(summaryMessage);
                inserted = true;
            }
        }
        const afterTokens = estimateMessagesTokens(nextMessages);
        const nonTombstonedMiddle = middleIndices.filter((idx) => !phaseA.tombstonedMessageIndices.has(idx)).length;
        const compactionCount = Math.max(1, phaseACompactionCount + Math.max(nonTombstonedMiddle, middleMessages.length > 0 ? 1 : 0));
        return {
            messages: nextMessages,
            compacted: true,
            compactionCount,
            savedTokensEst: Math.max(0, beforeTokens - afterTokens),
            phase: 'B',
            beforeTokens,
            afterTokens,
            fallbackUsed: false,
            summary: formatted,
        };
    }
    // ── Graceful fallback: Phase A + drop oldest middle turns ──
    currentMessages = phaseA.messages;
    const dropped = dropOldestMiddleMessages(currentMessages, lockedIndices, config.lowWaterTokens);
    const afterTokens = estimateMessagesTokens(dropped.messages);
    const totalCount = phaseACompactionCount + dropped.dropped;
    const compacted = totalCount > 0;
    return {
        messages: compacted ? dropped.messages : messages,
        compacted,
        compactionCount: totalCount,
        savedTokensEst: compacted ? Math.max(0, beforeTokens - afterTokens) : 0,
        phase: compacted ? 'A' : 'none',
        beforeTokens,
        afterTokens: compacted ? afterTokens : beforeTokens,
        droppedMessages: dropped.dropped,
        fallbackUsed: true,
    };
}
/**
 * Build (or append to `prompt`) the structured concise return constraint:
 * target <= 800 tokens covering modified files, core changes, verification
 * results, and open issues; no full-file dumps or huge logs.
 */
function buildCompactReturnDirective(opts = {}) {
    const maxTokens = typeof opts.maxTokens === 'number' && Number.isFinite(opts.maxTokens) && opts.maxTokens > 0
        ? Math.floor(opts.maxTokens)
        : exports.DEFAULT_COMPACT_RETURN_MAX_TOKENS;
    const directive = [
        '[CONCISE RETURN CONSTRAINT]',
        `Target response: <= ${maxTokens} tokens.`,
        'Return a structured summary containing only:',
        '1. 修改文件 (Modified files)',
        '2. 核心改动 (Core changes)',
        '3. 验证结果 (Verification results)',
        '4. 未决问题 (Open issues / next steps)',
        'No full-file dumps or huge raw logs; cite file paths and line ranges instead.',
    ].join('\n');
    if (typeof opts.prompt === 'string' && opts.prompt.length > 0) {
        if (opts.prompt.includes('[CONCISE RETURN CONSTRAINT]'))
            return opts.prompt;
        return `${opts.prompt}\n\n${directive}`;
    }
    return directive;
}
function injectCompactReturnDirective(messages, opts = {}) {
    if (!Array.isArray(messages) || messages.length === 0)
        return messages;
    const directive = buildCompactReturnDirective({
        ...(opts.maxTokens !== undefined ? { maxTokens: opts.maxTokens } : {}),
    });
    const copy = messages.map(cloneMessage);
    for (let i = copy.length - 1; i >= 0; i -= 1) {
        if (String(copy[i]?.role || '').toLowerCase() !== 'user')
            continue;
        const msg = copy[i];
        if (typeof msg.content === 'string') {
            if (!msg.content.includes('[CONCISE RETURN CONSTRAINT]')) {
                msg.content = `${msg.content}\n\n${directive}`;
            }
        }
        else if (Array.isArray(msg.content)) {
            msg.content = [...msg.content, { type: 'text', text: directive }];
        }
        else if (msg.content === undefined || msg.content === null) {
            msg.content = directive;
        }
        else {
            msg.content = `${stringifyValue(msg.content)}\n\n${directive}`;
        }
        return copy;
    }
    copy.push({ role: 'system', content: directive });
    return copy;
}
// ───────────────────────────── Zero-body SSE / history guard ─────────────────────────────
const FORBIDDEN_KEYS = new Set([
    'messages',
    'rawmessages',
    'fullmessages',
    'chathistory',
    'chat_history',
    'tooloutput',
    'tool_output',
    'rawtooloutput',
    'raw_tool_output',
    'rawtooloutputs',
    'raw_tool_outputs',
    'toolresult',
    'tool_result',
    'toolresults',
    'tool_results',
    'streamjson',
    'stream_json',
    'streamjsonchunks',
    'stream_json_chunks',
    'streamlines',
    'stream_lines',
    'rawstreamlines',
    'raw_stream_lines',
    'rawlines',
    'raw_lines',
]);
function isForbiddenKey(key) {
    const lower = key.toLowerCase();
    if (FORBIDDEN_KEYS.has(lower))
        return true;
    return /^(?:raw_?)?stream_?json/.test(lower) || /^raw_?tool_?(?:output|result)/.test(lower);
}
/** True when a string looks like raw `stream-json` NDJSON output (possibly oversized). */
function isRawStreamJsonChunk(text) {
    if (typeof text !== 'string')
        return false;
    const trimmed = text.trim();
    if (!trimmed || trimmed.length < 60)
        return false;
    const framePattern = /"type"\s*:\s*"(?:assistant|user|result|system|content_block_delta|content_block_start|tool_use|tool_result|message_start|message_delta|stream_event)"/;
    const metaPattern = /"(?:session_id|sessionId|usage|message|delta|result|tool_use|tool_result)"/;
    if (framePattern.test(trimmed) && metaPattern.test(trimmed))
        return true;
    if (/stream-json/i.test(trimmed) && trimmed.length > 1000)
        return true;
    const lines = trimmed.split(/\r?\n/).filter((line) => line.trim().length > 0);
    if (lines.length >= 2) {
        let frames = 0;
        for (const line of lines.slice(0, 6)) {
            if (/^\s*\{.*\}\s*$/.test(line) && framePattern.test(line))
                frames += 1;
        }
        if (frames >= 2)
            return true;
    }
    return false;
}
/**
 * Sanitize a task-history log line. Returns `null` for raw `stream-json`
 * chunks that must be omitted from `/_hub/events` and history storage.
 */
function sanitizeHistoryLogLine(line) {
    if (typeof line !== 'string')
        return null;
    const stripped = stripAnsi(line).trim();
    if (!stripped)
        return '';
    if (isRawStreamJsonChunk(stripped))
        return null;
    if (stripped.length > 2000) {
        return foldToolOutput(stripped, { maxChars: 2000 });
    }
    return stripped;
}
/**
 * Zero-body guard for `/_hub/events` SSE payloads and task/history records:
 * recursively strips full `messages`, raw tool outputs/results, and oversized
 * `stream-json` chunks, while preserving scalar telemetry and state fields.
 */
function sanitizeZeroBodyPayload(payload, depth = 0, seen) {
    if (payload === null || payload === undefined)
        return payload;
    if (typeof payload === 'string') {
        if (isRawStreamJsonChunk(payload))
            return '[omitted stream-json chunk]';
        if (payload.length > 8000) {
            return foldToolOutput(payload, { maxChars: 3200 });
        }
        return payload;
    }
    if (typeof payload !== 'object')
        return payload;
    if (payload instanceof Date)
        return payload;
    if (depth > 12)
        return undefined;
    const tracker = seen ?? new WeakSet();
    if (tracker.has(payload))
        return '[circular]';
    if (Array.isArray(payload)) {
        tracker.add(payload);
        const next = payload
            .map((item) => sanitizeZeroBodyPayload(item, depth + 1, tracker))
            .filter((item) => item !== undefined);
        tracker.delete(payload);
        return next;
    }
    const obj = payload;
    tracker.add(obj);
    const out = {};
    for (const [key, value] of Object.entries(obj)) {
        if (isForbiddenKey(key))
            continue;
        if (key === 'logs' && Array.isArray(value)) {
            out.logs = value
                .map((line) => sanitizeHistoryLogLine(line))
                .filter((line) => line !== null);
            continue;
        }
        if (key === 'streamPreview' || key === 'rawPreview' || key === 'textPreview') {
            if (typeof value === 'string') {
                const sanitized = isRawStreamJsonChunk(value)
                    ? undefined
                    : stripAnsi(value).replace(/\s+/g, ' ').trim().slice(-200);
                if (sanitized !== undefined)
                    out[key] = sanitized;
                continue;
            }
        }
        const sanitized = sanitizeZeroBodyPayload(value, depth + 1, tracker);
        if (sanitized !== undefined)
            out[key] = sanitized;
    }
    tracker.delete(obj);
    return out;
}
//# sourceMappingURL=contextCompactor.js.map