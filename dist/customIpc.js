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
exports.registerCustomModelHandlers = registerCustomModelHandlers;
/** Addon-owned channels only; vendor desktop APIs are left intact. */
const electron_1 = require("electron");
const node_child_process_1 = require("node:child_process");
const path = __importStar(require("node:path"));
const cryptoStore = __importStar(require("./cryptoStore"));
const modelManagement_1 = require("./modelManagement");
const modelActions_1 = require("./modelActions");
const iconResolver_1 = require("./hub/iconResolver");
const cliSubagent_1 = require("./hub/drivers/cliSubagent");
const workbuddyProfiles_1 = require("./hub/workbuddyProfiles");
const deepseekMonitor_1 = require("./proxy/deepseekMonitor");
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
const WB_SOURCE_CN = 'workbuddy-cn';
const WB_SOURCE_INTL = 'workbuddy-intl';
function normalizeWbSourceId(value) {
    if (typeof value !== 'string')
        return null;
    const id = value.trim().toLowerCase();
    if (!id)
        return null;
    if (id === WB_SOURCE_CN ||
        id === 'wb-cn' ||
        id === 'cn' ||
        id === 'workbuddy' ||
        id === 'workbuddy_cli' ||
        id === 'workbuddy:active') {
        return WB_SOURCE_CN;
    }
    if (id === WB_SOURCE_INTL || id === 'wb-intl' || id === 'intl')
        return WB_SOURCE_INTL;
    return null;
}
function wbEditionForSource(sourceId) {
    return sourceId === WB_SOURCE_INTL ? 'intl' : 'cn';
}
function wbSourceMeta(sourceId) {
    return { sourceId, source: sourceId, edition: wbEditionForSource(sourceId) };
}
function activeWbSource(hub) {
    try {
        const direct = normalizeWbSourceId(hub?.store?.getWorkbuddyActiveSource?.());
        if (direct)
            return direct;
        const snapshot = hub?.store?.getPublicSnapshot?.();
        const fromSnapshot = normalizeWbSourceId(snapshot?.workbuddyActiveSource);
        if (fromSnapshot)
            return fromSnapshot;
    }
    catch {
        /* best-effort active source lookup */
    }
    return WB_SOURCE_CN;
}
function resolveWbSourceFromPayload(hub, payload) {
    const normalizedPayload = normalizeWbSourceId(payload);
    if (normalizedPayload)
        return { sourceId: normalizedPayload, explicit: true };
    if (payload && typeof payload === 'object') {
        const obj = payload;
        for (const candidate of [obj.sourceId, obj.providerId, obj.source]) {
            const normalized = normalizeWbSourceId(candidate);
            if (normalized)
                return { sourceId: normalized, explicit: true };
        }
    }
    return { sourceId: activeWbSource(hub), explicit: false };
}
function wbDriverFor(hub, sourceId) {
    try {
        if (typeof hub?.quota?.getOAuthCredits === 'function') {
            const driver = hub.quota.getOAuthCredits(sourceId);
            if (driver)
                return driver;
        }
    }
    catch {
        /* fall back to legacy driver */
    }
    return hub?.quota?.oauthCredits;
}
function wbModelsFor(hub, sourceId) {
    const map = hub?.workbuddyModelsBySource;
    if (map && typeof map === 'object') {
        if (map[sourceId])
            return map[sourceId];
        if (sourceId === WB_SOURCE_CN)
            return hub?.workbuddyModels ?? null;
        return null;
    }
    return hub?.workbuddyModels ?? null;
}
function wbProfileDirFor(hub, sourceId) {
    const hubDir = typeof hub?.hubDir === 'string' && hub.hubDir ? hub.hubDir : undefined;
    if (!hubDir)
        return undefined;
    return path.join(hubDir, 'profiles', sourceId === WB_SOURCE_INTL ? 'wb-intl' : 'wb-cn');
}
function safeHubCliReady(hub) {
    try {
        if (typeof hub?.store?.getPublicSnapshot === 'function') {
            return Boolean(hub.store.getPublicSnapshot().cliReady);
        }
    }
    catch {
        /* best-effort readiness lookup */
    }
    return false;
}
function wbSnapshotForHub(hub, sourceId, cliReady) {
    const driver = wbDriverFor(hub, sourceId);
    const models = wbModelsFor(hub, sourceId);
    const call = (fn, fallback) => {
        try {
            return typeof fn === 'function' ? fn() : fallback;
        }
        catch {
            return fallback;
        }
    };
    return {
        ...wbSourceMeta(sourceId),
        models: call(() => models?.getSnapshot?.(), null) ?? null,
        quad: call(() => driver?.getQuadState?.(), null) ?? null,
        credits: call(() => driver?.getData?.(), null) ?? null,
        freeQuota: call(() => driver?.getFreeQuota?.(), null) ?? null,
        freeQuotas: call(() => driver?.getFreeQuotas?.(), []) ?? [],
        freeQuotaAlerts: call(() => driver?.getFreeQuotaAlerts?.(), []) ?? [],
        cliReady,
    };
}
/** Contract UI v3.7 §2.2 — one-click standalone `@tencent-ai/codebuddy-code` install. */
function launchWorkbuddyCliInstall() {
    const installCmd = 'npm install -g @tencent-ai/codebuddy-code';
    try {
        if (process.platform === 'win32') {
            const args = ['/c', 'start', '"WorkBuddy CLI Install"', 'cmd.exe', '/k', installCmd];
            const child = (0, node_child_process_1.spawn)('cmd.exe', args, {
                detached: true,
                stdio: 'ignore',
                windowsHide: false,
                env: { ...process.env },
                windowsVerbatimArguments: true,
            });
            child?.unref?.();
        }
        else {
            const child = (0, node_child_process_1.spawn)('npm', ['install', '-g', '@tencent-ai/codebuddy-code'], {
                detached: true,
                stdio: 'ignore',
                env: { ...process.env },
            });
            child?.unref?.();
        }
        return { launched: true, command: installCmd };
    }
    catch {
        return { launched: false };
    }
}
/** Contract UI v3.6 §2 — push monitor balance into hub state + quotas and broadcast. */
function syncDeepseekBalanceToHub(hub, refreshSnapshot) {
    if (!hub)
        return;
    const stats = (0, deepseekMonitor_1.getDeepseekStats)();
    const summaryFromSnapshot = (() => {
        if (!refreshSnapshot || typeof refreshSnapshot !== 'object')
            return undefined;
        const snap = refreshSnapshot;
        const primary = Array.isArray(snap.balances) && snap.balances[0] && typeof snap.balances[0] === 'object'
            ? snap.balances[0]
            : undefined;
        if (!primary)
            return undefined;
        return {
            isAvailable: snap.isAvailable !== false,
            currency: typeof primary.currency === 'string' ? primary.currency : 'CNY',
            totalBalance: primary.totalBalance ?? primary.total_balance,
        };
    })();
    const existingSummary = stats && typeof stats === 'object'
        ? stats.balance
        : undefined;
    const hasExistingBalance = existingSummary && existingSummary.totalBalance !== null && existingSummary.totalBalance !== undefined;
    const effectiveStats = hasExistingBalance || !summaryFromSnapshot ? stats : { balance: summaryFromSnapshot };
    let synced = false;
    try {
        if (typeof hub.syncDeepseekBalance === 'function') {
            const value = hub.syncDeepseekBalance(effectiveStats);
            synced = typeof value === 'number' && Number.isFinite(value);
        }
    }
    catch {
        /* fall through to manual store sync */
    }
    try {
        if (!synced) {
            const summary = effectiveStats && typeof effectiveStats === 'object'
                ? effectiveStats
                    .balance
                : undefined;
            const rawTotal = summary?.totalBalance;
            const bal = typeof rawTotal === 'number'
                ? rawTotal
                : typeof rawTotal === 'string' && rawTotal.trim() !== ''
                    ? Number(rawTotal)
                    : NaN;
            if (Number.isFinite(bal) && typeof hub.store?.updateQuota === 'function') {
                hub.store.updateQuota({
                    providerId: 'deepseek',
                    driver: 'balance_api',
                    status: summary?.isAvailable === false ? 'warn' : 'ok',
                    source: 'deepseek_monitor',
                    balance: bal,
                    currency: typeof summary?.currency === 'string' && summary.currency ? summary.currency : 'CNY',
                    updatedAt: new Date().toISOString(),
                });
            }
        }
        if (typeof hub.broadcastState === 'function')
            hub.broadcastState(true);
    }
    catch {
        /* balance sync must not break IPC responses */
    }
}
function registerCustomModelHandlers(hubOrGetter) {
    const getHub = () => (typeof hubOrGetter === 'function' ? hubOrGetter() : hubOrGetter);
    const manager = (0, modelManagement_1.createModelManager)(path.join(electron_1.app.getPath('home'), '.gemini', 'antigravity'), cryptoStore, (url) => electron_1.shell.openExternal(url));
    const handle = (channel, action) => {
        electron_1.ipcMain.handle(channel, async (_event, ...args) => {
            try {
                return await action(...args);
            }
            catch (error) {
                if (channel === 'storage:get-custom-models' || channel === 'storage:export-custom-models')
                    throw error;
                const status = error.status;
                const code = error.code;
                return {
                    success: false,
                    error: error.message,
                    ...(status ? { status } : {}),
                    ...(code ? { code } : {}),
                };
            }
        });
    };
    for (const [channel, action] of Object.entries((0, modelActions_1.createModelActions)(manager)))
        handle(channel, action);
    electron_1.ipcMain.handle('deepseek:get-stats', (event) => {
        try {
            if ((0, deepseekMonitor_1.consumeOverlayDumpRequest)())
                event.sender.send('deepseek:dump-overlays');
            return (0, deepseekMonitor_1.getDeepseekStats)();
        }
        catch (error) {
            return { success: false, error: error.message };
        }
    });
    electron_1.ipcMain.on('deepseek:overlays-result', (_event, payload) => (0, deepseekMonitor_1.recordOverlayDump)(payload));
    handle('deepseek:refresh-balance', async () => {
        const snapshot = await (0, deepseekMonitor_1.refreshDeepseekBalance)({ force: true });
        syncDeepseekBalanceToHub(getHub(), snapshot);
        return { success: true };
    });
    handle('deepseek:reset-session', () => (0, deepseekMonitor_1.resetDeepseekSession)());
    handle('deepseek:set-effort', (effort) => {
        (0, deepseekMonitor_1.setSessionReasoningEffort)(effort);
        return { success: true, effort };
    });
    handle('deepseek:set-orchestrator-effort', (effort) => {
        (0, deepseekMonitor_1.setReasoningEffort)('orchestrator', effort);
        return { success: true, role: 'orchestrator', effort };
    });
    handle('deepseek:set-subagent-effort', (effort) => {
        (0, deepseekMonitor_1.setReasoningEffort)('subagent', effort);
        return { success: true, role: 'subagent', effort };
    });
    handle('deepseek:get-subagent-config', () => {
        const models = manager.store
            .list()
            .filter((model) => model.enabled !== false && (0, deepseekMonitor_1.isDeepseekModel)(model))
            .map((model) => ({
            name: model.name,
            displayName: model.displayName || model.externalModelName || model.name,
            externalModelName: model.externalModelName || '',
        }));
        return {
            success: true,
            models,
            selected: (0, deepseekMonitor_1.getSubagentModel)(),
            efforts: {
                orchestrator: (0, deepseekMonitor_1.getReasoningEffort)('orchestrator'),
                subagent: (0, deepseekMonitor_1.getReasoningEffort)('subagent'),
            },
        };
    });
    handle('deepseek:set-subagent-model', (name) => {
        const value = typeof name === 'string' && name.trim() ? name.trim() : null;
        const valid = value === null ||
            manager.store
                .list()
                .some((model) => model.name === value && model.enabled !== false && (0, deepseekMonitor_1.isDeepseekModel)(model));
        if (!valid)
            return { success: false, error: 'Unknown or disabled DeepSeek model' };
        (0, deepseekMonitor_1.setSubagentModel)(value);
        return { success: true, selected: value };
    });
    // --- Hub channels (Contract v1 §5) ---
    const hubUnavailable = { success: false, error: 'Hub runtime not initialized' };
    const deriveFallbackVisualState = (snapshot) => {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
            const mod = require('./hub/hudVisualState');
            return mod.deriveHudVisualTelemetry(snapshot, Date.now());
        }
        catch {
            return {
                phase: 'idle',
                activeCount: 0,
                anomalyLevel: 0,
                anomalyCount: 0,
                routingLocked: false,
                hasPendingTodo: false,
            };
        }
    };
    handle('hub:get-state', () => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const snapshot = hub.getPublicSnapshot
            ? hub.getPublicSnapshot()
            : hub.store.getPublicSnapshot((0, deepseekMonitor_1.getDeepseekStats)());
        if (!snapshot || typeof snapshot !== 'object' || snapshot.visualState)
            return snapshot;
        return { ...snapshot, visualState: deriveFallbackVisualState(snapshot) };
    });
    handle('hub:set-routing', (patch) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const state = hub.store.setRouting(patch);
        return { success: true, state };
    });
    handle('hub:set-workbuddy', (patch) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const patchObj = patch && typeof patch === 'object' ? patch : {};
        const explicitSource = normalizeWbSourceId(patchObj.sourceId) ??
            normalizeWbSourceId(patchObj.providerId) ??
            normalizeWbSourceId(patchObj.source);
        let targetSource = explicitSource;
        if (!targetSource && patchObj.edition !== undefined) {
            targetSource =
                normalizeWbSourceId(patchObj.edition) ??
                    (normalizeWorkbuddyEdition(patchObj.edition) === 'intl' ? WB_SOURCE_INTL : WB_SOURCE_CN);
        }
        let state;
        if (targetSource) {
            const finalPatch = { ...patchObj };
            if (finalPatch.edition === undefined && explicitSource) {
                finalPatch.edition = wbEditionForSource(explicitSource);
            }
            state = hub.store.setWorkbuddyConfig(finalPatch, { sourceId: targetSource, setActive: true });
        }
        else {
            state = hub.store.setWorkbuddyConfig(patchObj);
        }
        try {
            if (typeof hub.broadcastState === 'function')
                hub.broadcastState(true);
        }
        catch {
            /* best-effort broadcast */
        }
        return {
            success: true,
            state,
            workbuddyActiveSource: normalizeWbSourceId(state?.workbuddyActiveSource) ?? targetSource ?? activeWbSource(hub),
        };
    });
    handle('hub:set-provider-setting', (providerId, patch) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const state = hub.store.setProviderSetting(providerId, patch);
        return { success: true, state };
    });
    handle('hub:set-pinned-slots', (slots) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const state = hub.store.setPinnedSlots(slots);
        return { success: true, state };
    });
    handle('hub:refresh-quota', async () => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        let snapshot;
        try {
            snapshot = await (0, deepseekMonitor_1.refreshDeepseekBalance)({ force: true });
        }
        catch {
            /* fall through to hub quota refreshAll */
        }
        await hub.quota.refreshAll();
        syncDeepseekBalanceToHub(hub, snapshot);
        return { success: true };
    });
    handle('hub:reload-config', () => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        hub.store.reloadConfigs();
        return { success: true };
    });
    handle('hub:abort-task', (taskId) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const status = hub.tasks.abortTask(taskId);
        return { success: Boolean(status), ...(status ? { status } : {}) };
    });
    // --- Hub channels (Contract v2 §5) ---
    handle('hub:get-analytics', (providerId, range) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const series = hub.analytics.query(providerId || 'all', range || 'week');
        return { success: true, series };
    });
    handle('hub:abort-activity', (activityId) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        return { success: true, ...hub.telemetry.abortActivity(activityId) };
    });
    handle('hub:recover-activity', (activityId) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        return { success: true, ...hub.telemetry.recoverActivity(activityId) };
    });
    handle('hub:set-active-subagent', (input) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const { providerId, modelId, thinkingLevel, lockRouting } = input ?? {};
        if (!providerId)
            return { success: false, error: 'providerId is required' };
        hub.store.setProviderSetting(providerId, {
            ...(modelId ? { selectedModel: modelId } : {}),
            ...(thinkingLevel ? { thinkingLevel } : {}),
        });
        if (lockRouting !== undefined || modelId) {
            const lockedTarget = modelId ? `${providerId}:${modelId}` : providerId;
            hub.store.setRouting({
                lockedTarget,
                ...(lockRouting !== undefined ? { allowAgentPickEngine: !lockRouting } : {}),
            });
        }
        if (providerId === 'deepseek') {
            if (modelId)
                (0, deepseekMonitor_1.setSubagentModel)(modelId);
            if (thinkingLevel)
                (0, deepseekMonitor_1.setReasoningEffort)('subagent', thinkingLevel);
        }
        const state = hub.store.getState();
        return { success: true, state };
    });
    handle('hub:set-subagent-override', (subagentKey, policy) => {
        const hub = getHub();
        if (!hub)
            return { success: false, error: 'Hub runtime not initialized' };
        const state = hub.store.setSubagentOverride(subagentKey, policy);
        return { success: true, state };
    });
    // --- Hub channels (Contract UI v1 §1.4, UI v3 §1.3): online brand icons & provider controls ---
    const getNativeAppIconDataUrl = async () => {
        try {
            const getFileIcon = electron_1.app.getFileIcon;
            if (typeof getFileIcon !== 'function')
                return null;
            const icon = await getFileIcon.call(electron_1.app, process.execPath, { size: 'large' });
            const dataUrl = icon && typeof icon.toDataURL === 'function' ? icon.toDataURL() : '';
            return dataUrl && dataUrl.startsWith('data:') ? dataUrl : null;
        }
        catch {
            return null;
        }
    };
    const iconResolver = (0, iconResolver_1.createIconResolver)({
        getAppIcon: getNativeAppIconDataUrl,
    });
    handle('hub:get-icon', async (providerId, endpoint, theme) => {
        const dataUrl = await iconResolver.resolve(providerId, endpoint, theme);
        return { success: true, providerId, dataUrl };
    });
    handle('hub:set-provider-disabled', (providerId, disabled) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const targetProviderId = normalizeWbSourceId(providerId) ?? providerId;
        const state = hub.store.setProviderDisabled(targetProviderId, Boolean(disabled));
        return { success: true, state };
    });
    handle('hub:set-provider-priority', (payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const raw = payload && typeof payload === 'object' ? payload : {};
        const patch = {};
        if (typeof raw.enabled === 'boolean')
            patch.enabled = raw.enabled;
        if (Array.isArray(raw.order))
            patch.order = raw.order.filter((v) => typeof v === 'string');
        const state = hub.store.setProviderPriority(patch);
        if (typeof hub.broadcastState === 'function')
            hub.broadcastState(true);
        return { ok: true, success: true, providerPriority: state.providerPriority, state };
    });
    handle('hub:update-provider-config', (providerIdOrPayload, patchArg) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        let providerId = typeof providerIdOrPayload === 'string' ? providerIdOrPayload : '';
        let patch = patchArg;
        if (!providerId && providerIdOrPayload && typeof providerIdOrPayload === 'object') {
            const obj = providerIdOrPayload;
            providerId =
                typeof obj.providerId === 'string'
                    ? obj.providerId
                    : typeof obj.id === 'string'
                        ? obj.id
                        : typeof obj.sourceId === 'string'
                            ? obj.sourceId
                            : typeof obj.source === 'string'
                                ? obj.source
                                : '';
            patch = {
                ...(obj.apiKey !== undefined ? { apiKey: obj.apiKey } : {}),
                ...(obj.baseUrl !== undefined ? { baseUrl: obj.baseUrl } : {}),
            };
        }
        if (!providerId)
            return { success: false, error: 'provider_id_required' };
        providerId = normalizeWbSourceId(providerId) ?? providerId;
        const snapshot = hub.store.updateProviderConfig(providerId, patch ?? {});
        return {
            success: true,
            snapshot: typeof hub.getPublicSnapshot === 'function' ? hub.getPublicSnapshot() : snapshot,
        };
    });
    handle('hub:add-provider', (input) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const snapshot = hub.store.addProvider(input);
        return { success: true, snapshot: typeof hub.getPublicSnapshot === 'function' ? hub.getPublicSnapshot() : snapshot };
    });
    handle('hub:open-provider-login', async (providerIdOrPayload, optionsOrEdition) => {
        const payloadObj = providerIdOrPayload && typeof providerIdOrPayload === 'object'
            ? providerIdOrPayload
            : undefined;
        const rawProviderId = typeof providerIdOrPayload === 'string'
            ? providerIdOrPayload
            : typeof payloadObj?.providerId === 'string'
                ? payloadObj.providerId
                : typeof payloadObj?.id === 'string'
                    ? payloadObj.id
                    : typeof payloadObj?.sourceId === 'string'
                        ? payloadObj.sourceId
                        : typeof payloadObj?.source === 'string'
                            ? payloadObj.source
                            : '';
        const id = rawProviderId.trim().toLowerCase();
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const requestedEdition = payloadObj?.edition !== undefined
            ? payloadObj.edition
            : typeof optionsOrEdition === 'string'
                ? optionsOrEdition
                : optionsOrEdition && typeof optionsOrEdition === 'object'
                    ? optionsOrEdition.edition
                    : undefined;
        let stateEdition;
        try {
            stateEdition =
                hub?.store?.getState?.()?.workbuddy?.edition ??
                    hub?.store?.getPublicSnapshot?.()?.state?.workbuddy?.edition ??
                    hub?.getState?.()?.workbuddy?.edition ??
                    hub?.getPublicSnapshot?.()?.state?.workbuddy?.edition;
        }
        catch {
            stateEdition = undefined;
        }
        const edition = normalizeWorkbuddyEdition(requestedEdition ?? stateEdition ?? 'cn');
        const explicitSource = normalizeWbSourceId(payloadObj?.sourceId) ?? normalizeWbSourceId(payloadObj?.source);
        const rawCanonical = normalizeWbSourceId(rawProviderId);
        const virtualSourceId = explicitSource ?? (rawCanonical && id !== 'workbuddy' ? rawCanonical : null);
        if (virtualSourceId) {
            const sourceId = virtualSourceId;
            const sourceEdition = wbEditionForSource(sourceId);
            const hubDir = typeof hub?.hubDir === 'string' && hub.hubDir ? hub.hubDir : undefined;
            const profileDir = wbProfileDirFor(hub, sourceId);
            if (typeof hub?.store?.setWorkbuddyConfig === 'function') {
                try {
                    hub.store.setWorkbuddyConfig({ edition: sourceEdition }, sourceId);
                }
                catch {
                    /* best-effort source edition persist */
                }
            }
            const emitSourceFlash = (flashPayload) => {
                if (!hub)
                    return;
                const flashEvent = {
                    kind: flashPayload.kind,
                    provider: 'workbuddy',
                    providerId: sourceId,
                    sourceId,
                    edition: sourceEdition,
                    status: flashPayload.status,
                    text: flashPayload.message,
                    message: flashPayload.message,
                };
                try {
                    if (typeof hub.store?.emitFlash === 'function') {
                        hub.store.emitFlash(flashEvent);
                    }
                    else if (typeof hub.emitFlash === 'function') {
                        hub.emitFlash(flashEvent);
                    }
                }
                catch {
                    /* flash broadcast errors must not break silent login */
                }
            };
            const refreshAfterSourceLogin = () => {
                if (!hub)
                    return;
                try {
                    const driver = wbDriverFor(hub, sourceId);
                    if (typeof driver?.resetCredentialHealth === 'function') {
                        try {
                            const recheck = typeof cliSubagent_1.resolveCliBinary === 'function' ? (0, cliSubagent_1.resolveCliBinary)() : undefined;
                            if (recheck) {
                                if (recheck.version) {
                                    driver.resetCredentialHealth(Boolean(recheck.available), recheck.version);
                                }
                                else {
                                    driver.resetCredentialHealth(Boolean(recheck.available));
                                }
                            }
                        }
                        catch {
                            /* best-effort CLI recheck for this source only */
                        }
                    }
                    const nextAuth = (0, workbuddyProfiles_1.reconcileWorkbuddyAuthForProfile)(profileDir ?? '');
                    if (typeof hub.store?.setWorkbuddyConfig === 'function') {
                        hub.store.setWorkbuddyConfig({ edition: sourceEdition, auth: nextAuth }, sourceId);
                    }
                    if (typeof hub.broadcastState === 'function')
                        hub.broadcastState(true);
                    emitSourceFlash((0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(nextAuth.state)
                        ? {
                            kind: 'login_success',
                            status: 'success',
                            message: '✓ WorkBuddy 登录成功',
                        }
                        : {
                            kind: 'login_status',
                            status: 'error',
                            message: '登录未完成：未检测到有效的本地凭据',
                        });
                }
                catch {
                    /* CLI/health re-probe must not break silent login */
                }
            };
            const wbAuthService = hub?.workbuddyAuth;
            if (wbAuthService && typeof wbAuthService.login === 'function') {
                const forceReauth = payloadObj?.forceReauth === true ||
                    Boolean(optionsOrEdition &&
                        typeof optionsOrEdition === 'object' &&
                        optionsOrEdition.forceReauth === true);
                emitSourceFlash({
                    kind: 'login_status',
                    status: 'pending',
                    message: '正在验证 WorkBuddy 登录…',
                });
                let result;
                try {
                    result = await wbAuthService.login(sourceId, {
                        forceReauth,
                        openExternal: (u) => electron_1.shell.openExternal(u),
                    });
                }
                catch (error) {
                    const message = error instanceof Error ? error.message : 'login_failed';
                    emitSourceFlash({ kind: 'login_status', status: 'error', message });
                    return { ok: false, mode: 'failed', edition: sourceEdition, sourceId, error: message };
                }
                let auth;
                try {
                    auth = wbAuthService.getAuth?.(sourceId) ?? result?.auth;
                }
                catch {
                    auth = result?.auth;
                }
                if (typeof hub?.broadcastState === 'function')
                    hub.broadcastState(true);
                if (result?.ok === false) {
                    emitSourceFlash({
                        kind: 'login_status',
                        status: 'error',
                        message: result?.error || result?.message || 'WorkBuddy 登录失败或已取消',
                    });
                }
                else {
                    emitSourceFlash({
                        kind: 'login_success',
                        status: 'success',
                        message: '✓ WorkBuddy 登录成功',
                    });
                }
                return {
                    ok: result?.ok !== false,
                    mode: result?.mode ?? 'failed',
                    edition: sourceEdition,
                    sourceId,
                    ...(profileDir ? { profileDir } : {}),
                    ...(result?.loggedIn !== undefined ? { loggedIn: result.loggedIn } : {}),
                    ...(result?.alreadyLoggedIn !== undefined
                        ? { alreadyLoggedIn: result.alreadyLoggedIn }
                        : {}),
                    ...(result?.deduped !== undefined ? { deduped: result.deduped } : {}),
                    ...(result?.stagingCleaned !== undefined
                        ? { stagingCleaned: result.stagingCleaned }
                        : {}),
                    ...(result?.models !== undefined ? { models: result.models } : {}),
                    ...(result?.message ? { message: result.message } : {}),
                    ...(result?.error ? { error: result.error } : {}),
                    ...(auth !== undefined ? { auth } : {}),
                };
            }
            if (typeof cliSubagent_1.launchWorkbuddySilentLogin === 'function') {
                const result = (0, cliSubagent_1.launchWorkbuddySilentLogin)(sourceEdition, {
                    resolveBinary: cliSubagent_1.resolveCliBinary,
                    spawnImpl: node_child_process_1.spawn,
                    openExternal: (u) => electron_1.shell.openExternal(u),
                    sourceId,
                    ...(hubDir ? { hubDir } : {}),
                    ...(profileDir ? { profileDir } : {}),
                    onStatus: (info) => {
                        if (info.status === 'pending' || info.status === 'error') {
                            emitSourceFlash({
                                kind: 'login_status',
                                status: info.status,
                                message: info.message ||
                                    (info.status === 'pending' ? '正在跳转网页登录…' : 'WorkBuddy 登录失败或已取消'),
                            });
                        }
                    },
                    onComplete: (info) => {
                        if (info.loggedIn !== false) {
                            refreshAfterSourceLogin();
                        }
                    },
                });
                return {
                    ok: result.ok,
                    mode: result.mode,
                    edition: sourceEdition,
                    sourceId,
                    ...(profileDir ? { profileDir } : {}),
                    ...(result.loggedIn !== undefined ? { loggedIn: result.loggedIn } : {}),
                    ...(result.command ? { command: result.command } : {}),
                    ...(result.script ? { script: result.script } : {}),
                    ...(result.url ? { url: result.url } : {}),
                    ...(result.message ? { message: result.message } : {}),
                    ...(result.deduped ? { deduped: true } : {}),
                    ...(result.alreadyLoggedIn ? { alreadyLoggedIn: true } : {}),
                };
            }
            const virtualUrl = (0, iconResolver_1.getProviderLoginUrl)(sourceId, sourceEdition);
            if (!virtualUrl || !virtualUrl.startsWith('https://')) {
                return { ok: false, error: 'no_login_url' };
            }
            await electron_1.shell.openExternal(virtualUrl);
            return {
                ok: true,
                mode: 'browser_fallback',
                edition: sourceEdition,
                sourceId,
                ...(profileDir ? { profileDir } : {}),
                url: virtualUrl,
            };
        }
        if (id === 'workbuddy') {
            if (typeof hub?.store?.setWorkbuddyConfig === 'function') {
                try {
                    hub.store.setWorkbuddyConfig({ edition });
                }
                catch {
                    /* best-effort edition persist */
                }
            }
            const emitWorkbuddyFlash = (payload) => {
                if (!hub)
                    return;
                const flashEvent = {
                    kind: payload.kind,
                    provider: 'workbuddy',
                    providerId: 'workbuddy',
                    edition: payload.edition,
                    status: payload.status,
                    text: payload.message,
                    message: payload.message,
                };
                try {
                    if (typeof hub.store?.emitFlash === 'function') {
                        hub.store.emitFlash(flashEvent);
                    }
                    else if (typeof hub.emitFlash === 'function') {
                        hub.emitFlash(flashEvent);
                    }
                }
                catch {
                    /* flash broadcast errors must not break silent login */
                }
            };
            const refreshAfterLogin = (completedEdition) => {
                if (!hub)
                    return;
                try {
                    if (typeof hub.reprobeCli === 'function') {
                        hub.reprobeCli();
                    }
                    else if (typeof cliSubagent_1.resolveCliBinary === 'function') {
                        const recheck = (0, cliSubagent_1.resolveCliBinary)();
                        const health = hub.quota?.oauthCredits;
                        if (typeof health?.resetCredentialHealth === 'function') {
                            if (recheck?.version) {
                                health.resetCredentialHealth(Boolean(recheck?.available), recheck.version);
                            }
                            else {
                                health.resetCredentialHealth(Boolean(recheck?.available));
                            }
                        }
                    }
                    const legacySourceId = completedEdition === 'intl' ? WB_SOURCE_INTL : WB_SOURCE_CN;
                    const legacyProfileDir = wbProfileDirFor(hub, legacySourceId);
                    const nextAuth = (0, workbuddyProfiles_1.reconcileWorkbuddyAuthForProfile)(legacyProfileDir ?? '');
                    if (typeof hub.store?.setWorkbuddyConfig === 'function') {
                        hub.store.setWorkbuddyConfig({ edition: completedEdition, auth: nextAuth });
                    }
                    if (typeof hub.broadcastState === 'function')
                        hub.broadcastState(true);
                    emitWorkbuddyFlash((0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(nextAuth.state)
                        ? {
                            kind: 'login_success',
                            edition: completedEdition,
                            status: 'success',
                            message: '✓ WorkBuddy 登录成功',
                        }
                        : {
                            kind: 'login_status',
                            edition: completedEdition,
                            status: 'error',
                            message: '登录未完成：未检测到有效的本地凭据',
                        });
                }
                catch {
                    /* CLI/health re-probe must not break silent login */
                }
            };
            if (typeof cliSubagent_1.launchWorkbuddySilentLogin === 'function') {
                const result = (0, cliSubagent_1.launchWorkbuddySilentLogin)(edition, {
                    resolveBinary: cliSubagent_1.resolveCliBinary,
                    spawnImpl: node_child_process_1.spawn,
                    openExternal: (u) => electron_1.shell.openExternal(u),
                    onStatus: (info) => {
                        if (info.status === 'pending' || info.status === 'error') {
                            emitWorkbuddyFlash({
                                kind: 'login_status',
                                edition: info.edition,
                                status: info.status,
                                message: info.message ||
                                    (info.status === 'pending' ? '正在跳转网页登录…' : 'WorkBuddy 登录失败或已取消'),
                            });
                        }
                    },
                    onComplete: (info) => {
                        if (info.loggedIn !== false) {
                            refreshAfterLogin(info.edition);
                        }
                    },
                });
                return {
                    ok: result.ok,
                    mode: result.mode,
                    edition: result.edition,
                    ...(result.loggedIn !== undefined ? { loggedIn: result.loggedIn } : {}),
                    ...(result.deduped !== undefined ? { deduped: result.deduped } : {}),
                    ...(result.alreadyLoggedIn !== undefined ? { alreadyLoggedIn: result.alreadyLoggedIn } : {}),
                    ...(result.command ? { command: result.command } : {}),
                    ...(result.script ? { script: result.script } : {}),
                    ...(result.url ? { url: result.url } : {}),
                    ...(result.message ? { message: result.message } : {}),
                };
            }
        }
        const url = (0, iconResolver_1.getProviderLoginUrl)(rawProviderId, edition);
        if (!url || !url.startsWith('https://')) {
            return { ok: false, error: 'no_login_url' };
        }
        await electron_1.shell.openExternal(url);
        return {
            ok: true,
            ...(id === 'workbuddy' ? { mode: 'browser_fallback', edition } : {}),
            url,
        };
    });
    handle('hub:install-workbuddy-cli', async () => {
        const launch = launchWorkbuddyCliInstall();
        if (!launch.launched) {
            return { ok: false, success: false, error: 'spawn_failed' };
        }
        const hub = getHub();
        let cli;
        if (hub) {
            try {
                if (typeof hub.reprobeCli === 'function') {
                    cli = hub.reprobeCli();
                }
                else if (typeof cliSubagent_1.resolveCliBinary === 'function') {
                    cli = (0, cliSubagent_1.resolveCliBinary)();
                    const health = hub.quota?.oauthCredits;
                    if (typeof health?.resetCredentialHealth === 'function') {
                        health.resetCredentialHealth(Boolean(cli?.available), cli?.version);
                    }
                }
                if (typeof hub.broadcastState === 'function')
                    hub.broadcastState(true);
            }
            catch {
                /* CLI re-probe must not break one-click install */
            }
        }
        return { ok: true, success: true, launched: true, command: launch.command, ...(cli ? { cli } : {}) };
    });
    handle('hub:reconcile-workbuddy-credits', (input) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const payload = input && typeof input === 'object' ? input : {};
        const { sourceId, explicit } = resolveWbSourceFromPayload(hub, payload);
        const result = hub.quota.reconcileWorkbuddyCredits(payload, explicit ? sourceId : undefined);
        const driver = wbDriverFor(hub, sourceId);
        return {
            success: true,
            ...result,
            ...wbSourceMeta(sourceId),
            freeQuota: driver?.getFreeQuota?.(),
        };
    });
    handle('hub:workbuddy-snapshot', (selector) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const { sourceId } = resolveWbSourceFromPayload(hub, selector);
        const cliReady = safeHubCliReady(hub);
        const selected = wbSnapshotForHub(hub, sourceId, cliReady);
        const sources = {
            [WB_SOURCE_CN]: wbSnapshotForHub(hub, WB_SOURCE_CN, cliReady),
            [WB_SOURCE_INTL]: wbSnapshotForHub(hub, WB_SOURCE_INTL, cliReady),
        };
        return {
            success: true,
            ...selected,
            activeSource: activeWbSource(hub),
            sources,
        };
    });
    handle('hub:workbuddy-action', async (action, payload) => {
        const hub = getHub();
        if (!hub)
            return hubUnavailable;
        const body = payload && typeof payload === 'object' ? payload : {};
        const { sourceId, explicit: explicitSource } = resolveWbSourceFromPayload(hub, body);
        const meta = wbSourceMeta(sourceId);
        const cliReady = safeHubCliReady(hub);
        const driver = wbDriverFor(hub, sourceId);
        const modelsManager = wbModelsFor(hub, sourceId);
        const workbuddyAuth = hub?.workbuddyAuth;
        const readAuth = () => {
            try {
                const viaService = workbuddyAuth?.getAuth?.(sourceId);
                if (viaService !== undefined)
                    return viaService;
            }
            catch {
                /* fall through */
            }
            try {
                const state = hub?.store?.getState?.();
                return (state?.workbuddySources?.[sourceId]?.auth ??
                    (sourceId === 'workbuddy-cn' ? state?.workbuddy?.auth : undefined) ??
                    null);
            }
            catch {
                return null;
            }
        };
        const buildSuccess = () => {
            const call = (fn, fallback) => {
                try {
                    return typeof fn === 'function' ? fn() : fallback;
                }
                catch {
                    return fallback;
                }
            };
            return {
                success: true,
                ...meta,
                auth: call(() => readAuth(), null) ?? null,
                models: call(() => modelsManager?.getSnapshot?.(), null) ?? null,
                quad: call(() => driver?.getQuadState?.(), null) ?? null,
                credits: call(() => driver?.getData?.(), null) ?? null,
                freeQuota: call(() => driver?.getFreeQuota?.(), null) ?? null,
                freeQuotas: call(() => driver?.getFreeQuotas?.(), []) ?? [],
                freeQuotaAlerts: call(() => driver?.getFreeQuotaAlerts?.(), []) ?? [],
                cliReady,
            };
        };
        switch (action) {
            case 'login': {
                if (typeof workbuddyAuth?.login === 'function') {
                    const result = await workbuddyAuth.login(sourceId, {
                        forceReauth: body.forceReauth === true,
                        openExternal: (u) => electron_1.shell.openExternal(u),
                    });
                    try {
                        if (typeof hub?.broadcastState === 'function')
                            hub.broadcastState(true);
                    }
                    catch {
                        /* ignore */
                    }
                    const ok = result?.ok !== false;
                    return {
                        ...buildSuccess(),
                        success: ok,
                        ok,
                        result,
                        ...(result?.mode !== undefined ? { mode: result.mode } : {}),
                        ...(result?.loggedIn !== undefined ? { loggedIn: result.loggedIn } : {}),
                        ...(result?.alreadyLoggedIn !== undefined
                            ? { alreadyLoggedIn: result.alreadyLoggedIn }
                            : {}),
                        ...(result?.deduped !== undefined ? { deduped: result.deduped } : {}),
                        ...(result?.message ? { message: result.message } : {}),
                        ...(result?.error ? { error: result.error } : {}),
                    };
                }
                if (typeof cliSubagent_1.launchWorkbuddySilentLogin === 'function') {
                    const editionArg = (meta?.edition ?? 'cn');
                    const result = (0, cliSubagent_1.launchWorkbuddySilentLogin)(editionArg, {
                        resolveBinary: cliSubagent_1.resolveCliBinary,
                        spawnImpl: node_child_process_1.spawn,
                        openExternal: (u) => electron_1.shell.openExternal(u),
                        sourceId,
                        ...(hub?.hubDir ? { hubDir: hub.hubDir } : {}),
                        forceReauth: body.forceReauth === true,
                        onComplete: () => {
                            try {
                                if (typeof hub?.broadcastState === 'function')
                                    hub.broadcastState(true);
                            }
                            catch {
                                /* ignore */
                            }
                        },
                    });
                    return {
                        ...buildSuccess(),
                        success: result.ok,
                        ok: result.ok,
                        mode: result.mode,
                        ...(result.loggedIn !== undefined ? { loggedIn: result.loggedIn } : {}),
                        ...(result.alreadyLoggedIn !== undefined
                            ? { alreadyLoggedIn: result.alreadyLoggedIn }
                            : {}),
                        ...(result.deduped !== undefined ? { deduped: result.deduped } : {}),
                        ...(result.message ? { message: result.message } : {}),
                    };
                }
                return { ...buildSuccess(), success: false, error: 'workbuddy_auth_unavailable' };
            }
            case 'logout': {
                if (typeof workbuddyAuth?.logout !== 'function') {
                    return { ...buildSuccess(), success: false, error: 'workbuddy_auth_unavailable' };
                }
                const result = await workbuddyAuth.logout(sourceId);
                try {
                    if (typeof hub?.broadcastState === 'function')
                        hub.broadcastState(true);
                }
                catch {
                    /* ignore */
                }
                const ok = result?.ok !== false;
                return {
                    ...buildSuccess(),
                    success: ok,
                    ok,
                    result,
                    ...(result?.message ? { message: result.message } : {}),
                    ...(result?.error ? { error: result.error } : {}),
                };
            }
            case 'verify': {
                if (typeof workbuddyAuth?.probe !== 'function') {
                    return { ...buildSuccess(), success: false, error: 'workbuddy_auth_unavailable' };
                }
                const result = await workbuddyAuth.probe(sourceId);
                try {
                    if (typeof hub?.broadcastState === 'function')
                        hub.broadcastState(true);
                }
                catch {
                    /* ignore */
                }
                const ok = result?.ok !== false;
                return {
                    ...buildSuccess(),
                    success: ok,
                    ok,
                    result,
                    ...(result?.outcome ? { outcome: result.outcome } : {}),
                    ...(result?.error ? { error: result.error } : {}),
                };
            }
            case 'models-refresh':
                await modelsManager?.refresh?.();
                break;
            case 'models-select': {
                const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
                if (!modelId)
                    return { success: false, error: 'modelId is required' };
                modelsManager?.selectModel?.(modelId);
                if (typeof hub.store?.setWorkbuddyConfig === 'function') {
                    hub.store.setWorkbuddyConfig({ selectedModel: modelId }, sourceId);
                }
                break;
            }
            case 'models-override': {
                const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
                if (!modelId)
                    return { success: false, error: 'modelId is required' };
                const patch = body.patch && typeof body.patch === 'object' ? body.patch : body;
                modelsManager?.setOverride?.(modelId, patch);
                break;
            }
            case 'models-reset-override': {
                const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : undefined;
                modelsManager?.resetOverride?.(modelId);
                break;
            }
            case 'checkin-dismiss-today': {
                driver?.dismissCheckinToday?.();
                break;
            }
            case 'checkin-mark': {
                // Legacy action kept for safety: also dismisses locally (ignores claimSource).
                driver?.dismissCheckinToday?.();
                break;
            }
            case 'checkin-claim': {
                const res = await driver.claimViaApi(undefined, {
                    ...(typeof body.endpoint === 'string' ? { endpoint: body.endpoint } : {}),
                    ...(typeof body.token === 'string' ? { token: body.token } : {}),
                });
                return {
                    ...buildSuccess(),
                    success: res.ok,
                    result: res,
                };
            }
            case 'health-reset': {
                const installed = typeof body.cliInstalled === 'boolean' ? body.cliInstalled : cliReady;
                const version = typeof body.cliVersion === 'string' ? body.cliVersion : undefined;
                driver?.resetCredentialHealth?.(installed, version);
                break;
            }
            case 'reconcile': {
                const remainingCredits = typeof body.remainingCredits === 'number' && Number.isFinite(body.remainingCredits) && body.remainingCredits >= 0
                    ? body.remainingCredits
                    : undefined;
                const expiringAmount = typeof body.expiringAmount === 'number' && Number.isFinite(body.expiringAmount) && body.expiringAmount >= 0
                    ? body.expiringAmount
                    : undefined;
                const expiresAt = typeof body.expiresAt === 'string' && body.expiresAt ? body.expiresAt : undefined;
                const note = typeof body.note === 'string' ? body.note : undefined;
                const freeQuotaPercent = body.freeQuotaPercent === null
                    ? null
                    : typeof body.freeQuotaPercent === 'number' && Number.isFinite(body.freeQuotaPercent)
                        ? body.freeQuotaPercent
                        : undefined;
                hub.quota.reconcileWorkbuddyCredits({
                    ...(remainingCredits !== undefined ? { remainingCredits } : {}),
                    ...(freeQuotaPercent !== undefined ? { freeQuotaPercent } : {}),
                    ...(note !== undefined ? { note } : {}),
                }, explicitSource ? sourceId : undefined);
                if (expiringAmount !== undefined && expiresAt) {
                    const packages = [
                        { id: 'expiring', label: 'Expiring', remaining: expiringAmount, expiresAt },
                        ...(remainingCredits !== undefined && remainingCredits > expiringAmount
                            ? [{ id: 'base', label: 'Base', remaining: Number((remainingCredits - expiringAmount).toFixed(6)) }]
                            : []),
                    ];
                    driver?.setPackages?.(packages);
                }
                else if (remainingCredits !== undefined) {
                    driver?.setPackages?.([{ id: 'base', label: 'Base', remaining: remainingCredits }]);
                }
                break;
            }
            case 'free-quota-reset-day': {
                const modelId = typeof body.modelId === 'string' && body.modelId.trim()
                    ? body.modelId.trim()
                    : typeof body.id === 'string' && body.id.trim()
                        ? body.id.trim()
                        : undefined;
                const freeQuotas = driver?.resetFreeQuotaDay?.(modelId);
                const base = buildSuccess();
                return {
                    ...base,
                    modelId: modelId ?? '*',
                    ...(freeQuotas !== undefined ? { freeQuotas } : {}),
                };
            }
            case 'free-quota-override': {
                const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
                if (!modelId)
                    return { success: false, error: 'modelId is required' };
                const wantsClear = body.clear === true ||
                    body.remove === true ||
                    body.value === null ||
                    body.value === undefined;
                if (wantsClear && body.clear !== false && body.remove !== false) {
                    const cleared = driver?.clearFreeQuotaOverride?.(modelId);
                    return {
                        ...buildSuccess(),
                        modelId,
                        cleared: true,
                        freeQuota: cleared ?? null,
                    };
                }
                const unit = typeof body.unit === 'string' && body.unit.trim() ? body.unit.trim() : 'billable_tokens';
                const value = typeof body.value === 'number' ? body.value : Number(body.value);
                if (!Number.isFinite(value) || value <= 0) {
                    return { success: false, error: 'value must be a positive number' };
                }
                let freeQuota;
                try {
                    freeQuota = driver.setFreeQuotaOverride(modelId, unit, value);
                }
                catch (error) {
                    return { success: false, error: error instanceof Error ? error.message : 'override_failed' };
                }
                const base = buildSuccess();
                return {
                    ...base,
                    modelId,
                    freeQuota,
                };
            }
            case 'free-quota-inspect': {
                const inspection = driver?.getFreeQuotaFieldInspection?.() ?? {};
                return {
                    ...buildSuccess(),
                    inspection,
                };
            }
            default:
                return { success: false, error: `Unknown workbuddy action: ${String(action)}` };
        }
        return buildSuccess();
    });
}
//# sourceMappingURL=customIpc.js.map