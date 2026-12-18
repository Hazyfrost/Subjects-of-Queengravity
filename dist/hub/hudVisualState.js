"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.HudVisualStateTracker = exports.FALLBACK_SIGNAL_TTL_MS = exports.SETTLED_ANTI_FLICKER_MS = exports.SETTLED_MIN_RUN_MS = exports.SETTLED_DURATION_MS = exports.WAITING_THRESHOLD_MS = void 0;
exports.deriveHudVisualTelemetry = deriveHudVisualTelemetry;
exports.createHudVisualStateTracker = createHudVisualStateTracker;
exports.createHudVisualTracker = createHudVisualTracker;
exports.WAITING_THRESHOLD_MS = 12000;
exports.SETTLED_DURATION_MS = 850;
exports.SETTLED_MIN_RUN_MS = 400;
exports.SETTLED_ANTI_FLICKER_MS = exports.SETTLED_MIN_RUN_MS;
exports.FALLBACK_SIGNAL_TTL_MS = 15000;
const ENDED_ANOMALY_GRACE_MS = 60000;
const DEFAULT_EXTRACT_OPTIONS = {
    waitingThresholdMs: exports.WAITING_THRESHOLD_MS,
    settledDurationMs: exports.SETTLED_DURATION_MS,
    minRunDurationMs: exports.SETTLED_MIN_RUN_MS,
};
function finiteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function parseIsoMs(value) {
    if (typeof value !== 'string' || !value)
        return undefined;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
}
function clampAnomalyLevel(value) {
    const int = Math.round(Number.isFinite(value) ? value : 0);
    if (int <= 0)
        return 0;
    if (int >= 6)
        return 6;
    return int;
}
function anomalyLevelOf(anomaly) {
    switch (anomaly.kind) {
        case 'retry_storm':
            return 6;
        case 'circuit_broken':
            return 6;
        case 'provider_auth_401':
            return 5;
        case 'tool_loop':
            return 5;
        case 'fatal':
            return 4;
        case 'provider_billing_402':
            return 4;
        case 'hanging':
            return 3;
        case 'provider_rate_limit_429':
            return 2;
        case 'awaiting_approval':
            return 2;
        case 'context_high':
            return 1;
        default: {
            switch (anomaly.severity) {
                case 'urgent_loop':
                    return 5;
                case 'fatal_transient':
                    return 4;
                case 'hanging':
                    return 3;
                case 'blocking':
                    return 3;
                case 'context':
                    return 1;
                default:
                    return 1;
            }
        }
    }
}
function isCliProvider(providerId, cliProviderIds) {
    return Boolean(providerId && cliProviderIds.has(providerId));
}
function hasActiveModelCooldown(state, nowMs) {
    if (!state || typeof state !== 'object')
        return false;
    const cooldowns = state.cooldowns;
    if (cooldowns && typeof cooldowns === 'object') {
        for (const entry of Object.values(cooldowns)) {
            if (!entry || typeof entry !== 'object')
                continue;
            const until = parseIsoMs(entry.until);
            if (until !== undefined && until > nowMs)
                return true;
        }
    }
    const quotas = state.quotas;
    if (quotas && typeof quotas === 'object') {
        for (const quota of Object.values(quotas)) {
            if (!quota || typeof quota !== 'object')
                continue;
            if (quota.status === 'cooldown')
                return true;
            const until = parseIsoMs(quota.cooldownUntil);
            if (until !== undefined && until > nowMs)
                return true;
        }
    }
    return false;
}
function hasActiveQuadModelCooldown(quad, nowMs) {
    if (!quad || !quad.modelCooldowns || typeof quad.modelCooldowns !== 'object')
        return false;
    for (const entry of Object.values(quad.modelCooldowns)) {
        if (entry && typeof entry.untilMs === 'number' && entry.untilMs > nowMs)
            return true;
    }
    return false;
}
const LOW_BALANCE_CNY = 10;
const LOW_BALANCE_USD = 1;
const LOW_WORKBUDDY_CREDITS = 20;
const LOW_ROLLING_5H_REMAINING_PCT = 10;
function normalizeQuotaCurrency(value) {
    if (typeof value !== 'string')
        return undefined;
    const upper = value.trim().toUpperCase();
    if (upper === 'CNY' || upper === 'RMB' || upper === '\u00a5' || upper === '\uffe5')
        return 'CNY';
    if (upper === 'USD' || upper === '$')
        return 'USD';
    if (upper === 'CREDITS' || upper === 'CREDIT' || upper === 'PTS' || upper === 'POINTS')
        return 'CREDITS';
    return undefined;
}
function defaultQuotaCurrency(providerId) {
    const id = String(providerId || '').toLowerCase();
    if (id === 'workbuddy' ||
        id.startsWith('workbuddy') ||
        id === 'wb-cn' ||
        id === 'wb-intl' ||
        id.startsWith('wb-cn:') ||
        id.startsWith('wb-intl:')) {
        return 'CREDITS';
    }
    if (id === 'deepseek' || id.startsWith('deepseek'))
        return 'CNY';
    return 'USD';
}
function clampQuotaPercent(value) {
    return Math.min(100, Math.max(0, value));
}
function extractDeepseekStatsBalance(deepseekStats) {
    if (!deepseekStats || typeof deepseekStats !== 'object' || Array.isArray(deepseekStats))
        return undefined;
    const root = deepseekStats;
    const balanceObj = root.balance && typeof root.balance === 'object' && !Array.isArray(root.balance)
        ? root.balance
        : root;
    const rawTotal = balanceObj.totalBalance ?? balanceObj.total_balance ?? balanceObj.balance;
    const parsed = typeof rawTotal === 'number'
        ? Number.isFinite(rawTotal)
            ? rawTotal
            : undefined
        : typeof rawTotal === 'string' && rawTotal.trim() !== '' && Number.isFinite(Number(rawTotal))
            ? Number(rawTotal)
            : undefined;
    if (parsed === undefined)
        return undefined;
    return {
        balance: parsed,
        currency: normalizeQuotaCurrency(balanceObj.currency) ?? 'CNY',
    };
}
function extractRolling5hRemainingPct(quota) {
    const values = [];
    const pushPct = (value) => {
        const n = finiteNumber(value);
        if (n !== undefined)
            values.push(clampQuotaPercent(n));
    };
    const pushFraction = (value) => {
        const n = finiteNumber(value);
        if (n !== undefined)
            values.push(clampQuotaPercent(n * 100));
    };
    const pushRemainingLimit = (remaining, limit) => {
        const r = finiteNumber(remaining);
        const l = finiteNumber(limit);
        if (r !== undefined && l !== undefined && l > 0)
            values.push(clampQuotaPercent((r / l) * 100));
    };
    pushPct(quota.window5hRemainingPct);
    pushPct(quota.window5hRemainingPercent);
    pushPct(quota.remainingWindow5hPct);
    pushPct(quota.remainingWindow5hPercent);
    pushPct(quota.remaining5hPct);
    pushPct(quota.remaining5hPercent);
    pushPct(quota.rolling5hRemainingPct);
    pushPct(quota.rolling5hRemainingPercent);
    pushPct(quota.fiveHourRemainingPct);
    pushPct(quota.fiveHourRemainingPercent);
    pushFraction(quota.window5hRemainingFraction);
    pushFraction(quota.remainingWindow5hFraction);
    pushFraction(quota.remaining5hFraction);
    pushFraction(quota.fiveHourRemainingFraction);
    pushFraction(quota.rolling5hRemainingFraction);
    pushFraction(quota.remainingFraction);
    pushRemainingLimit(quota.window5hRemaining, quota.window5hLimit ?? quota.limit);
    pushRemainingLimit(quota.fiveHourRemaining, quota.fiveHourLimit ?? quota.window5hLimit ?? quota.limit);
    pushRemainingLimit(quota.rolling5hRemaining, quota.rolling5hLimit ?? quota.limit);
    pushRemainingLimit(quota.remaining5h, quota.window5hLimit ?? quota.fiveHourLimit ?? quota.rolling5hLimit ?? quota.limit);
    for (const key of [
        'window5h',
        'rolling5hWindow',
        'fiveHourWindow',
        'window5hQuota',
        'rolling5h',
        'fiveHour',
        'rateLimitWindow',
    ]) {
        const nested = quota[key];
        if (!nested || typeof nested !== 'object' || Array.isArray(nested))
            continue;
        const obj = nested;
        pushPct(obj.remainingPct);
        pushPct(obj.remainingPercent);
        pushFraction(obj.remainingFraction);
        pushRemainingLimit(obj.remaining, obj.limit ?? obj.max);
    }
    if (Array.isArray(quota.buckets)) {
        for (const item of quota.buckets) {
            if (!item || typeof item !== 'object')
                continue;
            const bucket = item;
            const id = String(bucket.id ?? bucket.bucketId ?? bucket.name ?? '').toLowerCase();
            if (!/(five.?hour|5.?h|rolling)/.test(id))
                continue;
            pushPct(bucket.remainingPercent);
            pushPct(bucket.remainingPct);
            pushFraction(bucket.remainingFraction);
            pushRemainingLimit(bucket.remaining, bucket.limit);
        }
    }
    return values.length > 0 ? Math.min(...values) : undefined;
}
function normalizeHudWorkbuddySourceKey(providerId) {
    if (typeof providerId !== 'string')
        return undefined;
    const id = providerId.trim().toLowerCase();
    if (!id)
        return undefined;
    if (id === 'workbuddy-cn' ||
        id === 'wb-cn' ||
        id === 'cn' ||
        id === 'workbuddy' ||
        id === 'workbuddy_cli' ||
        id === 'workbuddy:active') {
        return 'workbuddy-cn';
    }
    if (id === 'workbuddy-intl' || id === 'wb-intl' || id === 'intl') {
        return 'workbuddy-intl';
    }
    if (id.startsWith('workbuddy-cn:') ||
        id.startsWith('wb-cn:') ||
        id.startsWith('cn:') ||
        id.startsWith('workbuddy:')) {
        return 'workbuddy-cn';
    }
    if (id.startsWith('workbuddy-intl:') || id.startsWith('wb-intl:') || id.startsWith('intl:')) {
        return 'workbuddy-intl';
    }
    return undefined;
}
function readHudWorkbuddySourceSnapshots(snapshot) {
    const raw = snapshot
        ?.workbuddySources;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return {};
    return raw;
}
function readHudWorkbuddySourceSnapshot(snapshots, sourceKey) {
    if (snapshots[sourceKey])
        return snapshots[sourceKey];
    for (const [key, value] of Object.entries(snapshots)) {
        if (normalizeHudWorkbuddySourceKey(key) === sourceKey)
            return value;
    }
    return undefined;
}
function readHudWorkbuddyState(state, sourceKey) {
    const map = state?.workbuddySources;
    if (map && typeof map === 'object' && !Array.isArray(map)) {
        const record = map;
        if (record[sourceKey] && typeof record[sourceKey] === 'object') {
            return record[sourceKey];
        }
        for (const [key, value] of Object.entries(record)) {
            if (normalizeHudWorkbuddySourceKey(key) === sourceKey && value && typeof value === 'object') {
                return value;
            }
        }
    }
    if (sourceKey === 'workbuddy-cn' && state?.workbuddy && typeof state.workbuddy === 'object') {
        return state.workbuddy;
    }
    return undefined;
}
function countLowQuotaIssues(snapshot) {
    if (!snapshot || typeof snapshot !== 'object')
        return 0;
    const state = snapshot.state;
    const quotasRaw = state && state.quotas && typeof state.quotas === 'object'
        ? state.quotas
        : {};
    const providers = Array.isArray(snapshot.providers) ? snapshot.providers : [];
    const providerById = new Map();
    for (const provider of providers) {
        if (!provider || typeof provider !== 'object')
            continue;
        const id = provider.id;
        if (typeof id === 'string' && id) {
            providerById.set(id, provider);
        }
    }
    const disabled = new Set(Array.isArray(state?.disabledProviders)
        ? (state?.disabledProviders ?? []).filter((entry) => typeof entry === 'string')
        : []);
    const isDisabledId = (providerId) => {
        if (!providerId)
            return false;
        if (disabled.has(providerId) || disabled.has(providerId.toLowerCase()))
            return true;
        const sourceKey = normalizeHudWorkbuddySourceKey(providerId);
        if (!sourceKey)
            return false;
        for (const entry of disabled) {
            if (normalizeHudWorkbuddySourceKey(entry) === sourceKey)
                return true;
        }
        return false;
    };
    const isEligible = (providerId) => {
        if (!providerId || isDisabledId(providerId))
            return false;
        const entry = providerById.get(providerId);
        if (entry)
            return entry.configured !== false;
        return true;
    };
    const sourceSnapshots = readHudWorkbuddySourceSnapshots(snapshot);
    const hasPerSourceSnapshots = Object.keys(sourceSnapshots).length > 0;
    const providerIds = new Set();
    const workbuddySourceKeys = new Set();
    const addSource = (selector) => {
        const key = normalizeHudWorkbuddySourceKey(selector);
        if (key)
            workbuddySourceKeys.add(key);
    };
    for (const id of Object.keys(quotasRaw)) {
        if (normalizeHudWorkbuddySourceKey(id))
            addSource(id);
        else
            providerIds.add(id);
    }
    if (state?.deepseek && typeof state.deepseek.balanceCny === 'number')
        providerIds.add('deepseek');
    if (extractDeepseekStatsBalance(snapshot.deepseekStats))
        providerIds.add('deepseek');
    if (state?.workbuddy)
        addSource('workbuddy-cn');
    const stateSources = state
        ?.workbuddySources;
    if (stateSources && typeof stateSources === 'object' && !Array.isArray(stateSources)) {
        for (const key of Object.keys(stateSources))
            addSource(key);
        addSource('workbuddy-cn');
        addSource('workbuddy-intl');
    }
    if (hasPerSourceSnapshots) {
        for (const key of Object.keys(sourceSnapshots))
            addSource(key);
    }
    else if (snapshot.workbuddyQuad &&
        (snapshot.workbuddyQuad.totalRemaining === null ||
            typeof snapshot.workbuddyQuad.totalRemaining === 'number')) {
        addSource('workbuddy-cn');
    }
    const aliasesForSource = (sourceKey) => sourceKey === 'workbuddy-intl'
        ? ['workbuddy-intl', 'wb-intl', 'intl', 'workbuddy_intl']
        : ['workbuddy-cn', 'workbuddy', 'workbuddy_cli', 'wb-cn', 'cn', 'workbuddy:active'];
    const lookupSourceEntry = (sourceKey) => {
        const aliases = aliasesForSource(sourceKey);
        let providerId;
        for (const id of aliases) {
            if (providerById.has(id)) {
                providerId = id;
                break;
            }
        }
        if (!providerId) {
            for (const id of providerById.keys()) {
                if (normalizeHudWorkbuddySourceKey(id) === sourceKey) {
                    providerId = id;
                    break;
                }
            }
        }
        let quotaKey;
        for (const id of aliases) {
            if (Object.prototype.hasOwnProperty.call(quotasRaw, id)) {
                quotaKey = id;
                break;
            }
        }
        if (!quotaKey) {
            for (const id of Object.keys(quotasRaw)) {
                if (normalizeHudWorkbuddySourceKey(id) === sourceKey) {
                    quotaKey = id;
                    break;
                }
            }
        }
        const quotaValue = quotaKey ? quotasRaw[quotaKey] : undefined;
        const quota = quotaValue && typeof quotaValue === 'object' && !Array.isArray(quotaValue)
            ? quotaValue
            : undefined;
        return {
            quota,
            providerEntry: providerId ? providerById.get(providerId) : undefined,
        };
    };
    let issues = 0;
    for (const providerId of providerIds) {
        if (!isEligible(providerId))
            continue;
        const quotaValue = quotasRaw[providerId];
        const quota = quotaValue && typeof quotaValue === 'object' && !Array.isArray(quotaValue)
            ? quotaValue
            : undefined;
        if (quota && quota.status === 'unconfigured') {
            const lowerId = providerId.toLowerCase();
            const hasDeepseekFallback = lowerId === 'deepseek' &&
                (finiteNumber(state?.deepseek?.balanceCny) !== undefined ||
                    extractDeepseekStatsBalance(snapshot.deepseekStats) !== undefined);
            if (!hasDeepseekFallback)
                continue;
        }
        let balanceIssue = Boolean(quota && quota.status === 'exhausted');
        let balance = quota ? finiteNumber(quota.balance) : undefined;
        let currency = quota
            ? normalizeQuotaCurrency(quota.currency)
            : undefined;
        if (!currency)
            currency = defaultQuotaCurrency(providerId);
        if (providerId.toLowerCase() === 'deepseek') {
            if (balance === undefined && state?.deepseek) {
                const dsBalance = finiteNumber(state.deepseek.balanceCny);
                if (dsBalance !== undefined) {
                    balance = dsBalance;
                    if (!quota || !normalizeQuotaCurrency(quota.currency))
                        currency = 'CNY';
                }
            }
            if (balance === undefined) {
                const statsBalance = extractDeepseekStatsBalance(snapshot.deepseekStats);
                if (statsBalance) {
                    balance = statsBalance.balance;
                    const quotaCurrency = quota ? normalizeQuotaCurrency(quota.currency) : undefined;
                    currency = quotaCurrency ?? statsBalance.currency;
                }
            }
        }
        if (balance !== undefined) {
            if (currency === 'CNY' && balance < LOW_BALANCE_CNY)
                balanceIssue = true;
            else if (currency === 'USD' && balance <= LOW_BALANCE_USD)
                balanceIssue = true;
            else if (currency === 'CREDITS' && balance <= LOW_WORKBUDDY_CREDITS)
                balanceIssue = true;
        }
        if (balanceIssue)
            issues += 1;
        if (quota) {
            const remainingPct = extractRolling5hRemainingPct(quota);
            if (remainingPct !== undefined && remainingPct <= LOW_ROLLING_5H_REMAINING_PCT) {
                issues += 1;
            }
        }
    }
    for (const sourceKey of workbuddySourceKeys) {
        if (isDisabledId(sourceKey))
            continue;
        const { quota, providerEntry } = lookupSourceEntry(sourceKey);
        if (providerEntry && providerEntry.configured === false)
            continue;
        if (quota && quota.status === 'unconfigured')
            continue;
        const wb = readHudWorkbuddyState(state, sourceKey);
        const sourceSnap = readHudWorkbuddySourceSnapshot(sourceSnapshots, sourceKey);
        const quad = sourceSnap?.quad ??
            (!hasPerSourceSnapshots && sourceKey === 'workbuddy-cn' ? snapshot.workbuddyQuad : undefined);
        const providerConfigured = providerEntry?.configured === true;
        const rawSource = typeof wb?.quotaSource === 'string' ? String(wb.quotaSource) : '';
        const sourceConfigured = rawSource !== '' && rawSource !== 'unconfigured' && rawSource !== 'none';
        const quotaActive = Boolean(quota && quota.status !== 'unconfigured');
        let balanceIssue = Boolean(quota && quota.status === 'exhausted');
        if (sourceConfigured ||
            wb?.enabled === true ||
            quotaActive ||
            providerConfigured ||
            rawSource !== 'none') {
            const creditValues = [];
            const officialCredits = finiteNumber(wb?.officialCredits);
            const officialConfigured = officialCredits !== undefined &&
                (wb?.enabled === true ||
                    sourceConfigured ||
                    quotaActive ||
                    providerConfigured ||
                    rawSource !== 'none');
            if (officialConfigured)
                creditValues.push(officialCredits);
            if (quota) {
                const qBalance = finiteNumber(quota.balance);
                const qCurrency = normalizeQuotaCurrency(quota.currency) ?? 'CREDITS';
                if (qBalance !== undefined) {
                    if (qCurrency === 'CREDITS')
                        creditValues.push(qBalance);
                    else if (qCurrency === 'CNY' && qBalance < LOW_BALANCE_CNY)
                        balanceIssue = true;
                    else if (qCurrency === 'USD' && qBalance <= LOW_BALANCE_USD)
                        balanceIssue = true;
                }
            }
            const quadTotalRemaining = finiteNumber(quad?.totalRemaining);
            if (quad && quadTotalRemaining !== undefined) {
                const quadKnown = sourceConfigured ||
                    quotaActive ||
                    officialCredits !== undefined ||
                    quadTotalRemaining > 0 ||
                    (Array.isArray(quad.packages) &&
                        (quad.packages?.length ?? 0) > 0);
                if (quadKnown)
                    creditValues.push(quadTotalRemaining);
            }
            if (creditValues.some((value) => value <= LOW_WORKBUDDY_CREDITS))
                balanceIssue = true;
        }
        if (balanceIssue)
            issues += 1;
        if (quota) {
            const remainingPct = extractRolling5hRemainingPct(quota);
            if (remainingPct !== undefined && remainingPct <= LOW_ROLLING_5H_REMAINING_PCT) {
                issues += 1;
            }
        }
    }
    return issues;
}
function extractVisualFacts(snapshot, nowMs, options = DEFAULT_EXTRACT_OPTIONS) {
    const signals = snapshot?.hudSignals;
    const state = snapshot?.state;
    const activities = snapshot && Array.isArray(snapshot.activeSubagents) ? snapshot.activeSubagents : [];
    const tasks = state && Array.isArray(state.tasks) ? state.tasks : [];
    // CLI providers are identified from the provider list plus known WorkBuddy ids.
    const cliProviderIds = new Set([
        'workbuddy',
        'workbuddy_cli',
        'workbuddy-cn',
        'workbuddy-intl',
        'wb-cn',
        'wb-intl',
    ]);
    if (snapshot && Array.isArray(snapshot.providers)) {
        for (const provider of snapshot.providers) {
            if (provider && provider.driver === 'cli_subagent' && typeof provider.id === 'string') {
                cliProviderIds.add(provider.id);
            }
        }
    }
    // Active activities + active Hub tasks (deduplicated by id, since TaskManager
    // mirrors taskId as the telemetry activity id).
    const activeById = new Map();
    for (const activity of activities) {
        if (!activity || typeof activity !== 'object')
            continue;
        if (activity.status !== 'running' && activity.status !== 'waiting')
            continue;
        const id = typeof activity.id === 'string' && activity.id ? activity.id : '';
        if (!id)
            continue;
        const startedAtMs = finiteNumber(activity.startedAt) ?? nowMs;
        const lastActivityAtMs = finiteNumber(activity.lastActivityAt) ?? startedAtMs;
        const totalTokens = finiteNumber(activity.totalTokens) ??
            (finiteNumber(activity.inputTokens) ?? 0) +
                (finiteNumber(activity.outputTokens) ?? 0) +
                (finiteNumber(activity.cacheHitTokens) ?? 0) +
                (finiteNumber(activity.cacheMissTokens) ?? 0);
        const providerId = typeof activity.providerId === 'string' ? activity.providerId : undefined;
        activeById.set(id, {
            id,
            providerId,
            status: activity.status,
            startedAtMs,
            lastActivityAtMs,
            totalTokens,
            isCli: isCliProvider(providerId, cliProviderIds),
            fallbackInLogs: false,
        });
    }
    for (const task of tasks) {
        if (!task || typeof task !== 'object')
            continue;
        const logs = Array.isArray(task.logs) ? task.logs.slice(-16) : [];
        const hasFallbackLog = logs.some((line) => typeof line === 'string' && /\b(fallback|cooldown)\b/i.test(line));
        const id = typeof task.taskId === 'string' && task.taskId ? task.taskId : '';
        if ((task.status === 'running' || task.status === 'queued') && id) {
            const existing = activeById.get(id);
            if (existing) {
                if (hasFallbackLog)
                    existing.fallbackInLogs = true;
                if (!existing.providerId && typeof task.provider === 'string') {
                    existing.providerId = task.provider;
                    existing.isCli = isCliProvider(task.provider, cliProviderIds);
                }
            }
            else {
                const startedAtMs = parseIsoMs(task.startedAt) ?? nowMs;
                const lastActivityAtMs = parseIsoMs(task.updatedAt) ?? startedAtMs;
                const tokens = task.tokens;
                const totalTokens = tokens
                    ? (finiteNumber(tokens.input) ?? 0) +
                        (finiteNumber(tokens.output) ?? 0) +
                        (finiteNumber(tokens.cached) ?? 0) +
                        (finiteNumber(tokens.reasoning) ?? 0)
                    : 0;
                const providerId = typeof task.provider === 'string' ? task.provider : undefined;
                activeById.set(id, {
                    id,
                    providerId,
                    status: task.status === 'queued' ? 'queued' : 'running',
                    startedAtMs,
                    lastActivityAtMs,
                    totalTokens,
                    isCli: isCliProvider(providerId, cliProviderIds),
                    fallbackInLogs: hasFallbackLog,
                });
            }
        }
    }
    const activeEntries = Array.from(activeById.values());
    const activeCount = activeEntries.length;
    let earliestActiveStartedAtMs;
    for (const entry of activeEntries) {
        if (earliestActiveStartedAtMs === undefined || entry.startedAtMs < earliestActiveStartedAtMs) {
            earliestActiveStartedAtMs = entry.startedAtMs;
        }
    }
    let waitingSinceMs;
    let cliColdStart = signals?.cliColdStart === true;
    if (activeCount > 0) {
        let maxElapsed = 0;
        for (const entry of activeEntries) {
            const referenceMs = Math.min(entry.lastActivityAtMs, nowMs);
            const elapsed = Math.max(0, nowMs - referenceMs);
            if (elapsed > maxElapsed)
                maxElapsed = elapsed;
            if (entry.isCli && entry.totalTokens <= 0) {
                cliColdStart = true;
            }
        }
        waitingSinceMs = maxElapsed;
    }
    const isWaiting = activeCount > 0 && ((waitingSinceMs ?? 0) >= options.waitingThresholdMs || cliColdStart);
    // Anomaly aggregation from live/recently-ended activities.
    const anomalyById = new Map();
    for (const activity of activities) {
        if (!activity || typeof activity !== 'object')
            continue;
        if (activity.status === 'completed' ||
            activity.status === 'aborted' ||
            activity.status === 'recovered') {
            continue;
        }
        const endedAt = finiteNumber(activity.endedAt);
        if (activity.status === 'failed' &&
            endedAt !== undefined &&
            nowMs - endedAt > ENDED_ANOMALY_GRACE_MS) {
            continue;
        }
        let level = 0;
        if (activity.anomaly && typeof activity.anomaly === 'object') {
            const anomaly = activity.anomaly;
            const displayExpired = typeof anomaly.displayUntil === 'number' && nowMs >= anomaly.displayUntil;
            const flashExpired = anomaly.severity === 'hanging' &&
                typeof anomaly.flashUntil === 'number' &&
                nowMs >= anomaly.flashUntil;
            if (!displayExpired && !flashExpired) {
                level = Math.max(level, anomalyLevelOf(anomaly));
            }
        }
        const retryCount = finiteNumber(activity.retryCount) ?? 0;
        if (retryCount > 0) {
            const retryLevel = clampAnomalyLevel(Math.min(3, Math.ceil(retryCount)));
            if (retryLevel > level)
                level = retryLevel;
        }
        if (level > 0) {
            const key = typeof activity.id === 'string' && activity.id ? activity.id : `activity-${anomalyById.size}`;
            anomalyById.set(key, Math.max(anomalyById.get(key) ?? 0, level));
        }
    }
    let anomalyCount = anomalyById.size;
    let anomalyLevel = 0;
    for (const level of anomalyById.values()) {
        if (level > anomalyLevel)
            anomalyLevel = level;
    }
    const errorAgentCount = finiteNumber(snapshot?.errorAgentCount) ?? 0;
    if (errorAgentCount > 0) {
        anomalyCount = Math.max(anomalyCount, errorAgentCount);
        if (anomalyLevel === 0) {
            anomalyLevel = clampAnomalyLevel(Math.min(6, Math.max(1, errorAgentCount + 1)));
        }
    }
    const sourceSnapshots = readHudWorkbuddySourceSnapshots(snapshot);
    const sourceSnapEntries = Object.entries(sourceSnapshots)
        .map(([key, value]) => ({ sourceKey: normalizeHudWorkbuddySourceKey(key), value }))
        .filter((entry) => Boolean(entry.sourceKey && entry.value && typeof entry.value === 'object'));
    const quadEntries = [];
    for (const entry of sourceSnapEntries) {
        if (entry.value.quad && typeof entry.value.quad === 'object') {
            quadEntries.push({ sourceKey: entry.sourceKey, quad: entry.value.quad });
        }
    }
    if (!quadEntries.length && snapshot?.workbuddyQuad && typeof snapshot.workbuddyQuad === 'object') {
        quadEntries.push({ sourceKey: 'workbuddy-cn', quad: snapshot.workbuddyQuad });
    }
    const quads = quadEntries.map((entry) => entry.quad);
    const sourceModels = sourceSnapEntries
        .map((entry) => entry.value.models)
        .filter((models) => Boolean(models));
    const stateWorkbuddySources = state
        ?.workbuddySources;
    const credentialPaused = signals?.credentialPaused === true ||
        quads.some((quad) => quad?.credentialHealth?.status === 'paused' ||
            Boolean(quad?.actionAlerts?.some((alert) => alert?.code === 'credential_paused'))) ||
        sourceSnapEntries.some((entry) => entry.value.credentialHealth?.status === 'paused') ||
        Boolean(stateWorkbuddySources &&
            typeof stateWorkbuddySources === 'object' &&
            Object.values(stateWorkbuddySources).some((source) => source?.credentialHealth?.status === 'paused'));
    if (credentialPaused) {
        anomalyCount += 1;
        anomalyLevel = Math.max(anomalyLevel, 5);
    }
    // Degraded reasons: recent fallback, model cooldown, multiplier drift.
    const lastFlash = snapshot?.lastFlash;
    const lastFlashTimestamp = finiteNumber(lastFlash?.timestamp);
    const fallbackFlash = lastFlash?.kind === 'fallback' &&
        lastFlashTimestamp !== undefined &&
        nowMs - lastFlashTimestamp >= 0 &&
        nowMs - lastFlashTimestamp < exports.FALLBACK_SIGNAL_TTL_MS;
    const fallbackAt = finiteNumber(signals?.fallbackAtMs);
    const fallbackBySignal = signals?.fallbackActive === true ||
        (fallbackAt !== undefined &&
            nowMs - fallbackAt >= 0 &&
            nowMs - fallbackAt < exports.FALLBACK_SIGNAL_TTL_MS) ||
        fallbackFlash;
    const fallbackByLogs = activeEntries.some((entry) => entry.fallbackInLogs);
    const fallbackActive = fallbackBySignal || fallbackByLogs;
    const hasActiveCooldown = hasActiveModelCooldown(state, nowMs) ||
        signals?.modelCooldown === true ||
        quads.some((quad) => hasActiveQuadModelCooldown(quad, nowMs));
    const lastFlashDrift = lastFlash?.kind === 'warning' &&
        lastFlashTimestamp !== undefined &&
        nowMs - lastFlashTimestamp >= 0 &&
        nowMs - lastFlashTimestamp < exports.FALLBACK_SIGNAL_TTL_MS &&
        /drift|multiplier/i.test(lastFlash.text || '');
    const driftAt = finiteNumber(signals?.multiplierDriftAtMs);
    const driftDetected = signals?.multiplierDrift === true ||
        (driftAt !== undefined &&
            nowMs - driftAt >= 0 &&
            nowMs - driftAt < exports.FALLBACK_SIGNAL_TTL_MS) ||
        Boolean(lastFlashDrift) ||
        quads.some((quad) => Boolean(quad?.actionAlerts?.some((alert) => /drift|multiplier/i.test(alert?.code || '')))) ||
        sourceModels.some((models) => Boolean(models.models?.some((model) => model?.driftDetected === true))) ||
        Boolean(snapshot?.workbuddyModels?.models?.some((model) => model?.driftDetected === true));
    if (driftDetected) {
        anomalyCount += 1;
        anomalyLevel = Math.max(anomalyLevel, 2);
    }
    // Low balance/quota issues on enabled configured providers raise the red
    // anomaly badge count and floor the anomaly level at 2 (Contract UI v3.4 §2.2).
    const lowQuotaIssues = countLowQuotaIssues(snapshot);
    if (lowQuotaIssues > 0) {
        anomalyCount += lowQuotaIssues;
        anomalyLevel = Math.max(anomalyLevel, 2);
    }
    let degradedReason;
    if (fallbackActive)
        degradedReason = 'fallback';
    else if (hasActiveCooldown)
        degradedReason = 'model_cooldown';
    else if (driftDetected)
        degradedReason = 'multiplier_drift';
    // Applied signal overrides (used by runtime/tests for explicit anomalies).
    const explicitLevel = finiteNumber(signals?.anomalyLevel);
    if (explicitLevel !== undefined && explicitLevel > 0) {
        anomalyLevel = Math.max(anomalyLevel, clampAnomalyLevel(explicitLevel));
    }
    const explicitCount = finiteNumber(signals?.anomalyCount);
    if (explicitCount !== undefined && explicitCount > 0) {
        anomalyCount = Math.max(anomalyCount, Math.floor(explicitCount));
    }
    if (anomalyCount > 0 && anomalyLevel === 0) {
        anomalyLevel = 1;
    }
    // Orthogonal routing lock + pending todo modifiers.
    const routing = state?.routing;
    let routingLocked = false;
    if (routing && typeof routing === 'object') {
        if (typeof routing.allowAgentPickEngine === 'boolean') {
            routingLocked = routing.allowAgentPickEngine === false;
        }
        else if (typeof routing.lockedTarget === 'string') {
            routingLocked = routing.lockedTarget !== '' && routing.lockedTarget !== 'auto';
        }
    }
    let hasPendingTodo = Boolean(signals?.checkinPending || signals?.expiringSoon || signals?.hasPendingTodo);
    const wbExpiringSources = [];
    if (state?.workbuddy)
        wbExpiringSources.push(state.workbuddy);
    if (stateWorkbuddySources && typeof stateWorkbuddySources === 'object') {
        for (const source of Object.values(stateWorkbuddySources)) {
            if (source && typeof source === 'object') {
                wbExpiringSources.push(source);
            }
        }
    }
    for (const wbSource of wbExpiringSources) {
        const wbExpiring = wbSource?.expiringSoon;
        if (Array.isArray(wbExpiring) &&
            wbExpiring.some((entry) => entry && (finiteNumber(entry.amount) ?? 0) > 0)) {
            hasPendingTodo = true;
            break;
        }
    }
    if (state?.quotas && typeof state.quotas === 'object') {
        for (const quota of Object.values(state.quotas)) {
            if (quota &&
                Array.isArray(quota.expiringSoon) &&
                quota.expiringSoon.some((entry) => entry && (finiteNumber(entry.amount) ?? 0) > 0)) {
                hasPendingTodo = true;
                break;
            }
        }
    }
    for (const { sourceKey, quad } of quadEntries) {
        if (!quad)
            continue;
        if (typeof quad.expiringSoonCredits === 'number' &&
            quad.expiringSoonCredits > 0) {
            hasPendingTodo = true;
        }
        const sourceState = readHudWorkbuddyState(state, sourceKey);
        const wbEnabled = Boolean(sourceState?.enabled) ||
            (typeof sourceState?.quotaSource === 'string' &&
                sourceState.quotaSource !== 'unconfigured');
        if (Array.isArray(quad.actionAlerts) &&
            quad.actionAlerts.some((alert) => alert &&
                (alert.code === 'credits_expiring_soon' ||
                    ((wbEnabled || sourceState?.enabled !== false) &&
                        (alert.code === 'checkin_unclaimed' || alert.code === 'checkin_pending'))))) {
            hasPendingTodo = true;
        }
    }
    // Pure settled detection from recently completed activities/tasks.
    const recentMinRun = options.minRunDurationMs;
    const recentWindow = options.settledDurationMs;
    let recentCompletedDurationMs;
    let recentCompletedEndedAtMs;
    const considerCompleted = (startedAtMs, endedAtMs) => {
        if (startedAtMs === undefined || endedAtMs === undefined)
            return;
        const elapsed = nowMs - endedAtMs;
        if (elapsed < 0 || elapsed >= recentWindow)
            return;
        const duration = endedAtMs - startedAtMs;
        if (duration < recentMinRun)
            return;
        if (recentCompletedEndedAtMs === undefined || endedAtMs > recentCompletedEndedAtMs) {
            recentCompletedEndedAtMs = endedAtMs;
            recentCompletedDurationMs = duration;
        }
    };
    for (const activity of activities) {
        if (!activity || typeof activity !== 'object')
            continue;
        if (activity.status !== 'completed' &&
            activity.status !== 'failed' &&
            activity.status !== 'aborted') {
            continue;
        }
        considerCompleted(finiteNumber(activity.startedAt), finiteNumber(activity.endedAt));
    }
    for (const task of tasks) {
        if (!task || typeof task !== 'object')
            continue;
        if (task.status !== 'completed' && task.status !== 'failed' && task.status !== 'aborted') {
            continue;
        }
        considerCompleted(parseIsoMs(task.startedAt), parseIsoMs(task.endedAt));
    }
    return {
        activeCount,
        earliestActiveStartedAtMs,
        waitingSinceMs,
        isWaiting,
        anomalyLevel,
        anomalyCount,
        routingLocked,
        hasPendingTodo,
        degradedReason,
        recentCompletedDurationMs,
        recentCompletedEndedAtMs,
    };
}
function pickPhaseFromFacts(facts, settledActive) {
    if (facts.anomalyLevel >= 4)
        return 'anomaly_high';
    if (facts.anomalyLevel >= 1)
        return 'anomaly_low';
    if (facts.activeCount > 0 && facts.degradedReason)
        return 'degraded';
    if (facts.isWaiting)
        return 'waiting';
    if (facts.activeCount >= 2)
        return 'parallel';
    if (facts.activeCount === 1)
        return 'running';
    if (settledActive)
        return 'settled';
    return 'idle';
}
/**
 * Pure HUD visual-telemetry derivation (Contract UI v3.2 §3).
 * Strict priority: anomaly_high > anomaly_low > degraded > waiting > parallel >
 * running > settled > idle.
 */
function deriveHudVisualTelemetry(snapshot, nowMs = Date.now()) {
    const at = finiteNumber(nowMs) ?? Date.now();
    if (!snapshot || typeof snapshot !== 'object') {
        return {
            phase: 'idle',
            activeCount: 0,
            anomalyLevel: 0,
            anomalyCount: 0,
            routingLocked: false,
            hasPendingTodo: false,
        };
    }
    const visualSnapshot = snapshot;
    const facts = extractVisualFacts(visualSnapshot, at, DEFAULT_EXTRACT_OPTIONS);
    const pureSettled = facts.recentCompletedDurationMs !== undefined &&
        facts.recentCompletedDurationMs >= exports.SETTLED_MIN_RUN_MS &&
        facts.recentCompletedEndedAtMs !== undefined &&
        at - facts.recentCompletedEndedAtMs >= 0 &&
        at - facts.recentCompletedEndedAtMs < exports.SETTLED_DURATION_MS;
    const phase = pickPhaseFromFacts(facts, pureSettled);
    const prevSeq = finiteNumber(snapshot.visualState?.settledSeq);
    const settledSeq = prevSeq !== undefined ? prevSeq : phase === 'settled' ? 1 : undefined;
    return {
        phase,
        activeCount: facts.activeCount,
        anomalyLevel: facts.anomalyLevel,
        anomalyCount: facts.anomalyCount,
        routingLocked: facts.routingLocked,
        hasPendingTodo: facts.hasPendingTodo,
        ...(facts.degradedReason ? { degradedReason: facts.degradedReason } : {}),
        ...(facts.activeCount > 0 && facts.waitingSinceMs !== undefined
            ? { waitingSinceMs: facts.waitingSinceMs }
            : {}),
        ...(settledSeq !== undefined ? { settledSeq } : {}),
    };
}
/**
 * Stateful tracker for HUD visual telemetry.
 *
 * - Tracks monotonic `settledSeq` (increments on >=400ms run end or anomaly clear).
 * - Anti-flicker: sub-400ms runs never trigger `settled`.
 * - `settled` lasts 850ms as a one-shot and is cancelled immediately by any new
 *   task or anomaly.
 */
class HudVisualStateTracker {
    constructor(options = {}) {
        this.initialized = false;
        this.lastAnomalyCount = 0;
        this.lastActiveCount = 0;
        this.runStartedAtMs = null;
        this.settledSeq = 0;
        this.settledAtMs = null;
        this.handledCompletedEndedAtMs = null;
        this.now = options.now ?? (() => Date.now());
        this.waitingThresholdMs =
            typeof options.waitingThresholdMs === 'number' && options.waitingThresholdMs >= 0
                ? options.waitingThresholdMs
                : exports.WAITING_THRESHOLD_MS;
        this.settledDurationMs =
            typeof options.settledDurationMs === 'number' && options.settledDurationMs >= 0
                ? options.settledDurationMs
                : exports.SETTLED_DURATION_MS;
        this.minRunDurationMs =
            typeof options.minRunDurationMs === 'number' && options.minRunDurationMs >= 0
                ? options.minRunDurationMs
                : exports.SETTLED_MIN_RUN_MS;
    }
    update(snapshot, nowMs) {
        const at = finiteNumber(nowMs) ?? this.now();
        const facts = extractVisualFacts(snapshot, at, {
            waitingThresholdMs: this.waitingThresholdMs,
            settledDurationMs: this.settledDurationMs,
            minRunDurationMs: this.minRunDurationMs,
        });
        // Cancel settled immediately on new task/anomaly; otherwise expire after window.
        if (facts.activeCount > 0 || facts.anomalyCount > 0) {
            this.settledAtMs = null;
        }
        else if (this.settledAtMs !== null && at - this.settledAtMs >= this.settledDurationMs) {
            this.settledAtMs = null;
        }
        let shouldSettle = false;
        let settleAtMs = null;
        // Track run lifecycle for the >=400ms run-end settled transition.
        if (facts.activeCount > 0) {
            if (this.runStartedAtMs === null) {
                const earliest = facts.earliestActiveStartedAtMs;
                this.runStartedAtMs = earliest !== undefined && earliest <= at ? earliest : at;
            }
        }
        else if (this.runStartedAtMs !== null) {
            const recentEnd = facts.recentCompletedEndedAtMs;
            const endMs = recentEnd !== undefined && recentEnd >= this.runStartedAtMs && recentEnd <= at
                ? recentEnd
                : at;
            const runDuration = Math.max(0, endMs - this.runStartedAtMs);
            this.runStartedAtMs = null;
            if (runDuration >= this.minRunDurationMs) {
                shouldSettle = true;
                settleAtMs = endMs;
                this.handledCompletedEndedAtMs = recentEnd ?? endMs;
            }
        }
        // Anomaly clearing to 0 increments settledSeq and enters settled when idle.
        const anomalyCleared = this.initialized && this.lastAnomalyCount > 0 && facts.anomalyCount === 0;
        if (anomalyCleared) {
            if (!shouldSettle) {
                shouldSettle = true;
                if (facts.activeCount === 0)
                    settleAtMs = at;
            }
        }
        if (shouldSettle) {
            this.settledSeq += 1;
            if (settleAtMs !== null) {
                this.settledAtMs = settleAtMs;
            }
        }
        // Detect an already-completed qualifying run observed without a prior active update
        // (e.g., tracker constructed while a recent completed activity is still retained).
        const recentEnd = facts.recentCompletedEndedAtMs;
        const recentDuration = facts.recentCompletedDurationMs;
        if (!shouldSettle &&
            facts.activeCount === 0 &&
            facts.anomalyCount === 0 &&
            this.settledAtMs === null &&
            recentEnd !== undefined &&
            recentDuration !== undefined &&
            recentDuration >= this.minRunDurationMs &&
            recentEnd !== this.handledCompletedEndedAtMs &&
            at - recentEnd >= 0 &&
            at - recentEnd < this.settledDurationMs) {
            this.settledSeq += 1;
            this.settledAtMs = recentEnd;
            this.handledCompletedEndedAtMs = recentEnd;
        }
        if (this.settledAtMs !== null && at - this.settledAtMs >= this.settledDurationMs) {
            this.settledAtMs = null;
        }
        const phase = pickPhaseFromFacts(facts, this.settledAtMs !== null);
        const telemetry = {
            phase,
            activeCount: facts.activeCount,
            anomalyLevel: facts.anomalyLevel,
            anomalyCount: facts.anomalyCount,
            routingLocked: facts.routingLocked,
            hasPendingTodo: facts.hasPendingTodo,
            ...(facts.degradedReason ? { degradedReason: facts.degradedReason } : {}),
            ...(facts.activeCount > 0 && facts.waitingSinceMs !== undefined
                ? { waitingSinceMs: facts.waitingSinceMs }
                : {}),
            settledSeq: this.settledSeq,
        };
        this.initialized = true;
        this.lastActiveCount = facts.activeCount;
        this.lastAnomalyCount = facts.anomalyCount;
        this.lastTelemetry = telemetry;
        return telemetry;
    }
    /** Returns the most recent telemetry snapshot, if `update()` has been called. */
    getTelemetry() {
        return this.lastTelemetry;
    }
    /** Alias for `getTelemetry()`. */
    getState() {
        return this.lastTelemetry;
    }
    /** Current monotonic settled sequence counter. */
    getSettledSeq() {
        return this.settledSeq;
    }
    reset() {
        this.initialized = false;
        this.lastAnomalyCount = 0;
        this.lastActiveCount = 0;
        this.runStartedAtMs = null;
        this.settledSeq = 0;
        this.settledAtMs = null;
        this.handledCompletedEndedAtMs = null;
        this.lastTelemetry = undefined;
    }
}
exports.HudVisualStateTracker = HudVisualStateTracker;
function createHudVisualStateTracker(options = {}) {
    return new HudVisualStateTracker(options);
}
/** Short alias for `createHudVisualStateTracker`. */
function createHudVisualTracker(options = {}) {
    return new HudVisualStateTracker(options);
}
//# sourceMappingURL=hudVisualState.js.map