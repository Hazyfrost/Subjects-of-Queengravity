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
exports.isDeepseekModel = isDeepseekModel;
exports.injectStreamOptions = injectStreamOptions;
exports.parseOpenAiUsageChunk = parseOpenAiUsageChunk;
exports.parseAnthropicUsageChunk = parseAnthropicUsageChunk;
exports.parseBalanceResponse = parseBalanceResponse;
exports.cacheHitRate = cacheHitRate;
exports.setDeepseekMonitorHooks = setDeepseekMonitorHooks;
exports.configureDeepseekMonitor = configureDeepseekMonitor;
exports.beginDeepseekRequest = beginDeepseekRequest;
exports.observeDeepseekUsage = observeDeepseekUsage;
exports.endDeepseekRequest = endDeepseekRequest;
exports.recordExternalDeepseekUsage = recordExternalDeepseekUsage;
exports.refreshDeepseekBalance = refreshDeepseekBalance;
exports.resetDeepseekSession = resetDeepseekSession;
exports.setSessionReasoningEffort = setSessionReasoningEffort;
exports.requestOverlayDump = requestOverlayDump;
exports.consumeOverlayDumpRequest = consumeOverlayDumpRequest;
exports.recordOverlayDump = recordOverlayDump;
exports.getSessionReasoningEffort = getSessionReasoningEffort;
exports.getReasoningEffort = getReasoningEffort;
exports.setReasoningEffort = setReasoningEffort;
exports.getSubagentModel = getSubagentModel;
exports.setSubagentModel = setSubagentModel;
exports.noteOrchestrator = noteOrchestrator;
exports.getDeepseekStats = getDeepseekStats;
exports.handleDeepseekRoutes = handleDeepseekRoutes;
/**
 * DeepSeek usage & balance monitor.
 *
 * Mounted with a few hooks inside the existing custom-model proxy. The DeepSeek
 * API key is held in memory only — never written to disk, logs, or returned to
 * the renderer. Persistence stores only aggregate token totals, the rolling
 * recent-request window, and balance snapshots (no prompts or response text).
 */
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const https = __importStar(require("node:https"));
// ───────────────────────────── Constants ─────────────────────────────
const STATS_FILENAME = 'deepseek-usage-stats.json';
const RECENT_LIMIT = 20;
const BALANCE_URL = 'https://api.deepseek.com/user/balance';
/** Minimum interval between real balance HTTP calls (throttle). */
const MIN_BALANCE_INTERVAL_MS = 5000;
/** Debounce delay after a DeepSeek request finishes before refreshing balance. */
const REFRESH_DEBOUNCE_MS = 3000;
// ───────────────────────────── Helpers ─────────────────────────────
const nonNegative = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
const asObject = (value) => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
function emptyUsage() {
    return { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, reasoningTokens: 0 };
}
function emptyTotals() {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheHitTokens: 0,
        cacheMissTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        requests: 0,
    };
}
function localDay(timestamp = Date.now()) {
    const d = new Date(timestamp);
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${m}-${day}`;
}
function addToTotals(totals, usage) {
    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
    totals.cacheHitTokens += usage.cacheHitTokens;
    totals.cacheMissTokens += usage.cacheMissTokens;
    totals.reasoningTokens += usage.reasoningTokens;
    totals.totalTokens += usage.inputTokens + usage.outputTokens;
    totals.requests += 1;
}
function stringValue(value) {
    return typeof value === 'string' && value ? value : null;
}
// ────────────────────── Pure parsing (unit-testable) ──────────────────────
/** Detects a DeepSeek-routed model by provider id or upstream host. */
function isDeepseekModel(model) {
    if (!model)
        return false;
    const provider = typeof model.provider === 'string' ? model.provider.toLowerCase() : '';
    const apiUrl = typeof model.apiUrl === 'string' ? model.apiUrl.toLowerCase() : '';
    return provider === 'deepseek' || apiUrl.includes('api.deepseek.com');
}
/**
 * Inject `stream_options.include_usage` only for OpenAI-compatible streaming
 * bodies that do not already carry `stream_options`. Non-stream bodies are left
 * untouched (DeepSeek rejects the field with HTTP 400 otherwise).
 */
function injectStreamOptions(payload) {
    if (!payload || typeof payload !== 'object')
        return false;
    if (payload.stream !== true)
        return false;
    if (payload.stream_options && typeof payload.stream_options === 'object')
        return false;
    payload.stream_options = { include_usage: true };
    return true;
}
/** Extract DeepSeek/OpenAI `usage` fields (stream final chunk or non-stream body). */
function parseOpenAiUsageChunk(chunk) {
    const usage = asObject(asObject(chunk).usage);
    const details = asObject(usage.completion_tokens_details);
    const prompt = nonNegative(usage.prompt_tokens);
    const hit = nonNegative(usage.prompt_cache_hit_tokens);
    const miss = nonNegative(usage.prompt_cache_miss_tokens);
    return {
        inputTokens: prompt > 0 ? prompt : hit + miss,
        outputTokens: nonNegative(usage.completion_tokens),
        cacheHitTokens: hit,
        cacheMissTokens: miss,
        reasoningTokens: nonNegative(details.reasoning_tokens),
    };
}
/**
 * Parse an Anthropic stream/response chunk. Returns a usage patch plus whether
 * outputTokens is additive (message_delta) rather than a total.
 */
function parseAnthropicUsageChunk(chunk) {
    const root = asObject(chunk);
    if (root.type === 'message_delta') {
        const usage = asObject(root.usage);
        return { patch: { outputTokens: nonNegative(usage.output_tokens) }, additiveOutput: true };
    }
    // message_start carries usage on `message`; non-stream responses carry it at the top.
    const usage = asObject(asObject(root.message).usage ?? root.usage);
    const input = nonNegative(usage.input_tokens);
    const cacheRead = nonNegative(usage.cache_read_input_tokens);
    const cacheCreation = nonNegative(usage.cache_creation_input_tokens);
    return {
        patch: {
            inputTokens: input,
            outputTokens: nonNegative(usage.output_tokens),
            cacheHitTokens: cacheRead + cacheCreation,
            cacheMissTokens: Math.max(0, input - cacheRead - cacheCreation),
        },
        additiveOutput: false,
    };
}
/** Parse `GET /user/balance` into `{ isAvailable, balances }`. */
function parseBalanceResponse(json) {
    const root = asObject(json);
    const infos = Array.isArray(root.balance_infos) ? root.balance_infos : [];
    const balances = [];
    for (const item of infos.slice(0, 8)) {
        const info = asObject(item);
        const currency = stringValue(info.currency);
        if (!currency)
            continue;
        balances.push({
            currency,
            totalBalance: stringValue(info.total_balance) ?? '0',
            grantedBalance: stringValue(info.granted_balance) ?? '0',
            toppedUpBalance: stringValue(info.topped_up_balance) ?? '0',
        });
    }
    return { isAvailable: root.is_available === true, balances };
}
/** Cache hit ratio in [0, 1]; 0 when there is nothing to divide. */
function cacheHitRate(hit, miss) {
    const denominator = nonNegative(hit) + nonNegative(miss);
    return denominator > 0 ? nonNegative(hit) / denominator : 0;
}
// ───────────────────────────── State ─────────────────────────────
let dataDirectory = path.join(os.homedir(), '.gemini', 'antigravity');
let apiKey = null;
let balance = null;
let balanceRefreshInFlight = null;
let refreshTimer = null;
let today = emptyTotals();
let session = emptyTotals();
let recent = [];
let current = null;
let orchestratorEffort = null;
let subagentEffort = null;
let subagentModel = null;
let orchestrator = { model: null, isDeepseek: false };
let monitorHooks;
/** Register lifecycle hooks notified whenever balance or usage stats change. */
function setDeepseekMonitorHooks(hooks) {
    monitorHooks = hooks;
}
function notifyMonitorUpdate() {
    try {
        monitorHooks?.onUpdate?.();
    }
    catch {
        /* monitor listeners must never break the proxy path */
    }
}
function statsFilePath() {
    return path.join(dataDirectory, STATS_FILENAME);
}
// ─────────────────────── Persistence (atomic, best-effort) ───────────────────────
function persisted() {
    return {
        version: 2,
        day: localDay(),
        today,
        session,
        recent,
        efforts: { orchestrator: orchestratorEffort, subagent: subagentEffort },
        subagentModel,
    };
}
function persist() {
    try {
        const file = statsFilePath();
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        const temporary = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(persisted(), null, 2), { mode: 0o600 });
        fs.renameSync(temporary, file);
    }
    catch {
        /* Statistics persistence must never fail a generation request. */
    }
}
function loadPersisted() {
    today = emptyTotals();
    orchestratorEffort = null;
    subagentEffort = null;
    subagentModel = null;
    orchestrator = { model: null, isDeepseek: false };
    session = emptyTotals();
    recent = [];
    try {
        const raw = fs.readFileSync(statsFilePath(), 'utf8');
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object')
            return;
        const version = parsed.version === 2 ? 2 : parsed.version === 1 ? 1 : 0;
        if (!version)
            return;
        if (version === 2) {
            const efforts = asObject(parsed.efforts);
            orchestratorEffort = stringValue(efforts.orchestrator);
            subagentEffort = stringValue(efforts.subagent);
            subagentModel = stringValue(parsed.subagentModel);
        }
        if (Array.isArray(parsed.recent)) {
            recent = parsed.recent
                .filter((r) => r && typeof r.model === 'string')
                .slice(0, RECENT_LIMIT)
                .map((r) => ({
                model: String(r.model),
                timestamp: nonNegative(r.timestamp),
                inputTokens: nonNegative(r.inputTokens),
                outputTokens: nonNegative(r.outputTokens),
                cacheHitTokens: nonNegative(r.cacheHitTokens),
                cacheMissTokens: nonNegative(r.cacheMissTokens),
                reasoningTokens: nonNegative(r.reasoningTokens),
                totalTokens: nonNegative(r.totalTokens),
                balance: r.balance && typeof r.balance === 'object'
                    ? {
                        currency: stringValue(r.balance.currency) ?? '',
                        totalBalance: stringValue(r.balance.totalBalance) ?? '0',
                    }
                    : null,
            }));
        }
        // Daily totals roll with the local natural day.
        if (parsed.day === localDay() && parsed.today && typeof parsed.today === 'object') {
            const todayRecord = parsed.today;
            today = {
                ...emptyTotals(),
                inputTokens: nonNegative(todayRecord.inputTokens),
                outputTokens: nonNegative(todayRecord.outputTokens),
                cacheHitTokens: nonNegative(todayRecord.cacheHitTokens),
                cacheMissTokens: nonNegative(todayRecord.cacheMissTokens),
                reasoningTokens: nonNegative(todayRecord.reasoningTokens),
                totalTokens: nonNegative(todayRecord.totalTokens),
                requests: nonNegative(todayRecord.requests),
            };
        }
    }
    catch {
        /* Missing or malformed stats file: start clean. */
    }
}
// ─────────────────────── Balance client ───────────────────────
function fetchBalance(key) {
    return new Promise((resolve, reject) => {
        const request = https.request(BALANCE_URL, {
            method: 'GET',
            headers: {
                Accept: 'application/json',
                Authorization: `Bearer ${key}`,
                'User-Agent': 'antigravity-deepseek-monitor',
            },
            timeout: 10000,
        }, (response) => {
            let data = '';
            response.setEncoding('utf8');
            response.on('data', (chunk) => {
                data += chunk;
                if (data.length > 64 * 1024)
                    request.destroy();
            });
            response.on('end', () => {
                if (response.statusCode !== 200) {
                    reject(new Error(`DeepSeek balance HTTP ${response.statusCode}`));
                    return;
                }
                try {
                    const parsed = parseBalanceResponse(JSON.parse(data));
                    resolve({ ...parsed, fetchedAt: Date.now() });
                }
                catch (error) {
                    reject(error);
                }
            });
        });
        request.on('timeout', () => request.destroy(new Error('DeepSeek balance timeout')));
        request.on('error', reject);
        request.end();
    });
}
function balanceSummary(snapshot) {
    if (!snapshot)
        return null;
    const primary = snapshot.balances[0] ?? null;
    return {
        isAvailable: snapshot.isAvailable,
        currency: primary?.currency ?? null,
        totalBalance: primary?.totalBalance ?? null,
        grantedBalance: primary?.grantedBalance ?? null,
        toppedUpBalance: primary?.toppedUpBalance ?? null,
        fetchedAt: snapshot.fetchedAt,
        refreshing: balanceRefreshInFlight !== null,
    };
}
function scheduleBalanceRefresh() {
    if (refreshTimer)
        clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void refreshDeepseekBalance();
    }, REFRESH_DEBOUNCE_MS);
    refreshTimer.unref?.();
}
// ───────────────────────────── Public API ─────────────────────────────
function configureDeepseekMonitor(options = {}) {
    dataDirectory = options.dataDirectory ? path.resolve(options.dataDirectory) : path.join(os.homedir(), '.gemini', 'antigravity');
    loadPersisted();
    if (options.resolveKey) {
        try {
            const key = options.resolveKey();
            if (key && key !== 'none' && !key.startsWith('DECRYPTION_FAILED')) {
                apiKey = key;
                void refreshDeepseekBalance();
            }
        }
        catch {
            /* Key resolution is best-effort; the proxy re-supplies it per request. */
        }
    }
}
/** Begin (or reset) the current DeepSeek request accumulator. */
function beginDeepseekRequest(modelName, key) {
    if (key && key !== 'none' && !key.startsWith('DECRYPTION_FAILED'))
        apiKey = key;
    current = { model: String(modelName).slice(0, 160), usage: emptyUsage() };
}
/** Merge a stream/response chunk into the current DeepSeek request. */
function observeDeepseekUsage(chunk, format) {
    if (!current || !chunk || typeof chunk !== 'object')
        return;
    if (format === 'openai') {
        const patch = parseOpenAiUsageChunk(chunk);
        for (const key of ['inputTokens', 'outputTokens', 'cacheHitTokens', 'cacheMissTokens', 'reasoningTokens']) {
            const value = patch[key];
            if (value !== undefined)
                current.usage[key] = Math.max(current.usage[key], value);
        }
        return;
    }
    if (format === 'anthropic') {
        const { patch, additiveOutput } = parseAnthropicUsageChunk(chunk);
        for (const key of ['inputTokens', 'cacheHitTokens', 'cacheMissTokens']) {
            const value = patch[key];
            if (value !== undefined)
                current.usage[key] = Math.max(current.usage[key], value);
        }
        if (patch.reasoningTokens !== undefined)
            current.usage.reasoningTokens = Math.max(current.usage.reasoningTokens, patch.reasoningTokens);
        if (patch.outputTokens !== undefined) {
            current.usage.outputTokens = additiveOutput
                ? current.usage.outputTokens + patch.outputTokens
                : Math.max(current.usage.outputTokens, patch.outputTokens);
        }
    }
}
/** Finalize the current DeepSeek request and schedule a debounced balance refresh. */
function endDeepseekRequest(success) {
    const finished = current;
    current = null;
    if (!finished || !success)
        return;
    const totalTokens = finished.usage.inputTokens + finished.usage.outputTokens;
    const entry = {
        model: finished.model,
        timestamp: Date.now(),
        ...finished.usage,
        totalTokens,
        balance: balance
            ? { currency: balance.balances[0]?.currency ?? '', totalBalance: balance.balances[0]?.totalBalance ?? '0' }
            : null,
    };
    recent.unshift(entry);
    recent.length = Math.min(recent.length, RECENT_LIMIT);
    addToTotals(today, finished.usage);
    addToTotals(session, finished.usage);
    persist();
    scheduleBalanceRefresh();
    notifyMonitorUpdate();
}
/**
 * Record a DeepSeek run that happened outside the proxy (e.g. Hub MCP). Shares
 * the exact same Session/Today/recent/lastRequest counters as proxied requests
 * and schedules the same debounced balance refresh.
 */
function recordExternalDeepseekUsage(entry) {
    if (!entry || typeof entry !== 'object')
        return;
    const usage = {
        inputTokens: nonNegative(entry.inputTokens),
        outputTokens: nonNegative(entry.outputTokens),
        cacheHitTokens: nonNegative(entry.cacheHitTokens),
        cacheMissTokens: nonNegative(entry.cacheMissTokens),
        reasoningTokens: nonNegative(entry.reasoningTokens),
    };
    const totalTokens = usage.inputTokens + usage.outputTokens;
    const recentEntry = {
        model: String(entry.model || '').slice(0, 160),
        timestamp: Date.now(),
        ...usage,
        totalTokens,
        balance: balance
            ? { currency: balance.balances[0]?.currency ?? '', totalBalance: balance.balances[0]?.totalBalance ?? '0' }
            : null,
    };
    recent.unshift(recentEntry);
    recent.length = Math.min(recent.length, RECENT_LIMIT);
    addToTotals(today, usage);
    addToTotals(session, usage);
    persist();
    scheduleBalanceRefresh();
    notifyMonitorUpdate();
}
function refreshDeepseekBalance(options = {}) {
    if (!apiKey)
        return Promise.resolve(balance);
    const force = options?.force === true;
    const now = Date.now();
    if (!force && balance && now - balance.fetchedAt < MIN_BALANCE_INTERVAL_MS)
        return Promise.resolve(balance);
    if (balanceRefreshInFlight)
        return balanceRefreshInFlight;
    balanceRefreshInFlight = fetchBalance(apiKey)
        .then((snapshot) => {
        balance = snapshot;
        persist();
        notifyMonitorUpdate();
        return snapshot;
    })
        .catch(() => balance)
        .finally(() => {
        balanceRefreshInFlight = null;
    });
    return balanceRefreshInFlight;
}
function resetDeepseekSession() {
    session = emptyTotals();
    persist();
    notifyMonitorUpdate();
    return { success: true };
}
/** Per-session reasoning effort override, applied to the next DeepSeek request. */
function setSessionReasoningEffort(effort) {
    setReasoningEffort('orchestrator', effort);
}
let overlayDumpRequested = false;
function requestOverlayDump() {
    overlayDumpRequested = true;
}
function consumeOverlayDumpRequest() {
    const value = overlayDumpRequested;
    overlayDumpRequested = false;
    return value;
}
function recordOverlayDump(payload) {
    try {
        const logPath = path.join(os.homedir(), '.gemini', 'antigravity', 'overlays_dump.jsonl');
        fs.appendFileSync(logPath, `${payload}\n`);
    }
    catch {
        // best-effort debug hook
    }
}
function getSessionReasoningEffort() {
    return orchestratorEffort;
}
/** Reasoning effort for one request role; null = provider default. */
function getReasoningEffort(role) {
    return role === 'subagent' ? subagentEffort : orchestratorEffort;
}
function setReasoningEffort(role, effort) {
    const value = typeof effort === 'string' && effort.trim() ? effort.trim().slice(0, 32) : null;
    if (role === 'subagent')
        subagentEffort = value;
    else
        orchestratorEffort = value;
    persist();
}
/** Configured DeepSeek model that `Model: "deepseek"` selectors resolve to. */
function getSubagentModel() {
    return subagentModel;
}
function setSubagentModel(name) {
    subagentModel = typeof name === 'string' && name.trim() ? name.trim().slice(0, 256) : null;
    persist();
}
/** Remember the last orchestrator (non-subagent) model for the HUD. */
function noteOrchestrator(model, deepseek) {
    const label = String(model || '').slice(0, 160);
    if (!label)
        return;
    orchestrator = { model: label, isDeepseek: deepseek };
}
function getDeepseekStats() {
    return {
        success: true,
        configured: apiKey !== null,
        balance: balanceSummary(balance),
        lastRequest: recent[0] ?? null,
        session: { ...session },
        today: { ...today },
        recent: recent.map((r) => ({ ...r })),
        sessionEffort: orchestratorEffort,
        orchestrator: { ...orchestrator },
        orchestratorEffort,
        subagentEffort,
        subagentModel,
    };
}
/**
 * Loopback-only management routes. Returns true when the request was consumed.
 * Mounted at the top of the proxy request handler so both the desktop in-process
 * proxy and the owned standalone service expose the same endpoints.
 */
function handleDeepseekRoutes(req, res) {
    const pathname = (req.url || '').split('?')[0];
    if (!pathname.startsWith('/_ds_monitor'))
        return false;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const respond = (status, value) => {
        if (!res.writableEnded) {
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(value));
        }
    };
    if (req.method === 'GET' && pathname === '/_ds_monitor/stats') {
        respond(200, getDeepseekStats());
        return true;
    }
    if (req.method === 'POST' && pathname === '/_ds_monitor/refresh-balance') {
        void refreshDeepseekBalance({ force: true }).then((snapshot) => respond(200, { success: true, balance: balanceSummary(snapshot) }));
        return true;
    }
    if (req.method === 'POST' && pathname === '/_ds_monitor/reset-session') {
        respond(200, resetDeepseekSession());
        return true;
    }
    if (req.method === 'POST' && pathname === '/_ds_monitor/dump-overlays') {
        requestOverlayDump();
        respond(200, { success: true });
        return true;
    }
    respond(404, { error: 'Unknown DeepSeek monitor route' });
    return true;
}
//# sourceMappingURL=deepseekMonitor.js.map