"use strict";
/**
 * Shared HUD-local types + tiny pure helpers.
 *
 * These intentionally mirror `src/hub/types.ts` structurally so the preload
 * bundle stays self-contained (no cross-module imports that the bundler would
 * have to resolve at runtime).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.PROVIDER_LOGIN_IDS = exports.PRESET_DOCK_PROVIDER_IDS = exports.HUB_CHANNELS = exports.HUD_STYLE_ID = exports.HUD_POPOVER_ID = exports.HUD_BADGE_ID = exports.EFFORTS = exports.SETTLED_MIN_RUN_MS = exports.SETTLED_DURATION_MS = exports.WAITING_THRESHOLD_MS = exports.CAPSULE_VISUAL_PHASES = exports.WORKBUDDY_SOURCE_IDS = exports.WORKBUDDY_SOURCE_INTL = exports.WORKBUDDY_SOURCE_CN = exports.WORKBUDDY_EDITIONS = void 0;
exports.normalizeWorkbuddyEdition = normalizeWorkbuddyEdition;
exports.normalizeHudWorkbuddySourceId = normalizeHudWorkbuddySourceId;
exports.isWorkbuddyProviderId = isWorkbuddyProviderId;
exports.sourceIdForHudWorkbuddy = sourceIdForHudWorkbuddy;
exports.editionForHudWorkbuddySource = editionForHudWorkbuddySource;
exports.labelForHudWorkbuddySource = labelForHudWorkbuddySource;
exports.hudProviderIdsMatch = hudProviderIdsMatch;
exports.hudWorkbuddyGroupMatch = hudWorkbuddyGroupMatch;
exports.isHudWorkbuddyAlias = isHudWorkbuddyAlias;
exports.resolveHudActiveWorkbuddySource = resolveHudActiveWorkbuddySource;
exports.collapseHudWorkbuddyOverviewProviders = collapseHudWorkbuddyOverviewProviders;
exports.hudProviderLookupKeys = hudProviderLookupKeys;
exports.hudLookupProviderEntry = hudLookupProviderEntry;
exports.normalizeHudResetTimezone = normalizeHudResetTimezone;
exports.formatHudWorkbuddyResetTime = formatHudWorkbuddyResetTime;
exports.isCapsuleVisualPhase = isCapsuleVisualPhase;
exports.clampVisualCount = clampVisualCount;
exports.fallbackVisualState = fallbackVisualState;
exports.resolveVisualState = resolveVisualState;
exports.hubIpcChannel = hubIpcChannel;
exports.esc = esc;
exports.formatTokens = formatTokens;
exports.currencySymbol = currencySymbol;
exports.balanceText = balanceText;
exports.cacheRate = cacheRate;
exports.formatCountdown = formatCountdown;
exports.isCoolingDown = isCoolingDown;
exports.shortName = shortName;
exports.providerIcon = providerIcon;
exports.providerShortLabel = providerShortLabel;
exports.isPresetDockProvider = isPresetDockProvider;
exports.hasProviderLoginUrl = hasProviderLoginUrl;
exports.providerMonogram = providerMonogram;
exports.providerAccentColor = providerAccentColor;
exports.WORKBUDDY_EDITIONS = ['cn', 'intl', 'cloudhosted', 'selfhosted', 'iOA'];
/** Contract v1 §A — dual WorkBuddy virtual source ids. */
exports.WORKBUDDY_SOURCE_CN = 'workbuddy-cn';
exports.WORKBUDDY_SOURCE_INTL = 'workbuddy-intl';
exports.WORKBUDDY_SOURCE_IDS = [exports.WORKBUDDY_SOURCE_CN, exports.WORKBUDDY_SOURCE_INTL];
function normalizeWorkbuddyEdition(value) {
    if (typeof value !== 'string')
        return 'cn';
    const trimmed = value.trim();
    if (trimmed === 'intl' || trimmed === 'external')
        return 'intl';
    if (trimmed === 'cloudhosted')
        return 'cloudhosted';
    if (trimmed === 'selfhosted')
        return 'selfhosted';
    if (trimmed === 'iOA' || trimmed.toLowerCase() === 'ioa')
        return 'iOA';
    return 'cn';
}
/** Contract v1 §B/§F — resolve any HUD WorkBuddy source label/id to its canonical source id. */
function normalizeHudWorkbuddySourceId(value) {
    if (typeof value !== 'string')
        return null;
    const raw = value.trim().toLowerCase();
    if (!raw)
        return null;
    if (raw === 'workbuddy-intl' ||
        raw === 'workbuddy_intl' ||
        raw === 'wb-intl' ||
        raw === 'intl' ||
        raw === 'external' ||
        raw === 'international') {
        return exports.WORKBUDDY_SOURCE_INTL;
    }
    if (raw === 'workbuddy-cn' ||
        raw === 'workbuddy_cn' ||
        raw === 'wb-cn' ||
        raw === 'cn' ||
        raw === 'internal' ||
        raw === 'workbuddy' ||
        raw === 'workbuddy_cli' ||
        raw === 'workbuddy:active') {
        return exports.WORKBUDDY_SOURCE_CN;
    }
    return null;
}
function isWorkbuddyProviderId(value) {
    if (typeof value !== 'string')
        return false;
    const raw = value.trim().toLowerCase();
    return (raw === 'workbuddy' ||
        raw === exports.WORKBUDDY_SOURCE_CN ||
        raw === exports.WORKBUDDY_SOURCE_INTL ||
        raw === 'workbuddy_cli' ||
        raw === 'workbuddy-cn' ||
        raw === 'workbuddy-intl');
}
function sourceIdForHudWorkbuddy(value) {
    return normalizeHudWorkbuddySourceId(value) ?? exports.WORKBUDDY_SOURCE_CN;
}
function editionForHudWorkbuddySource(value) {
    return sourceIdForHudWorkbuddy(value) === exports.WORKBUDDY_SOURCE_INTL ? 'intl' : 'cn';
}
function labelForHudWorkbuddySource(value) {
    return sourceIdForHudWorkbuddy(value) === exports.WORKBUDDY_SOURCE_INTL ? 'WorkBuddy INTL' : 'WorkBuddy CN';
}
/** True when two provider ids refer to the same provider, including legacy `workbuddy` ↔ `workbuddy-cn`. */
function hudProviderIdsMatch(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string')
        return false;
    if (a === b)
        return true;
    if (!isWorkbuddyProviderId(a) || !isWorkbuddyProviderId(b))
        return false;
    return sourceIdForHudWorkbuddy(a) === sourceIdForHudWorkbuddy(b);
}
/**
 * Contract unified view v1 §A.4 — group match across all WorkBuddy aliases
 * (CN/INTL/legacy). Use ONLY for unified UI grouping/active/pinned/dock checks;
 * keep `hudProviderIdsMatch` semantics untouched for tasks/source isolation/lookups.
 */
function hudWorkbuddyGroupMatch(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string')
        return false;
    if (isHudWorkbuddyAlias(a) && isHudWorkbuddyAlias(b))
        return true;
    return hudProviderIdsMatch(a, b);
}
/** Contract unified view v1 §A.5 — true when a pinned slot id is any WorkBuddy alias. */
function isHudWorkbuddyAlias(value) {
    if (typeof value !== 'string')
        return false;
    if (isWorkbuddyProviderId(value))
        return true;
    const raw = value.trim().toLowerCase();
    return raw === 'workbuddy_cn' || raw === 'workbuddy_intl' || raw === 'wb-cn' || raw === 'wb-intl';
}
/**
 * Contract unified view v1 §A.2 — resolve the active canonical WorkBuddy page
 * source: canonical `selectedProviderId` first, else explicit override, else
 * normalized `workbuddyActiveSource` from snapshot/state, else legacy selected
 * source, else `workbuddy-cn`.
 */
function resolveHudActiveWorkbuddySource(snapshot, selectedProviderId, explicitActiveSource) {
    if (selectedProviderId === exports.WORKBUDDY_SOURCE_CN || selectedProviderId === exports.WORKBUDDY_SOURCE_INTL) {
        return selectedProviderId;
    }
    const explicit = normalizeHudWorkbuddySourceId(explicitActiveSource);
    if (explicit)
        return explicit;
    const snapActive = normalizeHudWorkbuddySourceId(snapshot?.workbuddyActiveSource ?? snapshot?.state?.workbuddyActiveSource);
    if (snapActive)
        return snapActive;
    if (isWorkbuddyProviderId(selectedProviderId))
        return sourceIdForHudWorkbuddy(selectedProviderId);
    return exports.WORKBUDDY_SOURCE_CN;
}
/**
 * Contract unified view v1 §A.1 — collapse per-source WorkBuddy providers
 * (`workbuddy-cn` / `workbuddy-intl`) into one unified entry at the first
 * WorkBuddy position. Legacy single-source snapshots (only `workbuddy`) are
 * returned unchanged.
 */
function collapseHudWorkbuddyOverviewProviders(providers, selectedProviderId, activeWorkbuddySourceId, snapshot) {
    const list = (providers || []).filter((p) => Boolean(p && p.id));
    const hasPerSource = list.some((p) => p.id === exports.WORKBUDDY_SOURCE_CN || p.id === exports.WORKBUDDY_SOURCE_INTL);
    if (!hasPerSource) {
        return list.map((provider) => ({ provider, unifiedWorkbuddy: false }));
    }
    const activeWbSource = resolveHudActiveWorkbuddySource(snapshot, selectedProviderId, activeWorkbuddySourceId);
    const activeWbProvider = list.find((p) => hudProviderIdsMatch(p.id, activeWbSource)) ??
        list.find((p) => isWorkbuddyProviderId(p.id)) ??
        list[0];
    const entries = [];
    let emittedWorkbuddy = false;
    for (const provider of list) {
        if (isWorkbuddyProviderId(provider.id)) {
            if (emittedWorkbuddy)
                continue;
            emittedWorkbuddy = true;
            entries.push({
                provider: activeWbProvider ?? provider,
                unifiedWorkbuddy: true,
                unifiedWorkbuddySource: activeWbSource,
            });
            continue;
        }
        entries.push({ provider, unifiedWorkbuddy: false });
    }
    return entries;
}
/** Lookup keys for quota/stats/overview maps (exact id first, then canonical/legacy aliases). */
function hudProviderLookupKeys(providerId) {
    if (!providerId)
        return [];
    if (!isWorkbuddyProviderId(providerId))
        return [providerId];
    const sourceId = sourceIdForHudWorkbuddy(providerId);
    const keys = [];
    const push = (key) => {
        if (key && !keys.includes(key))
            keys.push(key);
    };
    push(providerId);
    push(sourceId);
    if (sourceId === exports.WORKBUDDY_SOURCE_CN) {
        push('workbuddy');
        push('workbuddy_cli');
        push(exports.WORKBUDDY_SOURCE_CN);
    }
    return keys;
}
function hudLookupProviderEntry(record, providerId) {
    if (!record || typeof record !== 'object' || !providerId)
        return undefined;
    for (const key of hudProviderLookupKeys(providerId)) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
            const value = record[key];
            if (value !== undefined)
                return value;
        }
    }
    return undefined;
}
const HUD_RESET_TIME_FORMATTERS = new Map();
function hudResetTimeFormatter(timeZone) {
    if (HUD_RESET_TIME_FORMATTERS.has(timeZone)) {
        return HUD_RESET_TIME_FORMATTERS.get(timeZone) ?? null;
    }
    let formatter = null;
    try {
        formatter = new Intl.DateTimeFormat('en-US', {
            timeZone,
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
        });
    }
    catch {
        formatter = null;
    }
    HUD_RESET_TIME_FORMATTERS.set(timeZone, formatter);
    return formatter;
}
/** Validate an IANA timezone name; falls back to the source default then UTC. */
function normalizeHudResetTimezone(value, fallback = 'Asia/Shanghai') {
    const candidates = [typeof value === 'string' ? value.trim() : '', fallback, 'UTC'];
    for (const candidate of candidates) {
        if (!candidate)
            continue;
        if (hudResetTimeFormatter(candidate))
            return candidate;
    }
    return 'UTC';
}
/** Format a WorkBuddy reset timestamp in the source's own timezone (no fixed +8h offset). */
function formatHudWorkbuddyResetTime(resetAt, resetTimezone, fallbackTimezone = 'Asia/Shanghai') {
    let ms;
    if (resetAt instanceof Date)
        ms = resetAt.getTime();
    else if (typeof resetAt === 'number')
        ms = resetAt;
    else if (typeof resetAt === 'string' && resetAt.trim())
        ms = Date.parse(resetAt);
    else
        ms = NaN;
    if (!Number.isFinite(ms))
        return '00:00';
    const timeZone = normalizeHudResetTimezone(resetTimezone, fallbackTimezone);
    const formatter = hudResetTimeFormatter(timeZone);
    if (!formatter)
        return '00:00';
    try {
        const parts = formatter.formatToParts(new Date(ms));
        const hourPart = parts.find((p) => p.type === 'hour')?.value ?? '00';
        const minutePart = parts.find((p) => p.type === 'minute')?.value ?? '00';
        const hour = Number(hourPart) % 24;
        const minute = Number(minutePart);
        const hh = String(Number.isFinite(hour) ? hour : 0).padStart(2, '0');
        const mm = String(Number.isFinite(minute) ? minute : 0).padStart(2, '0');
        return `${hh}:${mm}`;
    }
    catch {
        return '00:00';
    }
}
exports.CAPSULE_VISUAL_PHASES = [
    'idle',
    'running',
    'parallel',
    'waiting',
    'degraded',
    'anomaly_low',
    'anomaly_high',
    'settled',
];
exports.WAITING_THRESHOLD_MS = 12000;
exports.SETTLED_DURATION_MS = 850;
exports.SETTLED_MIN_RUN_MS = 400;
function isCapsuleVisualPhase(value) {
    return typeof value === 'string' && exports.CAPSULE_VISUAL_PHASES.includes(value);
}
function clampVisualCount(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0)
        return 0;
    return Math.min(4, Math.floor(num));
}
const HUD_LOW_BALANCE_CNY = 10;
const HUD_LOW_BALANCE_USD = 1;
const HUD_LOW_WORKBUDDY_CREDITS = 20;
const HUD_LOW_ROLLING_5H_PCT = 10;
function hudNormalizeCurrency(value) {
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
function hudDefaultCurrency(providerId) {
    const id = String(providerId || '').toLowerCase();
    if (id === 'workbuddy' || id.startsWith('workbuddy'))
        return 'CREDITS';
    if (id === 'deepseek' || id.startsWith('deepseek'))
        return 'CNY';
    return 'USD';
}
function hudFinite(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
function hudExtractDeepseekStatsBalance(deepseekStats) {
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
    return { balance: parsed, currency: hudNormalizeCurrency(balanceObj.currency) ?? 'CNY' };
}
function hudExtractRolling5hPct(quota) {
    const values = [];
    const clamp = (n) => Math.min(100, Math.max(0, n));
    const pushPct = (value) => {
        const n = hudFinite(value);
        if (n !== undefined)
            values.push(clamp(n));
    };
    const pushFraction = (value) => {
        const n = hudFinite(value);
        if (n !== undefined)
            values.push(clamp(n * 100));
    };
    const pushRatio = (remaining, limit) => {
        const r = hudFinite(remaining);
        const l = hudFinite(limit);
        if (r !== undefined && l !== undefined && l > 0)
            values.push(clamp((r / l) * 100));
    };
    for (const key of [
        'window5hRemainingPct',
        'window5hRemainingPercent',
        'remainingWindow5hPct',
        'remainingWindow5hPercent',
        'remaining5hPct',
        'remaining5hPercent',
        'rolling5hRemainingPct',
        'rolling5hRemainingPercent',
        'fiveHourRemainingPct',
        'fiveHourRemainingPercent',
    ]) {
        pushPct(quota[key]);
    }
    for (const key of [
        'window5hRemainingFraction',
        'remainingWindow5hFraction',
        'remaining5hFraction',
        'fiveHourRemainingFraction',
        'rolling5hRemainingFraction',
        'remainingFraction',
    ]) {
        pushFraction(quota[key]);
    }
    pushRatio(quota.window5hRemaining, quota.window5hLimit ?? quota.limit);
    pushRatio(quota.fiveHourRemaining, quota.fiveHourLimit ?? quota.window5hLimit ?? quota.limit);
    pushRatio(quota.rolling5hRemaining, quota.rolling5hLimit ?? quota.limit);
    pushRatio(quota.remaining5h, quota.window5hLimit ?? quota.fiveHourLimit ?? quota.rolling5hLimit ?? quota.limit);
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
        pushRatio(obj.remaining, obj.limit ?? obj.max);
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
            pushRatio(bucket.remaining, bucket.limit);
        }
    }
    return values.length > 0 ? Math.min(...values) : undefined;
}
function hudCountLowQuotaIssues(snapshot) {
    if (!snapshot || typeof snapshot !== 'object')
        return 0;
    const state = snapshot.state;
    const quotasRaw = state && state.quotas && typeof state.quotas === 'object'
        ? state.quotas
        : {};
    const providers = Array.isArray(snapshot.providers) ? snapshot.providers : [];
    const providerList = [];
    for (const provider of providers) {
        if (!provider || typeof provider !== 'object')
            continue;
        const id = provider.id;
        if (typeof id === 'string' && id) {
            providerList.push(provider);
        }
    }
    const findProviderEntry = (providerId) => providerList.find((entry) => entry.id === providerId) ??
        providerList.find((entry) => hudProviderIdsMatch(entry.id, providerId));
    const disabled = new Set(Array.isArray(state?.disabledProviders)
        ? state.disabledProviders.filter((entry) => typeof entry === 'string')
        : []);
    const isDisabled = (providerId) => disabled.has(providerId) || [...disabled].some((id) => hudProviderIdsMatch(id, providerId));
    const isEligible = (providerId) => {
        if (!providerId || isDisabled(providerId))
            return false;
        const entry = findProviderEntry(providerId);
        if (entry)
            return entry.configured !== false;
        return true;
    };
    const providerIds = new Set();
    for (const id of Object.keys(quotasRaw))
        providerIds.add(id);
    if (state?.deepseek && typeof state.deepseek.balanceCny === 'number')
        providerIds.add('deepseek');
    if (hudExtractDeepseekStatsBalance(snapshot.deepseekStats))
        providerIds.add('deepseek');
    for (const sourceId of exports.WORKBUDDY_SOURCE_IDS) {
        if (state?.workbuddySources?.[sourceId])
            providerIds.add(sourceId);
        if (snapshot.workbuddySources?.[sourceId])
            providerIds.add(sourceId);
    }
    if (state?.workbuddy)
        providerIds.add('workbuddy');
    const legacyQuad = snapshot.workbuddyQuad;
    if (legacyQuad &&
        (legacyQuad.totalRemaining === null || typeof legacyQuad.totalRemaining === 'number')) {
        providerIds.add('workbuddy');
    }
    const canonicalIds = new Set();
    const seenProviderIds = new Set();
    for (const id of providerIds) {
        let effective = id;
        if (isWorkbuddyProviderId(id)) {
            const src = sourceIdForHudWorkbuddy(id);
            if (src === exports.WORKBUDDY_SOURCE_CN && providerIds.has(exports.WORKBUDDY_SOURCE_CN)) {
                effective = exports.WORKBUDDY_SOURCE_CN;
            }
            else if (src === exports.WORKBUDDY_SOURCE_INTL && providerIds.has(exports.WORKBUDDY_SOURCE_INTL)) {
                effective = exports.WORKBUDDY_SOURCE_INTL;
            }
        }
        if (seenProviderIds.has(effective))
            continue;
        seenProviderIds.add(effective);
        canonicalIds.add(effective);
    }
    let issues = 0;
    for (const providerId of canonicalIds) {
        if (!isEligible(providerId))
            continue;
        const quotaValue = hudLookupProviderEntry(quotasRaw, providerId);
        const quota = quotaValue && typeof quotaValue === 'object' && !Array.isArray(quotaValue)
            ? quotaValue
            : undefined;
        const lowerId = providerId.toLowerCase();
        if (quota && quota.status === 'unconfigured') {
            const hasDeepseekFallback = lowerId === 'deepseek' &&
                (hudFinite(state?.deepseek?.balanceCny) !== undefined ||
                    hudExtractDeepseekStatsBalance(snapshot.deepseekStats) !== undefined);
            if (!hasDeepseekFallback)
                continue;
        }
        const isWorkbuddy = isWorkbuddyProviderId(providerId);
        let balanceIssue = Boolean(quota && quota.status === 'exhausted');
        if (isWorkbuddy) {
            const sourceId = sourceIdForHudWorkbuddy(providerId);
            const wb = state?.workbuddySources?.[sourceId] ??
                (sourceId === exports.WORKBUDDY_SOURCE_CN ? state?.workbuddy : undefined);
            const pubSource = snapshot.workbuddySources?.[sourceId];
            const pubQuad = pubSource?.quad;
            const legacySourceQuad = sourceId === exports.WORKBUDDY_SOURCE_CN
                ? (snapshot.workbuddyQuad ?? undefined)
                : undefined;
            const quad = pubQuad ?? legacySourceQuad;
            const providerConfigured = findProviderEntry(providerId)?.configured === true;
            const rawSource = typeof wb?.quotaSource === 'string' ? String(wb.quotaSource) : '';
            const sourceConfigured = rawSource !== '' && rawSource !== 'unconfigured' && rawSource !== 'none';
            const quotaActive = Boolean(quota && quota.status !== 'unconfigured');
            if (sourceConfigured || wb?.enabled === true || quotaActive || providerConfigured || rawSource !== 'none') {
                const credits = [];
                const officialConfigured = typeof wb?.officialCredits === 'number' &&
                    Number.isFinite(wb.officialCredits) &&
                    (wb?.enabled === true || sourceConfigured || quotaActive || providerConfigured || rawSource !== 'none');
                if (officialConfigured)
                    credits.push(wb.officialCredits);
                if (quota) {
                    const qBalance = hudFinite(quota.balance);
                    const qCurrency = hudNormalizeCurrency(quota.currency) ?? 'CREDITS';
                    if (qBalance !== undefined) {
                        if (qCurrency === 'CREDITS')
                            credits.push(qBalance);
                        else if (qCurrency === 'CNY' && qBalance < HUD_LOW_BALANCE_CNY)
                            balanceIssue = true;
                        else if (qCurrency === 'USD' && qBalance <= HUD_LOW_BALANCE_USD)
                            balanceIssue = true;
                    }
                }
                if (quad && typeof quad.totalRemaining === 'number' && Number.isFinite(quad.totalRemaining)) {
                    const quadKnown = sourceConfigured ||
                        quotaActive ||
                        (typeof wb?.officialCredits === 'number' && Number.isFinite(wb.officialCredits)) ||
                        quad.totalRemaining > 0 ||
                        (Array.isArray(quad.packages) && quad.packages.length > 0);
                    if (quadKnown)
                        credits.push(quad.totalRemaining);
                }
                if (credits.some((value) => value <= HUD_LOW_WORKBUDDY_CREDITS))
                    balanceIssue = true;
            }
        }
        else {
            let balance = quota ? hudFinite(quota.balance) : undefined;
            let currency = quota ? hudNormalizeCurrency(quota.currency) : undefined;
            if (!currency)
                currency = hudDefaultCurrency(providerId);
            if (lowerId === 'deepseek') {
                if (balance === undefined && state?.deepseek) {
                    const dsBalance = hudFinite(state.deepseek.balanceCny);
                    if (dsBalance !== undefined) {
                        balance = dsBalance;
                        if (!quota || !hudNormalizeCurrency(quota.currency))
                            currency = 'CNY';
                    }
                }
                if (balance === undefined) {
                    const statsBalance = hudExtractDeepseekStatsBalance(snapshot.deepseekStats);
                    if (statsBalance) {
                        balance = statsBalance.balance;
                        const quotaCurrency = quota ? hudNormalizeCurrency(quota.currency) : undefined;
                        currency = quotaCurrency ?? statsBalance.currency;
                    }
                }
            }
            if (balance !== undefined) {
                if (currency === 'CNY' && balance < HUD_LOW_BALANCE_CNY)
                    balanceIssue = true;
                else if (currency === 'USD' && balance <= HUD_LOW_BALANCE_USD)
                    balanceIssue = true;
                else if (currency === 'CREDITS' && balance <= HUD_LOW_WORKBUDDY_CREDITS)
                    balanceIssue = true;
            }
        }
        if (balanceIssue)
            issues += 1;
        if (quota) {
            const pct = hudExtractRolling5hPct(quota);
            if (pct !== undefined && pct <= HUD_LOW_ROLLING_5H_PCT)
                issues += 1;
        }
    }
    return issues;
}
/**
 * Safe fallback when a legacy hub snapshot omits `visualState`.
 * Mirrors the §3 priority chain so older snapshots still render a sensible state.
 */
function fallbackVisualState(snapshot, now = 0) {
    const activeSubagents = snapshot?.activeSubagents ?? [];
    const liveSubagents = activeSubagents.filter((a) => a.status === 'running' || a.status === 'waiting');
    const runningTasks = (snapshot?.state?.tasks ?? []).filter((t) => t.status === 'running');
    const activeCount = liveSubagents.length || runningTasks.length;
    let anomalyCount = 0;
    let anomalyLevel = 0;
    for (const activity of activeSubagents) {
        if (activity.status === 'completed' || activity.status === 'aborted')
            continue;
        const anomaly = activity.anomaly;
        if (!anomaly)
            continue;
        if (typeof anomaly.displayUntil === 'number' && anomaly.displayUntil > 0 && now >= anomaly.displayUntil)
            continue;
        if (anomaly.severity === 'hanging' && typeof anomaly.flashUntil === 'number' && now >= anomaly.flashUntil)
            continue;
        anomalyCount += 1;
        const level = anomaly.severity === 'urgent_loop' || anomaly.severity === 'blocking'
            ? 4
            : anomaly.severity === 'hanging'
                ? 3
                : anomaly.severity === 'context'
                    ? 2
                    : 1;
        if (level > anomalyLevel)
            anomalyLevel = level;
    }
    const errorCount = Number(snapshot?.errorAgentCount ?? 0);
    if (errorCount > 0) {
        anomalyCount = Math.max(anomalyCount, errorCount);
        const errLevel = errorCount >= 2 ? 4 : 2;
        if (errLevel > anomalyLevel)
            anomalyLevel = errLevel;
    }
    anomalyCount = Math.max(0, anomalyCount);
    const lowQuotaIssues = hudCountLowQuotaIssues(snapshot);
    if (lowQuotaIssues > 0) {
        anomalyCount += lowQuotaIssues;
        if (anomalyLevel < 2)
            anomalyLevel = 2;
    }
    else if (anomalyLevel > 0 && anomalyLevel < 4 && anomalyCount >= 2) {
        anomalyLevel = 4;
    }
    const routing = snapshot?.state?.routing;
    const routingLocked = Boolean(routing && !routing.allowAgentPickEngine && routing.lockedTarget);
    const expiringSoon = [
        ...(snapshot?.state?.workbuddy?.expiringSoon ?? []),
        ...exports.WORKBUDDY_SOURCE_IDS.flatMap((sourceId) => snapshot?.state?.workbuddySources?.[sourceId]?.expiringSoon ?? []),
    ];
    const hasPendingTodo = Boolean(expiringSoon.some((entry) => entry.daysLeft <= 7 && entry.amount > 0));
    const cooldownActive = Object.values(snapshot?.state?.cooldowns ?? {}).some((c) => {
        const until = Date.parse(c.until);
        return Number.isFinite(until) && until > now;
    });
    const waiting = liveSubagents.some((a) => a.status === 'waiting');
    // Safe fallback settled detection: completed >= 400ms run ended within the
    // 850ms one-shot window (only when no higher-priority phase is active).
    let recentSettledAt;
    for (const activity of activeSubagents) {
        if (activity.status !== 'completed')
            continue;
        const endedAt = activity.endedAt;
        if (typeof endedAt !== 'number' || endedAt <= 0)
            continue;
        if (now < endedAt || now - endedAt >= exports.SETTLED_DURATION_MS)
            continue;
        if (endedAt - activity.startedAt >= exports.SETTLED_MIN_RUN_MS) {
            recentSettledAt = Math.max(recentSettledAt ?? 0, endedAt);
        }
    }
    for (const task of snapshot?.state?.tasks ?? []) {
        if (task.status !== 'completed' || !task.endedAt)
            continue;
        const startMs = Date.parse(task.startedAt);
        const endMs = Date.parse(task.endedAt);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs))
            continue;
        if (now < endMs || now - endMs >= exports.SETTLED_DURATION_MS)
            continue;
        if (endMs - startMs >= exports.SETTLED_MIN_RUN_MS) {
            recentSettledAt = Math.max(recentSettledAt ?? 0, endMs);
        }
    }
    let phase = 'idle';
    if (anomalyLevel >= 4)
        phase = 'anomaly_high';
    else if (anomalyLevel >= 1)
        phase = 'anomaly_low';
    else if (activeCount > 0 && cooldownActive)
        phase = 'degraded';
    else if (activeCount > 0 && waiting)
        phase = 'waiting';
    else if (activeCount >= 2)
        phase = 'parallel';
    else if (activeCount === 1)
        phase = 'running';
    else if (recentSettledAt !== undefined)
        phase = 'settled';
    return {
        phase,
        activeCount,
        anomalyLevel: Math.min(6, Math.max(0, anomalyLevel)),
        anomalyCount,
        routingLocked,
        hasPendingTodo,
        ...(phase === 'degraded' ? { degradedReason: 'model_cooldown' } : {}),
        ...(activeCount > 0 && waiting ? { waitingSinceMs: exports.WAITING_THRESHOLD_MS } : {}),
        ...(phase === 'settled' && recentSettledAt !== undefined ? { settledSeq: recentSettledAt } : {}),
    };
}
/** Read the pushed `visualState` when present; otherwise derive a safe fallback. */
function resolveVisualState(snapshot, now = 0) {
    const raw = snapshot?.visualState ??
        snapshot?.state?.visualState;
    if (raw && typeof raw === 'object' && isCapsuleVisualPhase(raw.phase)) {
        const activeCountRaw = Number(raw.activeCount);
        const activeCount = Number.isFinite(activeCountRaw) && activeCountRaw > 0 ? Math.floor(activeCountRaw) : 0;
        const anomalyLevelRaw = Number(raw.anomalyLevel);
        const anomalyLevel = Math.min(6, Math.max(0, Number.isFinite(anomalyLevelRaw) ? Math.floor(anomalyLevelRaw) : 0));
        const anomalyCountRaw = Number(raw.anomalyCount);
        const anomalyCount = Math.max(0, Number.isFinite(anomalyCountRaw) ? Math.floor(anomalyCountRaw) : 0);
        const phase = raw.phase;
        // `settled` is a one-shot 850ms state — any new live task or anomaly
        // immediately cancels it in favour of the freshly derived phase.
        if (phase === 'settled') {
            const live = (snapshot?.activeSubagents ?? []).some((a) => a.status === 'running' || a.status === 'waiting') ||
                (snapshot?.state?.tasks ?? []).some((t) => t.status === 'running');
            const hasErrors = Number(snapshot?.errorAgentCount ?? 0) > 0;
            if (live || hasErrors)
                return fallbackVisualState(snapshot, now);
        }
        return {
            phase,
            activeCount,
            anomalyLevel,
            anomalyCount,
            routingLocked: Boolean(raw.routingLocked),
            hasPendingTodo: Boolean(raw.hasPendingTodo),
            ...(raw.degradedReason ? { degradedReason: raw.degradedReason } : {}),
            ...(typeof raw.waitingSinceMs === 'number' ? { waitingSinceMs: raw.waitingSinceMs } : {}),
            ...(typeof raw.settledSeq === 'number' ? { settledSeq: raw.settledSeq } : {}),
        };
    }
    return fallbackVisualState(snapshot, now);
}
/** Effort values accepted by the legacy DeepSeek controls (order preserved). */
exports.EFFORTS = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
exports.HUD_BADGE_ID = 'agy-deepseek-hud';
exports.HUD_POPOVER_ID = 'agy-deepseek-popover';
exports.HUD_STYLE_ID = 'agy-deepseek-hud-style';
/** Contract v1 §5 `hub:*` invoke channel names. */
exports.HUB_CHANNELS = {
    getState: 'hub:get-state',
    setRouting: 'hub:set-routing',
    setWorkbuddy: 'hub:set-workbuddy',
    setProviderSetting: 'hub:set-provider-setting',
    setPinnedSlots: 'hub:set-pinned-slots',
    refreshQuota: 'hub:refresh-quota',
    reloadConfig: 'hub:reload-config',
    abortTask: 'hub:abort-task',
    getAnalytics: 'hub:get-analytics',
    abortActivity: 'hub:abort-activity',
    recoverActivity: 'hub:recover-activity',
    setActiveSubagent: 'hub:set-active-subagent',
    reconcileWorkbuddyCredits: 'hub:reconcile-workbuddy-credits',
    setProviderDisabled: 'hub:set-provider-disabled',
    setProviderPriority: 'hub:set-provider-priority',
    openProviderLogin: 'hub:open-provider-login',
    installWorkbuddyCli: 'hub:install-workbuddy-cli',
    workbuddySnapshot: 'hub:workbuddy-snapshot',
    workbuddyAction: 'hub:workbuddy-action',
    updateProviderConfig: 'hub:update-provider-config',
    addProvider: 'hub:add-provider',
};
function hubIpcChannel(name) {
    return `hub:${name}`;
}
const ESCAPES = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
};
function esc(value) {
    return String(value === null || value === undefined ? '' : value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}
function formatTokens(value) {
    const n = Number.isFinite(value) && value >= 0 ? value : 0;
    if (n >= 1000000)
        return `${(n / 1000000).toFixed(n >= 10000000 ? 0 : 1).replace(/\.0$/, '')}M`;
    if (n >= 1000)
        return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, '')}k`;
    return String(n);
}
function currencySymbol(currency) {
    switch ((currency || '').toUpperCase()) {
        case 'CNY':
            return '\u00a5';
        case 'USD':
            return '$';
        case 'EUR':
            return '\u20ac';
        default:
            return currency ? `${currency} ` : '';
    }
}
function balanceText(balance) {
    if (!balance || !balance.isAvailable)
        return '--';
    if (balance.totalBalance === null || balance.totalBalance === undefined)
        return '--';
    return `${currencySymbol(balance.currency)}${balance.totalBalance}`;
}
function cacheRate(hit, miss) {
    const denominator = hit + miss;
    if (denominator <= 0)
        return '\u2014';
    return `${Math.round((hit / denominator) * 100)}%`;
}
/** "2m10s" / "45s" / "0s" countdown for a cooldown `until` ISO timestamp. */
function formatCountdown(until, now) {
    if (!until)
        return '';
    const target = Date.parse(until);
    if (!Number.isFinite(target))
        return '';
    const sec = Math.max(0, Math.round((target - now) / 1000));
    if (sec <= 0)
        return '';
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m >= 60) {
        const h = Math.floor(m / 60);
        return `${h}h${String(m % 60).padStart(2, '0')}m`;
    }
    return m > 0 ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`;
}
function isCoolingDown(until, now) {
    if (!until)
        return false;
    const target = Date.parse(until);
    return Number.isFinite(target) && target > now;
}
/** Trim a long model / provider id into a capsule-sized short name. */
function shortName(value, max = 14) {
    const raw = String(value || '').trim();
    if (!raw)
        return '';
    const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
    return tail.length > max ? `${tail.slice(0, max - 1)}\u2026` : tail;
}
function providerIcon(id) {
    switch (id) {
        case 'deepseek':
            return '\u{1F433}';
        case 'workbuddy':
        case 'workbuddy-cn':
        case 'workbuddy-intl':
            return '\u{1F4BC}';
        case 'openrouter_free':
            return '\u{1F9ED}';
        case 'google_gemini':
            return '\u2726';
        case 'zhipu':
            return '\u{1F9E0}';
        case 'dashscope':
            return '\u2601';
        case 'minimax':
            return '\u{1F3B5}';
        default:
            return '\u{1F50C}';
    }
}
function providerShortLabel(id, label) {
    switch (id) {
        case 'deepseek':
            return 'DS';
        case 'workbuddy':
        case 'workbuddy-cn':
        case 'workbuddy-intl':
            return 'WB';
        case 'openrouter_free':
            return 'OR';
        case 'google_gemini':
            return 'Gem';
        case 'zhipu':
            return 'GLM';
        case 'dashscope':
            return 'Qwen';
        case 'minimax':
            return 'Mini';
        default:
            return shortName(label || id, 6) || id;
    }
}
/**
 * Contract UI v1 §1.2 — canonical ordering of preset providers that are
 * eligible for a floating dock button. Unconfigured presets are hidden and
 * non-preset providers never receive a dock button.
 */
exports.PRESET_DOCK_PROVIDER_IDS = [
    'deepseek',
    'google_gemini',
    'openai',
    'anthropic',
    'openrouter_free',
    'openrouter',
    'zhipu',
    'dashscope',
    'minimax',
    'workbuddy-cn',
    'workbuddy-intl',
    'workbuddy',
    'ollama',
];
/** True when `id` is one of the preset dock-eligible providers. */
function isPresetDockProvider(id) {
    return exports.PRESET_DOCK_PROVIDER_IDS.includes(id);
}
/** Providers that have an official login / API key page (mirrors backend allowlist). */
exports.PROVIDER_LOGIN_IDS = new Set([
    'deepseek',
    'workbuddy',
    'workbuddy-cn',
    'workbuddy-intl',
    'openrouter',
    'openrouter_free',
    'google_gemini',
    'openai',
    'anthropic',
    'zhipu',
    'dashscope',
    'minimax',
    'ollama',
]);
function hasProviderLoginUrl(providerId) {
    return exports.PROVIDER_LOGIN_IDS.has(providerId);
}
/**
 * Short monogram fallback shown while an online brand icon is loading (or if
 * it fails to resolve). Kept to 1–2 glyphs so it fits a 42px squircle.
 */
function providerMonogram(id, label) {
    switch (id) {
        case 'overview':
            return 'AG';
        case 'deepseek':
            return 'DS';
        case 'google_gemini':
            return 'GM';
        case 'openai':
            return 'AI';
        case 'anthropic':
            return 'AN';
        case 'openrouter_free':
        case 'openrouter':
            return 'OR';
        case 'zhipu':
            return 'GL';
        case 'dashscope':
            return 'QW';
        case 'minimax':
            return 'MM';
        case 'workbuddy':
        case 'workbuddy-cn':
        case 'workbuddy-intl':
            return 'WB';
        case 'ollama':
            return 'OL';
        default: {
            const short = providerShortLabel(id, label);
            return short.slice(0, 2).toUpperCase() || '?';
        }
    }
}
/** Brand accent color used for the monogram fallback + status dot tinting. */
function providerAccentColor(id) {
    switch (id) {
        case 'overview':
            return '#8b5cf6';
        case 'deepseek':
            return '#4d6bfe';
        case 'google_gemini':
            return '#4285f4';
        case 'openai':
            return '#10a37f';
        case 'anthropic':
            return '#d97757';
        case 'openrouter_free':
        case 'openrouter':
            return '#6467f2';
        case 'zhipu':
            return '#3859ff';
        case 'dashscope':
            return '#615ced';
        case 'minimax':
            return '#f23f5d';
        case 'workbuddy':
        case 'workbuddy-cn':
        case 'workbuddy-intl':
            return '#0052d9';
        case 'ollama':
            return '#111827';
        default:
            return '#71717a';
    }
}
//# sourceMappingURL=types.js.map