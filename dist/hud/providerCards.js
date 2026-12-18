"use strict";
/**
 * Contract UI v1 §1.1–1.3 / §2 — single-provider cards + panel composition.
 *
 * This module is deliberately lean: the Overview panel lives in
 * `./overviewPanel`, the floating dock lives in `./sourceDock`, and this file
 * only renders single-provider cards plus the `renderHubPanel` shell.
 *
 * Only relative imports are allowed (HUD bundler constraint).
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.WORKBUDDY_LOGIN_OPTIONS = exports.renderSourceDock = exports.renderRoutingStrip = exports.renderOverviewHeader = exports.renderOverviewPanel = void 0;
exports.renderSourceRail = renderSourceRail;
exports.renderRouting = renderRouting;
exports.getWorkbuddyEditionLabel = getWorkbuddyEditionLabel;
exports.resolveWorkbuddySourceView = resolveWorkbuddySourceView;
exports.renderWorkbuddySourceSwitch = renderWorkbuddySourceSwitch;
exports.renderWorkbuddyLoginModal = renderWorkbuddyLoginModal;
exports.renderDeepseekCard = renderDeepseekCard;
exports.renderCapabilityCard = renderCapabilityCard;
exports.renderProviderList = renderProviderList;
exports.renderHubPanel = renderHubPanel;
const types_1 = require("./types");
const sourceDock_1 = require("./sourceDock");
const overviewPanel_1 = require("./overviewPanel");
const taskDrawer_1 = require("./taskDrawer");
var overviewPanel_2 = require("./overviewPanel");
Object.defineProperty(exports, "renderOverviewPanel", { enumerable: true, get: function () { return overviewPanel_2.renderOverviewPanel; } });
Object.defineProperty(exports, "renderOverviewHeader", { enumerable: true, get: function () { return overviewPanel_2.renderOverviewHeader; } });
Object.defineProperty(exports, "renderRoutingStrip", { enumerable: true, get: function () { return overviewPanel_2.renderRoutingStrip; } });
var sourceDock_2 = require("./sourceDock");
Object.defineProperty(exports, "renderSourceDock", { enumerable: true, get: function () { return sourceDock_2.renderSourceDock; } });
function dockStatusFor(provider, snapshot) {
    if (!provider.configured)
        return undefined;
    const activities = snapshot?.activeSubagents || [];
    if (activities.some((a) => (0, types_1.hudProviderIdsMatch)(a.providerId, provider.id) &&
        (a.status === 'running' || a.status === 'waiting'))) {
        return 'running';
    }
    const quota = (0, types_1.hudLookupProviderEntry)(snapshot?.state?.quotas, provider.id);
    if (quota) {
        if (quota.status === 'cooldown')
            return 'cooldown';
        if (quota.status === 'warn')
            return 'warn';
    }
    return 'ok';
}
/** Left rail (dock) — adapts `ProviderCardDeps` to `SourceDockDeps`. */
function renderSourceRail(deps) {
    const providers = deps.snapshot?.providers ?? [];
    let iconUrls;
    if (deps.iconUrls instanceof Map) {
        iconUrls = deps.iconUrls;
    }
    else if (deps.iconUrls) {
        iconUrls = new Map(Object.entries(deps.iconUrls).filter((e) => typeof e[1] === 'string'));
    }
    const providerStatus = {};
    for (const provider of providers) {
        const status = dockStatusFor(provider, deps.snapshot);
        if (status)
            providerStatus[provider.id] = status;
    }
    const dockDeps = {
        providers,
        pinnedSlots: deps.snapshot?.state?.ui?.pinnedSlots,
        activeProviderId: deps.selectedProviderId,
        errorAgentCount: deps.snapshot?.errorAgentCount,
        iconUrls,
        providerStatus,
        disabledProviders: deps.snapshot?.state?.disabledProviders,
        activeWorkbuddySourceId: (0, types_1.resolveHudActiveWorkbuddySource)(deps.snapshot, deps.selectedProviderId, deps.activeWorkbuddySourceId),
        workbuddyAlertCount: deps.workbuddySnapshot?.quad?.actionAlerts?.length ?? 0,
        workbuddyAlertCounts: (() => {
            const counts = {};
            for (const sourceId of types_1.WORKBUDDY_SOURCE_IDS) {
                const v2 = deps.workbuddySnapshots?.[sourceId];
                const pub = deps.snapshot?.workbuddySources?.[sourceId];
                const pubQuad = pub?.quad && typeof pub.quad === 'object'
                    ? pub.quad
                    : undefined;
                const legacy = sourceId === types_1.WORKBUDDY_SOURCE_CN ? deps.workbuddySnapshot : undefined;
                const count = Array.isArray(v2?.quad?.actionAlerts)
                    ? v2.quad.actionAlerts.length
                    : Array.isArray(pubQuad?.actionAlerts)
                        ? pubQuad.actionAlerts.length
                        : Array.isArray(legacy?.quad?.actionAlerts)
                            ? legacy.quad.actionAlerts.length
                            : 0;
                counts[sourceId] = count;
            }
            return counts;
        })(),
        now: deps.now,
        visualState: deps.visualState,
    };
    return (0, sourceDock_1.renderSourceDock)(dockDeps);
}
/** Compact routing strip — delegates to `renderRoutingStrip`. */
function renderRouting(snapshot) {
    return (0, overviewPanel_1.renderRoutingStrip)(snapshot);
}
const CATEGORY_LABELS = {
    official: 'Official API',
    cli: 'Agent CLI',
    relay: 'Relays',
    local: 'Local Models',
};
function categoryOf(provider) {
    if (provider.category)
        return provider.category;
    if (provider.driver === 'cli_subagent')
        return 'cli';
    if (provider.endpoint)
        return 'relay';
    return 'official';
}
function providerKind(provider) {
    const rawType = provider.type;
    if ((0, types_1.isWorkbuddyProviderId)(provider.id) ||
        categoryOf(provider) === 'cli' ||
        provider.driver === 'cli_subagent' ||
        rawType === 'cli') {
        return 'cli';
    }
    if (provider.id === 'ollama' ||
        categoryOf(provider) === 'local' ||
        provider.quota_driver === 'local_ledger' ||
        rawType === 'local') {
        return 'local';
    }
    return 'api';
}
function iconMap(deps) {
    if (!deps.iconUrls)
        return undefined;
    const map = new Map();
    for (const [k, v] of Object.entries(deps.iconUrls)) {
        if (typeof v === 'string' && v)
            map.set(k, v);
    }
    return map;
}
function findProvider(deps, id) {
    const providers = deps.snapshot?.providers || [];
    return providers.find((p) => p.id === id) || providers.find((p) => (0, types_1.hudProviderIdsMatch)(p.id, id)) || null;
}
function statusDotClass(provider, snapshot) {
    if (!provider.configured)
        return 'agy-hub-dot--idle';
    const quota = (0, types_1.hudLookupProviderEntry)(snapshot?.state?.quotas, provider.id);
    if (quota && quota.status === 'cooldown')
        return 'agy-hub-dot--cooldown';
    if (quota && quota.status === 'warn')
        return 'agy-hub-dot--warn';
    return 'agy-hub-dot--ok';
}
function isActiveSubagent(deps, providerId) {
    const activities = deps.snapshot?.activeSubagents || [];
    return activities.some((a) => (0, types_1.hudProviderIdsMatch)(a.providerId, providerId) && (a.status === 'running' || a.status === 'waiting'));
}
function isProviderDisabled(deps, providerId) {
    const disabled = deps.snapshot?.state?.disabledProviders || [];
    return disabled.includes(providerId) || disabled.some((id) => (0, types_1.hudProviderIdsMatch)(id, providerId));
}
/** Contract UI v3.10 §1 & §3 — All 5 real CodeBuddy CLI login options. */
exports.WORKBUDDY_LOGIN_OPTIONS = [
    { edition: 'cn', title: '中国版 (CN)', subtitle: 'copilot.tencent.com · 国内区' },
    { edition: 'intl', title: '国际版 (International)', subtitle: 'codebuddy.ai · 国际区' },
    { edition: 'cloudhosted', title: '企业云托管 (Cloud-Hosted)', subtitle: '腾讯云企业托管版' },
    { edition: 'selfhosted', title: '企业私有化 (Self-Hosted)', subtitle: '企业私有部署版' },
    { edition: 'iOA', title: '腾讯 iOA (iOA)', subtitle: '内部办公网登录' },
];
function getWorkbuddyEditionLabel(edition) {
    return exports.WORKBUDDY_LOGIN_OPTIONS.find((opt) => opt.edition === edition)?.title ?? '中国版 (CN)';
}
function resolveWorkbuddyEdition(deps) {
    return (0, types_1.normalizeWorkbuddyEdition)(deps.snapshot?.state?.workbuddy?.edition);
}
function computeWorkbuddyCliMissing(deps, health, quotaStatus, v2CliReady) {
    if (health?.cliInstalled === false)
        return true;
    if (health?.status === 'cli_missing')
        return true;
    if (quotaStatus === 'cli_missing')
        return true;
    if (v2CliReady === false && health?.cliInstalled !== true)
        return true;
    if (deps.snapshot?.cliReady === false && health?.cliInstalled !== true)
        return true;
    return false;
}
function isWorkbuddyCliMissing(deps) {
    return resolveWorkbuddySourceView(deps).cliMissing;
}
function asRecord(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : null;
}
function asQuadState(value) {
    const obj = asRecord(value);
    if (!obj)
        return null;
    if (obj.version === 2 ||
        typeof obj.totalRemaining === 'number' ||
        // Contract P0 v1 §R5.1 — an explicit null (uncalibrated) is still a quad;
        // never treat it as absent and fall back to a coerced 0 elsewhere.
        obj.totalRemaining === null ||
        typeof obj.billableTokens === 'number' ||
        obj.todayUsage ||
        obj.checkin ||
        obj.credentialHealth ||
        obj.actionAlerts) {
        return value;
    }
    return null;
}
function asModelsSnapshot(value, selectedModel) {
    if (Array.isArray(value)) {
        return {
            selectedModelId: selectedModel || '',
            syncSource: 'preset',
            models: value,
        };
    }
    const obj = asRecord(value);
    if (!obj || !Array.isArray(obj.models))
        return null;
    return value;
}
/** Contract P0 v1 §R5.2 — exact five-state auth labels. */
const WORKBUDDY_AUTH_LABELS = {
    connected_verified: '已验证',
    unverified_local: '本地未验证',
    auth_expired: '已失效',
    account_restricted: '账号受限',
    disconnected: '未登录',
};
function isWorkbuddyAuthState(value) {
    return (value === 'connected_verified' ||
        value === 'unverified_local' ||
        value === 'auth_expired' ||
        value === 'account_restricted' ||
        value === 'disconnected');
}
/**
 * Contract P0 v1 §R5.2 — resolve the display auth state. A missing/invalid
 * `auth` falls back to the legacy boolean: `loggedIn === true` maps to
 * `unverified_local`, never to a verified/green state.
 */
function resolveWorkbuddyAuthState(auth, loggedIn) {
    if (auth && isWorkbuddyAuthState(auth.state))
        return auth.state;
    return loggedIn ? 'unverified_local' : 'disconnected';
}
function workbuddyAuthLabel(state) {
    return WORKBUDDY_AUTH_LABELS[state] ?? WORKBUDDY_AUTH_LABELS.disconnected;
}
function resolveWorkbuddySourceView(deps, providerIdOverride) {
    const rawId = providerIdOverride || deps.selectedProviderId || 'workbuddy';
    const snapshot = deps.snapshot;
    const state = snapshot?.state;
    const isCanonicalProvider = rawId === types_1.WORKBUDDY_SOURCE_CN || rawId === types_1.WORKBUDDY_SOURCE_INTL;
    const isLegacyRaw = !isCanonicalProvider && (0, types_1.isWorkbuddyProviderId)(rawId);
    const activeLegacySource = isLegacyRaw
        ? (deps.activeWorkbuddySourceId ??
            (0, types_1.normalizeHudWorkbuddySourceId)(snapshot?.workbuddyActiveSource ?? state?.workbuddyActiveSource))
        : null;
    const sourceId = activeLegacySource ?? (0, types_1.sourceIdForHudWorkbuddy)(rawId);
    const provider = findProvider(deps, rawId) ??
        (snapshot?.providers || []).find((p) => (0, types_1.hudProviderIdsMatch)(p.id, rawId)) ??
        null;
    const hasStateSources = Boolean(state?.workbuddySources &&
        (state.workbuddySources[types_1.WORKBUDDY_SOURCE_CN] || state.workbuddySources[types_1.WORKBUDDY_SOURCE_INTL]));
    const hasPublicSources = Boolean(snapshot?.workbuddySources &&
        (snapshot.workbuddySources[types_1.WORKBUDDY_SOURCE_CN] ||
            snapshot.workbuddySources[types_1.WORKBUDDY_SOURCE_INTL]));
    const hasPerSourceData = hasStateSources || hasPublicSources;
    const includeSourceInPayload = isCanonicalProvider ||
        hasPerSourceData ||
        (isLegacyRaw && sourceId === types_1.WORKBUDDY_SOURCE_INTL);
    const sourcePublic = snapshot?.workbuddySources?.[sourceId] ?? null;
    const sourceStateRaw = state?.workbuddySources?.[sourceId];
    const legacySourceState = sourceId === types_1.WORKBUDDY_SOURCE_CN ? state?.workbuddy : undefined;
    const sourceStateBase = sourceStateRaw ?? legacySourceState;
    let v2 = deps.workbuddySnapshots?.[sourceId] ?? null;
    if (!v2 && deps.workbuddySnapshot && sourceId === types_1.WORKBUDDY_SOURCE_CN) {
        // Legacy single-source snapshot always belongs to CN/legacy.
        v2 = deps.workbuddySnapshot;
    }
    const publicQuad = asQuadState(sourcePublic?.quad);
    const v2Quad = asQuadState(v2?.quad);
    const legacyPublicQuad = sourceId === types_1.WORKBUDDY_SOURCE_CN ? asQuadState(snapshot?.workbuddyQuad) : null;
    const quad = publicQuad ?? v2Quad ?? legacyPublicQuad;
    const publicModels = asModelsSnapshot(sourcePublic?.models, sourcePublic?.selectedModel);
    const v2Models = v2?.models && Array.isArray(v2.models.models) ? v2.models : null;
    const legacyPublicModels = sourceId === types_1.WORKBUDDY_SOURCE_CN
        ? asModelsSnapshot(snapshot?.workbuddyModels, sourceStateBase?.selectedModel)
        : null;
    const modelsSnap = publicModels ?? v2Models ?? legacyPublicModels;
    const quota = (0, types_1.hudLookupProviderEntry)(snapshot?.state?.quotas, isCanonicalProvider || hasPerSourceData ? sourceId : rawId);
    const freeQuota = sourcePublic?.freeQuota ??
        sourceStateRaw?.freeQuota ??
        v2?.freeQuota ??
        v2?.quad?.freeQuota ??
        v2?.models?.freeQuota ??
        quota?.freeQuota ??
        (sourceId === types_1.WORKBUDDY_SOURCE_CN ? legacySourceState?.freeQuota : undefined);
    const sourceStateCredential = sourceStateRaw?.credentialHealth ??
        (sourceId === types_1.WORKBUDDY_SOURCE_CN ? legacySourceState?.credentialHealth : undefined);
    const credentialHealth = (sourcePublic?.credentialHealth && typeof sourcePublic.credentialHealth === 'object'
        ? sourcePublic.credentialHealth
        : undefined) ??
        sourceStateCredential ??
        quad?.credentialHealth;
    const rawLoggedIn = Boolean(sourcePublic ? sourcePublic.loggedIn : sourceStateBase?.loggedIn);
    // Contract P0 v1 §R5.2 — expose auth from the public snapshot or the source
    // state; legacy snapshots omit it and fall back to the legacy boolean
    // (`loggedIn === true` -> `unverified_local`, never a verified/green state).
    const rawAuth = sourcePublic?.auth ?? sourceStateBase?.auth ?? undefined;
    const resolvedAuthState = resolveWorkbuddyAuthState(rawAuth, rawLoggedIn);
    const auth = rawAuth && isWorkbuddyAuthState(rawAuth.state)
        ? rawAuth
        : { state: resolvedAuthState, verifiedAt: rawAuth?.verifiedAt ?? null };
    // Compatibility invariant (§R3.2): only connected_verified / unverified_local
    // count as signed in.
    const loggedIn = resolvedAuthState === 'connected_verified' || resolvedAuthState === 'unverified_local';
    const providerResetTimezone = typeof provider?.resetTimezone === 'string' ? provider.resetTimezone : undefined;
    const explicitTimezone = sourcePublic?.resetTimezone ?? sourceStateBase?.resetTimezone ?? providerResetTimezone;
    const defaultTimezone = (0, types_1.editionForHudWorkbuddySource)(sourceId) === 'intl' &&
        (isCanonicalProvider || hasPerSourceData || sourceId === types_1.WORKBUDDY_SOURCE_INTL)
        ? 'UTC'
        : 'Asia/Shanghai';
    const resetTimezone = (0, types_1.normalizeHudResetTimezone)(explicitTimezone, defaultTimezone);
    let edition;
    if (sourcePublic?.edition === 'cn' || sourcePublic?.edition === 'intl') {
        edition = sourcePublic.edition;
    }
    else if (isCanonicalProvider || hasPerSourceData) {
        edition = (0, types_1.editionForHudWorkbuddySource)(sourceId);
    }
    else {
        edition =
            (0, types_1.normalizeWorkbuddyEdition)(sourceStateBase?.edition ?? provider?.workbuddySource) === 'intl'
                ? 'intl'
                : 'cn';
    }
    const providerSettings = (0, types_1.hudLookupProviderEntry)(state?.providerSettings, rawId);
    const selectedModel = sourcePublic?.selectedModel ||
        sourceStateBase?.selectedModel ||
        modelsSnap?.selectedModelId ||
        providerSettings?.selectedModel ||
        '';
    const quotaSource = quota?.source || sourceStateBase?.quotaSource || 'unconfigured';
    const cliMissing = computeWorkbuddyCliMissing(deps, credentialHealth, quota?.status, v2?.cliReady);
    const sourceState = sourceStateBase
        ? { ...sourceStateBase, loggedIn, auth }
        : {
            enabled: loggedIn,
            edition,
            loggedIn,
            auth,
            selectedModel: selectedModel || 'workbuddy-default',
            allowAutoModelSwitch: false,
            autoSwitchScope: 'per_task',
            allowedAutoModels: [],
            maxTurns: 15,
            creditFuseLimit: 0,
            officialCredits: null,
            activeTaskSpentCredits: 0,
            expiringSoon: [],
            quotaSource: quota && quota.status !== 'unconfigured' ? 'oauth' : 'unconfigured',
            lastSyncAt: null,
            ...(freeQuota ? { freeQuota } : {}),
            ...(credentialHealth ? { credentialHealth } : {}),
            resetTimezone,
        };
    const label = sourcePublic?.label ||
        (provider && provider.id === rawId ? provider.label : undefined) ||
        (rawId === 'workbuddy' && !hasPerSourceData ? 'WorkBuddy' : (0, types_1.labelForHudWorkbuddySource)(sourceId));
    return {
        providerId: rawId,
        sourceId,
        edition,
        label,
        sourcePublic,
        sourceState,
        v2,
        quad,
        modelsSnap,
        quota,
        freeQuota,
        credentialHealth,
        loggedIn,
        auth,
        resetTimezone,
        selectedModel,
        isCanonicalProvider,
        hasPerSourceData,
        includeSourceInPayload,
        cliMissing,
        cliReady: !cliMissing,
        quotaSource,
    };
}
/** Contract v1 §F — top-level CN/INTL switch rendered above WorkBuddy panel header. */
function renderWorkbuddySourceSwitch(activeSourceId) {
    const activeEdition = activeSourceId === types_1.WORKBUDDY_SOURCE_INTL ? 'intl' : 'cn';
    const options = [
        {
            edition: 'cn',
            sourceId: types_1.WORKBUDDY_SOURCE_CN,
            label: '国内版',
            title: 'WorkBuddy CN (国内版)',
        },
        {
            edition: 'intl',
            sourceId: types_1.WORKBUDDY_SOURCE_INTL,
            label: '国际版',
            title: 'WorkBuddy INTL (国际版)',
        },
    ];
    const buttons = options
        .map((opt) => {
        const isActive = opt.edition === activeEdition;
        return (`<button type="button" class="agy-hub-wb-switch-btn${isActive ? ' agy-hub-active' : ''}" ` +
            `data-agy-hub-control="wb-source-switch" data-agy-hub-value="${opt.edition}" ` +
            `data-agy-hub-wb-switch="${opt.edition}" data-agy-hub-source-id="${opt.sourceId}" ` +
            `data-agy-hub-provider-id="${opt.sourceId}" data-agy-hub-edition="${opt.edition}" ` +
            `aria-pressed="${isActive ? 'true' : 'false'}" title="${(0, types_1.esc)(opt.title)}">${opt.label}</button>`);
    })
        .join('');
    return (`<div class="agy-hub-wb-switch" role="group" aria-label="WorkBuddy Version" ` +
        `data-agy-hub-wb-switch-active="${activeEdition}" data-agy-hub-source-id="${activeSourceId}">` +
        `<span class="agy-hub-wb-switch-thumb" aria-hidden="true"></span>` +
        buttons +
        `</div>`);
}
/** Contract UI v3.10 §3 — In-HUD 5-Option WorkBuddy CLI Login Modal (isolated source modal for dual sources). */
function renderWorkbuddyLoginModal(deps, view) {
    if (!deps.wbLoginModalOpen)
        return '';
    const wbView = view ?? resolveWorkbuddySourceView(deps);
    const isIsolatedSourceModal = wbView.isCanonicalProvider || wbView.hasPerSourceData;
    const currentEdition = isIsolatedSourceModal ? wbView.edition : resolveWorkbuddyEdition(deps);
    const optionsHtml = isIsolatedSourceModal
        ? `<button type="button" class="agy-hub-wb-region-btn agy-hub-active" data-agy-hub-control="wb-login-region" ` +
            `data-agy-hub-value="${wbView.sourceId}" data-agy-hub-source-id="${wbView.sourceId}" ` +
            `data-agy-hub-edition="${wbView.edition}" data-agy-hub-provider-id="${wbView.providerId}">` +
            `<span class="agy-hub-wb-region-title">${(0, types_1.esc)(`WorkBuddy ${wbView.edition === 'intl' ? 'INTL (国际版)' : 'CN (国内版)'}`)}</span>` +
            `<span class="agy-hub-wb-region-sub">${(0, types_1.esc)(wbView.edition === 'intl' ? 'codebuddy.ai · 国际区' : 'copilot.tencent.com · 国内区')}</span>` +
            `</button>`
        : exports.WORKBUDDY_LOGIN_OPTIONS.map((opt) => `<button type="button" class="agy-hub-wb-region-btn${currentEdition === opt.edition ? ' agy-hub-active' : ''}" data-agy-hub-control="wb-login-region" data-agy-hub-value="${opt.edition}">` +
            `<span class="agy-hub-wb-region-title">${(0, types_1.esc)(opt.title)}</span>` +
            `<span class="agy-hub-wb-region-sub">${(0, types_1.esc)(opt.subtitle)}</span>` +
            `</button>`).join('');
    return (`<div class="agy-hub-wb-modal-backdrop" data-agy-hub-control="wb-login-cancel" data-agy-wb-login-modal="open">` +
        `<div class="agy-hub-wb-modal" role="dialog" aria-modal="true" aria-label="选择 WorkBuddy 登录方式">` +
        `<div class="agy-hub-wb-modal-head">` +
        `<div class="agy-hub-wb-modal-title">选择 WorkBuddy 登录方式</div>` +
        `<button type="button" class="agy-hub-icon-btn agy-hub-wb-modal-close" data-agy-hub-control="wb-login-cancel" title="取消" aria-label="取消">\u00d7</button>` +
        `</div>` +
        `<div class="agy-hub-wb-modal-options">` +
        optionsHtml +
        `</div>` +
        `<div class="agy-hub-wb-modal-foot">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="wb-login-cancel">取消</button>` +
        `</div>` +
        `</div>` +
        `</div>`);
}
function renderDisabledBanner(deps, providerId) {
    if (!isProviderDisabled(deps, providerId))
        return '';
    return (`<div class="agy-hub-disabled-banner">` +
        `<span class="agy-hub-pill agy-hub-pill--err">Disabled \u2014 Agent auto-routing blocked</span>` +
        `</div>`);
}
/** Fixed single-provider panel header. */
function renderProviderHeader(deps, provider) {
    const icons = iconMap(deps);
    const cat = categoryOf(provider);
    const kind = providerKind(provider);
    const isWorkbuddy = (0, types_1.isWorkbuddyProviderId)(provider.id);
    const pinned = new Set(deps.snapshot?.state?.ui?.pinnedSlots || []);
    const isPinned = isWorkbuddy
        ? Array.from(pinned).some((id) => (0, types_1.isHudWorkbuddyAlias)(id))
        : pinned.has(provider.id) ||
            Array.from(pinned).some((id) => (0, types_1.hudProviderIdsMatch)(id, provider.id));
    const active = isActiveSubagent(deps, provider.id);
    const disabled = isProviderDisabled(deps, provider.id);
    const showBack = !(0, types_1.isPresetDockProvider)(provider.id);
    const title = isWorkbuddy ? 'WorkBuddy' : provider.label || provider.id;
    const rate = (0, overviewPanel_1.formatTokenSpeed)(providerMetrics(deps, provider).tokensPerSec);
    const back = showBack
        ? `<button type="button" class="agy-hub-icon-btn agy-hub-back-btn" ` +
            `data-agy-hub-control="select-provider" data-agy-hub-value="overview" ` +
            `title="Back to Overview" aria-label="Back to Overview">\u2190</button>`
        : '';
    // Contract UI v3.3 §3.3 — Login ↗ is shown ONLY for Agent CLI providers.
    let loginEditionAttr = '';
    let wbLoggedIn = false;
    if ((0, types_1.isWorkbuddyProviderId)(provider.id)) {
        const wbView = resolveWorkbuddySourceView(deps, provider.id);
        wbLoggedIn = wbView.loggedIn;
        loginEditionAttr =
            ` data-agy-hub-edition="${wbView.edition}"` +
                ` data-agy-hub-source-id="${wbView.sourceId}"` +
                ` data-agy-hub-provider-id="${provider.id}"`;
    }
    const loginLabel = isWorkbuddy && wbLoggedIn ? 'Switch Account \u2197' : 'Login \u2197';
    const loginBtn = kind === 'cli'
        ? `<button type="button" class="agy-hub-btn agy-hub-btn--sm" ` +
            `data-agy-hub-control="open-login" data-agy-hub-value="${(0, types_1.esc)(provider.id)}"${loginEditionAttr} ` +
            `title="Open official login page" aria-label="Login">${loginLabel}</button>`
        : '';
    const disableBtn = `<button type="button" class="agy-hub-btn agy-hub-btn--sm${disabled ? ' agy-hub-btn--danger' : ''}" ` +
        `data-agy-hub-control="toggle-provider-disabled" data-agy-hub-value="${(0, types_1.esc)(provider.id)}" ` +
        `title="${disabled ? 'Enable provider' : 'Disable provider'}" ` +
        `aria-label="${disabled ? 'Enable provider' : 'Disable provider'}">${disabled ? 'Disabled' : 'Disable'}</button>`;
    const activeBtn = `<button type="button" class="agy-hub-btn agy-hub-btn--sm${active ? ' agy-hub-active' : ''}" ` +
        `data-agy-hub-control="set-active-subagent" data-agy-hub-value="${(0, types_1.esc)(provider.id)}" ` +
        `title="Set Active" aria-label="Set Active">Set Active</button>`;
    const pinBtn = `<button type="button" class="agy-hub-pin-btn${isPinned ? ' agy-hub-active' : ''}" ` +
        `data-agy-hub-control="pin" data-agy-hub-value="${(0, types_1.esc)(provider.id)}" ` +
        `title="${isPinned ? 'Unpin' : 'Pin'}" aria-label="${isPinned ? 'Unpin' : 'Pin'}">\u2605</button>`;
    // Contract UI v3.6 §2 — sticky header: provider name immediately right of icon
    // inside the top row; type/subtitle row and actions follow below, with the
    // live tok/s rate pinned top-right.
    return (`<header class="agy-hub-panel-head agy-hub-provider-head">` +
        `<div class="agy-hub-provider-head-row">` +
        back +
        (0, sourceDock_1.renderIconSlot)(provider.id, title, icons, provider.endpoint, 'agy-hub-icon-slot--sm') +
        `<div class="agy-hub-panel-title agy-hub-provider-name">${(0, types_1.esc)(title)}</div>` +
        `<span class="agy-hub-head-spacer"></span>` +
        `<span class="agy-hub-head-rate agy-hub-tabular" title="Live tok/s rate" aria-label="Token rate" data-agy-head-rate="${(0, types_1.esc)(provider.id)}">${(0, types_1.esc)(rate)}</span>` +
        `</div>` +
        `<div class="agy-hub-provider-type-row">` +
        `<span class="agy-hub-cat-pill">${(0, types_1.esc)(CATEGORY_LABELS[cat] || cat)}</span>` +
        `<span class="agy-hub-dot ${statusDotClass(provider, deps.snapshot)}" aria-hidden="true"></span>` +
        `<span class="agy-hub-head-spacer"></span>` +
        pinBtn +
        `</div>` +
        `<div class="agy-hub-provider-head-actions">` +
        loginBtn +
        disableBtn +
        activeBtn +
        `</div>` +
        `</header>`);
}
function renderModelSelect(provider, selectedModel, control) {
    const models = provider.models || [];
    const opts = models
        .map((m) => {
        const sel = m.id === selectedModel ? ' selected' : '';
        const free = m.is_free ? ' (free)' : '';
        return `<option value="${(0, types_1.esc)(m.id)}"${sel}>${(0, types_1.esc)(m.id)}${(0, types_1.esc)(free)}</option>`;
    })
        .join('');
    return (`<select class="agy-hub-select" data-agy-hub-control="${(0, types_1.esc)(control)}" ` +
        `data-agy-hub-value="${(0, types_1.esc)(provider.id)}">${opts}</select>`);
}
function renderThinkingSelect(provider, selected, control) {
    if (provider.thinkingKinds === 'none') {
        return `<span class="agy-hub-muted">Not supported</span>`;
    }
    const levels = ['off', 'low', 'medium', 'high'];
    const opts = levels
        .map((l) => `<option value="${(0, types_1.esc)(l)}"${l === selected ? ' selected' : ''}>${(0, types_1.esc)(l)}</option>`)
        .join('');
    return (`<select class="agy-hub-select" data-agy-hub-control="${(0, types_1.esc)(control)}" ` +
        `data-agy-hub-value="${(0, types_1.esc)(provider.id)}">${opts}</select>`);
}
function renderControlCard(deps, provider) {
    const settings = deps.snapshot?.state?.providerSettings?.[provider.id] || {};
    const selectedModel = settings.selectedModel || provider.models?.[0]?.id || '';
    const thinking = settings.thinkingLevel || 'off';
    return (`<div class="agy-hub-card agy-hub-ctrl-card">` +
        `<div class="agy-hub-card-title">Model &amp; Thinking</div>` +
        `<div class="agy-hub-ctrl-grid">` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Model</span>` +
        renderModelSelect(provider, selectedModel, 'provider-model') +
        `</label>` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Thinking</span>` +
        renderThinkingSelect(provider, thinking, 'provider-thinking') +
        `</label>` +
        `</div>` +
        `</div>`);
}
function renderBalanceHero(deps, provider) {
    const quota = deps.snapshot?.state?.quotas?.[provider.id];
    let hero = '--';
    let heroLabel = 'Balance';
    const pills = [];
    const dsBalance = deps.stats?.balance;
    const dsBalanceAvailable = provider.id === 'deepseek' &&
        dsBalance?.isAvailable === true &&
        dsBalance.totalBalance !== null &&
        dsBalance.totalBalance !== undefined;
    if (dsBalanceAvailable && dsBalance) {
        hero = `${(0, types_1.currencySymbol)(dsBalance.currency)}${dsBalance.totalBalance}`;
        heroLabel = 'Balance';
        if (dsBalance.toppedUpBalance)
            pills.push(`Topped Up ${(0, types_1.currencySymbol)(dsBalance.currency)}${dsBalance.toppedUpBalance}`);
        if (dsBalance.grantedBalance)
            pills.push(`Granted ${(0, types_1.currencySymbol)(dsBalance.currency)}${dsBalance.grantedBalance}`);
        const mainModel = deps.stats?.orchestrator?.model;
        if (mainModel)
            pills.push(`Main Agent ${mainModel}`);
    }
    else if (quota) {
        if (typeof quota.balance === 'number') {
            hero =
                quota.currency === 'credits'
                    ? `${quota.balance} ${quota.balance === 1 ? 'credit' : 'credits'}`
                    : `${quota.currency || ''}${quota.balance}`;
            heroLabel = 'Balance';
        }
        else if (typeof quota.remainingToday === 'number') {
            hero = String(quota.remainingToday);
            heroLabel = 'Remaining Today';
        }
        if (typeof quota.spentTodayUsd === 'number')
            pills.push(`$${quota.spentTodayUsd.toFixed(2)} today`);
        if (typeof quota.spentMonthUsd === 'number')
            pills.push(`$${quota.spentMonthUsd.toFixed(2)} month`);
        if (typeof quota.dailyLimit === 'number')
            pills.push(`limit ${quota.dailyLimit}`);
        if (quota.cooldownUntil)
            pills.push('cooldown');
    }
    else if (provider.id === 'deepseek') {
        const b = deps.stats?.balance;
        if (b && b.isAvailable && b.totalBalance !== null && b.totalBalance !== undefined) {
            hero = `${(0, types_1.currencySymbol)(b.currency)}${b.totalBalance}`;
            heroLabel = 'Balance';
            if (b.toppedUpBalance)
                pills.push(`Topped Up ${(0, types_1.currencySymbol)(b.currency)}${b.toppedUpBalance}`);
            if (b.grantedBalance)
                pills.push(`Granted ${(0, types_1.currencySymbol)(b.currency)}${b.grantedBalance}`);
            const mainModel = deps.stats?.orchestrator?.model;
            if (mainModel)
                pills.push(`Main Agent ${(0, types_1.esc)(mainModel)}`);
        }
        else {
            const bal = deps.snapshot?.state?.deepseek?.balanceCny;
            if (typeof bal === 'number') {
                hero = `\u00a5${bal}`;
                heroLabel = 'Balance';
            }
        }
    }
    if (provider.id === 'deepseek') {
        const mainModel = deps.stats?.orchestrator?.model;
        if (mainModel && !pills.some((p) => p.startsWith('Main Agent '))) {
            pills.push(`Main Agent ${mainModel}`);
        }
    }
    const pillHtml = pills.length
        ? `<div class="agy-hub-hero-pills">${pills
            .map((p) => `<span class="agy-hub-pill agy-hub-pill--sub">${(0, types_1.esc)(p)}</span>`)
            .join('')}</div>`
        : '';
    return (`<div class="agy-hub-card agy-hub-hero-card">` +
        `<div class="agy-hub-card-title">Balance &amp; Usage</div>` +
        `<div class="agy-hub-hero">` +
        `<span class="agy-hub-hero-label">${(0, types_1.esc)(heroLabel)}</span>` +
        `<span class="agy-hub-hero-value agy-hub-tabular">${(0, types_1.esc)(hero)}</span>` +
        `</div>` +
        pillHtml +
        `</div>`);
}
function toNonNegative(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
function providerMetrics(deps, provider) {
    const ps = (0, types_1.hudLookupProviderEntry)(deps.snapshot?.providerStats, provider.id);
    if (ps) {
        const hasRate = typeof ps.cacheHitRate === 'number' && Number.isFinite(ps.cacheHitRate);
        return {
            runTokens: toNonNegative(ps.runTokens),
            todayTokens: toNonNegative(ps.todayTokens),
            tokensPerSec: toNonNegative(ps.tokensPerSec),
            cacheText: hasRate
                ? `${Math.round(Math.min(1, Math.max(0, ps.cacheHitRate)) * 100)}%`
                : '\u2014',
        };
    }
    // Contract UI v3.3 §3.3 — legacy DeepSeek stats fallback applies ONLY to deepseek.
    if (provider.id === 'deepseek') {
        const stats = deps.stats;
        let tokensPerSec = toNonNegative(stats?.tokensPerSec);
        if (tokensPerSec <= 0 && deps.snapshot) {
            let live = 0;
            for (const a of deps.snapshot.activeSubagents || []) {
                if (a.providerId !== 'deepseek')
                    continue;
                if (a.status !== 'running' && a.status !== 'waiting')
                    continue;
                if (typeof a.tokensPerSec === 'number' && Number.isFinite(a.tokensPerSec) && a.tokensPerSec > 0) {
                    live += a.tokensPerSec;
                }
            }
            tokensPerSec = live > 0 ? live : toNonNegative(deps.snapshot.tokensPerSec);
        }
        return {
            runTokens: toNonNegative(stats?.session?.totalTokens),
            todayTokens: toNonNegative(stats?.today?.totalTokens),
            tokensPerSec,
            cacheText: stats
                ? (0, types_1.cacheRate)(stats.session?.cacheHitTokens ?? 0, stats.session?.cacheMissTokens ?? 0)
                : '\u2014',
        };
    }
    return { runTokens: 0, todayTokens: 0, tokensPerSec: 0, cacheText: '\u2014' };
}
function renderConnectionCard(deps, provider) {
    const kind = providerKind(provider);
    const id = (0, types_1.esc)(provider.id);
    if (kind === 'cli') {
        const isWorkbuddyCli = (0, types_1.isWorkbuddyProviderId)(provider.id);
        const wbView = isWorkbuddyCli
            ? resolveWorkbuddySourceView(deps, provider.id)
            : null;
        const cliQuota = wbView
            ? wbView.quota
            : deps.snapshot?.state?.quotas?.[provider.id];
        const cliState = wbView ? wbView.sourceState : deps.snapshot?.state?.workbuddy;
        const cliMissing = wbView
            ? wbView.cliMissing
            : deps.snapshot?.cliReady !== true;
        const cliReady = !cliMissing;
        const source = cliQuota?.source || (wbView ? wbView.quotaSource : cliState?.quotaSource) || 'unconfigured';
        const edition = wbView ? wbView.edition : resolveWorkbuddyEdition(deps);
        const loggedIn = wbView ? wbView.loggedIn : Boolean(cliState?.loggedIn);
        const sourceAttrs = wbView
            ? ` data-agy-hub-source-id="${wbView.sourceId}" data-agy-hub-provider-id="${provider.id}"`
            : '';
        const installBtn = isWorkbuddyCli && cliMissing
            ? `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-btn--primary" data-agy-hub-control="wb-install-cli"${sourceAttrs} title="Install @tencent-ai/codebuddy-code" aria-label="Install CLI">Install CLI</button>`
            : '';
        const authState = resolveWorkbuddyAuthState(wbView ? wbView.auth : cliState?.auth, loggedIn);
        const authLabel = workbuddyAuthLabel(authState);
        const authVerified = authState === 'connected_verified';
        const accountVal = `<span class="agy-hub-connection-val${authVerified ? ' agy-hub-conn-logged-in' : ''}" data-agy-wb-auth-state="${authState}" data-agy-wb-logged-in="${loggedIn ? 'true' : 'false'}">` +
            `${authVerified ? '\u2713 ' : ''}${(0, types_1.esc)(authLabel)}</span>`;
        const loginLabel = loggedIn ? 'Switch Account \u2197' : 'Login \u2197';
        return (`<div class="agy-hub-card agy-hub-connection-card" data-agy-provider-kind="cli"${sourceAttrs}>` +
            `<div class="agy-hub-card-title">Connection</div>` +
            `<div class="agy-hub-ctrl-grid">` +
            `<div class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">CLI</span>` +
            `<span class="agy-hub-connection-val">${cliReady ? 'CLI Ready' : 'CLI Missing'}</span></div>` +
            `<div class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Account</span>` +
            `${accountVal}</div>` +
            `<div class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Quota Source</span>` +
            `<span class="agy-hub-connection-val">${(0, types_1.esc)(source)}</span></div>` +
            `</div>` +
            `<div class="agy-hub-conn-actions">` +
            installBtn +
            `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="open-login" data-agy-hub-value="${id}" data-agy-hub-edition="${edition}"${sourceAttrs} title="Open official login page" aria-label="Login">${loginLabel}</button>` +
            `</div>` +
            `</div>`);
    }
    const baseUrlVal = provider.baseUrl || provider.endpoint || '';
    const saveBtn = `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-btn--primary" ` +
        `data-agy-hub-control="save-provider-config" data-agy-hub-value="${id}">Save</button>`;
    if (kind === 'local') {
        return (`<div class="agy-hub-card agy-hub-connection-card" data-agy-provider-kind="local">` +
            `<div class="agy-hub-card-title">Connection</div>` +
            `<div class="agy-hub-ctrl-grid">` +
            `<label class="agy-hub-ctrl-field agy-hub-ctrl-field--full">` +
            `<span class="agy-hub-ctrl-label">Local Endpoint URL</span>` +
            `<input class="agy-hub-input" type="url" data-agy-hub-input="provider-base-url" data-agy-hub-provider="${id}" ` +
            `data-agy-original-base-url="${(0, types_1.esc)(baseUrlVal)}" placeholder="http://localhost:11434" value="${(0, types_1.esc)(baseUrlVal)}" /></label>` +
            `</div>` +
            `<div class="agy-hub-conn-actions">${saveBtn}</div>` +
            `</div>`);
    }
    const keyPlaceholder = provider.hasApiKey ? '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022 (saved)' : 'Enter API key';
    return (`<div class="agy-hub-card agy-hub-connection-card" data-agy-provider-kind="api" data-agy-has-api-key="${provider.hasApiKey ? 'true' : 'false'}">` +
        `<div class="agy-hub-card-title">Connection</div>` +
        `<div class="agy-hub-ctrl-grid">` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">API Key</span>` +
        `<input class="agy-hub-input" type="password" autocomplete="off" data-agy-hub-input="provider-api-key" ` +
        `data-agy-hub-provider="${id}" placeholder="${(0, types_1.esc)(keyPlaceholder)}" /></label>` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Base URL (optional)</span>` +
        `<input class="agy-hub-input" type="url" data-agy-hub-input="provider-base-url" data-agy-hub-provider="${id}" ` +
        `data-agy-original-base-url="${(0, types_1.esc)(baseUrlVal)}" placeholder="https://api.example.com" value="${(0, types_1.esc)(baseUrlVal)}" /></label>` +
        `</div>` +
        `<div class="agy-hub-conn-actions">${saveBtn}</div>` +
        `</div>`);
}
function renderProviderMetricsCard(deps, provider) {
    const metrics = providerMetrics(deps, provider);
    const range = (0, overviewPanel_1.normalizeMetricRange)(deps.metricRange);
    const summary = (0, types_1.hudLookupProviderEntry)(deps.snapshot?.windowStats?.byProvider, provider.id)?.[range];
    let tokens;
    if (summary && typeof summary.tokens === 'number' && Number.isFinite(summary.tokens)) {
        tokens = summary.tokens;
    }
    else if (range === 'today') {
        tokens = metrics.todayTokens;
    }
    const spendRaw = summary?.spendLabel;
    const spendLabel = typeof spendRaw === 'string' && spendRaw.trim() ? spendRaw.trim() : '\u2014';
    const cacheSub = metrics.cacheText && metrics.cacheText !== '\u2014'
        ? `${metrics.cacheText} cache`
        : undefined;
    return (0, overviewPanel_1.renderMetricsCard)({
        providerId: provider.id,
        scope: 'provider',
        activeRange: range,
        expanded: deps.statsExpanded === true,
        runTokens: metrics.runTokens,
        runSub: cacheSub,
        tokens: tokens ?? 0,
        spendLabel,
    });
}
/** DeepSeek single-provider card (legacy controls preserved). */
function renderDeepseekCard(deps) {
    const provider = findProvider(deps, 'deepseek') ||
        {
            id: 'deepseek',
            label: 'DeepSeek',
            category: 'official',
            configured: true,
            driver: 'api_agent',
            quota_driver: 'balance_api',
            thinkingKinds: 'field',
            models: [],
        };
    const config = deps.subagentConfig;
    const models = config?.models || [];
    const selected = deps.stats?.subagentModel ?? config?.selected ?? '';
    const modelOpts = `<option value="">None (native tiers)</option>` +
        models
            .map((m) => `<option value="${(0, types_1.esc)(m.name)}"${m.name === selected ? ' selected' : ''}>${(0, types_1.esc)(m.displayName || m.name)}</option>`)
            .join('') +
        (selected && !models.some((m) => m.name === selected)
            ? `<option value="${(0, types_1.esc)(selected)}" selected>${(0, types_1.esc)(selected)} (unavailable)</option>`
            : '');
    const efforts = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    const effortOpts = (current) => efforts
        .map((e) => `<option value="${(0, types_1.esc)(e)}"${e === (current || '') ? ' selected' : ''}>${(0, types_1.esc)(e || 'default')}</option>`)
        .join('');
    const showOrchestrator = deps.stats?.orchestrator?.isDeepseek === true;
    const drawer = deps.taskDrawerHtml !== undefined
        ? deps.taskDrawerHtml
        : deps.snapshot && (deps.snapshot.state?.tasks?.length ?? 0) > 0
            ? (0, taskDrawer_1.renderTaskDrawer)(deps.snapshot, deps.now, provider.id)
            : '';
    return (renderProviderHeader(deps, provider) +
        `<div class="agy-hub-panel-body">` +
        renderDisabledBanner(deps, provider.id) +
        `<div class="agy-hub-card agy-hub-ctrl-card">` +
        `<div class="agy-hub-card-title">Model &amp; Thinking</div>` +
        `<div class="agy-hub-ctrl-grid">` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Subagent Model</span>` +
        `<select class="agy-hub-select" data-agy-ds-control="subagent-model">${modelOpts}</select></label>` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Subagent Effort</span>` +
        `<select class="agy-hub-select" data-agy-ds-control="subagent-effort">${effortOpts(deps.stats?.subagentEffort)}</select></label>` +
        (showOrchestrator
            ? `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Orchestrator Effort</span>` +
                `<select class="agy-hub-select" data-agy-ds-control="orchestrator-effort">${effortOpts(deps.stats?.orchestratorEffort)}</select></label>`
            : '') +
        `</div>` +
        `</div>` +
        renderBalanceHero(deps, provider) +
        renderProviderMetricsCard(deps, provider) +
        drawer +
        renderConnectionCard(deps, provider) +
        `</div>`);
}
function renderWorkbuddyBadge(model) {
    const badges = [];
    if (model.driftDetected) {
        badges.push(`<span class="agy-hub-wb-badge agy-hub-wb-badge--drift" title="${(0, types_1.esc)(model.driftReason || 'Multiplier drift detected')}">Drifted</span>`);
    }
    if (model.badge === 'free_now') {
        const cls = model.staleFreeBadge ? 'agy-hub-wb-badge--stale' : 'agy-hub-wb-badge--free';
        badges.push(`<span class="agy-hub-wb-badge ${cls}">Free now</span>`);
    }
    else if (model.badge === 'pro_only') {
        badges.push(`<span class="agy-hub-wb-badge agy-hub-wb-badge--pro">Pro Only</span>`);
    }
    else if (model.badge === 'beta') {
        badges.push(`<span class="agy-hub-wb-badge agy-hub-wb-badge--stale">Beta</span>`);
    }
    else if (model.badge === 'new') {
        badges.push(`<span class="agy-hub-wb-badge agy-hub-wb-badge--pro">New</span>`);
    }
    return badges.join('');
}
function resolveWorkbuddyFreeQuota(deps) {
    return resolveWorkbuddySourceView(deps).freeQuota;
}
function formatFreeQuotaPercent(freeQuota) {
    const pct = freeQuota?.remainingPercent;
    if (typeof pct !== 'number' || !Number.isFinite(pct))
        return '\u2014';
    return `${Math.round(Math.min(100, Math.max(0, pct)))}%`;
}
function renderWorkbuddyQuadBar(view) {
    const quad = view.quad;
    const wbQuota = view.quota;
    const wb = view.sourceState;
    const freeQuota = view.freeQuota;
    const sourceAttrs = ` data-agy-hub-source-id="${view.sourceId}"` +
        ` data-agy-hub-edition="${view.edition}"` +
        ` data-agy-hub-provider-id="${view.providerId}"`;
    const quadExt = quad;
    const finiteP1 = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;
    const todayActualRaw = finiteP1(quadExt?.todayActualCredits) ??
        finiteP1(quad?.todayUsage?.estimatedCreditsSpent) ??
        0;
    const todayActualText = todayActualRaw.toFixed(2);
    const todayFreeSavedText = (finiteP1(quadExt?.todayFreeSavedCredits) ?? 0).toFixed(2);
    let calibratedLabel = null;
    const reconciledRaw = quadExt?.reconciledAt;
    if (typeof reconciledRaw === 'string' && reconciledRaw.trim()) {
        const trimmedReconciled = reconciledRaw.trim();
        const parsedReconciledMs = Date.parse(trimmedReconciled);
        if (Number.isFinite(parsedReconciledMs)) {
            const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(trimmedReconciled);
            const isoMonth = isoMatch ? Number(isoMatch[2]) : 0;
            const isoDay = isoMatch ? Number(isoMatch[3]) : 0;
            if (isoMatch && isoMonth >= 1 && isoMonth <= 12 && isoDay >= 1 && isoDay <= 31) {
                calibratedLabel = `${isoMatch[2]}-${isoMatch[3]}`;
            }
            else {
                const reconciledDate = new Date(parsedReconciledMs);
                calibratedLabel = `${String(reconciledDate.getUTCMonth() + 1).padStart(2, '0')}-${String(reconciledDate.getUTCDate()).padStart(2, '0')}`;
            }
        }
    }
    const calibratedHtml = calibratedLabel
        ? `<span class="agy-hub-wb-quad-sub agy-hub-wb-credits-calibrated" data-agy-wb-credits-calibrated="${(0, types_1.esc)(calibratedLabel)}">基于 ${(0, types_1.esc)(calibratedLabel)} 校准</span>`
        : `<span class="agy-hub-wb-quad-sub agy-hub-wb-credits-calibrated" data-agy-wb-credits-calibrated="uncalibrated">未校准</span>`;
    const quadFreeQuotaEntries = quadExt?.freeQuotas
        ? Object.values(quadExt.freeQuotas).filter((entry) => Boolean(entry && typeof entry === 'object'))
        : [];
    let modelFreePct = null;
    let modelFreeResetHm = null;
    for (const entry of quadFreeQuotaEntries) {
        const entryExt = entry;
        let pctCandidate = null;
        const explicitPct = finiteP1(entryExt.remainingPercent);
        if (explicitPct !== null) {
            pctCandidate = Math.round(explicitPct);
        }
        else if (typeof entry.serverRemaining === 'number' &&
            Number.isFinite(entry.serverRemaining)) {
            const serverUnit = entry.serverUnit || entry.unit;
            if (serverUnit === 'percent') {
                pctCandidate = Math.round(entry.serverRemaining);
            }
            else if (typeof entry.serverLimit === 'number' &&
                Number.isFinite(entry.serverLimit) &&
                entry.serverLimit > 0) {
                pctCandidate = Math.round((entry.serverRemaining / entry.serverLimit) * 100);
            }
        }
        else {
            const consumedPct = finiteP1(entryExt.percentUsed ?? entryExt.usedPercent);
            if (consumedPct !== null)
                pctCandidate = Math.round(100 - consumedPct);
        }
        if (pctCandidate === null)
            continue;
        modelFreePct = Math.max(0, Math.min(100, pctCandidate));
        const resetRaw = entry.resetAt;
        if (typeof resetRaw === 'string' && resetRaw.trim()) {
            modelFreeResetHm = formatResetHm(resetRaw, view.resetTimezone);
        }
        break;
    }
    const freeQuotaText = modelFreePct !== null ? `${modelFreePct}%` : formatFreeQuotaPercent(freeQuota);
    const freeQuotaSub = modelFreePct !== null
        ? modelFreeResetHm
            ? `重置 ${modelFreeResetHm}`
            : "重置 —"
        : freeQuota
            ? typeof freeQuota.used === 'number' && typeof freeQuota.limit === 'number'
                ? `${freeQuota.used}/${freeQuota.limit}`
                : freeQuota.source !== 'unavailable'
                    ? freeQuota.source
                    : "—"
            : "—";
    const freeQuotaItemAttrs = modelFreePct !== null
        ? ` data-agy-wb-free-quota-source="quad" data-agy-wb-free-quota-pct="${modelFreePct}"` +
            (modelFreeResetHm ? ` data-agy-wb-free-quota-reset="${(0, types_1.esc)(modelFreeResetHm)}"` : '')
        : '';
    const freeQuotaSubAttrs = modelFreePct !== null && modelFreeResetHm
        ? ` data-agy-wb-free-quota-reset="${(0, types_1.esc)(modelFreeResetHm)}"`
        : '';
    // Contract P0 v1 §R5.1 — absent/null credits (quad.totalRemaining, manual
    // wbQuota.balance, wb.officialCredits) render as uncalibrated, never 0/--.
    const finiteCredits = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;
    // §R5.1 — an explicit `null` totalRemaining must survive view normalization;
    // read it through a nullable shape so it is never coerced to 0/undefined.
    const quadTotalRemaining = quad
        ? quad.totalRemaining
        : undefined;
    const creditsNum = finiteCredits(quadTotalRemaining) ??
        finiteCredits(wbQuota?.balance) ??
        finiteCredits(wb?.officialCredits);
    const creditsText = creditsNum !== null ? String(creditsNum) : '\u2014\uff08\u672a\u6821\u51c6\uff09';
    const expSub = quad && quad.expiringSoonCredits !== null && quad.expiringSoonCredits > 0
        ? `<span class="agy-hub-wb-quad-sub agy-hub-wb-quad-sub--warn">\u26a0 exp &lt;48h (${(0, types_1.esc)(String(quad.expiringSoonCredits))})</span>`
        : `<span class="agy-hub-wb-quad-sub">\u2014</span>`;
    const billable = quad ? (0, types_1.formatTokens)(quad.billableTokens) : '0';
    const cachePct = quad ? `${Math.round(quad.cacheHitRate * 100)}%` : '0%';
    // Contract P0 v1 §R5.3 — claimed-today branches are gone; legacy
    // lastClaimedDate is never treated as proof.
    const checkinMeta = quad?.checkin;
    const dismissedToday = Boolean(checkinMeta?.localDismissedDate &&
        quad?.todayUsage?.date &&
        checkinMeta.localDismissedDate === quad.todayUsage.date);
    const checkinHtml = `<span class="agy-hub-wb-quad-val">\u4eca\u65e5\u672a\u7b7e\u5230</span>` +
        `<span class="agy-hub-wb-quad-actions">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="wb-checkin-claim"${sourceAttrs}>\u6253\u5f00\u5ba2\u6237\u7aef\u7b7e\u5230</button>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="wb-checkin-dismiss"${sourceAttrs}${dismissedToday ? ' disabled aria-disabled="true"' : ''}>\u4eca\u65e5\u4e0d\u518d\u63d0\u9192</button>` +
        `</span>`;
    const credentialHealth = view.credentialHealth ?? quad?.credentialHealth;
    const healthStatus = credentialHealth?.status ?? 'unknown';
    const authState = resolveWorkbuddyAuthState(view.auth, view.loggedIn);
    const authLabel = workbuddyAuthLabel(authState);
    // Contract P0 v1 §R5.2 — green ok dot only for connected_verified and not
    // paused; paused/auth_expired/account_restricted always render non-green.
    const healthDotCls = healthStatus === 'paused' ||
        authState === 'auth_expired' ||
        authState === 'account_restricted'
        ? 'agy-hub-dot--warn'
        : authState === 'connected_verified'
            ? 'agy-hub-dot--ok'
            : 'agy-hub-dot--idle';
    // Conflict metadata lives on `credentialHealth` in the shared Hub/HUD types;
    // read legacy top-level source fields through a typed optional fallback.
    const wbCredentialMeta = wb;
    const credentialConflict = credentialHealth?.credentialManagerConflict ?? wbCredentialMeta?.credentialManagerConflict;
    const credentialWarning = credentialHealth?.warning ||
        wbCredentialMeta?.warning ||
        (credentialConflict?.risk
            ? `Credential Manager conflict risk (${credentialConflict.targets} shared target${credentialConflict.targets === 1 ? '' : 's'})`
            : '');
    const credentialWarningHtml = credentialWarning
        ? `<span class="agy-hub-wb-quad-sub agy-hub-wb-quad-sub--warn agy-hub-wb-credential-warning" data-agy-wb-credential-warning="true"${credentialConflict?.risk ? ' data-agy-wb-credential-conflict="true"' : ''}>${(0, types_1.esc)(credentialWarning)}</span>`
        : '';
    return (`<div class="agy-hub-wb-quad-bar"${sourceAttrs}>` +
        `<div class="agy-hub-wb-quad-item" data-agy-wb-quad="credits">` +
        `<span class="agy-hub-wb-quad-lbl">Credits</span>` +
        `<span class="agy-hub-wb-quad-val agy-hub-tabular">${(0, types_1.esc)(creditsText)}</span>` +
        expSub +
        `<span class="agy-hub-wb-quad-sub agy-hub-wb-credits-detail" data-agy-wb-today-actual="true">今日实扣 ${(0, types_1.esc)(todayActualText)} pts</span>` +
        `<span class="agy-hub-wb-quad-sub agy-hub-wb-credits-detail" data-agy-wb-today-free-saved="true">免费抵扣省 ${(0, types_1.esc)(todayFreeSavedText)} pts</span>` +
        calibratedHtml +
        `</div>` +
        `<div class="agy-hub-wb-quad-item">` +
        `<span class="agy-hub-wb-quad-lbl">Today Tokens</span>` +
        `<span class="agy-hub-wb-quad-val agy-hub-tabular">${(0, types_1.esc)(billable)}</span>` +
        `<span class="agy-hub-wb-quad-sub">Cache ${(0, types_1.esc)(cachePct)}</span>` +
        `</div>` +
        `<div class="agy-hub-wb-quad-item" data-agy-wb-quad="free-quota"${freeQuotaItemAttrs}${sourceAttrs}>` +
        `<span class="agy-hub-wb-quad-lbl">Free Quota</span>` +
        `<span class="agy-hub-wb-quad-val agy-hub-tabular">${(0, types_1.esc)(freeQuotaText)}</span>` +
        `<span class="agy-hub-wb-quad-sub"${freeQuotaSubAttrs}>${(0, types_1.esc)(freeQuotaSub)}</span>` +
        `</div>` +
        `<div class="agy-hub-wb-quad-item">` +
        `<span class="agy-hub-wb-quad-lbl">Check-in</span>` +
        checkinHtml +
        `</div>` +
        `<div class="agy-hub-wb-quad-item" data-agy-wb-quad="health" data-agy-wb-quad-auth="${authState}">` +
        `<span class="agy-hub-wb-quad-lbl">Health</span>` +
        `<span class="agy-hub-wb-quad-val"><span class="agy-hub-dot ${healthDotCls}" aria-hidden="true"></span> ${(0, types_1.esc)(healthStatus)}</span>` +
        `<span class="agy-hub-wb-quad-sub" data-agy-wb-quad-auth-label="true">${(0, types_1.esc)(authLabel)}</span>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="wb-health-reset"${sourceAttrs}>Re-check</button>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="wb-verify"${sourceAttrs}>测试连接</button>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="wb-logout"${sourceAttrs}>断开登录</button>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="wb-switch-account"${sourceAttrs}>切换账号</button>` +
        credentialWarningHtml +
        `</div>` +
        `</div>`);
}
const WORKBUDDY_LOCAL_UI_URL = 'http://127.0.0.1:50999/_hub/ui#workbuddy';
function renderWorkbuddyUiLink() {
    return (`<a class="agy-hub-wb-ui-link" href="${WORKBUDDY_LOCAL_UI_URL}" target="_blank" rel="noopener noreferrer" ` +
        `title="Manual cap override &amp; sanitized field diagnostics">Manual cap override &amp; diagnostics \u2197</a>`);
}
function resolveModelFreeQuota(view, model) {
    const snap = view.v2;
    const modelsSnap = view.modelsSnap;
    return (model.freeQuota ||
        snap?.freeQuotas?.[model.id] ||
        snap?.models?.freeQuotas?.[model.id] ||
        modelsSnap?.freeQuotas?.[model.id] ||
        snap?.quad?.freeQuotas?.[model.id]);
}
function freeQuotaCounterValue(q, unit) {
    if (!q)
        return 0;
    const n = unit === 'total_tokens'
        ? q.usedTotalTokens
        : unit === 'input_tokens'
            ? q.usedInputTokens
            : unit === 'cache_read_tokens'
                ? q.usedCacheReadTokens
                : unit === 'output_tokens'
                    ? q.usedOutputTokens
                    : unit === 'requests'
                        ? q.usedRequests
                        : q.usedBillableTokens;
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}
function formatResetHm(resetAt, resetTimezone) {
    return (0, types_1.formatHudWorkbuddyResetTime)(resetAt, resetTimezone, (0, types_1.normalizeHudResetTimezone)(resetTimezone, 'Asia/Shanghai'));
}
function resolveWorkbuddyFreeQuotaMode(model, quota) {
    if (quota?.mode)
        return quota.mode;
    if (model.freeQuotaMode)
        return model.freeQuotaMode;
    if (quota && typeof quota.serverRemaining === 'number' && Number.isFinite(quota.serverRemaining)) {
        return 'server_exact';
    }
    if (quota && (quota.manualCapOverride || quota.learnedCap))
        return 'learned_estimate';
    return 'uncalibrated';
}
function renderWorkbuddyFreeQuotaSubRow(model, quota, view) {
    const mode = resolveWorkbuddyFreeQuotaMode(model, quota);
    const sourceAttrs = ` data-agy-hub-source-id="${view.sourceId}"` +
        ` data-agy-hub-edition="${view.edition}"` +
        ` data-agy-hub-provider-id="${view.providerId}"`;
    if (quota?.exhaustedToday === true || model.exhaustedToday === true) {
        const resetAt = quota?.resetAt || model.resetAt;
        const quotaTz = quota?.resetTimezone ??
            model.resetTimezone;
        const resetTimezone = (0, types_1.normalizeHudResetTimezone)(quotaTz, view.resetTimezone || 'Asia/Shanghai');
        return (`<div class="agy-hub-wb-fq-sub agy-hub-wb-fq-sub--exhausted" data-agy-free-quota-mode="${(0, types_1.esc)(mode)}" data-agy-free-quota-state="exhausted" data-agy-wb-reset-at="${(0, types_1.esc)(resetAt || '')}" data-agy-wb-reset-tz="${(0, types_1.esc)(resetTimezone)}"${sourceAttrs}>` +
            `<span class="agy-hub-wb-fq-status">今日免费已尽 · ${(0, types_1.esc)(formatResetHm(resetAt, resetTimezone))} 重置</span>` +
            `<button type="button" class="agy-hub-btn agy-hub-btn--xs agy-hub-wb-fq-unlock" data-agy-hub-control="free-quota-reset-day" data-agy-hub-value="${(0, types_1.esc)(model.id)}"${sourceAttrs} title="解锁今日免费额度">↻ 解锁</button>` +
            `</div>`);
    }
    if (mode === 'server_exact' && quota) {
        const remaining = quota.serverRemaining;
        const limit = quota.serverLimit;
        const serverUnit = quota.serverUnit || quota.unit;
        let remainingPct;
        if (typeof remaining === 'number' && Number.isFinite(remaining)) {
            if (serverUnit === 'percent') {
                remainingPct = Math.round(remaining);
            }
            else if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
                remainingPct = Math.round((remaining / limit) * 100);
            }
        }
        const pct = remainingPct === undefined ? undefined : Math.max(0, Math.min(100, remainingPct));
        const pctText = pct === undefined ? '—' : `${pct}%`;
        let detail = '';
        if (typeof remaining === 'number' && Number.isFinite(remaining) && serverUnit !== 'percent') {
            if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
                detail = ` · ${(0, types_1.formatTokens)(remaining)} / ${(0, types_1.formatTokens)(limit)}`;
            }
            else {
                detail = ` · ${(0, types_1.formatTokens)(remaining)}`;
            }
        }
        return (`<div class="agy-hub-wb-fq-sub" data-agy-free-quota-mode="server_exact"${pct === undefined ? '' : ` data-agy-free-quota-pct="${pct}"`} title="Server exact quota">` +
            `<span class="agy-hub-wb-fq-bar agy-hub-wb-fq-bar--solid" aria-hidden="true"><span class="agy-hub-wb-fq-fill" style="width:${pct ?? 0}%"></span></span>` +
            `<span class="agy-hub-wb-fq-status">剩 ${(0, types_1.esc)(pctText)}${(0, types_1.esc)(detail)}</span>` +
            `</div>`);
    }
    if (mode === 'learned_estimate' && quota) {
        const manual = quota.manualCapOverride;
        const learned = quota.learnedCap;
        const cap = manual && Number.isFinite(manual.value) && manual.value > 0
            ? { value: manual.value, unit: manual.unit, source: 'manual' }
            : learned && Number.isFinite(learned.value) && learned.value > 0
                ? { value: learned.value, unit: learned.unit, source: 'learned' }
                : undefined;
        if (cap) {
            const unit = cap.unit || quota.unit || 'billable_tokens';
            const used = freeQuotaCounterValue(quota, unit);
            const ratio = cap.value > 0 ? used / cap.value : 0;
            const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
            const threshold = typeof quota.softWarnRatio === 'number' && quota.softWarnRatio > 0
                ? quota.softWarnRatio
                : 0.85;
            const amber = ratio + 1e-9 >= threshold || quota.nearLimitWarned === true || model.nearLimitWarned === true;
            const sampleCount = quota.learnedCap?.sampleCount ??
                (Array.isArray(quota.recentSamples) ? quota.recentSamples.length : 0);
            const status = `今日 ${(0, types_1.formatTokens)(used)} / 估~${(0, types_1.formatTokens)(cap.value)}`;
            const tooltip = `${cap.source === 'manual' ? 'Manual cap override' : 'Learned estimate'} · ` +
                `~${(0, types_1.formatTokens)(cap.value)} ${unit.replace(/_/g, ' ')} from ${sampleCount} sample${sampleCount === 1 ? '' : 's'}`;
            return (`<div class="agy-hub-wb-fq-sub${amber ? ' agy-hub-wb-fq-sub--amber' : ''}" data-agy-free-quota-mode="learned_estimate" data-agy-free-quota-pct="${pct}"${amber ? ' data-agy-free-quota-warn="true"' : ''} title="${(0, types_1.esc)(tooltip)}">` +
                `<span class="agy-hub-wb-fq-bar agy-hub-wb-fq-bar--dashed${amber ? ' agy-hub-wb-fq-bar--amber' : ''}" aria-hidden="true"><span class="agy-hub-wb-fq-fill" style="width:${pct}%"></span></span>` +
                `<span class="agy-hub-wb-fq-status">${(0, types_1.esc)(status)}</span>` +
                `</div>`);
        }
    }
    const used = typeof quota?.usedBillableTokens === 'number' && Number.isFinite(quota.usedBillableTokens)
        ? quota.usedBillableTokens
        : typeof quota?.usedTotalTokens === 'number' && Number.isFinite(quota.usedTotalTokens)
            ? quota.usedTotalTokens
            : 0;
    return (`<div class="agy-hub-wb-fq-sub agy-hub-wb-fq-sub--uncalibrated" data-agy-free-quota-mode="uncalibrated">` +
        `<span class="agy-hub-wb-fq-status">今日已用 ${(0, types_1.esc)((0, types_1.formatTokens)(used))} · 上限待首轮触限校准</span>` +
        `</div>`);
}
function renderWorkbuddyModelPicker(deps, view, fallbackSelected) {
    const icons = iconMap(deps);
    const modelsSnap = view.modelsSnap;
    const models = modelsSnap?.models ?? [];
    const selectedId = modelsSnap?.selectedModelId || fallbackSelected || view.selectedModel || models[0]?.id || '';
    const selectedModel = models.find((m) => m.id === selectedId) ?? models[0];
    const open = deps.wbModelDropdownOpen === true;
    const editingId = deps.wbEditingModelId ?? null;
    const sourceAttrs = ` data-agy-hub-source-id="${view.sourceId}"` +
        ` data-agy-hub-edition="${view.edition}"` +
        ` data-agy-hub-provider-id="${view.providerId}"`;
    const triggerContent = selectedModel
        ? (0, sourceDock_1.renderIconSlot)(selectedModel.iconKey || 'workbuddy', selectedModel.label, icons, undefined, 'agy-hub-icon-slot--xs') +
            `<span class="agy-hub-wb-model-label">${(0, types_1.esc)(selectedModel.label)}</span>` +
            renderWorkbuddyBadge(selectedModel) +
            `<span class="agy-hub-wb-mult">${(0, types_1.esc)(`${selectedModel.multiplier.toFixed(2)}x`)}</span>`
        : `<span class="agy-hub-wb-model-label">${(0, types_1.esc)(selectedId || 'Select model')}</span>`;
    const rows = models
        .map((m) => {
        const isSelected = m.id === selectedId;
        const isEditing = editingId === m.id;
        const quota = resolveModelFreeQuota(view, m);
        const exhausted = m.exhaustedToday === true || quota?.exhaustedToday === true;
        const quotaMode = resolveWorkbuddyFreeQuotaMode(m, quota);
        const isFreeRow = m.badge === 'free_now' || m.multiplier === 0;
        const freeSub = isFreeRow ? renderWorkbuddyFreeQuotaSubRow(m, quota, view) : '';
        const freeAttrs = isFreeRow
            ? ` data-agy-free-quota-mode="${(0, types_1.esc)(quotaMode)}"` +
                (exhausted ? ' data-agy-free-quota-state="exhausted"' : '')
            : '';
        const multPart = isEditing
            ? `<input class="agy-hub-input agy-hub-wb-mult-input" type="number" min="0" step="0.01" data-agy-hub-input="wb-mult-edit" value="${(0, types_1.esc)(String(m.multiplier))}" />` +
                `<button type="button" class="agy-hub-btn agy-hub-btn--xs" data-agy-hub-control="wb-save-mult" data-agy-hub-value="${(0, types_1.esc)(m.id)}"${sourceAttrs}>Save</button>`
            : `<span class="agy-hub-wb-mult">${(0, types_1.esc)(`${m.multiplier.toFixed(2)}x`)}</span>` +
                `<button type="button" class="agy-hub-wb-edit-btn" data-agy-hub-control="wb-edit-mult" data-agy-hub-value="${(0, types_1.esc)(m.id)}"${sourceAttrs} title="Edit multiplier">\u270e</button>`;
        return (`<div class="agy-hub-wb-model-row${isSelected ? ' agy-hub-wb-model-row--selected' : ''}${exhausted ? ' agy-hub-wb-model-row--exhausted' : ''}" data-agy-wb-model-id="${(0, types_1.esc)(m.id)}"${sourceAttrs}${freeAttrs}>` +
            `<div class="agy-hub-wb-model-main">` +
            `<button type="button" class="agy-hub-wb-model-pick" data-agy-hub-control="wb-models-select" data-agy-hub-value="${(0, types_1.esc)(m.id)}"${sourceAttrs}>` +
            (0, sourceDock_1.renderIconSlot)(m.iconKey || 'workbuddy', m.label, icons, undefined, 'agy-hub-icon-slot--xs') +
            `<span class="agy-hub-wb-model-label">${(0, types_1.esc)(m.label)}</span>` +
            renderWorkbuddyBadge(m) +
            `</button>` +
            `<span class="agy-hub-wb-model-right">` +
            multPart +
            (isSelected ? `<span class="agy-hub-wb-check" aria-label="Selected">\u2713</span>` : `<span class="agy-hub-wb-check-spacer"></span>`) +
            `</span>` +
            `</div>` +
            freeSub +
            `</div>`);
    })
        .join('');
    return (`<div class="agy-hub-wb-picker"${sourceAttrs}>` +
        `<div class="agy-hub-wb-picker-head">` +
        `<button type="button" class="agy-hub-wb-picker-trigger" data-agy-hub-control="wb-picker-toggle" aria-expanded="${open ? 'true' : 'false'}"${sourceAttrs}>` +
        triggerContent +
        `<span class="agy-hub-wb-caret">${open ? '\u25b4' : '\u25be'}</span>` +
        `</button>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="wb-models-refresh" title="Refresh WorkBuddy models"${sourceAttrs}>\u21bb Refresh</button>` +
        `</div>` +
        (open && rows
            ? `<div class="agy-hub-wb-dropdown agy-hub-wb-dropdown--open" role="listbox">${rows}</div>`
            : '') +
        `</div>`);
}
/** Generic single-provider card (API / CLI / relay / local). */
function renderCapabilityCard(deps, taskDrawerHtml) {
    if (deps.selectedProviderId === 'overview') {
        return ((0, overviewPanel_1.renderOverviewHeader)(deps) +
            `<div class="agy-hub-panel-body">` +
            (0, overviewPanel_1.renderOverviewPanel)(deps) +
            `</div>`);
    }
    if (deps.selectedProviderId === 'deepseek')
        return renderDeepseekCard(deps);
    const selectedId = deps.selectedProviderId;
    const isWbSelection = (0, types_1.isWorkbuddyProviderId)(selectedId);
    const wbSelectionView = isWbSelection ? resolveWorkbuddySourceView(deps, selectedId) : null;
    let provider = null;
    if (isWbSelection && wbSelectionView) {
        const exactProvider = (deps.snapshot?.providers || []).find((p) => p.id === selectedId) || null;
        if (exactProvider) {
            provider = exactProvider;
        }
        else {
            const aliasProvider = findProvider(deps, selectedId);
            const fallbackModels = aliasProvider?.models?.length
                ? aliasProvider.models
                : (wbSelectionView.modelsSnap?.models || []).map((m) => ({
                    id: m.id,
                    // WorkbuddyModelsSnapshot carries no context windows; use the
                    // default WorkBuddy window from hub config.
                    context_window: 200000,
                    is_free: m.badge === 'free_now' || m.multiplier === 0,
                }));
            provider = {
                ...(aliasProvider || {}),
                id: selectedId,
                label: wbSelectionView.label || aliasProvider?.label || (0, types_1.labelForHudWorkbuddySource)(wbSelectionView.sourceId),
                driver: 'cli_subagent',
                quota_driver: 'oauth_credits',
                configured: aliasProvider ? aliasProvider.configured : true,
                models: fallbackModels,
                thinkingKinds: aliasProvider?.thinkingKinds ?? 'none',
                category: aliasProvider?.category ?? 'cli',
                hasApiKey: false,
                workbuddySource: wbSelectionView.edition,
                resetTimezone: wbSelectionView.resetTimezone,
            };
        }
    }
    else {
        provider = findProvider(deps, selectedId);
    }
    if (!provider) {
        return `<div class="agy-hub-card"><div class="agy-hub-empty">Provider not found</div></div>`;
    }
    const isWorkbuddy = isWbSelection || (0, types_1.isWorkbuddyProviderId)(provider.id);
    const wbView = isWorkbuddy
        ? wbSelectionView ?? resolveWorkbuddySourceView(deps, provider.id)
        : null;
    const drawer = taskDrawerHtml !== undefined
        ? taskDrawerHtml
        : deps.taskDrawerHtml !== undefined
            ? deps.taskDrawerHtml
            : deps.snapshot && (deps.snapshot.state?.tasks?.length ?? 0) > 0
                ? (0, taskDrawer_1.renderTaskDrawer)(deps.snapshot, deps.now, wbView ? wbView.sourceId : provider.id)
                : '';
    const wb = wbView?.sourceState;
    const wbQuota = wbView?.quota;
    const wbCliReady = wbView?.cliReady ?? false;
    const wbSource = wbView?.quotaSource ?? 'unconfigured';
    const wbReconcileValue = typeof wbQuota?.balance === 'number'
        ? String(wbQuota.balance)
        : wb?.officialCredits !== null && wb?.officialCredits !== undefined
            ? String(wb.officialCredits)
            : '';
    const wbSourceId = wbView?.sourceId ?? types_1.WORKBUDDY_SOURCE_CN;
    const wbEdition = wbView?.edition ?? 'cn';
    const wbSourceAttrs = ` data-agy-hub-source-id="${wbSourceId}"` +
        ` data-agy-hub-edition="${wbEdition}"` +
        ` data-agy-hub-provider-id="${provider.id}"`;
    const wbModelOptions = (() => {
        const items = (provider.models || []).map((m) => ({
            id: m.id,
            isFree: m.is_free,
        }));
        for (const m of wbView?.modelsSnap?.models || []) {
            if (!items.some((item) => item.id === m.id)) {
                items.push({ id: m.id, isFree: m.badge === 'free_now' || m.multiplier === 0 });
            }
        }
        const selected = wbView?.selectedModel || wb?.selectedModel || '';
        if (selected && !items.some((item) => item.id === selected)) {
            items.push({ id: selected, isFree: false });
        }
        return items;
    })();
    const wbSelectedModel = wbView?.selectedModel || wb?.selectedModel || wbModelOptions[0]?.id || '';
    const wbExtras = isWorkbuddy && wbView && wb
        ? `<div class="agy-hub-card agy-hub-wb-card"${wbSourceAttrs}>` +
            `<div class="agy-hub-card-title">WorkBuddy</div>` +
            renderWorkbuddyQuadBar(wbView) +
            renderWorkbuddyModelPicker(deps, wbView, wbSelectedModel) +
            `<div class="agy-hub-hero-pills">` +
            `<span class="agy-hub-pill agy-hub-pill--sub agy-hub-wb-cli-pill" data-agy-wb-cli="${wbCliReady ? 'ready' : 'missing'}"${wbSourceAttrs}>${wbCliReady ? 'CLI Ready' : 'CLI Missing'}</span>` +
            `<span class="agy-hub-pill agy-hub-pill--sub agy-hub-wb-source-pill"${wbSourceAttrs}>Source: ${(0, types_1.esc)(wbSource)}</span>` +
            `</div>` +
            `<div class="agy-hub-ctrl-grid">` +
            `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Model</span>` +
            `<select class="agy-hub-select" data-agy-hub-control="wb-model" data-agy-hub-value="${(0, types_1.esc)(provider.id)}"${wbSourceAttrs}>` +
            wbModelOptions
                .map((m) => `<option value="${(0, types_1.esc)(m.id)}"${m.id === wbSelectedModel ? ' selected' : ''}>${(0, types_1.esc)(m.id)}</option>`)
                .join('') +
            `</select></label>` +
            `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Auto Switch</span>` +
            `<select class="agy-hub-select" data-agy-hub-control="wb-auto" data-agy-hub-value="${(0, types_1.esc)(provider.id)}"${wbSourceAttrs}>` +
            `<option value="true"${wb.allowAutoModelSwitch ? ' selected' : ''}>on</option>` +
            `<option value="false"${!wb.allowAutoModelSwitch ? ' selected' : ''}>off</option>` +
            `</select></label>` +
            `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Max Turns</span>` +
            `<input class="agy-hub-input" type="number" min="1" max="100" data-agy-hub-control="wb-max-turns"${wbSourceAttrs} value="${(0, types_1.esc)(String(wb.maxTurns))}" /></label>` +
            `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Credit Fuse</span>` +
            `<input class="agy-hub-input" type="number" min="0" data-agy-hub-control="wb-credits"${wbSourceAttrs} value="${(0, types_1.esc)(String(wb.creditFuseLimit))}" /></label>` +
            `</div>` +
            `<div class="agy-hub-ctrl-grid agy-hub-wb-reconcile"${wbSourceAttrs}>` +
            `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Reconcile Credits</span>` +
            `<input class="agy-hub-input" type="number" min="0" step="any" placeholder="Remaining credits" data-agy-hub-input="wb-reconcile-credits" data-agy-hub-source-id="${wbSourceId}" data-agy-hub-edition="${wbEdition}" value="${(0, types_1.esc)(wbReconcileValue)}" /></label>` +
            `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="wb-reconcile"${wbSourceAttrs}>Reconcile</button>` +
            `</div>` +
            `</div>`
        : '';
    let wbLoginStatus = deps.wbLoginStatus ?? null;
    let wbLoginStatusKind = deps.wbLoginStatusKind || null;
    if (isWorkbuddy && wbView) {
        const bySource = deps.wbLoginStatusBySource;
        if (bySource && Object.prototype.hasOwnProperty.call(bySource, wbView.sourceId)) {
            const entry = bySource[wbView.sourceId];
            wbLoginStatus = entry?.text ?? null;
            wbLoginStatusKind = entry?.kind ?? null;
        }
        else if (bySource) {
            wbLoginStatus = null;
            wbLoginStatusKind = null;
        }
        else if (wbView.sourceId !== types_1.WORKBUDDY_SOURCE_CN) {
            wbLoginStatus = null;
            wbLoginStatusKind = null;
        }
    }
    const wbLoginStatusClass = wbLoginStatusKind === 'success'
        ? 'agy-hub-wb-login-status agy-hub-wb-login-status--success'
        : wbLoginStatusKind === 'error'
            ? 'agy-hub-wb-login-status agy-hub-wb-login-status--error'
            : 'agy-hub-wb-login-status';
    const wbLoginStatusAttr = wbLoginStatusKind === 'success'
        ? 'success'
        : wbLoginStatusKind === 'error'
            ? 'error'
            : 'active';
    const wbLoginStatusBanner = isWorkbuddy && wbLoginStatus
        ? `<div class="${wbLoginStatusClass}" role="status" aria-live="polite" data-agy-wb-login-status="${wbLoginStatusAttr}" data-agy-hub-source-id="${wbSourceId}">${(0, types_1.esc)(wbLoginStatus)}</div>`
        : '';
    return ((isWorkbuddy && wbView ? renderWorkbuddySourceSwitch(wbView.sourceId) : '') +
        renderProviderHeader(deps, provider) +
        `<div class="agy-hub-panel-body">` +
        wbLoginStatusBanner +
        renderDisabledBanner(deps, provider.id) +
        (isWorkbuddy ? '' : renderControlCard(deps, provider)) +
        wbExtras +
        (isWorkbuddy ? `<div class="agy-hub-wb-ui-row">${renderWorkbuddyUiLink()}</div>` : '') +
        (isWorkbuddy ? '' : renderBalanceHero(deps, provider)) +
        renderProviderMetricsCard(deps, provider) +
        drawer +
        renderConnectionCard(deps, provider) +
        `</div>` +
        (isWorkbuddy ? renderWorkbuddyLoginModal(deps, wbView ?? undefined) : ''));
}
/** Provider list rows (Overview) with cooldown-aware status. */
function renderProviderList(deps) {
    const providers = deps.snapshot?.providers || [];
    if (providers.length === 0) {
        return `<div class="agy-hub-card agy-hub-providers-card"><div class="agy-hub-empty">No providers configured</div></div>`;
    }
    const entries = (0, types_1.collapseHudWorkbuddyOverviewProviders)(providers, deps.selectedProviderId, deps.activeWorkbuddySourceId, deps.snapshot);
    const pinned = new Set(deps.snapshot?.state?.ui?.pinnedSlots || []);
    const icons = iconMap(deps);
    const rows = entries
        .map(({ provider: p, unifiedWorkbuddy, unifiedWorkbuddySource }) => {
        const cat = categoryOf(p);
        const quota = (0, types_1.hudLookupProviderEntry)(deps.snapshot?.state?.quotas, p.id);
        const cdUntil = (0, types_1.hudLookupProviderEntry)(deps.snapshot?.state?.cooldowns, p.id)?.until ?? quota?.cooldownUntil;
        const cooling = (0, types_1.isCoolingDown)(cdUntil, deps.now);
        let status;
        if (cooling)
            status = `cooldown ${(0, types_1.formatCountdown)(cdUntil, deps.now)}`.trim();
        else if (quota && typeof quota.balance === 'number')
            status = `${quota.currency || ''}${quota.balance}`;
        else if (quota && typeof quota.remainingToday === 'number')
            status = `${quota.remainingToday} left`;
        else if ((0, types_1.isWorkbuddyProviderId)(p.id)) {
            const wbState = (0, types_1.hudLookupProviderEntry)(deps.snapshot?.state?.workbuddySources, p.id) ??
                ((0, types_1.hudProviderIdsMatch)(p.id, 'workbuddy') ? deps.snapshot?.state?.workbuddy : undefined);
            status =
                typeof wbState?.officialCredits === 'number'
                    ? String(wbState.officialCredits)
                    : p.configured
                        ? 'ready'
                        : 'unconfigured';
        }
        else if (p.id === 'deepseek') {
            const b = (0, types_1.balanceText)(deps.stats?.balance ?? null);
            status = b !== '--' ? b : p.configured ? 'ready' : 'unconfigured';
        }
        else
            status = p.configured ? 'ready' : 'unconfigured';
        const valueId = unifiedWorkbuddy ? (unifiedWorkbuddySource ?? types_1.WORKBUDDY_SOURCE_CN) : p.id;
        const label = unifiedWorkbuddy ? 'WorkBuddy' : p.label || p.id;
        const isPinned = (0, types_1.isHudWorkbuddyAlias)(p.id)
            ? Array.from(pinned).some((id) => (0, types_1.isHudWorkbuddyAlias)(id))
            : pinned.has(p.id) ||
                Array.from(pinned).some((id) => (0, types_1.hudProviderIdsMatch)(id, p.id));
        const active = unifiedWorkbuddy
            ? (0, types_1.hudWorkbuddyGroupMatch)(p.id, deps.selectedProviderId)
            : p.id === deps.selectedProviderId ||
                (0, types_1.hudProviderIdsMatch)(p.id, deps.selectedProviderId);
        const dotClass = !p.configured ? 'agy-hub-dot--idle' : cooling ? 'agy-hub-dot--cooldown agy-hub-cooldown' : 'agy-hub-dot--ok';
        const compaction = (0, taskDrawer_1.providerCompactionSummary)(deps.snapshot, p.id);
        const compactionBadge = compaction ? (0, taskDrawer_1.renderCompactionBadge)(compaction) : '';
        return (`<div class="agy-hub-prov-row${active ? ' agy-hub-prov-row--active' : ''}${cooling ? ' agy-hub-cooldown' : ''}"${unifiedWorkbuddy ? ' data-agy-hub-wb-unified="true"' : ''}>` +
            `<button type="button" class="agy-hub-prov-main" data-agy-hub-control="select-provider" data-agy-hub-value="${(0, types_1.esc)(valueId)}">` +
            (0, sourceDock_1.renderIconSlot)(p.id, label, icons, p.endpoint, 'agy-hub-icon-slot--sm') +
            `<span class="agy-hub-prov-name">${(0, types_1.esc)(label)}</span>` +
            `<span class="agy-hub-prov-cat">${(0, types_1.esc)(CATEGORY_LABELS[cat] || cat)}</span>` +
            compactionBadge +
            `<span class="agy-hub-dot ${dotClass}" aria-hidden="true"></span>` +
            `<span class="agy-hub-prov-status">${(0, types_1.esc)(status)}</span>` +
            `</button>` +
            `<button type="button" class="agy-hub-pin-btn${isPinned ? ' agy-hub-active' : ''}" ` +
            `data-agy-hub-control="pin" data-agy-hub-value="${(0, types_1.esc)(valueId)}" ` +
            `title="${isPinned ? 'Unpin' : 'Pin'}" aria-label="${isPinned ? 'Unpin' : 'Pin'}">\u2605</button>` +
            `</div>`);
    })
        .join('');
    return `<div class="agy-hub-card agy-hub-providers-card"><div class="agy-hub-prov-list">${rows}</div></div>`;
}
/**
 * Compose the full floating panel: fixed header + scrollable body.
 * Overview delegates to `renderOverviewPanel`; single-provider views render
 * their own header + body via `renderDeepseekCard` / `renderCapabilityCard`.
 */
function renderHubPanel(deps, taskDrawerHtml) {
    const selected = deps.selectedProviderId || 'overview';
    if (selected === 'overview') {
        return ((0, overviewPanel_1.renderOverviewHeader)(deps) +
            `<div class="agy-hub-panel-body">` +
            (0, overviewPanel_1.renderOverviewPanel)(deps) +
            `</div>`);
    }
    if (selected === 'deepseek') {
        return renderDeepseekCard(deps);
    }
    return renderCapabilityCard(deps, taskDrawerHtml);
}
//# sourceMappingURL=providerCards.js.map