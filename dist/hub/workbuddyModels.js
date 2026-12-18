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
exports.WorkbuddyModelsManager = exports.DEFAULT_WORKBUDDY_MODELS = void 0;
exports.probeWorkbuddyFreeQuotaSnapshot = probeWorkbuddyFreeQuotaSnapshot;
exports.probeWorkbuddyFreeQuota = probeWorkbuddyFreeQuota;
exports.extractFreeQuotaFromStreamFrame = extractFreeQuotaFromStreamFrame;
exports.extractFreeQuotaFromStreamJson = extractFreeQuotaFromStreamJson;
exports.resolveWorkbuddyCliModelId = resolveWorkbuddyCliModelId;
exports.mergeModels = mergeModels;
/**
 * WorkBuddy v2 Model Registry, Override Merging & Multiplier Drift Guard
 * (Contract WorkBuddy v2 §1.2).
 */
const fs = __importStar(require("node:fs"));
const os = __importStar(require("node:os"));
const path = __importStar(require("node:path"));
const atomicJson_1 = require("./atomicJson");
const timezone_1 = require("./timezone");
const workbuddyProfiles_1 = require("./workbuddyProfiles");
const STALE_FREE_WINDOW_MS = 24 * 3600000;
const MAX_FREE_QUOTA_SCAN_FILES = 64;
const MAX_FREE_QUOTA_FILE_BYTES = 512 * 1024;
const MAX_FREE_QUOTA_SCAN_DEPTH = 2;
const MAX_FREE_QUOTA_SEARCH_DEPTH = 4;
function clampFreeQuotaPercent(value) {
    return Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
}
function finiteNonNegativeNumber(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0)
        return value;
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Number(value);
        if (Number.isFinite(parsed) && parsed >= 0)
            return parsed;
    }
    return undefined;
}
function parseFreeQuotaObject(obj, allowGeneric) {
    let percent;
    let used;
    let limit;
    let remaining;
    for (const [rawKey, rawVal] of Object.entries(obj)) {
        const key = rawKey.toLowerCase().replace(/[_-]/g, '');
        const isPercentKey = key === 'freequotapercent' ||
            key === 'freequotaremainingpercent' ||
            key === 'freepercent' ||
            key === 'freeremainingpercent' ||
            key === 'freeremainingpct' ||
            (allowGeneric &&
                (key === 'remainingpercent' ||
                    key === 'remainingpct' ||
                    key === 'percentremaining' ||
                    key === 'availablepercent' ||
                    key === 'percent'));
        if (isPercentKey) {
            if (rawVal === null) {
                if (percent === undefined)
                    percent = null;
            }
            else {
                const n = finiteNonNegativeNumber(rawVal);
                if (n !== undefined)
                    percent = clampFreeQuotaPercent(n);
            }
            continue;
        }
        const isUsedKey = key === 'freequotaused' ||
            key === 'freeused' ||
            key === 'freeusedtokens' ||
            (allowGeneric &&
                (key === 'used' || key === 'usedtokens' || key === 'consumed' || key === 'spent'));
        if (isUsedKey) {
            const n = finiteNonNegativeNumber(rawVal);
            if (n !== undefined)
                used = n;
            continue;
        }
        const isLimitKey = key === 'freequotalimit' ||
            key === 'freelimit' ||
            key === 'freelimittokens' ||
            (allowGeneric &&
                (key === 'limit' || key === 'limittokens' || key === 'total' || key === 'max'));
        if (isLimitKey) {
            const n = finiteNonNegativeNumber(rawVal);
            if (n !== undefined)
                limit = n;
            continue;
        }
        const isRemainingKey = key === 'freequotaremaining' ||
            key === 'freeremaining' ||
            (allowGeneric &&
                (key === 'remaining' || key === 'remainingtokens' || key === 'available' || key === 'left'));
        if (isRemainingKey) {
            const n = finiteNonNegativeNumber(rawVal);
            if (n !== undefined)
                remaining = n;
        }
    }
    let resolvedPercent = percent;
    if (resolvedPercent === undefined) {
        if (remaining !== undefined && limit !== undefined && limit > 0) {
            resolvedPercent = clampFreeQuotaPercent((remaining / limit) * 100);
            if (used === undefined)
                used = Math.max(0, limit - remaining);
        }
        else if (used !== undefined && limit !== undefined && limit > 0) {
            resolvedPercent = clampFreeQuotaPercent(100 - (used / limit) * 100);
        }
    }
    if (resolvedPercent === undefined)
        return null;
    return {
        remainingPercent: resolvedPercent,
        ...(used !== undefined ? { used } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(remaining !== undefined ? { remaining } : {}),
    };
}
function findFreeQuotaInValue(value, opts = {}) {
    const depth = opts.depth ?? 0;
    if (depth > MAX_FREE_QUOTA_SEARCH_DEPTH)
        return null;
    if (!value || typeof value !== 'object')
        return null;
    if (Array.isArray(value)) {
        for (const item of value) {
            const found = findFreeQuotaInValue(item, {
                depth: depth + 1,
                inFreeContainer: opts.inFreeContainer,
                fileIsFreeQuota: opts.fileIsFreeQuota,
            });
            if (found && found.remainingPercent !== null)
                return found;
        }
        return null;
    }
    const obj = value;
    let sawExplicitNull = false;
    const direct = parseFreeQuotaObject(obj, Boolean(opts.inFreeContainer || opts.fileIsFreeQuota));
    if (direct && direct.remainingPercent !== undefined) {
        if (direct.remainingPercent === null) {
            sawExplicitNull = true;
        }
        else {
            return {
                remainingPercent: direct.remainingPercent,
                ...(direct.used !== undefined ? { used: direct.used } : {}),
                ...(direct.limit !== undefined ? { limit: direct.limit } : {}),
            };
        }
    }
    for (const [rawKey, child] of Object.entries(obj)) {
        if (!child || typeof child !== 'object')
            continue;
        const key = rawKey.toLowerCase().replace(/[_-]/g, '');
        const isFreeContainer = key === 'free' ||
            (key.includes('free') &&
                (key.includes('quota') ||
                    key.includes('tier') ||
                    key.includes('usage') ||
                    key.includes('limit') ||
                    key.includes('credit') ||
                    key.includes('plan') ||
                    key === 'freequota'));
        const found = findFreeQuotaInValue(child, {
            depth: depth + 1,
            inFreeContainer: Boolean(opts.inFreeContainer || isFreeContainer),
            fileIsFreeQuota: opts.fileIsFreeQuota,
        });
        if (found) {
            if (found.remainingPercent === null)
                sawExplicitNull = true;
            else
                return found;
        }
    }
    return sawExplicitNull ? { remainingPercent: null } : null;
}
function freeQuotaCandidateDirs(options = {}) {
    if (typeof options.snapshotDir === 'string' && options.snapshotDir.trim()) {
        const snapshotDir = options.snapshotDir;
        return [
            path.join(snapshotDir, '.codebuddy'),
            path.join(snapshotDir, '.workbuddy'),
            path.join(snapshotDir, 'AppData', 'Roaming', 'WorkBuddy AI'),
            path.join(snapshotDir, 'AppData', 'Local', 'CodeBuddyExtension'),
        ];
    }
    if (typeof options.profileDir === 'string' && options.profileDir.trim()) {
        const profileDir = options.profileDir;
        return [
            path.join(profileDir, '.codebuddy'),
            path.join(profileDir, '.workbuddy'),
            path.join(profileDir, 'AppData', 'Roaming', 'WorkBuddy AI'),
            path.join(profileDir, 'AppData', 'Local', 'CodeBuddyExtension'),
        ];
    }
    const env = options.env ?? process.env;
    const home = options.homeDir ?? os.homedir();
    const appData = options.appDataDir ?? env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
    const localAppData = options.localAppDataDir ?? env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    const dirs = [
        path.join(home, '.codebuddy'),
        path.join(home, '.workbuddy'),
        path.join(appData, 'WorkBuddy AI'),
        path.join(localAppData, 'CodeBuddyExtension'),
    ];
    return [...new Set(dirs)];
}
function collectFreeQuotaJsonFiles(dir, depth = 0) {
    if (depth > MAX_FREE_QUOTA_SCAN_DEPTH)
        return [];
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return [];
    }
    entries.sort((a, b) => {
        const aScore = /free|quota|usage|credit/i.test(a.name) ? 0 : 1;
        const bScore = /free|quota|usage|credit/i.test(b.name) ? 0 : 1;
        return aScore - bScore || a.name.localeCompare(b.name);
    });
    const files = [];
    for (const entry of entries) {
        if (entry.name.startsWith('.'))
            continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            files.push(...collectFreeQuotaJsonFiles(full, depth + 1));
        }
        else if (entry.isFile() && /\.json$/i.test(entry.name)) {
            files.push(full);
        }
    }
    return files;
}
/**
 * Read-only local cache probe for WorkBuddy free-model quota.
 * Scans `~/.codebuddy/*`, `%APPDATA%/WorkBuddy AI/*` and
 * `%LOCALAPPDATA%/CodeBuddyExtension/*` into buffer copies only. Never fabricates
 * `0`: returns `remainingPercent: null, source: 'unavailable'` when absent.
 */
function probeWorkbuddyFreeQuotaSnapshot(options = {}) {
    return scanLocalFreeQuota(options).snapshot;
}
function probeWorkbuddyFreeQuota(options = {}) {
    return scanLocalFreeQuota(options).result;
}
function scanLocalFreeQuota(options = {}) {
    let scanned = 0;
    let fallbackSnapshot;
    for (const dir of freeQuotaCandidateDirs(options)) {
        const files = collectFreeQuotaJsonFiles(dir);
        for (const file of files) {
            if (scanned >= MAX_FREE_QUOTA_SCAN_FILES) {
                return { result: { remainingPercent: null, source: 'unavailable' }, ...(fallbackSnapshot !== undefined ? { snapshot: fallbackSnapshot } : {}) };
            }
            scanned += 1;
            try {
                const stat = fs.statSync(file);
                if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FREE_QUOTA_FILE_BYTES)
                    continue;
                const buf = fs.readFileSync(file);
                if (!buf || buf.length === 0)
                    continue;
                const parsed = JSON.parse(buf.toString('utf8'));
                const fileIsFreeQuota = /free[_-]?quota/i.test(path.basename(file));
                const found = findFreeQuotaInValue(parsed, { fileIsFreeQuota });
                if (found) {
                    if (fallbackSnapshot === undefined)
                        fallbackSnapshot = parsed;
                    if (found.remainingPercent !== null) {
                        return {
                            result: {
                                remainingPercent: found.remainingPercent,
                                ...(found.used !== undefined ? { used: found.used } : {}),
                                ...(found.limit !== undefined ? { limit: found.limit } : {}),
                                source: 'local_cache',
                            },
                            snapshot: parsed,
                        };
                    }
                }
            }
            catch {
                /* read-only probe ignores unreadable or non-JSON cache files */
            }
        }
    }
    return {
        result: { remainingPercent: null, source: 'unavailable' },
        ...(fallbackSnapshot !== undefined ? { snapshot: fallbackSnapshot } : {}),
    };
}
/**
 * Extract WorkBuddy free-model quota fields from a single `stream-json` frame.
 * Read-only: scans the frame value for `freeQuota*` / `free_quota_*` keys.
 */
function extractFreeQuotaFromStreamFrame(frame) {
    const found = findFreeQuotaInValue(frame, { fileIsFreeQuota: false });
    if (!found)
        return undefined;
    return {
        remainingPercent: found.remainingPercent,
        ...(found.used !== undefined ? { used: found.used } : {}),
        ...(found.limit !== undefined ? { limit: found.limit } : {}),
        source: 'cli',
    };
}
/** Extract the latest WorkBuddy free-model quota from NDJSON stdout or parsed frames. */
function extractFreeQuotaFromStreamJson(input) {
    const frames = [];
    if (typeof input === 'string') {
        for (const line of input.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed)
                continue;
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed === 'object')
                    frames.push(parsed);
            }
            catch {
                /* ignore non-JSON stdout lines */
            }
        }
    }
    else if (Array.isArray(input)) {
        frames.push(...input);
    }
    let latest;
    for (const frame of frames) {
        const extracted = extractFreeQuotaFromStreamFrame(frame);
        if (extracted)
            latest = extracted;
    }
    return latest;
}
/**
 * 9-model baseline matching WorkBuddy CLI / official catalog.
 */
exports.DEFAULT_WORKBUDDY_MODELS = [
    { id: 'Fast', label: 'Fast', multiplier: 0.15, iconKey: 'tencent', source: 'preset' },
    { id: 'Max', label: 'Max', multiplier: 1.33, iconKey: 'tencent', source: 'preset' },
    { id: 'Hy4', label: 'Hy4', multiplier: 0.29, iconKey: 'hunyuan', source: 'preset' },
    { id: 'Hy4 flash', label: 'Hy4 flash', multiplier: 0, badge: 'free_now', iconKey: 'hunyuan', source: 'preset' },
    { id: 'MiniMax-M4', label: 'MiniMax-M4', multiplier: 0.35, iconKey: 'minimax', source: 'preset' },
    {
        id: 'Deepseek-V4.1-Flash',
        label: 'Deepseek-V4.1-Flash',
        multiplier: 0,
        badge: 'free_now',
        iconKey: 'deepseek',
        source: 'preset',
    },
    {
        id: 'GPT-6.2-Astra',
        label: 'GPT-6.2-Astra',
        multiplier: 4.34,
        badge: 'pro_only',
        iconKey: 'openai',
        source: 'preset',
    },
    {
        id: 'GPT-6-Astra',
        label: 'GPT-6-Astra',
        multiplier: 6.67,
        badge: 'pro_only',
        iconKey: 'openai',
        source: 'preset',
    },
    {
        id: 'GPT-6.2-Sol',
        label: 'GPT-6.2-Sol',
        multiplier: 1.09,
        badge: 'pro_only',
        iconKey: 'openai',
        source: 'preset',
    },
];
const WORKBUDDY_CLI_VALID_MODEL_IDS = new Set([
    // CN supported CLI IDs
    'hy4std',
    'hy4flash-free',
    'hy4flash',
    'minimax-m4',
    'deepseek-v4.1-flash',
    'glm-5.4',
    'glm-5.3',
    'glm-5.3-flash',
    'deepseek-v4-pro',
    'glm-5.2',
    // INTL supported CLI IDs
    'default-model',
    'fast-model',
    'balanced-model',
    'primary-model',
    'hy4-preview',
    'hy3',
    'gpt-6-astra',
    'gpt-6-sol',
    'minimax-m3.1-flash',
    // Shared/base fallback IDs
    'deepseek-v4-flash',
]);
const WORKBUDDY_CLI_MODEL_MAP_CN = {
    'deepseek-v4.1-flash': 'deepseek-v4.1-flash',
    'hy4flash': 'hy4flash-free',
    hy4: 'hy4std',
    fast: 'hy4flash',
    max: 'deepseek-v4-pro',
    'minimax-m4': 'minimax-m4',
    'workbuddy-default': 'deepseek-v4.1-flash',
    'workbuddy-fast': 'hy4flash',
    'workbuddy-deep': 'deepseek-v4-pro',
};
const WORKBUDDY_CLI_MODEL_MAP_INTL = {
    'deepseek-v4.1-flash': 'deepseek-v4.1-flash',
    'hy4flash': 'hy3',
    hy4: 'hy4-preview',
    fast: 'fast-model',
    max: 'primary-model',
    'minimax-m4': 'minimax-m3.1-flash',
    'workbuddy-default': 'default-model',
    'workbuddy-fast': 'fast-model',
    'workbuddy-deep': 'primary-model',
    'gpt-6-astra': 'gpt-6-astra',
    'gpt-6.2-sol': 'gpt-6-sol',
    'gpt-6.2-astra': 'gpt-6-astra',
};
const WORKBUDDY_CLI_MODEL_MAP_BASE = {
    'deepseek-v4-flash': 'deepseek-v4-flash',
    'deepseek-v4-pro': 'deepseek-v4-pro',
};
/**
 * Translate a Hub logical/display WorkBuddy model ID into the CLI `--model` slug.
 * Valid CLI slugs are returned as-is; unknown values pass through unchanged.
 */
function resolveWorkbuddyCliModelId(modelId, sourceId) {
    const trimmed = typeof modelId === 'string' ? modelId.trim() : '';
    if (!trimmed)
        return '';
    if (WORKBUDDY_CLI_VALID_MODEL_IDS.has(trimmed))
        return trimmed;
    const key = trimmed.toLowerCase().replace(/\s+/g, '');
    const editionMap = (0, workbuddyProfiles_1.sourceIdForEdition)(sourceId) === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
        ? WORKBUDDY_CLI_MODEL_MAP_INTL
        : WORKBUDDY_CLI_MODEL_MAP_CN;
    return editionMap[key] ?? WORKBUDDY_CLI_MODEL_MAP_BASE[key] ?? trimmed;
}
function isStaleFreeBadge(model, nowMs) {
    if (model.badge !== 'free_now')
        return false;
    if (model.source === 'preset')
        return true;
    if (!model.fetchedAt)
        return true;
    const fetchedMs = Date.parse(model.fetchedAt);
    if (!Number.isFinite(fetchedMs))
        return true;
    return nowMs - fetchedMs > STALE_FREE_WINDOW_MS;
}
/**
 * Merge `baseModels` with user `overrides`.
 * - `overrides[id]` always wins over `baseModels` (`badge: null` clears badge; `custom: true` adds user models).
 * - Sets `staleFreeBadge: true` when `badge === 'free_now'` and
 *   (`source === 'preset'` or `!fetchedAt` or `nowMs - Date.parse(fetchedAt) > 24h`).
 */
function mergeModels(baseModels, overrides, nowMs = Date.now()) {
    const result = [];
    const seen = new Set();
    for (const base of baseModels) {
        seen.add(base.id);
        const ov = overrides[base.id];
        const merged = {
            ...base,
        };
        if (ov) {
            merged.overridden = true;
            if (ov.label !== undefined)
                merged.label = ov.label;
            if (ov.multiplier !== undefined && Number.isFinite(ov.multiplier))
                merged.multiplier = ov.multiplier;
            if (ov.badge !== undefined)
                merged.badge = ov.badge;
            if (ov.iconKey !== undefined)
                merged.iconKey = ov.iconKey;
            if (ov.enabled !== undefined)
                merged.enabled = ov.enabled;
            if (ov.driftDetected !== undefined)
                merged.driftDetected = ov.driftDetected;
            if (ov.driftReason !== undefined)
                merged.driftReason = ov.driftReason;
            if (ov.custom)
                merged.isCustom = true;
        }
        if (isStaleFreeBadge(merged, nowMs)) {
            merged.staleFreeBadge = true;
        }
        result.push(merged);
    }
    // Append custom models present only in overrides
    for (const [id, ov] of Object.entries(overrides)) {
        if (seen.has(id))
            continue;
        if (!ov || !ov.custom)
            continue;
        const customModel = {
            id,
            label: ov.label ?? id,
            multiplier: ov.multiplier !== undefined && Number.isFinite(ov.multiplier) ? ov.multiplier : 1,
            ...(ov.badge !== undefined ? { badge: ov.badge } : {}),
            ...(ov.iconKey !== undefined ? { iconKey: ov.iconKey } : {}),
            source: 'custom',
            ...(ov.enabled !== undefined ? { enabled: ov.enabled } : {}),
            ...(ov.driftDetected !== undefined ? { driftDetected: ov.driftDetected } : {}),
            ...(ov.driftReason !== undefined ? { driftReason: ov.driftReason } : {}),
            isCustom: true,
            overridden: true,
        };
        if (isStaleFreeBadge(customModel, nowMs)) {
            customModel.staleFreeBadge = true;
        }
        result.push(customModel);
    }
    return result;
}
function cloneDefaultModels() {
    return exports.DEFAULT_WORKBUDDY_MODELS.map((m) => ({ ...m }));
}
function isValidStore(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const obj = value;
    return (obj.version === 2 &&
        typeof obj.selectedModelId === 'string' &&
        Array.isArray(obj.baseModels) &&
        typeof obj.overrides === 'object' &&
        obj.overrides !== null &&
        !Array.isArray(obj.overrides));
}
/**
 * Read-only local cache probe (buffer copy only; never writes to official client dirs).
 */
function copyLegacyJsonIfMissing(legacyFile, targetFile) {
    try {
        if (fs.existsSync(targetFile))
            return;
        if (!fs.existsSync(legacyFile))
            return;
        const stat = fs.statSync(legacyFile);
        if (!stat.isFile())
            return;
        fs.mkdirSync(path.dirname(targetFile), { recursive: true, mode: 0o700 });
        fs.copyFileSync(legacyFile, targetFile);
    }
    catch {
        /* best-effort legacy migration copy; never move/delete legacy file */
    }
}
function probeLocalReadOnlyCache(nowMs, options = {}) {
    let candidates;
    if (typeof options.snapshotDir === 'string' && options.snapshotDir.trim()) {
        const snapshotDir = options.snapshotDir;
        candidates = [
            path.join(snapshotDir, '.codebuddy', 'models.json'),
            path.join(snapshotDir, '.workbuddy', 'models.json'),
        ];
    }
    else if (typeof options.profileDir === 'string' && options.profileDir.trim()) {
        const profileDir = options.profileDir;
        candidates = [
            path.join(profileDir, '.codebuddy', 'models.json'),
            path.join(profileDir, '.workbuddy', 'models.json'),
        ];
    }
    else {
        const home = os.homedir();
        candidates = [
            path.join(home, '.codebuddy', 'models.json'),
            path.join(home, '.workbuddy', 'models.json'),
        ];
    }
    for (const candidate of candidates) {
        try {
            if (!fs.existsSync(candidate))
                continue;
            // Read into buffer copy only (never mutate official client directories)
            const buf = fs.readFileSync(candidate);
            if (!buf || buf.length === 0)
                continue;
            const parsed = JSON.parse(buf.toString('utf8'));
            const list = Array.isArray(parsed)
                ? parsed
                : parsed && typeof parsed === 'object' && Array.isArray(parsed.models)
                    ? parsed.models
                    : null;
            if (!list || list.length === 0)
                continue;
            const fetchedAt = new Date(nowMs).toISOString();
            const models = [];
            for (const item of list) {
                if (!item || typeof item !== 'object')
                    continue;
                const rec = item;
                const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : undefined;
                if (!id)
                    continue;
                const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim() : id;
                const mult = typeof rec.multiplier === 'number' && Number.isFinite(rec.multiplier) ? rec.multiplier : 1;
                const badge = rec.badge === 'free_now' ||
                    rec.badge === 'pro_only' ||
                    rec.badge === 'beta' ||
                    rec.badge === 'new' ||
                    rec.badge === null
                    ? rec.badge
                    : undefined;
                models.push({
                    id,
                    label,
                    multiplier: mult,
                    ...(badge !== undefined ? { badge } : {}),
                    ...(typeof rec.iconKey === 'string' ? { iconKey: rec.iconKey } : {}),
                    source: 'local_cache',
                    fetchedAt,
                });
            }
            if (models.length > 0) {
                return { models, source: 'local_cache', fetchedAt, rawSnapshot: parsed };
            }
        }
        catch {
            /* ignore unreadable cache files */
        }
    }
    return null;
}
class WorkbuddyModelsManager {
    constructor(hubDir, now = Date.now, freeQuotaProbe, options = {}) {
        this.hubDir = hubDir;
        this.now = now;
        this.options = options ?? {};
        this.sourceId = (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(this.options.sourceId) ?? undefined;
        const legacyFile = path.join(hubDir, 'workbuddy-models.json');
        if (this.sourceId) {
            const sourceFile = (0, workbuddyProfiles_1.workbuddySourceJsonPath)(hubDir, this.sourceId, 'models');
            if (this.sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
                copyLegacyJsonIfMissing(legacyFile, sourceFile);
            }
            this.file = sourceFile;
        }
        else {
            this.file = legacyFile;
        }
        const fallbackTz = this.sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
            ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
            : timezone_1.DEFAULT_RESET_TIMEZONE_CN;
        this.resetTimezone = (0, timezone_1.normalizeResetTimezone)(this.options.resetTimezone ?? this.options.timezone, fallbackTz);
        this.freeQuotaProbe = freeQuotaProbe ?? (() => this.probeFreeQuotaForScope());
        this.store = (0, atomicJson_1.readJsonWithBackupFallback)(this.file, isValidStore, () => ({
            version: 2,
            selectedModelId: exports.DEFAULT_WORKBUDDY_MODELS[0].id,
            syncSource: 'preset',
            baseModels: cloneDefaultModels(),
            overrides: {},
        }));
        this.freeQuota = this.safeProbeFreeQuota();
        if (!freeQuotaProbe && this.options.onCatalogServerQuota) {
            try {
                const snapshot = this.probeFreeQuotaSnapshotForScope();
                if (snapshot !== undefined) {
                    this.options.onCatalogServerQuota(snapshot, this.now());
                }
            }
            catch {
                /* passive local snapshot scan is best-effort */
            }
        }
    }
    getSourceId() {
        return this.sourceId;
    }
    getResetTimezone() {
        return this.resetTimezone;
    }
    setResetTimezone(tz) {
        const fallback = this.sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
            ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
            : timezone_1.DEFAULT_RESET_TIMEZONE_CN;
        this.resetTimezone = (0, timezone_1.normalizeResetTimezone)(tz, fallback);
        return this.resetTimezone;
    }
    getSnapshotDir() {
        if (typeof this.options.snapshotDir === 'string' && this.options.snapshotDir.trim()) {
            return this.options.snapshotDir;
        }
        if (this.sourceId) {
            try {
                return (0, workbuddyProfiles_1.snapshotWorkbuddyProfileCache)(this.hubDir, this.sourceId);
            }
            catch {
                return undefined;
            }
        }
        return undefined;
    }
    getProfileDirFallback() {
        if (typeof this.options.profileDir === 'string' && this.options.profileDir.trim()) {
            return this.options.profileDir;
        }
        if (this.sourceId)
            return (0, workbuddyProfiles_1.getWorkbuddyProfileDir)(this.hubDir, this.sourceId);
        return undefined;
    }
    probeFreeQuotaForScope() {
        const snapshotDir = this.getSnapshotDir();
        if (snapshotDir)
            return probeWorkbuddyFreeQuota({ snapshotDir });
        if (this.sourceId || this.options.profileDir) {
            const profileDir = this.getProfileDirFallback();
            if (profileDir)
                return probeWorkbuddyFreeQuota({ profileDir });
        }
        return probeWorkbuddyFreeQuota();
    }
    probeFreeQuotaSnapshotForScope() {
        const snapshotDir = this.getSnapshotDir();
        if (snapshotDir)
            return probeWorkbuddyFreeQuotaSnapshot({ snapshotDir });
        if (this.sourceId || this.options.profileDir) {
            const profileDir = this.getProfileDirFallback();
            if (profileDir)
                return probeWorkbuddyFreeQuotaSnapshot({ profileDir });
        }
        return probeWorkbuddyFreeQuotaSnapshot();
    }
    cacheProbeOptions() {
        if (this.sourceId || this.options.snapshotDir || this.options.profileDir) {
            const snapshotDir = this.getSnapshotDir();
            if (snapshotDir)
                return { snapshotDir };
            const profileDir = this.getProfileDirFallback();
            if (profileDir)
                return { profileDir };
        }
        return {};
    }
    safeProbeFreeQuota() {
        try {
            const probed = this.freeQuotaProbe();
            if (probed && (typeof probed.remainingPercent === 'number' || probed.remainingPercent === null)) {
                return { ...probed };
            }
        }
        catch {
            /* probe failures degrade to unavailable */
        }
        return { remainingPercent: null, source: 'unavailable' };
    }
    persist() {
        try {
            (0, atomicJson_1.atomicWriteJsonWithBackup)(this.file, this.store);
        }
        catch {
            /* persistence error must not crash tasks */
        }
    }
    getFreeQuotas(nowMs = this.now()) {
        try {
            return this.options.getFreeQuotas?.(nowMs) ?? {};
        }
        catch {
            return {};
        }
    }
    getSnapshot(nowMs = this.now()) {
        const models = mergeModels(this.store.baseModels, this.store.overrides, nowMs);
        const freeQuotas = this.getFreeQuotas(nowMs);
        for (const model of models) {
            const quota = freeQuotas[model.id];
            if (!quota)
                continue;
            model.exhaustedToday = quota.exhaustedToday === true;
            model.resetAt = quota.resetAt;
            model.nearLimitWarned = quota.nearLimitWarned === true;
            model.freeQuotaMode = quota.mode;
            model.freeQuota = quota;
            if (quota.driftDetected === true)
                model.driftDetected = true;
        }
        return {
            selectedModelId: this.store.selectedModelId,
            ...(this.store.lastSyncedAt ? { lastSyncedAt: this.store.lastSyncedAt } : {}),
            syncSource: this.store.syncSource,
            models,
            freeQuota: { ...this.freeQuota },
            ...(Object.keys(freeQuotas).length > 0 ? { freeQuotas } : {}),
        };
    }
    getFreeQuota() {
        return { ...this.freeQuota };
    }
    /**
     * Event-driven read-only sync. Updates `baseModels` + `lastSyncedAt` + `syncSource`
     * WITHOUT touching user `overrides`.
     */
    async refresh(probeFn) {
        const nowMs = this.now();
        const nowIso = new Date(nowMs).toISOString();
        let probed = null;
        try {
            probed = probeFn ? await probeFn() : probeLocalReadOnlyCache(nowMs, this.cacheProbeOptions());
        }
        catch {
            probed = null;
        }
        if (probed && Array.isArray(probed.models) && probed.models.length > 0) {
            this.store.baseModels = probed.models.map((m) => ({
                ...m,
                source: m.source ?? probed.source,
                fetchedAt: m.fetchedAt ?? probed.fetchedAt ?? nowIso,
            }));
            this.store.syncSource = probed.source;
            this.store.lastSyncedAt = probed.fetchedAt ?? nowIso;
        }
        else {
            this.store.baseModels = cloneDefaultModels();
            this.store.syncSource = 'preset';
            this.store.lastSyncedAt = nowIso;
        }
        this.persist();
        if (probed && probed.freeQuota) {
            this.freeQuota = { ...probed.freeQuota };
        }
        else {
            this.freeQuota = this.safeProbeFreeQuota();
        }
        if (this.options.onCatalogServerQuota) {
            try {
                const snapshot = probed?.rawSnapshot ?? probed;
                if (snapshot !== undefined && snapshot !== null) {
                    this.options.onCatalogServerQuota(snapshot, nowMs);
                }
                if (!probeFn) {
                    const localSnapshot = this.probeFreeQuotaSnapshotForScope();
                    if (localSnapshot !== undefined) {
                        this.options.onCatalogServerQuota(localSnapshot, nowMs);
                    }
                }
            }
            catch {
                /* passive catalog scan is best-effort */
            }
        }
        return this.getSnapshot(nowMs);
    }
    selectModel(modelId) {
        const trimmed = modelId.trim();
        if (trimmed) {
            this.store.selectedModelId = trimmed;
            this.persist();
        }
        return this.getSnapshot();
    }
    setOverride(modelId, patch) {
        const trimmed = modelId.trim();
        if (trimmed) {
            const existing = this.store.overrides[trimmed] ?? {};
            this.store.overrides[trimmed] = { ...existing, ...patch };
            this.persist();
        }
        return this.getSnapshot();
    }
    resetOverride(modelIdOrAll) {
        if (!modelIdOrAll || modelIdOrAll === 'all' || modelIdOrAll === '*') {
            this.store.overrides = {};
        }
        else {
            delete this.store.overrides[modelIdOrAll];
        }
        this.persist();
        return this.getSnapshot();
    }
    /**
     * If a model expected to be free (`multiplier === 0` or `badge === 'free_now'`)
     * actually consumed credits (`creditsSpent > 0`), mark drift, strip `free_now`
     * routing eligibility, persist, and return `{ drifted: true, modelId, creditsSpent }`.
     */
    verifyMultiplierDrift(modelId, creditsSpent) {
        const merged = mergeModels(this.store.baseModels, this.store.overrides, this.now());
        const target = merged.find((m) => m.id === modelId);
        if (!target || !Number.isFinite(creditsSpent) || creditsSpent <= 0) {
            return { drifted: false, modelId, creditsSpent: Number.isFinite(creditsSpent) ? creditsSpent : 0 };
        }
        if (target.multiplier === 0 || target.badge === 'free_now') {
            const reason = `Expected 0x/free_now for ${modelId} but consumed ${creditsSpent} credits`;
            const existing = this.store.overrides[modelId] ?? {};
            this.store.overrides[modelId] = {
                ...existing,
                badge: null,
                driftDetected: true,
                driftReason: reason,
            };
            this.persist();
            return { drifted: true, modelId, creditsSpent, reason };
        }
        return { drifted: false, modelId, creditsSpent };
    }
}
exports.WorkbuddyModelsManager = WorkbuddyModelsManager;
//# sourceMappingURL=workbuddyModels.js.map