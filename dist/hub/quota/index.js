"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.WORKBUDDY_SOURCE_IDS = exports.WORKBUDDY_SOURCE_INTL = exports.WORKBUDDY_SOURCE_CN = exports.QuotaManager = exports.OAuthCreditsQuota = exports.estimateCostUsd = exports.LocalLedger = exports.rateLimitSnapshot = exports.parseRateLimitHeaders = exports.computeRateLimitCooldown = exports.RateLimitTracker = exports.nodeFetch = exports.refreshOpenRouterQuota = exports.refreshDeepseekQuota = exports.refreshBalanceApiQuota = void 0;
/**
 * QuotaManager facade (Contract v1 §2, §3, §B): wires the three quota drivers and
 * WorkBuddy's non-fabricated status, pushing snapshots into the HubStateStore.
 * Supports per-source WorkBuddy drivers (`workbuddy-cn` / `workbuddy-intl`) with
 * legacy methods mapping to CN for back-compat.
 */
const config_1 = require("../config");
const balanceApi_1 = require("./balanceApi");
const rateLimit_1 = require("./rateLimit");
const localLedger_1 = require("./localLedger");
const oauthCredits_1 = require("./oauthCredits");
const workbuddyJsonlLedger_1 = require("./workbuddyJsonlLedger");
const workbuddyProfiles_1 = require("../workbuddyProfiles");
Object.defineProperty(exports, "WORKBUDDY_SOURCE_CN", { enumerable: true, get: function () { return workbuddyProfiles_1.WORKBUDDY_SOURCE_CN; } });
Object.defineProperty(exports, "WORKBUDDY_SOURCE_INTL", { enumerable: true, get: function () { return workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL; } });
Object.defineProperty(exports, "WORKBUDDY_SOURCE_IDS", { enumerable: true, get: function () { return workbuddyProfiles_1.WORKBUDDY_SOURCE_IDS; } });
const timezone_1 = require("../timezone");
var balanceApi_2 = require("./balanceApi");
Object.defineProperty(exports, "refreshBalanceApiQuota", { enumerable: true, get: function () { return balanceApi_2.refreshBalanceApiQuota; } });
Object.defineProperty(exports, "refreshDeepseekQuota", { enumerable: true, get: function () { return balanceApi_2.refreshDeepseekQuota; } });
Object.defineProperty(exports, "refreshOpenRouterQuota", { enumerable: true, get: function () { return balanceApi_2.refreshOpenRouterQuota; } });
Object.defineProperty(exports, "nodeFetch", { enumerable: true, get: function () { return balanceApi_2.nodeFetch; } });
var rateLimit_2 = require("./rateLimit");
Object.defineProperty(exports, "RateLimitTracker", { enumerable: true, get: function () { return rateLimit_2.RateLimitTracker; } });
Object.defineProperty(exports, "computeRateLimitCooldown", { enumerable: true, get: function () { return rateLimit_2.computeRateLimitCooldown; } });
Object.defineProperty(exports, "parseRateLimitHeaders", { enumerable: true, get: function () { return rateLimit_2.parseRateLimitHeaders; } });
Object.defineProperty(exports, "rateLimitSnapshot", { enumerable: true, get: function () { return rateLimit_2.rateLimitSnapshot; } });
var localLedger_2 = require("./localLedger");
Object.defineProperty(exports, "LocalLedger", { enumerable: true, get: function () { return localLedger_2.LocalLedger; } });
Object.defineProperty(exports, "estimateCostUsd", { enumerable: true, get: function () { return localLedger_2.estimateCostUsd; } });
var oauthCredits_2 = require("./oauthCredits");
Object.defineProperty(exports, "OAuthCreditsQuota", { enumerable: true, get: function () { return oauthCredits_2.OAuthCreditsQuota; } });
class QuotaManager {
    constructor(options) {
        this.store = options.store;
        this.hubDir = options.hubDir;
        this.resolveDeps = options.resolveDeps ?? {};
        this.fetchImpl = options.fetchImpl ?? balanceApi_1.nodeFetch;
        this.now = options.now ?? Date.now;
        this.rateLimits = new rateLimit_1.RateLimitTracker(this.now);
        this.ledger = new localLedger_1.LocalLedger(this.hubDir, this.now);
        const buildDriver = (sourceId) => {
            const resetTimezone = this.resolveInitialResetTimezone(sourceId, options.resetTimezones);
            return new oauthCredits_1.OAuthCreditsQuota(this.hubDir, this.now, this.fetchImpl, {
                sourceId,
                resetTimezone,
                ...(options.onFreeQuotaAlert ? { onFreeQuotaAlert: options.onFreeQuotaAlert } : {}),
                ...(options.onMultiplierDrift ? { onMultiplierDrift: options.onMultiplierDrift } : {}),
            });
        };
        const cnDriver = buildDriver(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
        const intlDriver = buildDriver(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
        this.oauthCreditsBySource = {
            [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: cnDriver,
            [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: intlDriver,
        };
        this.oauthCredits = cnDriver;
    }
    resolveInitialResetTimezone(sourceId, overrides) {
        const fallback = sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
            ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
            : timezone_1.DEFAULT_RESET_TIMEZONE_CN;
        const explicit = overrides?.[sourceId];
        if (typeof explicit === 'string' && explicit.trim()) {
            return (0, timezone_1.normalizeResetTimezone)(explicit, fallback);
        }
        try {
            const provider = this.providers().find((p) => p.driver === 'cli_subagent' && this.sourceIdForProvider(p) === sourceId);
            if (provider?.resetTimezone) {
                return (0, timezone_1.normalizeResetTimezone)(provider.resetTimezone, fallback);
            }
            const sourceState = this.store.getWorkbuddySourceState(sourceId);
            if (sourceState?.resetTimezone) {
                return (0, timezone_1.normalizeResetTimezone)(sourceState.resetTimezone, fallback);
            }
        }
        catch {
            /* fall back to source default */
        }
        return fallback;
    }
    providers() {
        return this.store.getConfigs().providers.providers;
    }
    find(providerId) {
        return this.providers().find((p) => p.id === providerId);
    }
    apiKey(provider) {
        return (0, config_1.resolveProviderApiKey)(provider, this.resolveDeps);
    }
    // ───────────────────────────── WorkBuddy source routing helpers ─────────────────────────────
    normalizeSourceSelector(selector) {
        if (selector === undefined || selector === null)
            return undefined;
        if (typeof selector === 'string') {
            return (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(selector) ?? undefined;
        }
        if (typeof selector === 'object') {
            return ((0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(selector.sourceId) ??
                (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(selector.providerId) ??
                (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(selector.source) ??
                undefined);
        }
        return undefined;
    }
    resolveWorkbuddySource(selector) {
        return this.normalizeSourceSelector(selector) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    }
    sourceIdForProvider(provider) {
        return ((0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(provider.id) ??
            (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(provider.workbuddySource) ??
            workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    }
    /** Resolve any source selector / legacy provider alias to a canonical source id (legacy -> CN). */
    resolveWorkbuddySourceId(selector) {
        return this.resolveWorkbuddySource(selector);
    }
    /** Get the WorkBuddy credits/state driver for a source (omitted -> CN). */
    getOAuthCredits(sourceId) {
        const canonical = this.resolveWorkbuddySource(sourceId);
        return this.oauthCreditsBySource[canonical] ?? this.oauthCredits;
    }
    findProviderForSource(sourceId) {
        const direct = this.find(sourceId);
        if (direct)
            return direct;
        const bySourceField = this.providers().find((p) => p.driver === 'cli_subagent' && this.sourceIdForProvider(p) === sourceId);
        if (bySourceField)
            return bySourceField;
        if (sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
            const legacy = this.find('workbuddy') ?? this.find('workbuddy_cli');
            if (legacy)
                return legacy;
        }
        return {
            id: sourceId,
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            models: [],
            workbuddySource: sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL ? 'intl' : 'cn',
            resetTimezone: sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
                ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
                : timezone_1.DEFAULT_RESET_TIMEZONE_CN,
        };
    }
    /**
     * Legacy (source-less) callers historically wrote snapshots under the
     * `workbuddy` provider id even after config migration renamed the provider.
     */
    legacyWorkbuddyProvider() {
        const legacy = this.find('workbuddy') ?? this.find('workbuddy_cli');
        if (legacy)
            return legacy;
        return {
            id: 'workbuddy',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            models: [],
            workbuddySource: 'cn',
            resetTimezone: timezone_1.DEFAULT_RESET_TIMEZONE_CN,
        };
    }
    /** Refresh one provider's quota snapshot and persist it. */
    async refreshProvider(providerId) {
        const provider = this.find(providerId);
        if (!provider) {
            const missing = {
                providerId,
                driver: 'unknown',
                status: 'unconfigured',
                source: 'unknown',
                updatedAt: new Date(this.now()).toISOString(),
            };
            this.store.updateQuota(missing);
            return missing;
        }
        let snapshot;
        if (provider.driver === 'cli_subagent') {
            snapshot = this.workbuddySnapshot(provider, this.sourceIdForProvider(provider));
        }
        else if (provider.quota_driver === 'balance_api') {
            snapshot = await (0, balanceApi_1.refreshBalanceApiQuota)(provider, this.apiKey(provider), this.fetchImpl);
        }
        else if (provider.quota_driver === 'rate_limit') {
            snapshot = (0, rateLimit_1.rateLimitSnapshot)(provider, {}, this.rateLimits.countToday(provider.id));
        }
        else {
            snapshot = this.ledger.snapshot(provider);
        }
        this.store.updateQuota(snapshot);
        return snapshot;
    }
    /** Refresh every configured provider. */
    async refreshAll() {
        const results = [];
        for (const provider of this.providers()) {
            try {
                results.push(await this.refreshProvider(provider.id));
            }
            catch {
                /* isolate per-provider failures */
            }
        }
        return results;
    }
    /** Record a successful request: rate-limit count + ledger spend. */
    recordUsage(providerId, model, inputTokens, outputTokens) {
        const provider = this.find(providerId);
        if (!provider)
            return;
        if (provider.quota_driver === 'rate_limit') {
            this.rateLimits.record(providerId);
            this.store.updateQuota((0, rateLimit_1.rateLimitSnapshot)(provider, {}, this.rateLimits.countToday(providerId)));
        }
        else if (provider.quota_driver === 'local_ledger') {
            this.ledger.record(providerId, model, inputTokens, outputTokens);
            this.store.updateQuota(this.ledger.snapshot(provider));
        }
    }
    /** Apply a 429 response: parse headers, set cooldown, update snapshot. */
    applyRateLimitResponse(providerId, headers) {
        const provider = this.find(providerId);
        if (!provider)
            return;
        const parsed = (0, rateLimit_1.parseRateLimitHeaders)(headers, this.now());
        const cooldown = (0, rateLimit_1.computeRateLimitCooldown)(parsed, this.now());
        this.store.setCooldown(`${providerId}:*`, cooldown);
        this.store.updateQuota((0, rateLimit_1.rateLimitSnapshot)(provider, parsed, this.rateLimits.countToday(providerId)));
    }
    /** Record credits spent by a WorkBuddy CLI frame and update store + quota snapshot. */
    recordWorkbuddyCredits(creditsUsed, meta, sourceIdOrOptions) {
        const metaSource = meta && typeof meta === 'object' && 'sourceId' in meta
            ? meta.sourceId
            : undefined;
        const explicitSource = sourceIdOrOptions ?? metaSource;
        const hasExplicitSource = this.normalizeSourceSelector(explicitSource) !== undefined;
        const sourceId = this.resolveWorkbuddySource(explicitSource);
        const driver = this.getOAuthCredits(sourceId);
        const data = driver.recordCliFrameCredits(creditsUsed, meta);
        const wbPatch = {
            activeTaskSpentCredits: data.spentTodayCredits,
            quotaSource: data.source === 'oauth_api' ? 'oauth' : data.source === 'cli_frame' ? 'cli_frame' : 'local_ledger',
            lastSyncAt: data.updatedAt ?? new Date(this.now()).toISOString(),
            ...(data.remainingCredits !== undefined ? { officialCredits: data.remainingCredits } : {}),
            ...(meta?.expiringSoon !== undefined ? { expiringSoon: data.expiringSoon } : {}),
            freeQuota: driver.getFreeQuota(),
        };
        this.store.setWorkbuddyConfig(wbPatch, sourceId);
        const provider = hasExplicitSource
            ? this.findProviderForSource(sourceId)
            : this.legacyWorkbuddyProvider();
        const snapshot = this.workbuddySnapshot(provider, sourceId);
        this.store.updateQuota(snapshot);
        return snapshot;
    }
    /** Read/apply a WorkBuddy session JSONL ledger and refresh the quota snapshot when relevant. */
    recordWorkbuddyJsonlUsage(profileDir, sessionId, explicitSource) {
        const sourceId = this.resolveWorkbuddySource(explicitSource);
        const driver = this.getOAuthCredits(sourceId);
        const summary = typeof sessionId === 'string' && sessionId.trim()
            ? (0, workbuddyJsonlLedger_1.readWorkbuddySessionJsonl)(profileDir, sessionId)
            : (0, workbuddyJsonlLedger_1.emptyWorkbuddyJsonlSessionSummary)();
        const result = driver.applyJsonlLedger(summary);
        if (result.found || result.appliedRecords > 0 || result.freeQuotasUpdated.length > 0) {
            const hasExplicitSource = this.normalizeSourceSelector(explicitSource) !== undefined;
            const provider = hasExplicitSource
                ? this.findProviderForSource(sourceId)
                : this.legacyWorkbuddyProvider();
            this.store.updateQuota(this.workbuddySnapshot(provider, sourceId));
        }
        return { summary, result };
    }
    /** Manually reconcile WorkBuddy credits and sync store + quota snapshot. */
    reconcileWorkbuddyCredits(input, sourceIdOrOptions) {
        const inputSource = input && typeof input === 'object' && 'sourceId' in input
            ? input.sourceId
            : undefined;
        const explicitSource = sourceIdOrOptions ?? inputSource;
        const hasExplicitSource = this.normalizeSourceSelector(explicitSource) !== undefined;
        const sourceId = this.resolveWorkbuddySource(explicitSource);
        const driver = this.getOAuthCredits(sourceId);
        const data = driver.reconcileManual(input);
        const wbPatch = {
            quotaSource: 'local_ledger',
            lastSyncAt: data.reconciledAt ?? new Date(this.now()).toISOString(),
            ...(data.remainingCredits !== undefined ? { officialCredits: data.remainingCredits } : {}),
            ...(input.expiringSoon !== undefined ? { expiringSoon: data.expiringSoon } : {}),
            freeQuota: driver.getFreeQuota(),
        };
        this.store.setWorkbuddyConfig(wbPatch, sourceId);
        const provider = hasExplicitSource
            ? this.findProviderForSource(sourceId)
            : this.legacyWorkbuddyProvider();
        const snapshot = this.workbuddySnapshot(provider, sourceId);
        this.store.updateQuota(snapshot);
        return { data, snapshot };
    }
    /** Convenience: build a source snapshot without requiring a ProviderConfig lookup. */
    workbuddySourceSnapshot(sourceId) {
        const canonical = this.resolveWorkbuddySource(sourceId);
        return this.workbuddySnapshot(this.findProviderForSource(canonical), canonical);
    }
    /** WorkBuddy status is never fabricated: delegates to the source OAuthCreditsQuota once recorded/reconciled. */
    workbuddySnapshot(provider, sourceIdOrOptions) {
        const sourceId = this.normalizeSourceSelector(sourceIdOrOptions) ?? this.sourceIdForProvider(provider);
        const driver = this.getOAuthCredits(sourceId);
        const state = this.store.getState();
        const wb = this.store.getWorkbuddySourceState(sourceId);
        const oauthData = driver.getData();
        const freeQuota = driver.getFreeQuota();
        if (oauthData.source !== 'unconfigured') {
            return driver.snapshot(provider, wb, this.store.getPublicSnapshot().cliReady);
        }
        const configured = state.routing.allowAgentPickEngine ||
            state.routing.lockedTarget === provider.id ||
            (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(state.routing.lockedTarget) === sourceId;
        const source = wb.quotaSource;
        const usable = wb.enabled && configured && source !== 'unconfigured';
        if (!usable) {
            return {
                providerId: provider.id,
                driver: 'oauth_credits',
                status: 'unconfigured',
                source: 'unconfigured',
                updatedAt: new Date(this.now()).toISOString(),
                freeQuota,
            };
        }
        const spentMonthUsd = wb.activeTaskSpentCredits;
        const warn = wb.creditFuseLimit > 0 && spentMonthUsd >= wb.creditFuseLimit;
        return {
            providerId: provider.id,
            driver: 'oauth_credits',
            status: warn ? 'warn' : 'ok',
            source: 'local_ledger',
            spentMonthUsd,
            ...(wb.creditFuseLimit > 0 ? { budgetWarnUsd: wb.creditFuseLimit } : {}),
            ...(wb.expiringSoon.length ? { expiringSoon: wb.expiringSoon } : {}),
            updatedAt: new Date(this.now()).toISOString(),
            freeQuota,
        };
    }
}
exports.QuotaManager = QuotaManager;
//# sourceMappingURL=index.js.map