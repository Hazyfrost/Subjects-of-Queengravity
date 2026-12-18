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
exports.HubConfigError = exports.normalizeCompactionConfig = exports.createDefaultCompactionConfig = void 0;
exports.setSafeStorageProvider = setSafeStorageProvider;
exports.isSafeStorageAvailable = isSafeStorageAvailable;
exports.encryptApiKey = encryptApiKey;
exports.decryptApiKey = decryptApiKey;
exports.createDefaultProvidersConfig = createDefaultProvidersConfig;
exports.createDefaultTiersConfig = createDefaultTiersConfig;
exports.ensureHubConfigFiles = ensureHubConfigFiles;
exports.loadHubConfigs = loadHubConfigs;
exports.resolveProviderApiKey = resolveProviderApiKey;
exports.getVisibleProviders = getVisibleProviders;
exports.updateProviderConfigInFile = updateProviderConfigInFile;
exports.addProviderToConfigFile = addProviderToConfigFile;
exports.watchHubConfigs = watchHubConfigs;
/**
 * Hub configuration: default providers/tiers, loading, API-key resolution,
 * visible-provider projection, and debounced file watching (Contract v1 §3, v2 §4).
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const contextCompactor_1 = require("./contextCompactor");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const timezone_1 = require("./timezone");
var contextCompactor_2 = require("./contextCompactor");
Object.defineProperty(exports, "createDefaultCompactionConfig", { enumerable: true, get: function () { return contextCompactor_2.createDefaultCompactionConfig; } });
Object.defineProperty(exports, "normalizeCompactionConfig", { enumerable: true, get: function () { return contextCompactor_2.normalizeCompactionConfig; } });
class HubConfigError extends Error {
    constructor(code, message, status = 400) {
        super(message);
        this.name = 'HubConfigError';
        this.code = code;
        this.status = status;
    }
}
exports.HubConfigError = HubConfigError;
let safeStorageProvider = null;
/** Override the Electron safeStorage adapter for headless tests (pass null to restore auto-detection). */
function setSafeStorageProvider(provider) {
    safeStorageProvider = provider;
}
function getSafeStorage() {
    if (safeStorageProvider)
        return safeStorageProvider;
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const electron = require('electron');
        const safeStorage = electron?.safeStorage;
        if (safeStorage &&
            typeof safeStorage.isEncryptionAvailable === 'function' &&
            typeof safeStorage.encryptString === 'function' &&
            typeof safeStorage.decryptString === 'function') {
            return safeStorage;
        }
    }
    catch {
        /* headless/non-Electron runtime */
    }
    return undefined;
}
/** True when Electron's OS-backed safeStorage (Windows DPAPI) is usable. */
function isSafeStorageAvailable() {
    const safeStorage = getSafeStorage();
    if (!safeStorage)
        return false;
    try {
        return Boolean(safeStorage.isEncryptionAvailable());
    }
    catch {
        return false;
    }
}
/** Encrypt an API key into the persisted `apiKeyEnc` format (`dpapi:<base64>`). */
function encryptApiKey(plainText) {
    const trimmed = typeof plainText === 'string' ? plainText.trim() : '';
    if (!trimmed || trimmed === 'none')
        return undefined;
    const safeStorage = getSafeStorage();
    if (!safeStorage)
        return undefined;
    try {
        if (!safeStorage.isEncryptionAvailable())
            return undefined;
        const encrypted = safeStorage.encryptString(trimmed);
        if (!encrypted || encrypted.length === 0)
            return undefined;
        return `dpapi:${Buffer.from(encrypted).toString('base64')}`;
    }
    catch {
        return undefined;
    }
}
/** Decrypt a persisted `apiKeyEnc` value (`dpapi:<base64>`) via OS safeStorage. */
function decryptApiKey(encryptedValue) {
    if (typeof encryptedValue !== 'string' || !encryptedValue.startsWith('dpapi:'))
        return undefined;
    const safeStorage = getSafeStorage();
    if (!safeStorage)
        return undefined;
    try {
        if (!safeStorage.isEncryptionAvailable())
            return undefined;
        const payload = Buffer.from(encryptedValue.slice('dpapi:'.length), 'base64');
        const plain = safeStorage.decryptString(payload);
        return typeof plain === 'string' && plain ? plain : undefined;
    }
    catch {
        return undefined;
    }
}
// ───────────────────────────── Defaults ─────────────────────────────
function model(id, context_window, extra = {}) {
    return { id, context_window, ...extra };
}
const OPENAI = 'openai';
function defaultWorkbuddyModels() {
    return [
        model('workbuddy-default', 200000),
        model('workbuddy-fast', 128000),
        model('workbuddy-deep', 200000),
    ];
}
function createDefaultProvidersConfig() {
    const providers = [
        {
            id: workbuddyProfiles_1.WORKBUDDY_SOURCE_CN,
            label: 'WorkBuddy CN',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'workbuddy',
            workbuddySource: 'cn',
            resetTimezone: timezone_1.DEFAULT_RESET_TIMEZONE_CN,
            models: defaultWorkbuddyModels(),
        },
        {
            id: workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL,
            label: 'WorkBuddy INTL',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'workbuddy',
            workbuddySource: 'intl',
            resetTimezone: timezone_1.DEFAULT_RESET_TIMEZONE_INTL,
            models: defaultWorkbuddyModels(),
        },
        {
            id: 'deepseek',
            label: 'DeepSeek',
            driver: 'api_agent',
            quota_driver: 'balance_api',
            api_format: OPENAI,
            base_url: 'https://api.deepseek.com',
            api_key_ref: 'custom_model:auto:deepseek',
            thinking_mapping: { kind: 'field', field: 'reasoning_effort', map: { off: 'none', low: 'low', medium: 'medium', high: 'high' } },
            models: [
                model('deepseek-chat', 65536, { price_per_1m_in: 0.27, price_per_1m_out: 1.1 }),
                model('deepseek-reasoner', 65536, { price_per_1m_in: 0.55, price_per_1m_out: 2.19 }),
            ],
        },
        {
            id: 'openrouter_free',
            label: 'OpenRouter (Free)',
            driver: 'api_agent',
            quota_driver: 'rate_limit',
            api_format: OPENAI,
            base_url: 'https://openrouter.ai/api/v1',
            api_key_ref: 'env:OPENROUTER_API_KEY',
            dynamic_models: true,
            models: [
                model('deepseek/deepseek-chat-v3-0324:free', 65536, { is_free: true }),
                model('meta-llama/llama-3.3-70b-instruct:free', 65536, { is_free: true }),
                model('qwen/qwen-2.5-72b-instruct:free', 32768, { is_free: true }),
            ],
        },
        {
            id: 'google_gemini',
            label: 'Google Gemini',
            driver: 'api_agent',
            quota_driver: 'rate_limit',
            api_format: 'google',
            base_url: 'https://generativelanguage.googleapis.com',
            api_key_ref: 'env:GEMINI_API_KEY',
            thinking_mapping: {
                kind: 'field',
                field: 'thinkingConfig.thinkingBudget',
                map: { off: 0, low: 1024, medium: 4096, high: 8192 },
            },
            models: [
                model('gemini-2.5-flash', 1048576, { price_per_1m_in: 0.3, price_per_1m_out: 2.5 }),
                model('gemini-2.5-pro', 1048576, { price_per_1m_in: 1.25, price_per_1m_out: 10 }),
            ],
        },
        {
            id: 'zhipu',
            label: 'Zhipu GLM',
            driver: 'api_agent',
            quota_driver: 'balance_api',
            api_format: OPENAI,
            base_url: 'https://open.bigmodel.cn/api/paas/v4',
            api_key_ref: 'env:ZHIPU_API_KEY',
            models: [
                model('glm-4.5', 131072, { price_per_1m_in: 0.6, price_per_1m_out: 2.2 }),
                model('glm-4.5-air', 131072, { price_per_1m_in: 0.2, price_per_1m_out: 1.1 }),
            ],
        },
        {
            id: 'dashscope',
            label: 'DashScope (Qwen)',
            driver: 'api_agent',
            quota_driver: 'balance_api',
            api_format: OPENAI,
            base_url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
            api_key_ref: 'env:DASHSCOPE_API_KEY',
            models: [
                model('qwen3-coder-plus', 262144, { price_per_1m_in: 0.5, price_per_1m_out: 2 }),
                model('qwen3-max', 131072, { price_per_1m_in: 1.2, price_per_1m_out: 6 }),
            ],
        },
        {
            id: 'minimax',
            label: 'MiniMax',
            driver: 'api_agent',
            quota_driver: 'balance_api',
            api_format: OPENAI,
            base_url: 'https://api.minimax.chat/v1',
            api_key_ref: 'env:MINIMAX_API_KEY',
            models: [
                model('MiniMax-M2', 204800, { price_per_1m_in: 0.3, price_per_1m_out: 1.2 }),
                model('MiniMax-Text-01', 1000000, { price_per_1m_in: 0.2, price_per_1m_out: 1.1 }),
            ],
        },
    ];
    return { version: 1, providers };
}
// Default tier chains place the dual WorkBuddy sources first (CN before INTL),
// followed by the other free / cheap providers.
const LEGACY_FREE_FIRST_CHAIN = ['openrouter_free', 'google_gemini', 'deepseek'];
const LEGACY_CHEAP_WORKHORSE_CHAIN = ['deepseek', 'zhipu', 'dashscope', 'minimax'];
const PREVIOUS_MERGED_FREE_FIRST_CHAIN = ['openrouter_free', 'ollama', 'workbuddy:free', 'google_gemini', 'deepseek'];
const PREVIOUS_MERGED_CHEAP_WORKHORSE_CHAIN = ['deepseek', 'workbuddy:lowcost', 'zhipu', 'dashscope', 'minimax'];
const PREVIOUS_SPLIT_FREE_FIRST_CHAIN = ['openrouter_free', 'ollama', 'workbuddy-cn:free', 'workbuddy-intl:free', 'google_gemini', 'deepseek'];
const PREVIOUS_SPLIT_CHEAP_WORKHORSE_CHAIN = ['deepseek', 'workbuddy-cn:lowcost', 'workbuddy-intl:lowcost', 'zhipu', 'dashscope', 'minimax'];
const MERGED_FREE_FIRST_CHAIN = ['workbuddy-cn:free', 'workbuddy-intl:free', 'ollama', 'openrouter_free', 'google_gemini', 'deepseek'];
const MERGED_CHEAP_WORKHORSE_CHAIN = ['workbuddy-cn:lowcost', 'workbuddy-intl:lowcost', 'deepseek', 'zhipu', 'dashscope', 'minimax'];
function createDefaultTiersConfig() {
    const tiers = {
        free_first: {
            label: 'Free First',
            chain: [...MERGED_FREE_FIRST_CHAIN],
            fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
        },
        cheap_workhorse: {
            label: 'Workhorse',
            chain: [...MERGED_CHEAP_WORKHORSE_CHAIN],
            fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
        },
    };
    return { version: 1, tiers };
}
// ───────────────────────────── Load / ensure ─────────────────────────────
function writeJsonIfMissing(file, value) {
    if (fs.existsSync(file))
        return;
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
function ensureHubConfigFiles(hubDir) {
    const providersPath = path.join(hubDir, 'providers.json');
    const tiersPath = path.join(hubDir, 'tiers.json');
    fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
    writeJsonIfMissing(providersPath, createDefaultProvidersConfig());
    writeJsonIfMissing(tiersPath, createDefaultTiersConfig());
    return { providersPath, tiersPath };
}
function readJson(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    catch {
        return undefined;
    }
}
function normalizeProviderEntry(p) {
    const id = String(p.id);
    const driver = p.driver === 'cli_subagent' ? 'cli_subagent' : 'api_agent';
    const quotaDriver = p.quota_driver === 'balance_api' ||
        p.quota_driver === 'rate_limit' ||
        p.quota_driver === 'local_ledger' ||
        p.quota_driver === 'oauth_credits'
        ? p.quota_driver
        : 'rate_limit';
    const models = Array.isArray(p.models)
        ? p.models
            .filter((m) => !!m && typeof m === 'object')
            .filter((m) => typeof m.id === 'string' && m.id)
            .map((m) => ({
            id: String(m.id),
            context_window: typeof m.context_window === 'number' && m.context_window > 0 ? m.context_window : 32768,
            ...(typeof m.is_free === 'boolean' ? { is_free: m.is_free } : {}),
            ...(typeof m.price_per_1m_in === 'number' ? { price_per_1m_in: m.price_per_1m_in } : {}),
            ...(typeof m.price_per_1m_out === 'number' ? { price_per_1m_out: m.price_per_1m_out } : {}),
        }))
        : [];
    let workbuddySource;
    if (typeof p.workbuddySource === 'string' && p.workbuddySource.trim()) {
        const normalized = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(p.workbuddySource);
        if (normalized)
            workbuddySource = (0, workbuddyProfiles_1.editionForSourceId)(normalized);
    }
    else if (id === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN ||
        id === 'workbuddy' ||
        id === 'workbuddy_cli') {
        workbuddySource = 'cn';
    }
    else if (id === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL) {
        workbuddySource = 'intl';
    }
    const defaultResetTz = workbuddySource === 'intl'
        ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
        : workbuddySource === 'cn'
            ? timezone_1.DEFAULT_RESET_TIMEZONE_CN
            : undefined;
    let resetTimezone;
    if (typeof p.resetTimezone === 'string' && p.resetTimezone.trim()) {
        resetTimezone = workbuddySource
            ? (0, timezone_1.normalizeResetTimezone)(p.resetTimezone, defaultResetTz)
            : p.resetTimezone.trim();
    }
    else if (defaultResetTz) {
        resetTimezone = defaultResetTz;
    }
    const profileDirName = typeof p.profileDirName === 'string' && p.profileDirName.trim()
        ? p.profileDirName.trim()
        : undefined;
    return {
        id,
        ...(typeof p.label === 'string' ? { label: p.label } : {}),
        driver,
        quota_driver: quotaDriver,
        ...(p.api_format === 'openai' || p.api_format === 'anthropic' || p.api_format === 'google'
            ? { api_format: p.api_format }
            : {}),
        ...(typeof p.base_url === 'string' ? { base_url: p.base_url } : {}),
        ...(typeof p.api_key_ref === 'string' ? { api_key_ref: p.api_key_ref } : {}),
        ...(typeof p.apiKey === 'string' && p.apiKey.trim() ? { apiKey: p.apiKey.trim() } : {}),
        ...(typeof p.apiKeyEnc === 'string' && p.apiKeyEnc.trim() ? { apiKeyEnc: p.apiKeyEnc.trim() } : {}),
        ...(p.thinking_mapping && typeof p.thinking_mapping === 'object'
            ? { thinking_mapping: p.thinking_mapping }
            : {}),
        ...(typeof p.cli_command === 'string' ? { cli_command: p.cli_command } : {}),
        ...(typeof p.dynamic_models === 'boolean' ? { dynamic_models: p.dynamic_models } : {}),
        ...(p.category === 'official' ||
            p.category === 'cli' ||
            p.category === 'relay' ||
            p.category === 'local'
            ? { category: p.category }
            : {}),
        ...(workbuddySource ? { workbuddySource } : {}),
        ...(resetTimezone ? { resetTimezone } : {}),
        ...(profileDirName ? { profileDirName } : {}),
        models,
    };
}
function migrateLegacyWorkbuddyProviderConfig(legacy) {
    const defaultCn = createDefaultProvidersConfig().providers.find((p) => p.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
    return {
        ...legacy,
        id: workbuddyProfiles_1.WORKBUDDY_SOURCE_CN,
        label: typeof legacy.label === 'string' && legacy.label.trim() && legacy.label !== 'WorkBuddy'
            ? legacy.label
            : 'WorkBuddy CN',
        driver: legacy.driver || 'cli_subagent',
        quota_driver: legacy.quota_driver || 'oauth_credits',
        cli_command: legacy.cli_command ?? defaultCn.cli_command,
        workbuddySource: legacy.workbuddySource ?? 'cn',
        resetTimezone: (0, timezone_1.normalizeResetTimezone)(legacy.resetTimezone ?? timezone_1.DEFAULT_RESET_TIMEZONE_CN, timezone_1.DEFAULT_RESET_TIMEZONE_CN),
        models: legacy.models.length ? legacy.models : defaultCn.models,
    };
}
function normalizeProviders(raw) {
    const fallback = createDefaultProvidersConfig();
    if (!raw || typeof raw !== 'object')
        return { value: fallback, changed: false };
    const root = raw;
    if (!Array.isArray(root.providers))
        return { value: fallback, changed: false };
    const providers = [];
    for (const entry of root.providers) {
        if (!entry || typeof entry !== 'object')
            continue;
        const p = entry;
        if (typeof p.id !== 'string' || !p.id)
            continue;
        providers.push(normalizeProviderEntry(p));
    }
    // Contract v1 §B — migrate legacy `workbuddy` provider to `workbuddy-cn` +
    // add `workbuddy-intl` without losing customized settings (models, cli_command, etc.).
    let changed = false;
    const legacyProviders = providers.filter((p) => p.id === 'workbuddy' || p.id === 'workbuddy_cli');
    if (legacyProviders.length > 0) {
        changed = true;
        const migratedCn = migrateLegacyWorkbuddyProviderConfig(legacyProviders[0]);
        const next = [];
        let insertedLegacyCn = false;
        for (const prov of providers) {
            if (prov.id === 'workbuddy' || prov.id === 'workbuddy_cli') {
                if (!providers.some((p) => p.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) && !insertedLegacyCn) {
                    next.push(migratedCn);
                    insertedLegacyCn = true;
                }
                continue;
            }
            if (prov.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
                next.push({
                    ...migratedCn,
                    ...prov,
                    label: prov.label ?? migratedCn.label,
                    cli_command: prov.cli_command ?? migratedCn.cli_command,
                    workbuddySource: prov.workbuddySource ?? migratedCn.workbuddySource,
                    resetTimezone: prov.resetTimezone ?? migratedCn.resetTimezone,
                    models: prov.models.length ? prov.models : migratedCn.models,
                });
                continue;
            }
            next.push(prov);
        }
        providers.length = 0;
        providers.push(...next);
        if (!providers.some((p) => p.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL)) {
            const intl = fallback.providers.find((p) => p.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL);
            const cnIndex = providers.findIndex((p) => p.id === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN);
            if (cnIndex >= 0)
                providers.splice(cnIndex + 1, 0, intl);
            else
                providers.push(intl);
        }
    }
    return {
        value: providers.length ? { version: 1, providers } : fallback,
        changed,
    };
}
function chainEquals(chain, expected) {
    return chain.length === expected.length && chain.every((entry, index) => entry === expected[index]);
}
function normalizeTiers(raw) {
    const fallback = createDefaultTiersConfig();
    if (!raw || typeof raw !== 'object')
        return { value: fallback, changed: false };
    const root = raw;
    if (!root.tiers || typeof root.tiers !== 'object')
        return { value: fallback, changed: false };
    const tiers = {};
    for (const [key, value] of Object.entries(root.tiers)) {
        if (!value || typeof value !== 'object')
            continue;
        const t = value;
        if (!Array.isArray(t.chain))
            continue;
        tiers[key] = {
            label: typeof t.label === 'string' ? t.label : key,
            chain: t.chain.filter((c) => typeof c === 'string'),
            fallback_on: Array.isArray(t.fallback_on)
                ? t.fallback_on.filter((c) => typeof c === 'string')
                : ['rate_limit', 'quota', 'error', 'timeout', 'context'],
            ...(typeof t.max_context_pct === 'number' ? { max_context_pct: t.max_context_pct } : {}),
            ...(typeof t.timeout_ms === 'number' ? { timeout_ms: t.timeout_ms } : {}),
            ...(typeof t.max_steps === 'number' ? { max_steps: t.max_steps } : {}),
        };
    }
    // Contract UI v3.3 §1.1 / Contract v1 §B — merge the standalone WorkBuddy CLI
    // tier into the two active tiers and migrate older persisted default chains to
    // the WorkBuddy-first ordering. Only exact known default/previous chains are
    // rewritten; custom user chains (even with legacy `workbuddy:*` sentinels) stay intact.
    let changed = false;
    if ('workbuddy_cli' in tiers) {
        delete tiers.workbuddy_cli;
        changed = true;
    }
    if (tiers.free_first) {
        const chain = tiers.free_first.chain;
        if (chainEquals(chain, LEGACY_FREE_FIRST_CHAIN) ||
            chainEquals(chain, PREVIOUS_MERGED_FREE_FIRST_CHAIN) ||
            chainEquals(chain, PREVIOUS_SPLIT_FREE_FIRST_CHAIN)) {
            tiers.free_first = {
                ...tiers.free_first,
                label: 'Free First',
                chain: [...MERGED_FREE_FIRST_CHAIN],
            };
            changed = true;
        }
    }
    if (tiers.cheap_workhorse) {
        const chain = tiers.cheap_workhorse.chain;
        if (chainEquals(chain, LEGACY_CHEAP_WORKHORSE_CHAIN) ||
            chainEquals(chain, PREVIOUS_MERGED_CHEAP_WORKHORSE_CHAIN) ||
            chainEquals(chain, PREVIOUS_SPLIT_CHEAP_WORKHORSE_CHAIN)) {
            tiers.cheap_workhorse = {
                ...tiers.cheap_workhorse,
                label: 'Workhorse',
                chain: [...MERGED_CHEAP_WORKHORSE_CHAIN],
            };
            changed = true;
        }
        else if (tiers.cheap_workhorse.label === 'Cheap Workhorse') {
            tiers.cheap_workhorse = { ...tiers.cheap_workhorse, label: 'Workhorse' };
        }
    }
    return {
        value: Object.keys(tiers).length ? { version: 1, tiers } : fallback,
        changed,
    };
}
function loadHubConfigs(hubDir) {
    const { providersPath, tiersPath } = ensureHubConfigFiles(hubDir);
    const compactionPath = path.join(hubDir, 'compaction.json');
    const normalizedProviders = normalizeProviders(readJson(providersPath));
    let providers = normalizedProviders.value;
    let providersChanged = normalizedProviders.changed;
    if (isSafeStorageAvailable()) {
        let apiKeyMigrationChanged = false;
        const migrated = providers.providers.map((entry) => {
            const result = migrateProviderApiKey(entry);
            if (result.migrated)
                apiKeyMigrationChanged = true;
            return result.provider;
        });
        if (apiKeyMigrationChanged) {
            providers = { version: 1, providers: migrated };
            providersChanged = true;
        }
    }
    const normalizedTiers = normalizeTiers(readJson(tiersPath));
    const tiers = normalizedTiers.value;
    // Write normalized migrations back atomically so stale on-disk configs are
    // upgraded once (idempotent; untouched when nothing migrated).
    if (providersChanged) {
        try {
            writeJsonAtomic(providersPath, providers);
        }
        catch {
            /* best-effort migration write */
        }
    }
    if (normalizedTiers.changed) {
        try {
            writeJsonAtomic(tiersPath, tiers);
        }
        catch {
            /* best-effort migration write */
        }
    }
    return {
        providers,
        tiers,
        compaction: (0, contextCompactor_1.normalizeCompactionConfig)(readJson(compactionPath), contextCompactor_1.DEFAULT_CONTEXT_COMPACTION_CONFIG),
    };
}
/**
 * Contract UI v3.7 §1 — encrypt legacy plaintext `apiKey` / `api_key_ref: inline:`
 * values in place into `apiKeyEnc` (`dpapi:<base64>`) and strip plaintext fields.
 */
function migrateProviderApiKey(provider) {
    if (!isSafeStorageAvailable())
        return { provider, migrated: false };
    if (provider.apiKeyEnc) {
        const copy = { ...provider };
        let migrated = false;
        if ('apiKey' in copy) {
            delete copy.apiKey;
            migrated = true;
        }
        if (copy.api_key_ref?.startsWith('inline:')) {
            delete copy.api_key_ref;
            migrated = true;
        }
        return { provider: copy, migrated };
    }
    const legacyPlain = typeof provider.apiKey === 'string' && provider.apiKey.trim()
        ? provider.apiKey.trim()
        : typeof provider.api_key_ref === 'string' && provider.api_key_ref.startsWith('inline:')
            ? provider.api_key_ref.slice('inline:'.length).trim()
            : '';
    if (!legacyPlain || legacyPlain === 'none') {
        const copy = { ...provider };
        let migrated = false;
        if ('apiKey' in copy) {
            delete copy.apiKey;
            migrated = true;
        }
        if (legacyPlain === 'none' && copy.api_key_ref?.startsWith('inline:')) {
            delete copy.api_key_ref;
            migrated = true;
        }
        return { provider: migrated ? copy : provider, migrated };
    }
    const encrypted = encryptApiKey(legacyPlain);
    if (!encrypted)
        return { provider, migrated: false };
    const copy = { ...provider, apiKeyEnc: encrypted };
    delete copy.apiKey;
    if (copy.api_key_ref?.startsWith('inline:'))
        delete copy.api_key_ref;
    return { provider: copy, migrated: true };
}
function sanitizeProvidersForWrite(providers) {
    if (!isSafeStorageAvailable())
        return providers;
    return providers.map((entry) => {
        const migrated = migrateProviderApiKey(entry).provider;
        if ('apiKey' in migrated) {
            const stripped = { ...migrated };
            delete stripped.apiKey;
            return stripped;
        }
        return migrated;
    });
}
// ───────────────────────────── API key resolution ─────────────────────────────
function usableKey(value) {
    if (typeof value !== 'string')
        return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'none' || trimmed.startsWith('DECRYPTION_FAILED'))
        return undefined;
    return trimmed;
}
/**
 * Resolve a provider's API key. Supports `env:<NAME>`, `custom_model:auto:<providerId>`
 * and `custom_model:<exactName>`. Fail-closed: returns undefined when missing/disabled.
 */
function resolveProviderApiKey(provider, deps = {}) {
    if (provider.apiKeyEnc) {
        return usableKey(decryptApiKey(provider.apiKeyEnc));
    }
    if (typeof provider.apiKey === 'string') {
        const legacy = usableKey(provider.apiKey);
        if (legacy)
            return legacy;
    }
    const ref = provider.api_key_ref;
    if (!ref)
        return undefined;
    if (ref.startsWith('inline:')) {
        return usableKey(ref.slice('inline:'.length));
    }
    if (ref.startsWith('env:')) {
        const env = deps.env ?? process.env;
        return usableKey(env[ref.slice(4)]);
    }
    if (ref.startsWith('custom_model:')) {
        const selector = ref.slice('custom_model:'.length);
        let models = [];
        try {
            models = deps.loadCustomModels?.() ?? [];
        }
        catch {
            return undefined;
        }
        const enabled = models.filter((m) => m && m.enabled !== false);
        if (selector.startsWith('auto:')) {
            const providerId = selector.slice('auto:'.length).toLowerCase();
            const match = enabled.find((m) => {
                const p = (m.provider || '').toLowerCase();
                const url = (m.apiUrl || '').toLowerCase();
                return p === providerId || url.includes(providerId);
            });
            return usableKey(match?.apiKey);
        }
        const exact = enabled.find((m) => m.name === selector);
        return usableKey(exact?.apiKey);
    }
    return undefined;
}
// ───────────────────────────── Visible providers ─────────────────────────────
function thinkingKinds(mapping) {
    if (!mapping || mapping.kind === 'none')
        return 'none';
    return mapping.kind;
}
/** Contract v2 §4 — category tagging for the default provider set. */
const DEFAULT_PROVIDER_CATEGORIES = {
    deepseek: 'official',
    google_gemini: 'official',
    zhipu: 'official',
    dashscope: 'official',
    minimax: 'official',
    workbuddy: 'cli',
    'workbuddy-cn': 'cli',
    'workbuddy-intl': 'cli',
    openrouter_free: 'relay',
};
/** Contract v2 §4 — local provider ids that need no API key. */
const LOCAL_PROVIDER_IDS = new Set([
    'ollama',
    'lmstudio',
    'llamacpp',
    'vllm',
    'localai',
    'tabby',
    'textgen',
    'litellm',
    'aphrodite',
]);
function categoryForProvider(provider) {
    if (provider.category === 'official' ||
        provider.category === 'cli' ||
        provider.category === 'relay' ||
        provider.category === 'local') {
        return provider.category;
    }
    const known = DEFAULT_PROVIDER_CATEGORIES[provider.id];
    if (known)
        return known;
    if (provider.driver === 'cli_subagent')
        return 'cli';
    if (LOCAL_PROVIDER_IDS.has(provider.id))
        return 'local';
    return 'relay';
}
/** Derive a stable provider id from a custom-model entry's `provider` or `apiUrl`. */
function customModelProviderId(entry) {
    const raw = (entry.provider || '').trim().toLowerCase();
    if (raw)
        return raw;
    const url = (entry.apiUrl || '').trim().toLowerCase();
    if (!url)
        return 'custom';
    try {
        const host = new URL(url).hostname.replace(/^www\./, '');
        const first = host.split('.')[0];
        return first || 'custom';
    }
    catch {
        return 'custom';
    }
}
function customModelEndpoint(entry) {
    const url = (entry.apiUrl || '').trim();
    return url || undefined;
}
function customModelSpec(entry) {
    return { id: entry.name, context_window: 32768 };
}
function getVisibleProviders(config, deps = {}) {
    const result = [];
    const coveredIds = new Set();
    for (const provider of config.providers) {
        coveredIds.add(provider.id);
        const label = provider.label || provider.id;
        const category = categoryForProvider(provider);
        const isLocal = category === 'local';
        const explicitlyConfigured = provider.category !== undefined;
        const key = resolveProviderApiKey(provider, deps);
        const hasApiKey = Boolean(key);
        const common = {
            id: provider.id,
            label,
            driver: provider.driver,
            quota_driver: provider.quota_driver,
            models: provider.models,
            thinkingKinds: thinkingKinds(provider.thinking_mapping),
            category,
            hasApiKey,
            ...(provider.base_url ? { endpoint: provider.base_url, baseUrl: provider.base_url } : {}),
            ...(provider.workbuddySource ? { workbuddySource: provider.workbuddySource } : {}),
            ...(provider.resetTimezone ? { resetTimezone: provider.resetTimezone } : {}),
            ...(provider.profileDirName ? { profileDirName: provider.profileDirName } : {}),
        };
        if (provider.driver === 'cli_subagent') {
            // CLI providers are always listed so the UI can render an install guide,
            // but routing skips them when the CLI is unavailable.
            result.push({
                ...common,
                configured: deps.cliReady === true,
            });
            continue;
        }
        if (!key && !isLocal && !explicitlyConfigured)
            continue;
        result.push({
            ...common,
            configured: hasApiKey || isLocal,
        });
    }
    // Contract v2 §4 — scan enabled custom models for local providers & custom relays.
    let customModels = [];
    try {
        customModels = deps.loadCustomModels?.() ?? [];
    }
    catch {
        customModels = [];
    }
    const enabledCustom = customModels.filter((m) => m && m.enabled !== false && typeof m.name === 'string' && m.name);
    const groups = new Map();
    for (const entry of enabledCustom) {
        const providerId = customModelProviderId(entry);
        const isLocal = LOCAL_PROVIDER_IDS.has(providerId);
        if (!isLocal && coveredIds.has(providerId))
            continue;
        const category = isLocal ? 'local' : 'relay';
        const endpoint = customModelEndpoint(entry);
        let group = groups.get(providerId);
        if (!group) {
            group = { id: providerId, category, ...(endpoint ? { endpoint } : {}), models: [], hasApiKey: false };
            groups.set(providerId, group);
        }
        else if (!group.endpoint && endpoint) {
            group.endpoint = endpoint;
        }
        if (usableKey(entry.apiKey))
            group.hasApiKey = true;
        if (!group.models.some((m) => m.id === entry.name)) {
            group.models.push(customModelSpec(entry));
        }
    }
    for (const group of groups.values()) {
        if (!group.models.length)
            continue;
        result.push({
            id: group.id,
            label: group.id,
            driver: 'api_agent',
            quota_driver: group.category === 'local' ? 'local_ledger' : 'rate_limit',
            configured: true,
            models: group.models,
            thinkingKinds: 'none',
            category: group.category,
            hasApiKey: group.hasApiKey,
            ...(group.endpoint ? { endpoint: group.endpoint, baseUrl: group.endpoint } : {}),
        });
    }
    return result;
}
// ───────────────────────────── Atomic config updates ─────────────────────────────
function writeJsonAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx',
        });
        fs.renameSync(temporary, file);
    }
    finally {
        if (fs.existsSync(temporary))
            fs.unlinkSync(temporary);
    }
}
function normalizeBaseUrl(value) {
    if (typeof value !== 'string') {
        throw new HubConfigError('invalid_base_url', 'baseUrl must be a valid http(s) URL');
    }
    const trimmed = value.trim();
    if (!trimmed) {
        throw new HubConfigError('invalid_base_url', 'baseUrl is required');
    }
    let parsed;
    try {
        parsed = new URL(trimmed);
    }
    catch {
        throw new HubConfigError('invalid_base_url', 'baseUrl must be a valid http(s) URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new HubConfigError('invalid_base_url', 'baseUrl must use http or https');
    }
    return trimmed;
}
function slugifyProviderId(value) {
    const slug = value
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '_')
        .replace(/^[._-]+|[._-]+$/g, '');
    return slug || 'custom';
}
function normalizeExplicitProviderId(value) {
    const trimmed = value.trim().toLowerCase();
    if (!trimmed || !/^[a-z0-9][a-z0-9._-]*$/.test(trimmed)) {
        throw new HubConfigError('invalid_provider_id', 'id must contain only lowercase letters, digits, ., _, -');
    }
    return trimmed;
}
function updateProviderConfigInFile(hubDir, providerId, patch) {
    const rawId = typeof providerId === 'string' ? providerId.trim() : '';
    if (!rawId)
        throw new HubConfigError('provider_id_required', 'providerId is required', 400);
    const id = rawId === 'workbuddy' || rawId === 'workbuddy_cli' || rawId === 'workbuddy:active'
        ? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN
        : rawId;
    if (!patch || typeof patch !== 'object') {
        throw new HubConfigError('patch_required', 'Provider config patch is required', 400);
    }
    const hasApiKey = patch.apiKey !== undefined;
    const hasBaseUrl = patch.baseUrl !== undefined;
    if (!hasApiKey && !hasBaseUrl) {
        throw new HubConfigError('patch_required', 'apiKey or baseUrl is required', 400);
    }
    const { providersPath } = ensureHubConfigFiles(hubDir);
    const { value: config } = normalizeProviders(readJson(providersPath));
    const index = config.providers.findIndex((p) => p.id === id);
    if (index < 0) {
        throw new HubConfigError('provider_not_found', `Provider not found: ${id}`, 404);
    }
    const provider = {
        ...config.providers[index],
        models: [...config.providers[index].models],
    };
    if (hasApiKey) {
        if (typeof patch.apiKey !== 'string') {
            throw new HubConfigError('invalid_api_key', 'apiKey must be a string', 400);
        }
        const trimmedKey = patch.apiKey.trim();
        delete provider.apiKey;
        if (trimmedKey) {
            const encrypted = encryptApiKey(trimmedKey);
            if (encrypted) {
                provider.apiKeyEnc = encrypted;
                delete provider.api_key_ref;
            }
            else {
                // Graceful headless/non-Electron fallback when safeStorage is unavailable.
                delete provider.apiKeyEnc;
                provider.api_key_ref = `inline:${trimmedKey}`;
            }
        }
        else {
            delete provider.apiKeyEnc;
            delete provider.api_key_ref;
        }
    }
    if (hasBaseUrl) {
        provider.base_url = normalizeBaseUrl(patch.baseUrl);
    }
    const cleanProvider = isSafeStorageAvailable() ? migrateProviderApiKey(provider).provider : provider;
    const nextConfig = {
        version: 1,
        providers: sanitizeProvidersForWrite(config.providers.map((p, idx) => (idx === index ? cleanProvider : p))),
    };
    writeJsonAtomic(providersPath, nextConfig);
    return { providers: nextConfig, provider: cleanProvider };
}
function addProviderToConfigFile(hubDir, input) {
    if (!input || typeof input !== 'object') {
        throw new HubConfigError('invalid_provider_input', 'Provider input is required', 400);
    }
    const label = typeof input.label === 'string' ? input.label.trim() : '';
    if (!label)
        throw new HubConfigError('label_required', 'label is required', 400);
    if (input.kind !== 'api' && input.kind !== 'local') {
        throw new HubConfigError('invalid_kind', "kind must be 'api' or 'local'", 400);
    }
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    if (input.apiKey !== undefined && typeof input.apiKey !== 'string') {
        throw new HubConfigError('invalid_api_key', 'apiKey must be a string', 400);
    }
    if (input.defaultModel !== undefined && typeof input.defaultModel !== 'string') {
        throw new HubConfigError('invalid_default_model', 'defaultModel must be a string', 400);
    }
    if (input.id !== undefined && typeof input.id !== 'string') {
        throw new HubConfigError('invalid_provider_id', 'id must be a string', 400);
    }
    const { providersPath } = ensureHubConfigFiles(hubDir);
    const { value: config } = normalizeProviders(readJson(providersPath));
    const existingIds = new Set(config.providers.map((p) => p.id));
    let id;
    if (typeof input.id === 'string' && input.id.trim()) {
        id = normalizeExplicitProviderId(input.id);
        if (existingIds.has(id)) {
            throw new HubConfigError('provider_exists', `Provider already exists: ${id}`, 409);
        }
    }
    else {
        const base = slugifyProviderId(label);
        id = base;
        let suffix = 2;
        while (existingIds.has(id)) {
            id = `${base}_${suffix}`;
            suffix += 1;
        }
    }
    const keyTrimmed = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
    const encryptedKey = keyTrimmed ? encryptApiKey(keyTrimmed) : undefined;
    const modelId = typeof input.defaultModel === 'string' && input.defaultModel.trim()
        ? input.defaultModel.trim()
        : 'default';
    const provider = {
        id,
        label,
        driver: 'api_agent',
        quota_driver: input.kind === 'local' ? 'local_ledger' : 'rate_limit',
        api_format: 'openai',
        base_url: baseUrl,
        ...(encryptedKey
            ? { apiKeyEnc: encryptedKey }
            : keyTrimmed
                ? { api_key_ref: `inline:${keyTrimmed}` }
                : {}),
        category: input.kind === 'local' ? 'local' : 'relay',
        models: [model(modelId, 32768)],
    };
    const cleanProvider = isSafeStorageAvailable() ? migrateProviderApiKey(provider).provider : provider;
    const nextConfig = {
        version: 1,
        providers: sanitizeProvidersForWrite([...config.providers, cleanProvider]),
    };
    writeJsonAtomic(providersPath, nextConfig);
    return { providers: nextConfig, provider: cleanProvider };
}
// ───────────────────────────── Watching ─────────────────────────────
function watchHubConfigs(hubDir, onReload, debounceMs = 250) {
    const watchers = [];
    let timer = null;
    const fire = () => {
        if (timer)
            clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            try {
                onReload();
            }
            catch {
                /* reload errors must not crash the watcher */
            }
        }, debounceMs);
        timer.unref?.();
    };
    for (const file of ['providers.json', 'tiers.json', 'compaction.json']) {
        try {
            const watcher = fs.watch(path.join(hubDir, file), { persistent: false }, fire);
            watcher.on('error', () => undefined);
            watchers.push(watcher);
        }
        catch {
            /* file may not exist yet; ensureHubConfigFiles creates it on load */
        }
    }
    return {
        close() {
            if (timer)
                clearTimeout(timer);
            timer = null;
            for (const watcher of watchers) {
                try {
                    watcher.close();
                }
                catch {
                    /* ignore */
                }
            }
            watchers.length = 0;
        },
    };
}
//# sourceMappingURL=config.js.map