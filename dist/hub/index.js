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
exports.HudVisualStateTracker = exports.deriveHudVisualTelemetry = exports.createHudVisualTracker = exports.createHudVisualStateTracker = void 0;
exports.createHubRuntime = createHubRuntime;
exports.initHubRuntime = initHubRuntime;
exports.getHubRuntime = getHubRuntime;
exports.stopHubRuntime = stopHubRuntime;
/**
 * Hub runtime factory + singleton lifecycle (Contract v1 §1, §4, §5; v2 §2-§5).
 * Node stdlib only; no Electron imports.
 */
const http = __importStar(require("node:http"));
const path = __importStar(require("node:path"));
const node_crypto_1 = require("node:crypto");
const stateStore_1 = require("./stateStore");
const index_1 = require("./quota/index");
const oauthCredits_1 = require("./quota/oauthCredits");
const taskManager_1 = require("./taskManager");
const httpRoutes_1 = require("./httpRoutes");
const hudVisualState_1 = require("./hudVisualState");
var hudVisualState_2 = require("./hudVisualState");
Object.defineProperty(exports, "createHudVisualStateTracker", { enumerable: true, get: function () { return hudVisualState_2.createHudVisualStateTracker; } });
Object.defineProperty(exports, "createHudVisualTracker", { enumerable: true, get: function () { return hudVisualState_2.createHudVisualTracker; } });
Object.defineProperty(exports, "deriveHudVisualTelemetry", { enumerable: true, get: function () { return hudVisualState_2.deriveHudVisualTelemetry; } });
Object.defineProperty(exports, "HudVisualStateTracker", { enumerable: true, get: function () { return hudVisualState_2.HudVisualStateTracker; } });
const analytics_1 = require("./analytics");
const telemetry_1 = require("./telemetry");
const workbuddyModels_1 = require("./workbuddyModels");
const cliSubagent_1 = require("./drivers/cliSubagent");
const workbuddyAuthService_1 = require("./workbuddyAuthService");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const timezone_1 = require("./timezone");
function generateToken() {
    return (0, node_crypto_1.randomBytes)(32).toString('hex');
}
function num(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function numberOrZero(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
function providerStatsEquals(a, b) {
    return (a.runTokens === b.runTokens &&
        a.todayTokens === b.todayTokens &&
        a.tokensPerSec === b.tokensPerSec &&
        a.activeCount === b.activeCount &&
        a.cacheHitRate === b.cacheHitRate);
}
function anomalyEquals(a, b) {
    if (a === b)
        return true;
    if (!a || !b)
        return false;
    return (a.kind === b.kind &&
        a.severity === b.severity &&
        a.message === b.message &&
        a.detectedAt === b.detectedAt &&
        a.flashUntil === b.flashUntil &&
        a.displayUntil === b.displayUntil);
}
function checkpointEquals(a, b) {
    if (a === b)
        return true;
    if (!a || !b)
        return false;
    return (a.providerId === b.providerId &&
        a.modelId === b.modelId &&
        a.thinkingLevel === b.thinkingLevel &&
        a.sessionId === b.sessionId &&
        a.prompt === b.prompt &&
        a.cwd === b.cwd &&
        a.savedAt === b.savedAt);
}
function activityEquals(a, b) {
    if (a === b)
        return true;
    return (a.id === b.id &&
        a.source === b.source &&
        a.providerId === b.providerId &&
        a.modelId === b.modelId &&
        a.status === b.status &&
        a.startedAt === b.startedAt &&
        a.lastActivityAt === b.lastActivityAt &&
        a.endedAt === b.endedAt &&
        a.inputTokens === b.inputTokens &&
        a.outputTokens === b.outputTokens &&
        a.cacheHitTokens === b.cacheHitTokens &&
        a.cacheMissTokens === b.cacheMissTokens &&
        a.totalTokens === b.totalTokens &&
        a.tokensPerSec === b.tokensPerSec &&
        a.contextUsagePct === b.contextUsagePct &&
        a.retryCount === b.retryCount &&
        anomalyEquals(a.anomaly, b.anomaly) &&
        checkpointEquals(a.checkpoint, b.checkpoint));
}
function activeSubagentsEqual(a, b) {
    if (a === b)
        return true;
    if (a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i += 1) {
        if (!activityEquals(a[i], b[i]))
            return false;
    }
    return true;
}
function hudVisualStateEquals(a, b) {
    if (a === b)
        return true;
    if (!a || !b)
        return false;
    return (a.phase === b.phase &&
        a.activeCount === b.activeCount &&
        a.anomalyLevel === b.anomalyLevel &&
        a.anomalyCount === b.anomalyCount &&
        a.routingLocked === b.routingLocked &&
        a.hasPendingTodo === b.hasPendingTodo &&
        a.degradedReason === b.degradedReason &&
        a.waitingSinceMs === b.waitingSinceMs &&
        a.settledSeq === b.settledSeq);
}
function hudSignalsEquals(a, b) {
    if (a === b)
        return true;
    return (a?.fallbackActive === b?.fallbackActive &&
        a?.fallbackAtMs === b?.fallbackAtMs &&
        a?.modelCooldown === b?.modelCooldown &&
        a?.multiplierDrift === b?.multiplierDrift &&
        a?.multiplierDriftAtMs === b?.multiplierDriftAtMs &&
        a?.credentialPaused === b?.credentialPaused &&
        a?.checkinPending === b?.checkinPending &&
        a?.expiringSoon === b?.expiringSoon &&
        a?.hasPendingTodo === b?.hasPendingTodo &&
        a?.cliColdStart === b?.cliColdStart &&
        a?.anomalyLevel === b?.anomalyLevel &&
        a?.anomalyCount === b?.anomalyCount);
}
function topBurnEquals(a, b) {
    if (a === b)
        return true;
    if (!a || !b)
        return false;
    return (a.providerId === b.providerId &&
        a.modelId === b.modelId &&
        a.totalTokens === b.totalTokens &&
        a.endedAt === b.endedAt);
}
function taskTotalTokens(task) {
    const tokens = task.tokens;
    if (!tokens)
        return 0;
    return (numberOrZero(tokens.input) + numberOrZero(tokens.output) + numberOrZero(tokens.cached) + numberOrZero(tokens.reasoning));
}
function buildTaskSummary(task) {
    const out = { taskId: task.taskId, status: task.status };
    if (task.tool !== undefined)
        out.tool = task.tool;
    if (task.provider !== undefined)
        out.provider = task.provider;
    if (task.model !== undefined)
        out.model = task.model;
    if (task.startedAt !== undefined)
        out.startedAt = task.startedAt;
    if (task.updatedAt !== undefined)
        out.updatedAt = task.updatedAt;
    if (task.endedAt !== undefined)
        out.endedAt = task.endedAt;
    if (task.tokens)
        out.totalTokens = taskTotalTokens(task);
    if (task.spent !== undefined)
        out.spent = task.spent;
    if (task.spentCredits !== undefined)
        out.spentCredits = task.spentCredits;
    if (task.error !== undefined)
        out.error = task.error;
    return out;
}
function taskSummaryMatches(task, summary) {
    return (task.taskId === summary.taskId &&
        task.status === summary.status &&
        task.tool === summary.tool &&
        task.provider === summary.provider &&
        task.model === summary.model &&
        task.startedAt === summary.startedAt &&
        task.updatedAt === summary.updatedAt &&
        task.endedAt === summary.endedAt &&
        (task.tokens ? taskTotalTokens(task) : undefined) === summary.totalTokens &&
        task.spent === summary.spent &&
        task.spentCredits === summary.spentCredits &&
        task.error === summary.error);
}
function cooldownEntryEquals(a, b) {
    return a.until === b.until && a.reason === b.reason && a.retryAfterSec === b.retryAfterSec;
}
function cooldownMapMatches(current, baseline) {
    if (!current)
        return Object.keys(baseline).length === 0;
    for (const key in current) {
        if (!Object.prototype.hasOwnProperty.call(current, key))
            continue;
        const entry = current[key];
        const prev = baseline[key];
        if (!entry || !prev || !cooldownEntryEquals(entry, prev))
            return false;
    }
    for (const key in baseline) {
        if (!Object.prototype.hasOwnProperty.call(baseline, key))
            continue;
        if (!Object.prototype.hasOwnProperty.call(current, key))
            return false;
    }
    return true;
}
function copyCooldownMap(map) {
    const out = {};
    for (const key in map) {
        if (!Object.prototype.hasOwnProperty.call(map, key))
            continue;
        const entry = map[key];
        out[key] = { ...entry };
    }
    return out;
}
const EMPTY_ACTIVITIES = [];
const EMPTY_TASKS = [];
const EMPTY_COOLDOWNS = {};
function writeCounterIfChanged(patch, baseline, key, value) {
    const prev = baseline[key];
    if (prev === value)
        return false;
    patch[key] = value;
    baseline[key] = value;
    return true;
}
function extractDeepseekBalanceFromStats(stats) {
    if (!stats || typeof stats !== 'object' || Array.isArray(stats))
        return null;
    const root = stats;
    const summary = root.balance && typeof root.balance === 'object' && !Array.isArray(root.balance)
        ? root.balance
        : root;
    const rawTotal = summary.totalBalance ?? summary.total_balance ?? summary.balance;
    const balance = typeof rawTotal === 'number'
        ? Number.isFinite(rawTotal)
            ? rawTotal
            : NaN
        : typeof rawTotal === 'string' && rawTotal.trim() !== ''
            ? Number(rawTotal)
            : NaN;
    if (!Number.isFinite(balance))
        return null;
    const currency = typeof summary.currency === 'string' && summary.currency.trim()
        ? summary.currency.trim().toUpperCase()
        : 'CNY';
    const isAvailable = summary.isAvailable !== false;
    const fetchedAt = num(summary.fetchedAt);
    const updatedAt = fetchedAt !== undefined && fetchedAt > 0
        ? new Date(fetchedAt).toISOString()
        : typeof summary.updatedAt === 'string' && summary.updatedAt
            ? summary.updatedAt
            : undefined;
    return { balance, currency, isAvailable, ...(updatedAt ? { updatedAt } : {}) };
}
async function createHubRuntime(options) {
    const instance = (0, node_crypto_1.randomUUID)();
    const token = generateToken();
    const hubDir = path.join(options.dataDir, 'hub');
    const detectedCli = options.cliReady === undefined ? (0, cliSubagent_1.resolveCliBinary)({ env: options.env }) : undefined;
    let cliReady = options.cliReady !== undefined ? options.cliReady : Boolean(detectedCli?.available);
    const store = new stateStore_1.HubStateStore({
        dataDir: options.dataDir,
        ...(options.loadCustomModels ? { loadCustomModels: options.loadCustomModels } : {}),
        ...(options.env ? { env: options.env } : {}),
        cliReady,
        ...(options.watch !== undefined ? { watch: options.watch } : {}),
        ...(options.compaction ? { compaction: options.compaction } : {}),
    });
    const reconcileWorkbuddyAuthSource = (sourceId) => {
        const current = store.getWorkbuddySourceState(sourceId);
        const profileDir = (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(hubDir, sourceId);
        const nextAuth = (0, workbuddyProfiles_1.reconcileWorkbuddyAuthForProfile)(profileDir, current?.auth, current?.loggedIn);
        const currentAuth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(current?.auth);
        const nextLoggedIn = (0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(nextAuth.state);
        const authChanged = !current?.auth ||
            currentAuth.state !== nextAuth.state ||
            currentAuth.verifiedAt !== nextAuth.verifiedAt ||
            currentAuth.lastAuthError !== nextAuth.lastAuthError ||
            currentAuth.lastErrorCode !== nextAuth.lastErrorCode ||
            (current?.loggedIn === true) !== nextLoggedIn;
        const patch = {};
        if (authChanged) {
            patch.auth = nextAuth;
        }
        if (nextAuth.state !== 'connected_verified' &&
            current?.credentialHealth?.status === 'healthy') {
            patch.credentialHealth = { ...current.credentialHealth, status: 'unknown' };
        }
        if (Object.keys(patch).length > 0) {
            store.setWorkbuddyConfig(patch, sourceId);
        }
    };
    try {
        for (const sourceId of workbuddyProfiles_1.WORKBUDDY_SOURCE_IDS) {
            try {
                (0, workbuddyProfiles_1.ensureWorkbuddyProfileDirs)(hubDir, sourceId);
            }
            catch {
                /* profile directory creation is best-effort */
            }
        }
        const legacyEdition = store.getState().workbuddy?.edition;
        const legacySource = (0, workbuddyProfiles_1.sourceIdForEdition)(legacyEdition);
        try {
            (0, workbuddyProfiles_1.migrateLegacyWorkbuddyProfile)({
                hubDir,
                sourceId: legacySource,
                ...(legacyEdition ? { edition: legacyEdition } : {}),
            });
        }
        catch {
            /* one-time legacy profile migration is best-effort */
        }
        for (const sourceId of workbuddyProfiles_1.WORKBUDDY_SOURCE_IDS) {
            try {
                reconcileWorkbuddyAuthSource(sourceId);
            }
            catch {
                /* best-effort per-profile login status sync */
            }
        }
    }
    catch {
        /* best-effort initial login status sync */
    }
    const resolveDeps = {
        ...(options.loadCustomModels ? { loadCustomModels: options.loadCustomModels } : {}),
        ...(options.env ? { env: options.env } : {}),
    };
    const analytics = new analytics_1.HubAnalyticsStore(hubDir);
    // Throttled state broadcast: coalesce telemetry-driven updates to <= 1 per 250ms.
    let lastBroadcastAt = 0;
    let lastFullBroadcastRevision = -1;
    let pendingBroadcast = null;
    let coalesceTimer = null;
    let settledTimer = null;
    let suppressTelemetryBroadcast = false;
    let hubStopped = false;
    let snapshotRevision = 0;
    let hasSnapshotFingerprint = false;
    let lastFingerprintFirst = 0;
    let lastFingerprintSecond = 0;
    const snapshotHasher = new telemetry_1.SnapshotFingerprint();
    let lastSnapshotNowMs = 0;
    let lastComputedHudSignals;
    const hasBroadcastSink = Boolean(options.onStateBroadcast || options.onLiveDeltaBroadcast);
    let liveDeltaRevision = 0;
    const deltaFrame = {};
    const deltaKeys = [];
    const changedProviderIds = [];
    const removedProviderIds = [];
    let prevVisualState;
    let prevHudSignals;
    let prevTokensPerSec;
    let prevErrorAgentCount;
    let prevTopBurn = null;
    const prevProviderStats = {};
    let prevActiveSubagents = [];
    let prevTasks = [];
    let prevCooldowns = {};
    const prevTokenCounters = {};
    const visualInputHasher = new telemetry_1.SnapshotFingerprint();
    const visualInputScratch = {};
    let hasVisualCache = false;
    let lastVisualHashFirst = 0;
    let lastVisualHashSecond = 0;
    let lastVisualNowMs = 0;
    let lastVisualState;
    let lastVisualStaticIdle = false;
    const cachedProviderIds = [];
    let currencyMap = {};
    const windowStatsOptions = { currencyByProvider: currencyMap, providerIds: cachedProviderIds, deepseekStats: undefined };
    const refreshCurrencyMap = (quotas) => {
        let changed = false;
        let nextCount = 0;
        if (quotas && typeof quotas === 'object') {
            const record = quotas;
            for (const providerId in record) {
                if (!Object.prototype.hasOwnProperty.call(record, providerId))
                    continue;
                const snapshot = record[providerId];
                if (!snapshot || typeof snapshot.currency !== 'string' || !snapshot.currency)
                    continue;
                nextCount += 1;
                if (currencyMap[providerId] !== snapshot.currency)
                    changed = true;
            }
        }
        let prevCount = 0;
        for (const key in currencyMap) {
            if (Object.prototype.hasOwnProperty.call(currencyMap, key))
                prevCount += 1;
        }
        if (!changed && nextCount === prevCount)
            return currencyMap;
        const next = {};
        if (quotas && typeof quotas === 'object') {
            const record = quotas;
            for (const providerId in record) {
                if (!Object.prototype.hasOwnProperty.call(record, providerId))
                    continue;
                const snapshot = record[providerId];
                if (!snapshot || typeof snapshot.currency !== 'string' || !snapshot.currency)
                    continue;
                next[providerId] = snapshot.currency;
            }
        }
        currencyMap = next;
        return currencyMap;
    };
    const buildLiveDelta = (snapshot) => {
        deltaKeys.length = 0;
        changedProviderIds.length = 0;
        removedProviderIds.length = 0;
        const vs = snapshot.visualState;
        if (vs && !hudVisualStateEquals(prevVisualState, vs)) {
            const prev = prevVisualState;
            const copy = {
                phase: vs.phase,
                activeCount: vs.activeCount,
                anomalyLevel: vs.anomalyLevel,
                anomalyCount: vs.anomalyCount,
                routingLocked: vs.routingLocked,
                hasPendingTodo: vs.hasPendingTodo,
            };
            if (vs.degradedReason !== undefined)
                copy.degradedReason = vs.degradedReason;
            if (vs.waitingSinceMs !== undefined)
                copy.waitingSinceMs = vs.waitingSinceMs;
            if (vs.settledSeq !== undefined)
                copy.settledSeq = vs.settledSeq;
            deltaFrame.visualState = copy;
            deltaKeys.push('visualState');
            if (!prev || prev.phase !== vs.phase) {
                deltaFrame.phase = vs.phase;
                deltaKeys.push('phase');
            }
            if (!prev || prev.activeCount !== vs.activeCount) {
                deltaFrame.activeCount = vs.activeCount;
                deltaKeys.push('activeCount');
            }
            if (!prev || prev.anomalyLevel !== vs.anomalyLevel) {
                deltaFrame.anomalyLevel = vs.anomalyLevel;
                deltaKeys.push('anomalyLevel');
            }
            if (!prev || prev.anomalyCount !== vs.anomalyCount) {
                deltaFrame.anomalyCount = vs.anomalyCount;
                deltaKeys.push('anomalyCount');
            }
            if (!prev || prev.routingLocked !== vs.routingLocked) {
                deltaFrame.routingLocked = vs.routingLocked;
                deltaKeys.push('routingLocked');
            }
            if (!prev || prev.hasPendingTodo !== vs.hasPendingTodo) {
                deltaFrame.hasPendingTodo = vs.hasPendingTodo;
                deltaKeys.push('hasPendingTodo');
            }
            if (!prev || prev.degradedReason !== vs.degradedReason) {
                deltaFrame.degradedReason = vs.degradedReason ?? null;
                deltaKeys.push('degradedReason');
            }
            if (!prev || prev.waitingSinceMs !== vs.waitingSinceMs) {
                deltaFrame.waitingSinceMs = vs.waitingSinceMs ?? null;
                deltaKeys.push('waitingSinceMs');
            }
            if (!prev || prev.settledSeq !== vs.settledSeq) {
                deltaFrame.settledSeq = vs.settledSeq ?? 0;
                deltaKeys.push('settledSeq');
            }
            prevVisualState = { ...copy };
        }
        const signals = lastComputedHudSignals ?? {};
        if (!hudSignalsEquals(prevHudSignals, signals)) {
            deltaFrame.hudSignals = { ...signals };
            deltaKeys.push('hudSignals');
            prevHudSignals = { ...signals };
        }
        const tokensPerSec = snapshot.tokensPerSec ?? 0;
        if (prevTokensPerSec !== tokensPerSec) {
            deltaFrame.tokensPerSec = tokensPerSec;
            deltaKeys.push('tokensPerSec');
            prevTokensPerSec = tokensPerSec;
        }
        const errorAgentCount = snapshot.errorAgentCount ?? 0;
        if (prevErrorAgentCount !== errorAgentCount) {
            deltaFrame.errorAgentCount = errorAgentCount;
            deltaKeys.push('errorAgentCount');
            prevErrorAgentCount = errorAgentCount;
        }
        const nextTopBurn = snapshot.lastSessionTopBurn;
        if (nextTopBurn) {
            if (!prevTopBurn || !topBurnEquals(prevTopBurn, nextTopBurn)) {
                const copy = {
                    providerId: nextTopBurn.providerId,
                    modelId: nextTopBurn.modelId,
                    totalTokens: nextTopBurn.totalTokens,
                    endedAt: nextTopBurn.endedAt,
                };
                deltaFrame.lastSessionTopBurn = copy;
                deltaKeys.push('lastSessionTopBurn');
                prevTopBurn = copy;
            }
        }
        else if (prevTopBurn !== null) {
            deltaFrame.lastSessionTopBurn = null;
            deltaKeys.push('lastSessionTopBurn');
            prevTopBurn = null;
        }
        const nextStats = snapshot.providerStats;
        let runTokens = 0;
        if (nextStats) {
            for (const id in nextStats) {
                if (!Object.prototype.hasOwnProperty.call(nextStats, id))
                    continue;
                const stat = nextStats[id];
                runTokens += stat.runTokens;
                const prev = Object.prototype.hasOwnProperty.call(prevProviderStats, id)
                    ? prevProviderStats[id]
                    : undefined;
                if (!prev || !providerStatsEquals(prev, stat))
                    changedProviderIds.push(id);
            }
            for (const id in prevProviderStats) {
                if (!Object.prototype.hasOwnProperty.call(prevProviderStats, id))
                    continue;
                if (!Object.prototype.hasOwnProperty.call(nextStats, id))
                    removedProviderIds.push(id);
            }
        }
        else {
            for (const id in prevProviderStats) {
                if (Object.prototype.hasOwnProperty.call(prevProviderStats, id))
                    removedProviderIds.push(id);
            }
        }
        if (changedProviderIds.length > 0 || removedProviderIds.length > 0) {
            if (changedProviderIds.length > 0) {
                const patch = {};
                for (let i = 0; i < changedProviderIds.length; i += 1) {
                    const id = changedProviderIds[i];
                    const stat = nextStats[id];
                    const copy = {
                        runTokens: stat.runTokens,
                        todayTokens: stat.todayTokens,
                        tokensPerSec: stat.tokensPerSec,
                        activeCount: stat.activeCount,
                    };
                    if (stat.cacheHitRate !== undefined)
                        copy.cacheHitRate = stat.cacheHitRate;
                    patch[id] = copy;
                }
                deltaFrame.providerStats = patch;
                deltaKeys.push('providerStats');
            }
            if (removedProviderIds.length > 0) {
                deltaFrame.removedProviders = removedProviderIds.slice();
                deltaKeys.push('removedProviders');
            }
            for (let i = 0; i < removedProviderIds.length; i += 1)
                delete prevProviderStats[removedProviderIds[i]];
            for (let i = 0; i < changedProviderIds.length; i += 1) {
                const id = changedProviderIds[i];
                const stat = nextStats[id];
                const copy = {
                    runTokens: stat.runTokens,
                    todayTokens: stat.todayTokens,
                    tokensPerSec: stat.tokensPerSec,
                    activeCount: stat.activeCount,
                };
                if (stat.cacheHitRate !== undefined)
                    copy.cacheHitRate = stat.cacheHitRate;
                prevProviderStats[id] = copy;
            }
        }
        const nextActivities = snapshot.activeSubagents ?? EMPTY_ACTIVITIES;
        if (!activeSubagentsEqual(prevActiveSubagents, nextActivities)) {
            deltaFrame.activeSubagents = nextActivities;
            deltaKeys.push('activeSubagents');
            prevActiveSubagents = nextActivities;
        }
        const nextTasksRaw = snapshot.state?.tasks ?? EMPTY_TASKS;
        let tasksChanged = nextTasksRaw.length !== prevTasks.length;
        if (!tasksChanged) {
            for (let i = 0; i < nextTasksRaw.length; i += 1) {
                if (!taskSummaryMatches(nextTasksRaw[i], prevTasks[i])) {
                    tasksChanged = true;
                    break;
                }
            }
        }
        if (tasksChanged) {
            const summaries = new Array(nextTasksRaw.length);
            for (let i = 0; i < nextTasksRaw.length; i += 1)
                summaries[i] = buildTaskSummary(nextTasksRaw[i]);
            deltaFrame.tasks = summaries;
            deltaKeys.push('tasks');
            prevTasks = summaries;
        }
        const nextCooldowns = snapshot.state?.cooldowns;
        if (!cooldownMapMatches(nextCooldowns, prevCooldowns)) {
            deltaFrame.cooldowns = copyCooldownMap(nextCooldowns ?? EMPTY_COOLDOWNS);
            deltaKeys.push('cooldowns');
            prevCooldowns = copyCooldownMap(nextCooldowns ?? EMPTY_COOLDOWNS);
        }
        const overallToday = snapshot.windowStats?.overall?.today;
        const ds = snapshot.deepseekStats;
        let cooldownCount = 0;
        let cooldownUntilMs = 0;
        if (nextCooldowns) {
            for (const key in nextCooldowns) {
                if (!Object.prototype.hasOwnProperty.call(nextCooldowns, key))
                    continue;
                const entry = nextCooldowns[key];
                if (!entry)
                    continue;
                const untilMs = Date.parse(entry.until);
                if (Number.isFinite(untilMs) && untilMs > lastSnapshotNowMs) {
                    cooldownCount += 1;
                    if (untilMs > cooldownUntilMs)
                        cooldownUntilMs = untilMs;
                }
            }
        }
        const stateDeepseek = snapshot.state?.deepseek;
        const balanceCny = typeof stateDeepseek?.balanceCny === 'number' && Number.isFinite(stateDeepseek.balanceCny)
            ? stateDeepseek.balanceCny
            : null;
        const wbCreditsRaw = snapshot.state?.workbuddy?.officialCredits;
        const workbuddyCredits = typeof wbCreditsRaw === 'number' && Number.isFinite(wbCreditsRaw) ? wbCreditsRaw : null;
        const counterPatch = {};
        let counterChanged = false;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'runTokens', runTokens) || counterChanged;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'todayTokens', numberOrZero(overallToday?.tokens)) || counterChanged;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'sessionTokens', numberOrZero(ds?.session?.totalTokens)) || counterChanged;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'deepseekTodayTokens', numberOrZero(ds?.today?.totalTokens)) || counterChanged;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'costCnyToday', numberOrZero(overallToday?.costCny)) || counterChanged;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'costUsdToday', numberOrZero(overallToday?.costUsd)) || counterChanged;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'creditsSpentToday', numberOrZero(overallToday?.creditsSpent)) || counterChanged;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'window5hUnitsToday', numberOrZero(overallToday?.window5hUnits)) || counterChanged;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'balanceCny', balanceCny) || counterChanged;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'workbuddyCredits', workbuddyCredits) || counterChanged;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'cooldownCount', cooldownCount) || counterChanged;
        counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'cooldownUntilMs', cooldownUntilMs) || counterChanged;
        if (counterChanged) {
            deltaFrame.tokenCounters = counterPatch;
            deltaKeys.push('tokenCounters');
        }
        if (deltaKeys.length === 0)
            return undefined;
        const delta = {
            version: 1,
            revision: liveDeltaRevision + 1,
        };
        if (snapshot.revision !== undefined)
            delta.snapshotRevision = snapshot.revision;
        for (let i = 0; i < deltaKeys.length; i += 1) {
            const key = deltaKeys[i];
            delta[key] = deltaFrame[key];
        }
        for (let i = 0; i < deltaKeys.length; i += 1) {
            delete deltaFrame[deltaKeys[i]];
        }
        liveDeltaRevision += 1;
        return delta;
    };
    const clearCoalesceTimer = () => {
        if (coalesceTimer) {
            clearTimeout(coalesceTimer);
            coalesceTimer = null;
        }
    };
    const clearSettledTimer = () => {
        if (settledTimer) {
            clearTimeout(settledTimer);
            settledTimer = null;
        }
    };
    const emitEnrichedState = (forceFull = true) => {
        if (hubStopped || !hasBroadcastSink)
            return;
        let snapshot;
        try {
            snapshot = runtime.getPublicSnapshot();
        }
        catch {
            return;
        }
        if (options.onStateBroadcast) {
            const snapshotRevision = typeof snapshot.revision === 'number' ? snapshot.revision : -1;
            if (forceFull || snapshotRevision !== lastFullBroadcastRevision) {
                lastFullBroadcastRevision = snapshotRevision;
                try {
                    options.onStateBroadcast(snapshot);
                }
                catch {
                    /* broadcast listeners must not break the hub */
                }
            }
        }
        if (options.onLiveDeltaBroadcast) {
            try {
                const delta = buildLiveDelta(snapshot);
                if (delta)
                    options.onLiveDeltaBroadcast(delta);
            }
            catch {
                /* live delta listeners must not break the hub */
            }
        }
        // Push the one-shot settled -> idle transition without polling.
        if (snapshot.visualState?.phase === 'settled') {
            if (!settledTimer) {
                settledTimer = setTimeout(() => {
                    settledTimer = null;
                    emitEnrichedState(true);
                }, hudVisualState_1.SETTLED_DURATION_MS + 25);
                settledTimer.unref?.();
            }
        }
        else {
            clearSettledTimer();
        }
    };
    const emitImmediateState = () => {
        if (hubStopped)
            return;
        lastBroadcastAt = Date.now();
        clearCoalesceTimer();
        if (pendingBroadcast) {
            clearTimeout(pendingBroadcast);
            pendingBroadcast = null;
        }
        emitEnrichedState(true);
    };
    const throttledBroadcast = () => {
        if (suppressTelemetryBroadcast || hubStopped)
            return;
        if (!hasBroadcastSink)
            return;
        const now = Date.now();
        const elapsed = now - lastBroadcastAt;
        if (elapsed >= 250) {
            lastBroadcastAt = now;
            clearCoalesceTimer();
            if (pendingBroadcast) {
                clearTimeout(pendingBroadcast);
                pendingBroadcast = null;
            }
            emitEnrichedState(false);
            return;
        }
        if (pendingBroadcast)
            return;
        pendingBroadcast = setTimeout(() => {
            pendingBroadcast = null;
            lastBroadcastAt = Date.now();
            emitEnrichedState(false);
        }, 250 - elapsed);
        pendingBroadcast.unref?.();
    };
    // v28 T2 — coalesce store-driven state changes (50-250ms) instead of
    // broadcasting synchronously on every commit.
    const STATE_BROADCAST_COALESCE_MS = 100;
    const scheduleBroadcast = () => {
        if (hubStopped || !hasBroadcastSink)
            return;
        const now = Date.now();
        // Leading-edge immediate when the broadcast window is clear; bursts within
        // the window coalesce into one trailing broadcast (bounded <= 250ms).
        if (!coalesceTimer && !pendingBroadcast && now - lastBroadcastAt >= STATE_BROADCAST_COALESCE_MS) {
            lastBroadcastAt = now;
            emitEnrichedState(false);
            return;
        }
        if (coalesceTimer || pendingBroadcast)
            return;
        coalesceTimer = setTimeout(() => {
            coalesceTimer = null;
            throttledBroadcast();
        }, STATE_BROADCAST_COALESCE_MS);
        coalesceTimer.unref?.();
    };
    const telemetry = new telemetry_1.SubagentTelemetry({
        onUpdate: throttledBroadcast,
        onAbort: (id) => {
            try {
                return Boolean(tasks.abortTask(id));
            }
            catch {
                return false;
            }
        },
        onRecover: (activity) => {
            const checkpoint = activity.checkpoint;
            if (!checkpoint)
                return;
            try {
                store.setProviderSetting(checkpoint.providerId, {
                    selectedModel: checkpoint.modelId,
                    ...(checkpoint.thinkingLevel ? { thinkingLevel: checkpoint.thinkingLevel } : {}),
                });
            }
            catch {
                /* recovery best-effort */
            }
        },
    });
    let workbuddyModelsRef;
    let workbuddyModelsRefs = [];
    const quota = new index_1.QuotaManager({
        store,
        hubDir,
        resolveDeps,
        onFreeQuotaAlert: (alert) => {
            try {
                store.emitFlash({
                    kind: alert.code === 'free_quota_exhausted_fallback' ? 'fallback' : 'warning',
                    text: `${alert.code}: ${alert.message}`,
                    provider: 'workbuddy',
                    model: alert.modelId,
                });
            }
            catch {
                /* flash broadcast errors must not break the quota engine */
            }
        },
        onMultiplierDrift: (modelId, creditsUsed) => {
            for (const manager of workbuddyModelsRefs) {
                try {
                    manager.verifyMultiplierDrift(modelId, creditsUsed);
                }
                catch {
                    /* drift strip is best-effort */
                }
            }
        },
    });
    const getWbConfigSourceProvider = (sourceId) => {
        const providers = store.getConfigs().providers.providers;
        return (providers.find((provider) => provider.id === sourceId) ??
            (sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN
                ? providers.find((provider) => provider.id === 'workbuddy')
                : undefined));
    };
    const buildWorkbuddyModelsManager = (sourceId) => {
        const sourceState = store.getWorkbuddySourceState(sourceId);
        const provider = getWbConfigSourceProvider(sourceId);
        const fallbackTimezone = sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
            ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
            : timezone_1.DEFAULT_RESET_TIMEZONE_CN;
        const resetTimezone = (0, timezone_1.normalizeResetTimezone)(sourceState?.resetTimezone ?? provider?.resetTimezone, fallbackTimezone);
        return new workbuddyModels_1.WorkbuddyModelsManager(hubDir, Date.now, undefined, {
            sourceId,
            resetTimezone,
            profileDir: (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(hubDir, sourceId),
            getFreeQuotas: (nowMs) => quota.getOAuthCredits(sourceId).getFreeQuotas(nowMs),
            onCatalogServerQuota: (snapshot, nowMs) => {
                try {
                    quota.getOAuthCredits(sourceId).scanCatalogFreeQuota(snapshot, { source: 'local_cache', nowMs });
                }
                catch {
                    /* passive catalog scan must never break runtime startup */
                }
            },
        });
    };
    const workbuddyModels = buildWorkbuddyModelsManager(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    const workbuddyModelsBySource = {
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: workbuddyModels,
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: buildWorkbuddyModelsManager(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL),
    };
    workbuddyModelsRef = workbuddyModels;
    workbuddyModelsRefs = [workbuddyModelsBySource[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN], workbuddyModelsBySource[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]];
    const workbuddyAuth = options.workbuddyAuth ??
        (0, workbuddyAuthService_1.createWorkbuddyAuthService)({
            hubDir,
            store,
            quota,
            resolveBinary: () => (0, cliSubagent_1.resolveCliBinary)({ env: options.env }),
            ...(options.openExternal
                ? { openExternal: options.openExternal }
                : {}),
            onBroadcast: () => scheduleBroadcast(),
        });
    const visualTracker = (0, hudVisualState_1.createHudVisualStateTracker)();
    let lastFallbackAtMs;
    let lastWarningAtMs;
    let lastWarningText = '';
    const buildHudSignals = (snapshot, nowMs, precomputedQuad, precomputedModels, precomputedQuadsBySource, precomputedModelsBySource) => {
        const signals = {};
        const processQuad = (quad, wbState) => {
            if (!quad)
                return;
            const wbEnabled = Boolean(wbState?.enabled) ||
                (typeof wbState?.quotaSource === 'string' && wbState.quotaSource !== 'unconfigured');
            try {
                if (quad.credentialHealth?.status === 'paused')
                    signals.credentialPaused = true;
                if (wbEnabled &&
                    Array.isArray(quad.actionAlerts) &&
                    quad.actionAlerts.some((alert) => alert && (alert.code === 'checkin_unclaimed' || alert.code === 'checkin_pending'))) {
                    signals.checkinPending = true;
                }
                if (typeof quad.expiringSoonCredits === 'number' && quad.expiringSoonCredits > 0) {
                    signals.expiringSoon = true;
                }
                const modelCooldowns = quad.modelCooldowns;
                if (modelCooldowns && typeof modelCooldowns === 'object') {
                    for (const entry of Object.values(modelCooldowns)) {
                        if (entry && typeof entry.untilMs === 'number' && entry.untilMs > nowMs) {
                            signals.modelCooldown = true;
                            break;
                        }
                    }
                }
                // Amber todo dot only for >=85% free-quota near-limit; no red anomaly glow.
                if (Array.isArray(quad.actionAlerts) &&
                    quad.actionAlerts.some((alert) => alert && alert.code === 'free_quota_near_limit')) {
                    signals.hasPendingTodo = true;
                }
            }
            catch {
                /* WorkBuddy quad telemetry is best-effort */
            }
        };
        const processModels = (models) => {
            try {
                if (Array.isArray(models?.models) &&
                    models.models.some((model) => model.driftDetected === true)) {
                    signals.multiplierDrift = true;
                }
            }
            catch {
                /* multiplier drift check is best-effort */
            }
        };
        for (const sourceId of workbuddyProfiles_1.WORKBUDDY_SOURCE_IDS) {
            const wbState = sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN
                ? (snapshot.state?.workbuddySources?.[sourceId] ?? snapshot.state?.workbuddy)
                : snapshot.state?.workbuddySources?.[sourceId];
            let quad = precomputedQuadsBySource?.[sourceId];
            if (quad === undefined) {
                try {
                    quad = quota.getOAuthCredits(sourceId).getQuadState(nowMs);
                }
                catch {
                    quad = undefined;
                }
            }
            if (quad === undefined &&
                sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN &&
                precomputedQuad !== undefined) {
                quad = precomputedQuad;
            }
            processQuad(quad, wbState);
            let models = precomputedModelsBySource?.[sourceId];
            if (models === undefined) {
                try {
                    models = workbuddyModelsBySource[sourceId].getSnapshot(nowMs);
                }
                catch {
                    models = undefined;
                }
            }
            if (models === undefined &&
                sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN &&
                precomputedModels !== undefined) {
                models = precomputedModels;
            }
            processModels(models);
        }
        if (typeof lastFallbackAtMs === 'number' &&
            nowMs - lastFallbackAtMs >= 0 &&
            nowMs - lastFallbackAtMs < hudVisualState_1.FALLBACK_SIGNAL_TTL_MS) {
            signals.fallbackActive = true;
        }
        if (typeof lastWarningAtMs === 'number' &&
            nowMs - lastWarningAtMs >= 0 &&
            nowMs - lastWarningAtMs < hudVisualState_1.FALLBACK_SIGNAL_TTL_MS &&
            /drift|multiplier/i.test(lastWarningText)) {
            signals.multiplierDrift = true;
        }
        return signals;
    };
    const tasks = new taskManager_1.TaskManager({
        store,
        quota,
        workbuddyModels,
        workbuddyModelsBySource,
        hubDir,
        telemetry,
        analytics,
        ...(options.onDeepseekUsage ? { onDeepseekUsage: options.onDeepseekUsage } : {}),
        ...(options.loadCustomModels ? { resolveDeps } : {}),
        cliReady,
        ...(detectedCli?.available ? { cliBinary: detectedCli } : {}),
        ...(options.compaction ? { compaction: options.compaction } : {}),
    });
    const unsubState = hasBroadcastSink
        ? store.onStateChange(() => {
            scheduleBroadcast();
        })
        : () => undefined;
    const unsubFlash = store.onFlash((event) => {
        if (event.kind === 'fallback') {
            lastFallbackAtMs = event.timestamp;
        }
        else if (event.kind === 'warning') {
            lastWarningAtMs = event.timestamp;
            lastWarningText = event.text || '';
        }
        try {
            options.onFlashBroadcast?.(event);
        }
        catch {
            /* flash listeners must not break the hub */
        }
    });
    /**
     * Handle a `POST /_hub/telemetry/report` payload from external workers
     * (e.g. ds_job.py). Feeds telemetry, analytics, and deepseek usage.
     */
    const onTelemetryReport = (payload) => {
        const id = typeof payload.id === 'string' ? payload.id : '';
        if (!id)
            return;
        const phase = payload.phase;
        const providerId = typeof payload.providerId === 'string' && payload.providerId ? payload.providerId : 'deepseek';
        const modelId = typeof payload.modelId === 'string' && payload.modelId ? payload.modelId : providerId;
        if (phase === 'start') {
            telemetry.beginActivity({
                id,
                source: payload.source || 'hub_mcp',
                providerId,
                modelId,
            });
            emitImmediateState();
            return;
        }
        if (phase === 'error') {
            const message = String(payload.errorMessage || 'Worker error');
            telemetry.recordProviderError(id, {
                status: typeof payload.status === 'number' ? payload.status : undefined,
                message,
                fatal: true,
            });
            telemetry.endActivity(id, { status: 'failed', errorMessage: message });
            emitImmediateState();
            return;
        }
        if (phase === 'end') {
            const inputTokens = num(payload.inputTokens);
            const outputTokens = num(payload.outputTokens);
            const cacheHitTokens = num(payload.cacheHitTokens);
            const cacheMissTokens = num(payload.cacheMissTokens);
            const reasoningTokens = num(payload.reasoningTokens);
            const totalTokens = num(payload.totalTokens);
            const elapsedSec = num(payload.elapsedSec);
            const tokensPerSec = elapsedSec !== undefined && elapsedSec > 0
                ? Math.round(((outputTokens || totalTokens || 0) / elapsedSec) * 10) / 10
                : undefined;
            const status = payload.status === 'failed' ? 'failed' : payload.status === 'aborted' ? 'aborted' : 'completed';
            const costUsd = num(payload.costUsd);
            const costCny = num(payload.costCny);
            const creditsSpent = num(payload.creditsSpent) ?? num(payload.creditsUsed);
            const window5hUnits = num(payload.window5hUnits);
            telemetry.endActivity(id, {
                status,
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
                ...(cacheHitTokens !== undefined ? { cacheHitTokens } : {}),
                ...(cacheMissTokens !== undefined ? { cacheMissTokens } : {}),
                ...(totalTokens !== undefined ? { totalTokens } : {}),
            });
            analytics.record({
                providerId,
                ...(cacheHitTokens !== undefined ? { inputCacheHit: cacheHitTokens } : {}),
                ...(cacheMissTokens !== undefined ? { inputCacheMiss: cacheMissTokens } : {}),
                ...(inputTokens !== undefined ? { inputTokens } : {}),
                ...(outputTokens !== undefined ? { outputTokens } : {}),
                ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
                ...(costUsd !== undefined ? { costUsd } : {}),
                ...(costCny !== undefined ? { costCny } : {}),
                ...(creditsSpent !== undefined ? { creditsSpent } : {}),
                ...(window5hUnits !== undefined ? { window5hUnits } : {}),
            });
            if (providerId === 'deepseek' && (inputTokens || outputTokens || totalTokens)) {
                const prevSuppress = suppressTelemetryBroadcast;
                suppressTelemetryBroadcast = true;
                try {
                    options.onDeepseekUsage?.({
                        model: modelId,
                        inputTokens: inputTokens || 0,
                        outputTokens: outputTokens || 0,
                        ...(cacheHitTokens !== undefined ? { cacheHitTokens } : {}),
                        ...(cacheMissTokens !== undefined ? { cacheMissTokens } : {}),
                        ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
                    });
                }
                catch {
                    /* usage listeners must not break telemetry */
                }
                finally {
                    suppressTelemetryBroadcast = prevSuppress;
                }
            }
            emitImmediateState();
        }
    };
    const handleHttpRequest = (req, res) => (0, httpRoutes_1.handleHubRequest)(req, res, {
        store,
        tasks,
        quota,
        workbuddyModels,
        workbuddyModelsBySource,
        workbuddyAuth,
        ...(options.openExternal ? { openExternal: options.openExternal } : {}),
        hubDir,
        cliReady,
        token,
        instance,
        telemetry,
        analytics,
        onTelemetryReport,
        visualTracker,
        getHudSignals: buildHudSignals,
        getCompactionConfig: () => store.getCompactionConfig(),
        ...(options.getDeepseekStats ? { getDeepseekStats: options.getDeepseekStats } : {}),
    });
    const attachToExternalServer = options.attachToExternalServer === true;
    let server;
    if (attachToExternalServer) {
        // External server (e.g. the proxy) owns the socket; we only expose handleHttpRequest.
        server = undefined;
    }
    else {
        server = http.createServer((req, res) => {
            const handled = handleHttpRequest(req, res);
            if (!handled) {
                res.writeHead(404, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'not_found' }));
            }
        });
    }
    let boundPort = 0;
    const host = options.host ?? '127.0.0.1';
    // Declared with `let` so `stop()` can clear and null them without a
    // "Assignment to constant variable" TypeError.
    let hangingTimer = null;
    const runtime = {
        instance,
        get port() {
            return boundPort;
        },
        token,
        store,
        tasks,
        quota,
        analytics,
        telemetry,
        workbuddyModels,
        workbuddyAuth,
        hubDir,
        workbuddyModelsBySource,
        server,
        handleHttpRequest,
        bindRuntimePort(port) {
            boundPort = port;
            const info = { version: 1, port, pid: process.pid, instance, token };
            (0, stateStore_1.writeRuntimeFile)(hubDir, info);
            return info;
        },
        getPublicSnapshot() {
            const nowMs = Date.now();
            lastSnapshotNowMs = nowMs;
            const deepseekStats = options.getDeepseekStats ? options.getDeepseekStats() : undefined;
            const liveDeepseek = extractDeepseekBalanceFromStats(deepseekStats);
            const base = store.getPublicSnapshot(deepseekStats);
            if (liveDeepseek) {
                const prevState = base.state;
                const prevQuota = prevState.quotas?.deepseek;
                if (prevState.deepseek?.balanceCny !== liveDeepseek.balance ||
                    prevQuota?.balance !== liveDeepseek.balance ||
                    prevQuota?.currency !== liveDeepseek.currency) {
                    base.state = {
                        ...prevState,
                        deepseek: { ...prevState.deepseek, balanceCny: liveDeepseek.balance },
                        quotas: {
                            ...(prevState.quotas ?? {}),
                            deepseek: {
                                ...(prevQuota ?? {
                                    providerId: 'deepseek',
                                    driver: 'balance_api',
                                    source: 'deepseek_monitor',
                                }),
                                providerId: 'deepseek',
                                driver: prevQuota?.driver || 'balance_api',
                                source: prevQuota?.source || 'deepseek_monitor',
                                status: liveDeepseek.isAvailable ? 'ok' : 'warn',
                                balance: liveDeepseek.balance,
                                currency: liveDeepseek.currency,
                                updatedAt: liveDeepseek.updatedAt || prevQuota?.updatedAt || new Date(nowMs).toISOString(),
                            },
                        },
                    };
                }
            }
            const telemetrySnapshot = telemetry.getSnapshot(nowMs);
            const dailyStats = analytics.getProviderDailyStats(nowMs);
            const providers = base.providers;
            let providerIdsValid = cachedProviderIds.length === providers.length;
            if (providerIdsValid) {
                for (let i = 0; i < providers.length; i += 1) {
                    if (providers[i].id !== cachedProviderIds[i]) {
                        providerIdsValid = false;
                        break;
                    }
                }
            }
            if (!providerIdsValid) {
                cachedProviderIds.length = providers.length;
                for (let i = 0; i < providers.length; i += 1)
                    cachedProviderIds[i] = providers[i].id;
            }
            const providerStats = (0, telemetry_1.applyDeepseekStatsFallback)((0, telemetry_1.buildProviderStats)(telemetrySnapshot.providerStats, dailyStats, cachedProviderIds), deepseekStats);
            const currencyByProvider = refreshCurrencyMap(base.state?.quotas);
            windowStatsOptions.currencyByProvider = currencyByProvider;
            windowStatsOptions.providerIds = cachedProviderIds;
            windowStatsOptions.deepseekStats = deepseekStats;
            const windowStats = analytics.getWindowStats(nowMs, windowStatsOptions);
            base.activeSubagents = telemetrySnapshot.activeSubagents;
            base.errorAgentCount = telemetrySnapshot.errorAgentCount;
            base.tokensPerSec = telemetrySnapshot.tokensPerSec;
            base.providerStats = providerStats;
            base.windowStats = windowStats;
            if (telemetrySnapshot.lastSessionTopBurn) {
                base.lastSessionTopBurn = telemetrySnapshot.lastSessionTopBurn;
            }
            else {
                delete base.lastSessionTopBurn;
            }
            const activeSource = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(base.workbuddyActiveSource) ??
                store.getWorkbuddyActiveSource?.() ??
                workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
            const quadsBySource = {};
            const modelsBySource = {};
            const enrichedSources = {};
            let cnLoggedIn;
            let intlLoggedIn;
            let cnAuth;
            let intlAuth;
            const authEquals = (a, b) => a.state === b.state &&
                a.verifiedAt === b.verifiedAt &&
                a.lastAuthError === b.lastAuthError &&
                a.lastErrorCode === b.lastErrorCode;
            for (const sourceId of workbuddyProfiles_1.WORKBUDDY_SOURCE_IDS) {
                const baseSource = base.workbuddySources?.[sourceId];
                const sourceState = base.state?.workbuddySources?.[sourceId] ??
                    (sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN ? base.state?.workbuddy : undefined) ??
                    store.getWorkbuddySourceState(sourceId);
                const profileDir = baseSource?.profileDir || (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(hubDir, sourceId);
                const persistedAuth = sourceState?.auth
                    ? (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(sourceState.auth)
                    : undefined;
                const auth = persistedAuth
                    ? persistedAuth
                    : (0, workbuddyProfiles_1.reconcileWorkbuddyAuthForProfile)(profileDir, undefined, sourceState?.loggedIn ?? baseSource?.loggedIn);
                if (!persistedAuth || !authEquals(persistedAuth, auth)) {
                    try {
                        store.setWorkbuddyConfig({ auth }, sourceId);
                    }
                    catch {
                        /* best-effort persistence */
                    }
                }
                const loggedIn = (0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(auth.state);
                if (sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
                    cnLoggedIn = loggedIn;
                    cnAuth = auth;
                }
                else {
                    intlLoggedIn = loggedIn;
                    intlAuth = auth;
                }
                const provider = getWbConfigSourceProvider(sourceId);
                const resetTimezone = (0, timezone_1.normalizeResetTimezone)(sourceState?.resetTimezone ?? baseSource?.resetTimezone ?? provider?.resetTimezone, sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
                    ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
                    : timezone_1.DEFAULT_RESET_TIMEZONE_CN);
                let quad;
                try {
                    quad = (0, oauthCredits_1.projectPublicWorkbuddyQuad)(quota.getOAuthCredits(sourceId).getQuadState(nowMs, { includeLedgerSeen: false }));
                    quadsBySource[sourceId] = quad;
                }
                catch {
                    /* WorkBuddy quad telemetry is best-effort */
                }
                let modelsSnapshot;
                try {
                    modelsSnapshot = workbuddyModelsBySource[sourceId].getSnapshot(nowMs);
                    modelsBySource[sourceId] = modelsSnapshot;
                }
                catch {
                    /* WorkBuddy models snapshot is best-effort */
                }
                let freeQuota;
                try {
                    freeQuota = quota.getOAuthCredits(sourceId).getFreeQuota();
                }
                catch {
                    freeQuota = baseSource?.freeQuota;
                }
                const credentialHealth = quad?.credentialHealth ?? sourceState?.credentialHealth ?? baseSource?.credentialHealth;
                enrichedSources[sourceId] = {
                    ...(baseSource ?? {
                        providerId: sourceId,
                        label: provider?.label ?? (0, workbuddyProfiles_1.labelForWorkbuddySource)(sourceId),
                        edition: (0, workbuddyProfiles_1.editionForSourceId)(sourceId),
                        loggedIn,
                        auth,
                        profileDir,
                        profileIsolated: true,
                        resetTimezone,
                        selectedModel: sourceState?.selectedModel ?? 'workbuddy-default',
                    }),
                    providerId: sourceId,
                    label: baseSource?.label ?? provider?.label ?? (0, workbuddyProfiles_1.labelForWorkbuddySource)(sourceId),
                    edition: (0, workbuddyProfiles_1.editionForSourceId)(sourceId),
                    loggedIn,
                    auth,
                    profileDir,
                    profileIsolated: true,
                    resetTimezone,
                    selectedModel: sourceState?.selectedModel ?? baseSource?.selectedModel ?? 'workbuddy-default',
                    ...(baseSource?.config ? { config: baseSource.config } : {}),
                    ...(quad !== undefined ? { quad } : {}),
                    ...(modelsSnapshot !== undefined ? { models: modelsSnapshot } : {}),
                    ...(freeQuota !== undefined ? { freeQuota } : {}),
                    ...(credentialHealth !== undefined ? { credentialHealth } : {}),
                };
            }
            const prevState = base.state;
            const prevSources = prevState.workbuddySources;
            const cnAuthChanged = cnAuth !== undefined &&
                (prevState.workbuddy === undefined ||
                    prevState.workbuddy.loggedIn !== cnLoggedIn ||
                    !prevState.workbuddy.auth ||
                    !authEquals((0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(prevState.workbuddy.auth), cnAuth));
            const nextCnState = cnAuthChanged
                ? {
                    ...prevState.workbuddy,
                    ...(cnAuth !== undefined ? { auth: cnAuth } : {}),
                    ...(cnLoggedIn !== undefined ? { loggedIn: cnLoggedIn } : {}),
                }
                : prevState.workbuddy;
            const prevIntlState = prevSources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL];
            const intlAuthChanged = prevIntlState !== undefined &&
                intlAuth !== undefined &&
                (prevIntlState.loggedIn !== intlLoggedIn ||
                    !prevIntlState.auth ||
                    !authEquals((0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(prevIntlState.auth), intlAuth));
            const nextIntlState = intlAuthChanged
                ? {
                    ...prevIntlState,
                    ...(intlAuth !== undefined ? { auth: intlAuth } : {}),
                    ...(intlLoggedIn !== undefined ? { loggedIn: intlLoggedIn } : {}),
                }
                : prevIntlState;
            if (nextCnState !== prevState.workbuddy || nextIntlState !== prevIntlState) {
                const nextSources = {
                    ...(prevSources ?? {}),
                    [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: nextCnState ?? prevSources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN] ?? prevState.workbuddy,
                    ...(nextIntlState ? { [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: nextIntlState } : {}),
                };
                base.state = {
                    ...prevState,
                    workbuddy: nextSources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN] ?? prevState.workbuddy,
                    workbuddySources: nextSources,
                };
            }
            base.workbuddySources = enrichedSources;
            base.workbuddyActiveSource = activeSource;
            const workbuddyQuad = quadsBySource[activeSource] ?? quadsBySource[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN];
            const workbuddyModelsSnapshot = modelsBySource[activeSource] ?? modelsBySource[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN];
            if (workbuddyQuad !== undefined)
                base.workbuddyQuad = workbuddyQuad;
            if (workbuddyModelsSnapshot !== undefined)
                base.workbuddyModels = workbuddyModelsSnapshot;
            const hudSignals = buildHudSignals(base, nowMs, workbuddyQuad, workbuddyModelsSnapshot, quadsBySource, modelsBySource);
            lastComputedHudSignals = hudSignals;
            visualInputScratch.version = 1;
            visualInputScratch.state = base.state;
            visualInputScratch.providers = base.providers;
            visualInputScratch.deepseekStats = deepseekStats;
            visualInputScratch.activeSubagents = base.activeSubagents;
            visualInputScratch.errorAgentCount = base.errorAgentCount;
            visualInputScratch.hudSignals = hudSignals;
            visualInputScratch.workbuddyQuad = workbuddyQuad;
            visualInputScratch.workbuddyModels = workbuddyModelsSnapshot;
            visualInputScratch.workbuddySources = base.workbuddySources;
            visualInputScratch.workbuddyActiveSource = base.workbuddyActiveSource;
            visualInputHasher.writeObjectExcludingKey(visualInputScratch);
            const visualHashFirst = visualInputHasher.first;
            const visualHashSecond = visualInputHasher.second;
            let visualState;
            const canReuseVisual = hasVisualCache &&
                lastVisualState !== undefined &&
                visualHashFirst === lastVisualHashFirst &&
                visualHashSecond === lastVisualHashSecond &&
                (nowMs === lastVisualNowMs || lastVisualStaticIdle);
            if (canReuseVisual) {
                visualState = lastVisualState;
                lastVisualNowMs = nowMs;
            }
            else {
                visualState = visualTracker.update(visualInputScratch, nowMs);
                hasVisualCache = true;
                lastVisualHashFirst = visualHashFirst;
                lastVisualHashSecond = visualHashSecond;
                lastVisualNowMs = nowMs;
                lastVisualState = visualState;
                lastVisualStaticIdle =
                    visualState.phase === 'idle' &&
                        visualState.activeCount === 0 &&
                        visualState.anomalyLevel === 0 &&
                        visualState.anomalyCount === 0 &&
                        visualState.degradedReason === undefined &&
                        visualState.waitingSinceMs === undefined;
            }
            base.visualState = visualState;
            let snapshotChanged = false;
            try {
                snapshotHasher.writeObjectExcludingKey(base, 'revision');
                const fpFirst = snapshotHasher.first;
                const fpSecond = snapshotHasher.second;
                if (!hasSnapshotFingerprint ||
                    fpFirst !== lastFingerprintFirst ||
                    fpSecond !== lastFingerprintSecond) {
                    hasSnapshotFingerprint = true;
                    lastFingerprintFirst = fpFirst;
                    lastFingerprintSecond = fpSecond;
                    snapshotChanged = true;
                }
            }
            catch {
                snapshotChanged = true;
            }
            if (snapshotChanged)
                snapshotRevision += 1;
            base.revision = snapshotRevision;
            return base;
        },
        handleProxyActivity(event) {
            if (!event || typeof event.id !== 'string' || !event.id)
                return;
            const phase = event.phase;
            const immediate = phase === 'start' || phase === 'end' || phase === 'error';
            const providerId = typeof event.providerId === 'string' && event.providerId ? event.providerId : 'custom';
            const modelId = typeof event.modelId === 'string' && event.modelId ? event.modelId : providerId;
            const cacheHitTokens = typeof event.cacheHitTokens === 'number'
                ? event.cacheHitTokens
                : typeof event.cachedTokens === 'number'
                    ? event.cachedTokens
                    : undefined;
            let changed = false;
            const prevSuppress = suppressTelemetryBroadcast;
            suppressTelemetryBroadcast = true;
            try {
                switch (phase) {
                    case 'start': {
                        telemetry.beginActivity({
                            id: event.id,
                            source: event.source ?? 'hub_mcp',
                            providerId,
                            modelId,
                            ...(typeof event.contextUsagePct === 'number' ? { contextUsagePct: event.contextUsagePct } : {}),
                            ...(event.checkpoint ? { checkpoint: event.checkpoint } : {}),
                        });
                        changed = true;
                        break;
                    }
                    case 'chunk':
                    case 'update': {
                        const updated = telemetry.updateActivity(event.id, {
                            ...(typeof event.inputTokens === 'number' ? { inputTokens: event.inputTokens } : {}),
                            ...(typeof event.outputTokens === 'number' ? { outputTokens: event.outputTokens } : {}),
                            ...(typeof cacheHitTokens === 'number' ? { cacheHitTokens } : {}),
                            ...(typeof event.cacheMissTokens === 'number' ? { cacheMissTokens: event.cacheMissTokens } : {}),
                            ...(typeof event.totalTokens === 'number' ? { totalTokens: event.totalTokens } : {}),
                            ...(typeof event.contextUsagePct === 'number' ? { contextUsagePct: event.contextUsagePct } : {}),
                            ...(event.status ? { status: event.status } : {}),
                            ...(event.toolFailure !== undefined ? { toolFailure: event.toolFailure } : {}),
                            ...(typeof event.retryIncrement === 'number' ? { retryIncrement: event.retryIncrement } : {}),
                            ...(event.awaitingApproval !== undefined ? { awaitingApproval: event.awaitingApproval } : {}),
                            ...(typeof event.tokensPerSec === 'number' ? { tokensPerSec: event.tokensPerSec } : {}),
                        });
                        changed = Boolean(updated);
                        break;
                    }
                    case 'error': {
                        const raw = event;
                        const errorInput = event.error ??
                            (typeof event.errorMessage === 'string' && event.errorMessage
                                ? { message: event.errorMessage, fatal: true }
                                : typeof raw.message === 'string' && raw.message
                                    ? {
                                        message: raw.message,
                                        ...(typeof raw.status === 'number' ? { status: raw.status } : {}),
                                    }
                                    : undefined);
                        if (errorInput) {
                            changed = Boolean(telemetry.recordProviderError(event.id, errorInput));
                        }
                        break;
                    }
                    case 'end': {
                        const raw = event;
                        const outcome = event.outcome ??
                            (raw.status === 'failed' || raw.status === 'aborted' ? raw.status : 'completed');
                        const ended = telemetry.endActivity(event.id, {
                            status: outcome,
                            ...(typeof event.inputTokens === 'number' ? { inputTokens: event.inputTokens } : {}),
                            ...(typeof event.outputTokens === 'number' ? { outputTokens: event.outputTokens } : {}),
                            ...(typeof cacheHitTokens === 'number' ? { cacheHitTokens } : {}),
                            ...(typeof event.cacheMissTokens === 'number' ? { cacheMissTokens: event.cacheMissTokens } : {}),
                            ...(typeof event.totalTokens === 'number' ? { totalTokens: event.totalTokens } : {}),
                            ...(typeof event.tokensPerSec === 'number' ? { tokensPerSec: event.tokensPerSec } : {}),
                            ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
                        });
                        changed = true;
                        const total = ended?.totalTokens ?? event.totalTokens ?? 0;
                        const costUsd = num(event.costUsd);
                        const costCny = num(event.costCny);
                        const creditsSpent = num(event.creditsSpent) ?? num(event.creditsUsed);
                        const window5hUnits = num(event.window5hUnits);
                        const hasSpend = (costUsd ?? 0) > 0 ||
                            (costCny ?? 0) > 0 ||
                            (creditsSpent ?? 0) > 0 ||
                            (window5hUnits ?? 0) > 0;
                        if (total > 0 || event.requests || hasSpend) {
                            analytics.record({
                                providerId,
                                ...(typeof event.inputTokens === 'number' ? { inputTokens: event.inputTokens } : {}),
                                ...(typeof event.outputTokens === 'number' ? { outputTokens: event.outputTokens } : {}),
                                ...(typeof cacheHitTokens === 'number' ? { inputCacheHit: cacheHitTokens } : {}),
                                ...(typeof event.cacheMissTokens === 'number' ? { inputCacheMiss: event.cacheMissTokens } : {}),
                                ...(typeof event.tokensPerSec === 'number' ? { tokensPerSec: event.tokensPerSec } : {}),
                                ...(costUsd !== undefined ? { costUsd } : {}),
                                ...(costCny !== undefined ? { costCny } : {}),
                                ...(creditsSpent !== undefined ? { creditsSpent } : {}),
                                ...(window5hUnits !== undefined ? { window5hUnits } : {}),
                                requests: event.requests ?? 1,
                            });
                        }
                        break;
                    }
                    default:
                        break;
                }
            }
            catch {
                /* telemetry/analytics must never throw into the proxy path */
            }
            finally {
                suppressTelemetryBroadcast = prevSuppress;
            }
            if (immediate) {
                emitImmediateState();
            }
            else if ((phase === 'chunk' || phase === 'update') && changed) {
                throttledBroadcast();
            }
        },
        reportProxyActivity(event) {
            runtime.handleProxyActivity(event);
        },
        broadcastState(immediate = false) {
            if (immediate)
                emitImmediateState();
            else
                throttledBroadcast();
        },
        emitFlash(event) {
            return store.emitFlash(event);
        },
        syncDeepseekBalance(stats) {
            const source = stats !== undefined ? stats : options.getDeepseekStats ? options.getDeepseekStats() : undefined;
            const live = extractDeepseekBalanceFromStats(source);
            if (!live)
                return undefined;
            store.syncDeepseekBalance(live.balance, {
                driver: 'balance_api',
                status: live.isAvailable ? 'ok' : 'warn',
                source: 'deepseek_monitor',
                currency: live.currency,
                ...(live.updatedAt ? { updatedAt: live.updatedAt } : {}),
            });
            emitImmediateState();
            return live.balance;
        },
        reprobeCli() {
            const detected = (0, cliSubagent_1.resolveCliBinary)({ env: options.env });
            const nextReady = options.cliReady !== undefined ? Boolean(options.cliReady) : Boolean(detected.available);
            if (nextReady !== cliReady) {
                cliReady = nextReady;
                store.setCliReady(cliReady);
                tasks.setCliReady(cliReady);
            }
            if (detected.available) {
                tasks.setCliBinary(detected);
            }
            else {
                tasks.setCliBinary(undefined);
            }
            for (const sourceId of workbuddyProfiles_1.WORKBUDDY_SOURCE_IDS) {
                try {
                    const driver = quota.getOAuthCredits(sourceId);
                    if (detected.version) {
                        driver.resetCredentialHealth(detected.available, detected.version);
                    }
                    else {
                        driver.resetCredentialHealth(detected.available);
                    }
                }
                catch {
                    /* credential health re-probe is best-effort */
                }
                try {
                    reconcileWorkbuddyAuthSource(sourceId);
                }
                catch {
                    /* best-effort login status sync */
                }
            }
            emitImmediateState();
            return detected;
        },
        async stop() {
            hubStopped = true;
            if (hangingTimer) {
                clearInterval(hangingTimer);
                hangingTimer = null;
            }
            if (pendingBroadcast) {
                clearTimeout(pendingBroadcast);
                pendingBroadcast = null;
            }
            clearCoalesceTimer();
            clearSettledTimer();
            unsubState();
            unsubFlash();
            tasks.abortAll();
            store.dispose();
            (0, stateStore_1.removeRuntimeFile)(hubDir, instance);
            if (attachToExternalServer)
                return;
            await new Promise((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections?.();
            });
        },
    };
    // Periodic hang detection (5s). `.unref()` so it never keeps the process alive.
    hangingTimer = setInterval(() => {
        try {
            if (telemetry.checkHanging())
                emitImmediateState();
        }
        catch {
            /* ignore */
        }
    }, 5000);
    hangingTimer.unref?.();
    if (!attachToExternalServer) {
        await new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(options.port ?? 0, host, () => {
                server.removeListener('error', reject);
                const address = server.address();
                boundPort = typeof address === 'object' && address ? address.port : 0;
                resolve();
            });
        });
        runtime.bindRuntimePort(boundPort);
    }
    return runtime;
}
let current = null;
async function initHubRuntime(options) {
    if (current)
        return current;
    current = await createHubRuntime(options);
    return current;
}
function getHubRuntime() {
    return current;
}
async function stopHubRuntime() {
    const runtime = current;
    current = null;
    if (runtime)
        await runtime.stop();
}
//# sourceMappingURL=index.js.map