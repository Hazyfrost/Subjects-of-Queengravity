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
exports.isProviderDisabled = exports.createDefaultTiersConfig = exports.createDefaultProvidersConfig = exports.HubStateStore = exports.MAX_PINNED_SLOTS = void 0;
exports.getWorkbuddySourceState = getWorkbuddySourceState;
exports.writeRuntimeFile = writeRuntimeFile;
exports.removeRuntimeFile = removeRuntimeFile;
/**
 * Hub persistent state + runtime discovery file (Contract v1 §1, §3).
 * Node stdlib only; no Electron imports.
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const node_crypto_1 = require("node:crypto");
const config_1 = require("./config");
Object.defineProperty(exports, "createDefaultProvidersConfig", { enumerable: true, get: function () { return config_1.createDefaultProvidersConfig; } });
Object.defineProperty(exports, "createDefaultTiersConfig", { enumerable: true, get: function () { return config_1.createDefaultTiersConfig; } });
const types_1 = require("./types");
const cliSubagent_1 = require("./drivers/cliSubagent");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const timezone_1 = require("./timezone");
const contextCompactor_1 = require("./contextCompactor");
const MAX_TASKS = 50;
const MAX_LOGS_PER_TASK = 200;
/** Contract UI v3.4 §2.3 — maximum pinned favorite providers (excluding Hub keystone). */
exports.MAX_PINNED_SLOTS = 6;
function iso(ms) {
    return new Date(ms).toISOString();
}
function createDefaultWorkbuddySourceState(sourceId) {
    const isIntl = sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL;
    return {
        enabled: true,
        edition: isIntl ? 'intl' : 'cn',
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: ['workbuddy-default', 'workbuddy-fast', 'workbuddy-deep'],
        maxTurns: 15,
        creditFuseLimit: 0,
        officialCredits: null,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'unconfigured',
        lastSyncAt: null,
        resetTimezone: isIntl ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL : timezone_1.DEFAULT_RESET_TIMEZONE_CN,
    };
}
function createDefaultState(now) {
    const cnState = createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    const intlState = createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
    return {
        version: 1,
        updatedAt: iso(now),
        routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
        deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
        workbuddy: cnState,
        workbuddySources: {
            [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: cnState,
            [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: intlState,
        },
        workbuddyActiveSource: workbuddyProfiles_1.WORKBUDDY_SOURCE_CN,
        providerSettings: {},
        cooldowns: {},
        quotas: {},
        tasks: [],
        ui: { pinnedSlots: ['deepseek'] },
        subagentOverrides: {},
        disabledProviders: [],
        providerPriority: { enabled: false, order: [] },
    };
}
function isObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}
function clampPinned(slots) {
    if (!Array.isArray(slots))
        return [];
    const seen = new Set();
    const out = [];
    for (const slot of slots) {
        if (typeof slot !== 'string' || !slot || seen.has(slot))
            continue;
        // The Subagent Hub keystone (Overview) is always slot 1 and never counts toward favorites.
        if (slot === 'overview')
            continue;
        seen.add(slot);
        out.push(slot);
        if (out.length >= exports.MAX_PINNED_SLOTS)
            break;
    }
    return out;
}
const SUBAGENT_OVERRIDE_MODES = [
    'inherit',
    'lock',
    'fixed',
    'free_then_cheap',
];
const SUBAGENT_DEFAULT_STRATEGIES = [
    'free_first',
    'free_then_cheap',
    'cheap_workhorse',
    'workbuddy_or_workhorse',
];
function isThinkingLevel(value) {
    return value === 'off' || value === 'low' || value === 'medium' || value === 'high';
}
function isSubagentDefaultStrategy(value) {
    return typeof value === 'string' && SUBAGENT_DEFAULT_STRATEGIES.includes(value);
}
/** Sanitize a persisted subagentOverrides map into a clean record. */
function sanitizeSubagentOverrides(raw) {
    const out = {};
    if (!isObject(raw))
        return out;
    for (const [key, value] of Object.entries(raw)) {
        if (typeof key !== 'string' || !key || !isObject(value))
            continue;
        const mode = value.mode;
        if (typeof mode !== 'string' || !SUBAGENT_OVERRIDE_MODES.includes(mode))
            continue;
        const policy = { mode: mode };
        if (typeof value.target === 'string')
            policy.target = value.target;
        if (isThinkingLevel(value.thinkingLevel))
            policy.thinkingLevel = value.thinkingLevel;
        out[key] = policy;
    }
    return out;
}
/** Sanitize a persisted subagentDefaults map into a clean record. */
function sanitizeSubagentDefaults(raw) {
    const out = {};
    if (!isObject(raw))
        return out;
    for (const [key, value] of Object.entries(raw)) {
        if (typeof key !== 'string' || !key || !isObject(value))
            continue;
        if (!isSubagentDefaultStrategy(value.strategy))
            continue;
        const policy = { strategy: value.strategy };
        if (isThinkingLevel(value.thinkingLevel))
            policy.thinkingLevel = value.thinkingLevel;
        out[key] = policy;
    }
    return out;
}
function sanitizeDisabledProviders(raw) {
    if (!Array.isArray(raw))
        return [];
    const seen = new Set();
    for (const item of raw) {
        if (typeof item === 'string' && item.trim())
            seen.add(item.trim());
    }
    return [...seen].sort();
}
const PROVIDER_PRIORITY_ALIAS_EXPANSIONS = {
    workbuddy: ['workbuddy-cn', 'workbuddy-intl'],
    workbuddy_cli: ['workbuddy-cn', 'workbuddy-intl'],
    'wb-cn': ['workbuddy-cn'],
    cn: ['workbuddy-cn'],
    'wb-intl': ['workbuddy-intl'],
    intl: ['workbuddy-intl'],
};
function sanitizeProviderPriorityOrder(raw) {
    if (!Array.isArray(raw))
        return [];
    const seen = new Set();
    const out = [];
    const push = (value) => {
        if (!value || seen.has(value))
            return;
        seen.add(value);
        out.push(value);
    };
    for (const item of raw) {
        if (typeof item !== 'string')
            continue;
        const trimmed = item.trim();
        if (!trimmed)
            continue;
        const lower = trimmed.toLowerCase();
        const expanded = PROVIDER_PRIORITY_ALIAS_EXPANSIONS[lower];
        if (expanded) {
            for (const key of expanded)
                push(key);
        }
        else if (lower === 'workbuddy-cn' || lower === 'workbuddy-intl') {
            push(lower);
        }
        else {
            push(trimmed);
        }
    }
    return out;
}
function sanitizeProviderPriority(raw) {
    if (!isObject(raw))
        return { enabled: false, order: [] };
    return {
        enabled: raw.enabled === true,
        order: sanitizeProviderPriorityOrder(raw.order),
    };
}
function sanitizeWorkbuddySourceState(raw, defaults, sourceId) {
    const out = {
        ...defaults,
        allowedAutoModels: [...defaults.allowedAutoModels],
        expiringSoon: defaults.expiringSoon.map((entry) => ({ ...entry })),
    };
    if (isObject(raw)) {
        for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
            if (raw[key] !== undefined) {
                out[key] = raw[key];
            }
        }
    }
    out.edition = (0, types_1.normalizeWorkbuddyEdition)(out.edition ?? defaults.edition);
    if (Array.isArray(out.allowedAutoModels)) {
        out.allowedAutoModels = out.allowedAutoModels.filter((m) => typeof m === 'string');
    }
    else {
        out.allowedAutoModels = [...defaults.allowedAutoModels];
    }
    if (!Array.isArray(out.expiringSoon))
        out.expiringSoon = [];
    out.resetTimezone = (0, timezone_1.normalizeResetTimezone)(out.resetTimezone, sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL : timezone_1.DEFAULT_RESET_TIMEZONE_CN);
    const permissionMode = (0, cliSubagent_1.normalizeWorkbuddyPermissionMode)(out.permissionMode);
    if (permissionMode)
        out.permissionMode = permissionMode;
    else
        delete out.permissionMode;
    // Contract P0 v1 §R3.3: legacy hub-state.json has no `auth`; preserve
    // legacy loggedIn and leave auth unset so index/httpRoutes can reconcile
    // strict local auth and persist it.
    const isLegacyWithoutAuth = isObject(raw) && !Object.prototype.hasOwnProperty.call(raw, 'auth');
    if (isLegacyWithoutAuth) {
        delete out.auth;
        out.loggedIn = raw.loggedIn === true;
        return out;
    }
    out.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(out.auth);
    out.loggedIn = (0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(out.auth.state);
    return out;
}
function ensureWorkbuddySources(state) {
    const existingSources = state.workbuddySources;
    const cnSource = existingSources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
    const intlSource = existingSources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL] ?? createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
    if (cnSource !== state.workbuddy) {
        Object.assign(state.workbuddy, cnSource);
    }
    state.workbuddySources = {
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: state.workbuddy,
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: intlSource,
    };
    state.workbuddyActiveSource =
        (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(state.workbuddyActiveSource) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    return state.workbuddySources;
}
/** Read per-source WorkBuddy state (legacy aliases and omitted ids resolve to CN). */
function getWorkbuddySourceState(state, sourceId) {
    const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    if (canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
        return state.workbuddySources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
    }
    return (state.workbuddySources?.[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL] ??
        createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL));
}
/** Merge a persisted (possibly older) state document onto defaults. */
function migrateState(raw, now) {
    const base = createDefaultState(now);
    if (!isObject(raw))
        return base;
    const state = base;
    if (isObject(raw.routing)) {
        if (typeof raw.routing.allowAgentPickEngine === 'boolean')
            state.routing.allowAgentPickEngine = raw.routing.allowAgentPickEngine;
        if (typeof raw.routing.lockedTarget === 'string')
            state.routing.lockedTarget = (0, types_1.normalizeLockedTarget)(raw.routing.lockedTarget);
        if (raw.routing.paidFamilyOrder === 'workbuddy_first' || raw.routing.paidFamilyOrder === 'api_first')
            state.routing.paidFamilyOrder = raw.routing.paidFamilyOrder;
        if (raw.routing.nativeTierFallbackMode === 'passthrough_with_warning' ||
            raw.routing.nativeTierFallbackMode === 'block')
            state.routing.nativeTierFallbackMode = raw.routing.nativeTierFallbackMode;
    }
    if (isObject(raw.deepseek)) {
        if (typeof raw.deepseek.selectedModel === 'string')
            state.deepseek.selectedModel = raw.deepseek.selectedModel;
        if (typeof raw.deepseek.thinkingLevel === 'string')
            state.deepseek.thinkingLevel = raw.deepseek.thinkingLevel;
        if (typeof raw.deepseek.balanceCny === 'number' || raw.deepseek.balanceCny === null)
            state.deepseek.balanceCny = raw.deepseek.balanceCny;
    }
    const rawWorkbuddySources = isObject(raw.workbuddySources) ? raw.workbuddySources : undefined;
    const findRawWorkbuddySource = (sourceId) => {
        if (!rawWorkbuddySources)
            return undefined;
        for (const [key, value] of Object.entries(rawWorkbuddySources)) {
            if ((0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(key) === sourceId && value !== undefined)
                return value;
        }
        return undefined;
    };
    const legacyWorkbuddyPresent = isObject(raw.workbuddy);
    const legacyWorkbuddy = legacyWorkbuddyPresent
        ? raw.workbuddy
        : {};
    const explicitCn = findRawWorkbuddySource(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    const cnSeed = {
        ...legacyWorkbuddy,
        ...(isObject(explicitCn) ? explicitCn : {}),
    };
    // One-time legacy migration: pre-dual-source state persisted a single
    // `workbuddy` object that could be `enabled: false` even when logged in.
    // Only apply while there is no explicit per-source CN state so later user
    // disables in `workbuddySources` are respected on subsequent loads.
    if (legacyWorkbuddyPresent &&
        !isObject(explicitCn) &&
        legacyWorkbuddy.loggedIn === true &&
        cnSeed.enabled !== true) {
        cnSeed.enabled = true;
    }
    const cnState = sanitizeWorkbuddySourceState(cnSeed, createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN), workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    const explicitIntl = findRawWorkbuddySource(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
    const intlState = sanitizeWorkbuddySourceState(isObject(explicitIntl) ? explicitIntl : undefined, createDefaultWorkbuddySourceState(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL), workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
    state.workbuddySources = {
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: cnState,
        [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: intlState,
    };
    // Legacy `workbuddy` mirrors CN for backward compatibility.
    state.workbuddy = cnState;
    state.workbuddyActiveSource =
        (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(raw.workbuddyActiveSource) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    if (isObject(raw.providerSettings))
        state.providerSettings = raw.providerSettings;
    if (isObject(raw.cooldowns))
        state.cooldowns = raw.cooldowns;
    if (isObject(raw.quotas))
        state.quotas = raw.quotas;
    if (Array.isArray(raw.tasks)) {
        let recoveredOrphan = false;
        state.tasks = raw.tasks
            .filter((task) => isObject(task) && typeof task.taskId === 'string')
            .map((task) => {
            // Boot recovery: anything still queued/running was orphaned by the previous process.
            let recovered = task;
            if (task.status === 'queued' || task.status === 'running') {
                recoveredOrphan = true;
                recovered = { ...task, status: 'interrupted', updatedAt: iso(now), endedAt: iso(now) };
            }
            // Zero-body history guard for previously persisted records.
            return (0, contextCompactor_1.sanitizeZeroBodyPayload)(recovered);
        })
            .slice(-MAX_TASKS);
        // Crashed tasks must not leave stale deducted credits behind.
        if (recoveredOrphan) {
            state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN].activeTaskSpentCredits = 0;
            state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL].activeTaskSpentCredits = 0;
            state.workbuddy = state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN];
        }
    }
    if (isObject(raw.ui) && Array.isArray(raw.ui.pinnedSlots)) {
        state.ui.pinnedSlots = clampPinned(raw.ui.pinnedSlots);
    }
    const migratedOverrides = sanitizeSubagentOverrides(raw.subagentOverrides);
    const migratedDefaults = sanitizeSubagentDefaults(raw.subagentDefaults);
    for (const [key, policy] of Object.entries(migratedOverrides)) {
        if (policy.mode === 'free_then_cheap') {
            const def = { strategy: 'free_then_cheap' };
            if (policy.thinkingLevel)
                def.thinkingLevel = policy.thinkingLevel;
            migratedDefaults[key] = def;
            delete migratedOverrides[key];
        }
        else if (policy.mode === 'fixed') {
            const normalized = { mode: 'lock' };
            if (policy.target !== undefined)
                normalized.target = policy.target;
            if (policy.thinkingLevel !== undefined)
                normalized.thinkingLevel = policy.thinkingLevel;
            migratedOverrides[key] = normalized;
        }
    }
    state.subagentOverrides = migratedOverrides;
    if (Object.keys(migratedDefaults).length > 0)
        state.subagentDefaults = migratedDefaults;
    else
        delete state.subagentDefaults;
    state.disabledProviders = sanitizeDisabledProviders(raw.disabledProviders);
    state.providerPriority = sanitizeProviderPriority(raw.providerPriority);
    state.updatedAt = iso(now);
    return state;
}
function writeJsonAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, file);
    }
    finally {
        if (fs.existsSync(temporary))
            fs.unlinkSync(temporary);
    }
}
const WORKBUDDY_SOURCE_STATE_KEYS = [
    'enabled',
    'edition',
    'loggedIn',
    'auth',
    'selectedModel',
    'allowAutoModelSwitch',
    'autoSwitchScope',
    'allowedAutoModels',
    'maxTurns',
    'creditFuseLimit',
    'officialCredits',
    'activeTaskSpentCredits',
    'expiringSoon',
    'quotaSource',
    'lastSyncAt',
    'freeQuota',
    'credentialHealth',
    'resetTimezone',
    'permissionMode',
];
function normalizedSubagentOverrides(raw) {
    const clean = sanitizeSubagentOverrides(raw ?? {});
    return Object.keys(clean)
        .sort()
        .map((key) => [key, clean[key]]);
}
function normalizedSubagentDefaults(raw) {
    const clean = sanitizeSubagentDefaults(raw ?? {});
    return Object.keys(clean)
        .sort()
        .map((key) => [key, clean[key]]);
}
/** Canonical fingerprint of the schema-relevant slice of state. */
function schemaFingerprint(state, providers) {
    return JSON.stringify({
        routing: state.routing,
        workbuddy: {
            enabled: state.workbuddy.enabled,
            selectedModel: state.workbuddy.selectedModel,
            allowAutoModelSwitch: state.workbuddy.allowAutoModelSwitch,
            allowedAutoModels: state.workbuddy.allowedAutoModels,
        },
        workbuddySources: state.workbuddySources
            ? {
                [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: {
                    enabled: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN].enabled,
                    selectedModel: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN].selectedModel,
                    allowAutoModelSwitch: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN].allowAutoModelSwitch,
                    allowedAutoModels: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_CN].allowedAutoModels,
                },
                [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: {
                    enabled: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL].enabled,
                    selectedModel: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL].selectedModel,
                    allowAutoModelSwitch: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL].allowAutoModelSwitch,
                    allowedAutoModels: state.workbuddySources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL].allowedAutoModels,
                },
            }
            : undefined,
        cooldowns: Object.keys(state.cooldowns).sort(),
        providers: providers.map((p) => `${p.id}:${p.configured ? 1 : 0}`).sort(),
        subagentOverrides: normalizedSubagentOverrides(state.subagentOverrides),
        subagentDefaults: normalizedSubagentDefaults(state.subagentDefaults),
        disabledProviders: [...(state.disabledProviders ?? [])].sort(),
    });
}
class HubStateStore {
    constructor(options) {
        this.revision = 0;
        this.stateListeners = new Set();
        this.schemaListeners = new Set();
        this.flashListeners = new Set();
        this.watcher = null;
        this.disposed = false;
        this.hubDir = path.join(options.dataDir, 'hub');
        this.statePath = path.join(this.hubDir, 'hub-state.json');
        this.now = options.now ?? Date.now;
        this.loadCustomModels = options.loadCustomModels;
        this.env = options.env;
        this.cliReady = options.cliReady === true;
        this.compactionOverride = options.compaction;
        (0, config_1.ensureHubConfigFiles)(this.hubDir);
        try {
            (0, workbuddyProfiles_1.migrateLegacyWorkbuddyStateFiles)(this.hubDir);
        }
        catch {
            /* best-effort legacy per-source file copy */
        }
        this.configs = (0, config_1.loadHubConfigs)(this.hubDir);
        this.compaction = (0, contextCompactor_1.normalizeCompactionConfig)({ ...this.configs.compaction, ...(this.compactionOverride ?? {}) }, (0, contextCompactor_1.createDefaultCompactionConfig)());
        this.state = this.loadState();
        this.visible = this.computeVisible();
        this.fingerprint = schemaFingerprint(this.state, this.visible);
        if (options.watch) {
            this.watcher = (0, config_1.watchHubConfigs)(this.hubDir, () => this.reloadConfigs());
        }
    }
    loadState() {
        let raw;
        try {
            raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
        }
        catch {
            raw = undefined;
        }
        const state = migrateState(raw, this.now());
        this.persist(state);
        return state;
    }
    persist(state) {
        try {
            writeJsonAtomic(this.statePath, state);
        }
        catch {
            /* persistence failures must not crash the hub */
        }
    }
    computeVisible() {
        return (0, config_1.getVisibleProviders)(this.configs.providers, {
            env: this.env,
            loadCustomModels: this.loadCustomModels,
            cliReady: this.cliReady,
        });
    }
    commit(mutate) {
        mutate(this.state);
        this.state.updatedAt = iso(this.now());
        this.persist(this.state);
        this.flush();
        return this.state;
    }
    /** Emit state + schema-dirty notifications synchronously to all listeners. */
    flush() {
        if (this.disposed)
            return;
        this.revision += 1;
        const snapshot = this.getPublicSnapshot();
        for (const fn of this.stateListeners) {
            try {
                fn(snapshot);
            }
            catch {
                /* listener errors are isolated */
            }
        }
        const next = schemaFingerprint(this.state, this.visible);
        if (next !== this.fingerprint) {
            this.fingerprint = next;
            for (const fn of this.schemaListeners) {
                try {
                    fn('state', snapshot);
                }
                catch {
                    /* isolated */
                }
            }
        }
    }
    getState() {
        return this.state;
    }
    getConfigs() {
        return this.configs;
    }
    getCompactionConfig() {
        return { ...this.compaction };
    }
    setCompactionConfig(patch) {
        this.compaction = (0, contextCompactor_1.normalizeCompactionConfig)({ ...this.compaction, ...(patch ?? {}) });
        this.flush();
        return { ...this.compaction };
    }
    getVisibleProviders() {
        return this.visible;
    }
    /** Contract UI v3.6 §2 — refresh CLI readiness after login/re-probe. */
    setCliReady(ready) {
        const next = Boolean(ready);
        if (next === this.cliReady)
            return false;
        this.cliReady = next;
        this.visible = this.computeVisible();
        this.flush();
        return true;
    }
    buildWorkbuddySourceSnapshot(sourceId) {
        const sourceState = getWorkbuddySourceState(this.state, sourceId);
        const provider = this.configs.providers.providers.find((p) => p.id === sourceId);
        const edition = (0, workbuddyProfiles_1.editionForSourceId)(sourceId);
        const resetTimezone = (0, timezone_1.normalizeResetTimezone)(sourceState.resetTimezone ?? provider?.resetTimezone, edition === 'intl' ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL : timezone_1.DEFAULT_RESET_TIMEZONE_CN);
        let safeConfig;
        if (provider) {
            const { apiKey: _apiKey, apiKeyEnc: _apiKeyEnc, ...rest } = provider;
            const cleaned = { ...rest };
            if (cleaned.api_key_ref?.startsWith('inline:'))
                delete cleaned.api_key_ref;
            safeConfig = cleaned;
        }
        return {
            providerId: sourceId,
            label: provider?.label ?? (0, workbuddyProfiles_1.labelForWorkbuddySource)(sourceId),
            edition,
            loggedIn: sourceState.loggedIn ?? false,
            profileDir: (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(this.hubDir, sourceId),
            profileIsolated: true,
            resetTimezone,
            selectedModel: sourceState.selectedModel,
            ...(safeConfig ? { config: safeConfig } : {}),
            ...(sourceState.freeQuota ? { freeQuota: sourceState.freeQuota } : {}),
            ...(sourceState.credentialHealth ? { credentialHealth: sourceState.credentialHealth } : {}),
        };
    }
    getPublicSnapshot(deepseekStats) {
        return {
            version: 1,
            revision: this.revision,
            state: this.state,
            providers: this.visible,
            tiers: this.configs.tiers.tiers,
            cliReady: this.cliReady,
            ...(deepseekStats !== undefined ? { deepseekStats } : {}),
            compaction: { ...this.compaction },
            workbuddyActiveSource: (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(this.state.workbuddyActiveSource) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN,
            workbuddySources: {
                [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: this.buildWorkbuddySourceSnapshot(workbuddyProfiles_1.WORKBUDDY_SOURCE_CN),
                [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: this.buildWorkbuddySourceSnapshot(workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL),
            },
        };
    }
    setRouting(patch) {
        return this.commit((state) => {
            if (typeof patch.allowAgentPickEngine === 'boolean')
                state.routing.allowAgentPickEngine = patch.allowAgentPickEngine;
            if (typeof patch.lockedTarget === 'string')
                state.routing.lockedTarget = (0, types_1.normalizeLockedTarget)(patch.lockedTarget);
            if (patch.paidFamilyOrder === 'workbuddy_first' || patch.paidFamilyOrder === 'api_first')
                state.routing.paidFamilyOrder = patch.paidFamilyOrder;
            if (patch.nativeTierFallbackMode === 'passthrough_with_warning' ||
                patch.nativeTierFallbackMode === 'block')
                state.routing.nativeTierFallbackMode = patch.nativeTierFallbackMode;
        });
    }
    getWorkbuddyActiveSource() {
        return (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(this.state.workbuddyActiveSource) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
    }
    getWorkbuddySourceState(sourceId) {
        return getWorkbuddySourceState(this.state, sourceId);
    }
    setWorkbuddyActiveSource(sourceId) {
        return this.commit((state) => {
            ensureWorkbuddySources(state);
            state.workbuddyActiveSource = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(sourceId) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
        });
    }
    setWorkbuddyConfig(patch, sourceIdOrOptions) {
        return this.commit((state) => {
            const sources = ensureWorkbuddySources(state);
            let selector;
            let patchSelectedSource = false;
            if (typeof sourceIdOrOptions === 'string') {
                selector = sourceIdOrOptions;
            }
            else if (isObject(sourceIdOrOptions)) {
                selector =
                    sourceIdOrOptions.sourceId ??
                        sourceIdOrOptions.providerId ??
                        sourceIdOrOptions.source ??
                        sourceIdOrOptions.edition;
            }
            if (selector === undefined) {
                const patchSelector = patch.sourceId ?? patch.providerId ?? patch.source;
                if (patchSelector !== undefined) {
                    selector = patchSelector;
                    patchSelectedSource = true;
                }
            }
            const canonical = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(selector) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN;
            const target = sources[canonical];
            const cleanPatch = {};
            for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
                const value = patch[key];
                if (value !== undefined) {
                    cleanPatch[key] = value;
                }
            }
            if (cleanPatch.edition !== undefined) {
                cleanPatch.edition = (0, types_1.normalizeWorkbuddyEdition)(cleanPatch.edition);
            }
            if (cleanPatch.allowedAutoModels !== undefined) {
                cleanPatch.allowedAutoModels = Array.isArray(cleanPatch.allowedAutoModels)
                    ? cleanPatch.allowedAutoModels.filter((m) => typeof m === 'string')
                    : [];
            }
            if (cleanPatch.resetTimezone !== undefined) {
                cleanPatch.resetTimezone = (0, timezone_1.normalizeResetTimezone)(cleanPatch.resetTimezone, canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
                    ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
                    : timezone_1.DEFAULT_RESET_TIMEZONE_CN);
            }
            if (cleanPatch.loggedIn === true && cleanPatch.enabled === undefined) {
                cleanPatch.enabled = true;
            }
            // Contract P0 v1 §R3.2 — auth is authoritative; loggedIn is always derived.
            const authPatched = cleanPatch.auth !== undefined;
            const loggedInPatched = cleanPatch.loggedIn !== undefined;
            delete cleanPatch.auth;
            delete cleanPatch.loggedIn;
            Object.assign(target, cleanPatch);
            if (authPatched) {
                target.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(patch.auth);
            }
            else if (loggedInPatched) {
                if (patch.loggedIn === true) {
                    target.auth = { state: 'unverified_local', verifiedAt: null };
                }
                else {
                    const existingState = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(target.auth).state;
                    if (existingState !== 'auth_expired' && existingState !== 'account_restricted') {
                        target.auth = { state: 'disconnected', verifiedAt: null };
                    }
                    else {
                        target.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(target.auth);
                    }
                }
            }
            else if (target.auth !== undefined) {
                target.auth = (0, workbuddyProfiles_1.normalizeWorkbuddyAuthInfo)(target.auth);
            }
            if (target.auth !== undefined) {
                target.loggedIn = (0, workbuddyProfiles_1.isWorkbuddyAuthLoggedIn)(target.auth.state);
            }
            if (canonical === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
                if (state.workbuddy !== target) {
                    Object.assign(state.workbuddy, target);
                }
                state.workbuddySources = {
                    [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: state.workbuddy,
                    [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: sources[workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL],
                };
            }
            else {
                state.workbuddySources = {
                    [workbuddyProfiles_1.WORKBUDDY_SOURCE_CN]: state.workbuddy,
                    [workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL]: target,
                };
            }
            if (patchSelectedSource) {
                state.workbuddyActiveSource = canonical;
            }
            if (isObject(sourceIdOrOptions) && sourceIdOrOptions.setActive === true) {
                state.workbuddyActiveSource = canonical;
            }
        });
    }
    setProviderSetting(providerId, patch) {
        return this.commit((state) => {
            const current = state.providerSettings[providerId] ?? {};
            state.providerSettings[providerId] = { ...current, ...patch };
        });
    }
    setPinnedSlots(slots) {
        return this.commit((state) => {
            state.ui.pinnedSlots = clampPinned(slots);
        });
    }
    /** Atomically update a provider's credential/endpoint, reload configs, and return the public snapshot. */
    updateProviderConfig(providerId, patch) {
        (0, config_1.updateProviderConfigInFile)(this.hubDir, providerId, patch);
        this.reloadConfigs();
        return this.getPublicSnapshot();
    }
    /** Atomically append a new custom provider, reload configs, and return the public snapshot. */
    addProvider(input) {
        (0, config_1.addProviderToConfigFile)(this.hubDir, input);
        this.reloadConfigs();
        return this.getPublicSnapshot();
    }
    /** Enable or disable a provider, maintaining a deduplicated sorted list. */
    setProviderDisabled(providerId, disabled) {
        const id = typeof providerId === 'string' ? providerId.trim() : '';
        if (!id)
            return this.state;
        return this.commit((state) => {
            const set = new Set(state.disabledProviders ?? []);
            if (disabled)
                set.add(id);
            else
                set.delete(id);
            state.disabledProviders = [...set].sort();
        });
    }
    /** Update the user-defined subagent provider priority order and enabled flag. */
    setProviderPriority(patch) {
        return this.commit((state) => {
            const current = sanitizeProviderPriority(state.providerPriority);
            const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled;
            const nextOrder = patch.order !== undefined ? sanitizeProviderPriorityOrder(patch.order) : current.order;
            state.providerPriority = { enabled: nextEnabled, order: nextOrder };
        });
    }
    /** Set or clear a per-subagent model override policy. */
    setSubagentOverride(subagentKey, policy) {
        return this.commit((state) => {
            if (!subagentKey)
                return;
            if (!state.subagentOverrides)
                state.subagentOverrides = {};
            if (policy == null || policy.mode === 'inherit') {
                delete state.subagentOverrides[subagentKey];
                if (state.subagentDefaults) {
                    delete state.subagentDefaults[subagentKey];
                    if (Object.keys(state.subagentDefaults).length === 0)
                        delete state.subagentDefaults;
                }
                return;
            }
            if (policy.mode === 'free_then_cheap') {
                delete state.subagentOverrides[subagentKey];
                const clean = { strategy: 'free_then_cheap' };
                if (isThinkingLevel(policy.thinkingLevel))
                    clean.thinkingLevel = policy.thinkingLevel;
                if (!state.subagentDefaults)
                    state.subagentDefaults = {};
                state.subagentDefaults[subagentKey] = clean;
                return;
            }
            if (policy.mode === 'lock' || policy.mode === 'fixed') {
                const clean = { mode: 'lock' };
                if (typeof policy.target === 'string')
                    clean.target = policy.target;
                if (isThinkingLevel(policy.thinkingLevel))
                    clean.thinkingLevel = policy.thinkingLevel;
                state.subagentOverrides[subagentKey] = clean;
                if (state.subagentDefaults) {
                    delete state.subagentDefaults[subagentKey];
                    if (Object.keys(state.subagentDefaults).length === 0)
                        delete state.subagentDefaults;
                }
            }
        });
    }
    /** Set or clear a per-subagent default routing strategy. */
    setSubagentDefault(subagentKey, policy) {
        return this.commit((state) => {
            if (!subagentKey)
                return;
            if (policy == null) {
                if (state.subagentDefaults) {
                    delete state.subagentDefaults[subagentKey];
                    if (Object.keys(state.subagentDefaults).length === 0)
                        delete state.subagentDefaults;
                }
                return;
            }
            if (!isSubagentDefaultStrategy(policy.strategy))
                return;
            const clean = { strategy: policy.strategy };
            if (isThinkingLevel(policy.thinkingLevel))
                clean.thinkingLevel = policy.thinkingLevel;
            if (!state.subagentDefaults)
                state.subagentDefaults = {};
            state.subagentDefaults[subagentKey] = clean;
        });
    }
    setCooldown(nodeKey, entry) {
        return this.commit((state) => {
            state.cooldowns[nodeKey] = entry;
        });
    }
    clearExpiredCooldowns() {
        const now = this.now();
        let changed = false;
        for (const [key, entry] of Object.entries(this.state.cooldowns)) {
            const until = Date.parse(entry.until);
            if (!Number.isFinite(until) || until <= now) {
                delete this.state.cooldowns[key];
                changed = true;
            }
        }
        if (changed)
            this.commit(() => undefined);
        return changed;
    }
    isCoolingDown(nodeKey) {
        const entry = this.state.cooldowns[nodeKey];
        if (!entry)
            return false;
        const until = Date.parse(entry.until);
        return Number.isFinite(until) && until > this.now();
    }
    updateQuota(snapshot) {
        return this.commit((state) => {
            state.quotas[snapshot.providerId] = snapshot;
            if (snapshot.providerId === 'deepseek' &&
                typeof snapshot.balance === 'number' &&
                Number.isFinite(snapshot.balance)) {
                state.deepseek.balanceCny = snapshot.balance;
            }
        });
    }
    /** Contract UI v3.6 §2 — atomically sync live DeepSeek balance into state + quotas. */
    syncDeepseekBalance(balanceCny, patch = {}) {
        return this.commit((state) => {
            const hasBalance = typeof balanceCny === 'number' && Number.isFinite(balanceCny);
            if (hasBalance)
                state.deepseek.balanceCny = balanceCny;
            if (!hasBalance && patch.balance === undefined)
                return;
            const prev = state.quotas.deepseek;
            const next = {
                ...(prev ?? {}),
                providerId: 'deepseek',
                driver: patch.driver ?? prev?.driver ?? 'balance_api',
                status: patch.status ?? prev?.status ?? 'ok',
                source: patch.source ?? prev?.source ?? 'deepseek_monitor',
                currency: patch.currency ?? prev?.currency ?? 'CNY',
                updatedAt: patch.updatedAt ?? new Date(this.now()).toISOString(),
                ...(hasBalance ? { balance: balanceCny } : {}),
                ...(patch.balance !== undefined ? { balance: patch.balance } : {}),
            };
            state.quotas.deepseek = next;
        });
    }
    upsertTask(task) {
        return this.commit((state) => {
            const index = state.tasks.findIndex((t) => t.taskId === task.taskId);
            // Contract UI v3.6 §1 zero-body history guard: omit messages, raw tool
            // outputs and oversized stream-json chunks from persisted task history.
            const sanitized = (0, contextCompactor_1.sanitizeZeroBodyPayload)(task);
            const logs = Array.isArray(sanitized.logs)
                ? sanitized.logs
                    .map((line) => (0, contextCompactor_1.sanitizeHistoryLogLine)(line))
                    .filter((line) => line !== null)
                    .slice(-MAX_LOGS_PER_TASK)
                : [];
            const trimmed = { ...sanitized, logs };
            if (index < 0)
                state.tasks.push(trimmed);
            else
                state.tasks[index] = trimmed;
            if (state.tasks.length > MAX_TASKS)
                state.tasks = state.tasks.slice(-MAX_TASKS);
        });
    }
    appendTaskLog(taskId, line) {
        const task = this.state.tasks.find((t) => t.taskId === taskId);
        if (!task)
            return;
        const sanitizedLine = (0, contextCompactor_1.sanitizeHistoryLogLine)(line);
        if (sanitizedLine === null)
            return;
        task.logs.push(sanitizedLine);
        if (task.logs.length > MAX_LOGS_PER_TASK)
            task.logs = task.logs.slice(-MAX_LOGS_PER_TASK);
        task.updatedAt = iso(this.now());
        this.persist(this.state);
        this.flush();
    }
    emitFlash(event) {
        const full = { ...event, timestamp: this.now() };
        for (const fn of this.flashListeners) {
            try {
                fn(full);
            }
            catch {
                /* isolated */
            }
        }
        return full;
    }
    reloadConfigs() {
        try {
            this.configs = (0, config_1.loadHubConfigs)(this.hubDir);
            this.compaction = (0, contextCompactor_1.normalizeCompactionConfig)({
                ...this.configs.compaction,
                ...(this.compactionOverride ?? {}),
            });
            this.visible = this.computeVisible();
            this.flush();
        }
        catch {
            /* keep previous configs on reload failure */
        }
    }
    onStateChange(fn) {
        this.stateListeners.add(fn);
        return () => this.stateListeners.delete(fn);
    }
    onSchemaDirty(fn) {
        this.schemaListeners.add(fn);
        return () => this.schemaListeners.delete(fn);
    }
    onFlash(fn) {
        this.flashListeners.add(fn);
        return () => this.flashListeners.delete(fn);
    }
    dispose() {
        this.disposed = true;
        this.watcher?.close();
        this.watcher = null;
        this.stateListeners.clear();
        this.schemaListeners.clear();
        this.flashListeners.clear();
    }
}
exports.HubStateStore = HubStateStore;
// ───────────────────────────── runtime.json ─────────────────────────────
function lstatOrNull(file) {
    try {
        return fs.lstatSync(file);
    }
    catch {
        return null;
    }
}
/** Atomically write runtime.json (mode 0o600). Rejects symlinked targets. */
function writeRuntimeFile(hubDir, info) {
    const file = path.join(hubDir, 'runtime.json');
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    const existing = lstatOrNull(file);
    if (existing && existing.isSymbolicLink())
        throw new Error('Refusing to write runtime.json: symlink detected');
    const temporary = `${file}.${process.pid}.${(0, node_crypto_1.randomUUID)()}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(info, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, file);
    }
    finally {
        if (fs.existsSync(temporary))
            fs.unlinkSync(temporary);
    }
    return file;
}
/** Remove runtime.json only when it belongs to `instance` (or when no instance is given). */
function removeRuntimeFile(hubDir, instance) {
    const file = path.join(hubDir, 'runtime.json');
    const stat = lstatOrNull(file);
    if (!stat || stat.isSymbolicLink())
        return;
    if (instance) {
        try {
            const current = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (current.instance && current.instance !== instance)
                return;
        }
        catch {
            return;
        }
    }
    try {
        fs.unlinkSync(file);
    }
    catch {
        /* already gone */
    }
}
var types_2 = require("./types");
Object.defineProperty(exports, "isProviderDisabled", { enumerable: true, get: function () { return types_2.isProviderDisabled; } });
//# sourceMappingURL=stateStore.js.map