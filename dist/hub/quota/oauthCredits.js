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
exports.OAuthCreditsQuota = void 0;
exports.projectPublicWorkbuddyQuad = projectPublicWorkbuddyQuad;
/**
 * WorkBuddy OAuth / CLI-frame / manual-reconcile credits quota driver
 * (Contract Slice B v1 §2, Decision 4A: never fabricates fake credits).
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const atomicJson_1 = require("../atomicJson");
const balanceApi_1 = require("./balanceApi");
const workbuddyModels_1 = require("../workbuddyModels");
const timezone_1 = require("../timezone");
const workbuddyProfiles_1 = require("../workbuddyProfiles");
const workbuddyFreeQuota_1 = require("../workbuddyFreeQuota");
const WORKBUDDY_CREDIT_SOURCES = [
    'jsonl_ledger',
    'jsonl_missing',
    'stream_json',
];
function sanitizeCreditSource(value) {
    return typeof value === 'string' && WORKBUDDY_CREDIT_SOURCES.includes(value)
        ? value
        : undefined;
}
const STALE_LOCK_MS = 30000;
const REQUEST_TIMEOUT_MS = 10000;
const DEFAULT_EXPIRING_SOON_HOURS = 48;
const CHECKIN_BLOCK_DURATION_MS = 24 * 3600000;
const FREE_QUOTA_SOURCES = [
    'local_cache',
    'cli',
    'reconcile',
    'unavailable',
];
let atomicWriteSeq = 0;
function createDefaultStateStore(nowMs, tz = timezone_1.DEFAULT_RESET_TIMEZONE_CN) {
    return {
        version: 2,
        packages: [],
        expiringSoonWindowHours: DEFAULT_EXPIRING_SOON_HOURS,
        todayUsage: {
            date: dayKeyForTimezone(nowMs, tz),
            inputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            outputTokens: 0,
            estimatedCreditsSpent: 0,
        },
        checkin: {
            mode: 'client_link_only',
            serverVerified: false,
        },
        credentialHealth: {
            status: 'unknown',
            cliInstalled: false,
            consecutiveFailures: 0,
        },
        modelCooldowns: {},
        freeQuotas: {},
    };
}
function isValidStateStore(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return false;
    const obj = value;
    return (obj.version === 2 &&
        Array.isArray(obj.packages) &&
        typeof obj.todayUsage === 'object' &&
        obj.todayUsage !== null &&
        typeof obj.checkin === 'object' &&
        obj.checkin !== null &&
        typeof obj.credentialHealth === 'object' &&
        obj.credentialHealth !== null);
}
function cloneStateStore(state, includeLedgerSeen = true) {
    const { ledgerSeen: _ledgerSeen, ...stateWithoutLedgerSeen } = state;
    return {
        ...(includeLedgerSeen ? state : stateWithoutLedgerSeen),
        packages: state.packages.map((p) => ({ ...p })),
        todayUsage: { ...state.todayUsage },
        checkin: { ...state.checkin },
        credentialHealth: { ...state.credentialHealth },
        modelCooldowns: Object.fromEntries(Object.entries(state.modelCooldowns).map(([k, v]) => [k, { ...v }])),
        freeQuotas: (0, workbuddyFreeQuota_1.cloneFreeQuotasMap)(state.freeQuotas),
        ...(state.freeQuota ? { freeQuota: { ...state.freeQuota } } : {}),
        ...(includeLedgerSeen && state.ledgerSeen
            ? {
                ledgerSeen: Object.fromEntries(Object.entries(state.ledgerSeen).map(([k, v]) => [k, { ...v }])),
            }
            : {}),
    };
}
/** Strip internal persisted bookkeeping that is not part of the public HUD snapshot. */
function projectPublicWorkbuddyQuad(quad) {
    if (!quad || typeof quad !== 'object')
        return quad;
    if (!Object.prototype.hasOwnProperty.call(quad, 'ledgerSeen'))
        return quad;
    const { ledgerSeen: _ledgerSeen, ...publicQuad } = quad;
    return publicQuad;
}
function dayKeyForTimezone(now, tz) {
    return (0, timezone_1.getDateKeyInTimezone)(new Date(now), tz);
}
function isValidDateKey(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
        return false;
    const ms = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}
function sanitizeCheckinState(raw) {
    const src = asObj(raw) ?? {};
    const out = {
        mode: 'client_link_only',
        serverVerified: false,
    };
    if (isValidDateKey(src.localDismissedDate))
        out.localDismissedDate = src.localDismissedDate;
    if (typeof src.lastAttemptAt === 'string')
        out.lastAttemptAt = src.lastAttemptAt;
    if (typeof src.blockedUntil === 'string')
        out.blockedUntil = src.blockedUntil;
    if (typeof src.lastError === 'string')
        out.lastError = src.lastError;
    if (typeof src.claimUrl === 'string')
        out.claimUrl = src.claimUrl;
    if (typeof src.endpoint === 'string')
        out.endpoint = src.endpoint;
    return out;
}
function monthKeyForTimezone(now, tz) {
    return dayKeyForTimezone(now, tz).slice(0, 7);
}
function asObj(value) {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value
        : undefined;
}
function finiteNum(value) {
    if (typeof value === 'number' && Number.isFinite(value))
        return value;
    if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
        return Number(value);
    }
    return undefined;
}
function nonNegativeFinite(value) {
    const parsed = finiteNum(value);
    return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}
const LEDGER_SEEN_MAX_AGE_MS = 7 * 24 * 3600000;
const LEDGER_SEEN_MAX_ENTRIES = 5000;
/** Sanitize persisted ledgerSeen: drop stale/invalid entries and keep the 5000 newest. */
function sanitizeLedgerSeen(raw, nowMs) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return {};
    const kept = [];
    for (const [key, value] of Object.entries(raw)) {
        const obj = asObj(value);
        if (!obj || !key)
            continue;
        const atMs = finiteNum(obj.atMs);
        if (atMs === undefined ||
            atMs < 0 ||
            atMs > nowMs ||
            nowMs - atMs > LEDGER_SEEN_MAX_AGE_MS) {
            continue;
        }
        const entry = { atMs };
        const creditCents = nonNegativeFinite(obj.creditCents);
        const originalCents = nonNegativeFinite(obj.originalCents);
        if (creditCents !== undefined)
            entry.creditCents = creditCents;
        if (originalCents !== undefined)
            entry.originalCents = originalCents;
        kept.push({ key, entry });
    }
    kept.sort((a, b) => a.entry.atMs - b.entry.atMs);
    const trimmed = kept.length > LEDGER_SEEN_MAX_ENTRIES ? kept.slice(-LEDGER_SEEN_MAX_ENTRIES) : kept;
    return Object.fromEntries(trimmed.map(({ key, entry }) => [key, entry]));
}
function sanitizeExpiringSoon(list) {
    if (!Array.isArray(list))
        return [];
    const out = [];
    for (const item of list) {
        const obj = asObj(item);
        if (!obj)
            continue;
        const amount = finiteNum(obj.amount);
        const daysLeft = finiteNum(obj.daysLeft ?? obj.days_left);
        if (amount !== undefined && amount >= 0 && daysLeft !== undefined && daysLeft >= 0) {
            out.push({ amount, daysLeft });
        }
    }
    return out;
}
function clampFreeQuotaPercent(value) {
    return Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
}
function freeQuotaEquals(a, b) {
    if (a === b)
        return true;
    if (!a || !b)
        return false;
    return (a.remainingPercent === b.remainingPercent &&
        a.used === b.used &&
        a.limit === b.limit &&
        a.source === b.source);
}
function sanitizeFreeQuota(raw) {
    const obj = asObj(raw);
    if (!obj)
        return undefined;
    const source = FREE_QUOTA_SOURCES.includes(String(obj.source))
        ? obj.source
        : 'unavailable';
    let remainingPercent = null;
    if (obj.remainingPercent === null) {
        remainingPercent = null;
    }
    else {
        const pct = finiteNum(obj.remainingPercent);
        if (pct !== undefined)
            remainingPercent = clampFreeQuotaPercent(pct);
    }
    const used = finiteNum(obj.used);
    const limit = finiteNum(obj.limit);
    return {
        remainingPercent,
        ...(used !== undefined && used >= 0 ? { used } : {}),
        ...(limit !== undefined && limit >= 0 ? { limit } : {}),
        source,
    };
}
function freeQuotaFromMeta(meta) {
    if (!meta)
        return undefined;
    const container = meta.freeQuota;
    let percentInput = meta.freeQuotaPercent;
    let usedInput = container?.used ?? meta.freeQuotaUsed;
    let limitInput = container?.limit ?? meta.freeQuotaLimit;
    if (container && container.remainingPercent !== undefined) {
        percentInput = container.remainingPercent;
    }
    if (percentInput === undefined && usedInput === undefined && limitInput === undefined) {
        return undefined;
    }
    let remainingPercent = null;
    if (percentInput === null) {
        remainingPercent = null;
    }
    else {
        const pct = finiteNum(percentInput);
        if (pct !== undefined)
            remainingPercent = clampFreeQuotaPercent(pct);
    }
    const used = finiteNum(usedInput);
    const limit = finiteNum(limitInput);
    if (remainingPercent === null && used !== undefined && limit !== undefined && limit > 0) {
        remainingPercent = clampFreeQuotaPercent(100 - (used / limit) * 100);
    }
    if (remainingPercent === null && percentInput === undefined)
        return undefined;
    return {
        remainingPercent,
        ...(used !== undefined && used >= 0 ? { used } : {}),
        ...(limit !== undefined && limit >= 0 ? { limit } : {}),
        source: 'cli',
    };
}
function writeAtomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    atomicWriteSeq += 1;
    const temporary = `${file}.${process.pid}.${Date.now()}.${atomicWriteSeq}.tmp`;
    try {
        fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', {
            encoding: 'utf8',
            mode: 0o600,
            flag: 'wx',
        });
        fs.renameSync(temporary, file);
    }
    finally {
        if (fs.existsSync(temporary)) {
            try {
                fs.unlinkSync(temporary);
            }
            catch {
                /* ignore cleanup error */
            }
        }
    }
}
function cloneData(data) {
    return {
        ...data,
        expiringSoon: data.expiringSoon.map((item) => ({ ...item })),
    };
}
function emptyStoreData(now, tz = 'UTC') {
    return {
        version: 1,
        source: 'unconfigured',
        spentTodayCredits: 0,
        spentTodayOriginalCredits: 0,
        spentMonthCredits: 0,
        dayKey: dayKeyForTimezone(now, tz),
        monthKey: monthKeyForTimezone(now, tz),
        expiringSoon: [],
    };
}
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
class OAuthCreditsQuota {
    constructor(hubDir, now = Date.now, fetchImpl = balanceApi_1.nodeFetch, options = {}) {
        this.inflightRefresh = null;
        this.lastFreeQuotaCacheProbeAt = 0;
        this.hubDir = hubDir;
        this.now = now;
        this.fetchImpl = fetchImpl;
        const requestedSourceId = options.sourceId !== undefined
            ? (0, workbuddyProfiles_1.normalizeWorkbuddySourceId)(options.sourceId) ?? workbuddyProfiles_1.WORKBUDDY_SOURCE_CN
            : undefined;
        this.sourceId = requestedSourceId;
        const legacyCreditsFile = path.join(hubDir, 'workbuddy-credits.json');
        const legacyStateFile = path.join(hubDir, 'workbuddy-state.json');
        if (this.sourceId) {
            const sourceCreditsFile = (0, workbuddyProfiles_1.workbuddySourceJsonPath)(hubDir, this.sourceId, 'credits');
            const sourceStateFile = (0, workbuddyProfiles_1.workbuddySourceJsonPath)(hubDir, this.sourceId, 'state');
            if (this.sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_CN) {
                copyLegacyJsonIfMissing(legacyCreditsFile, sourceCreditsFile);
                copyLegacyJsonIfMissing(legacyStateFile, sourceStateFile);
            }
            this.file = sourceCreditsFile;
            this.stateFile = sourceStateFile;
        }
        else {
            this.file = legacyCreditsFile;
            this.stateFile = legacyStateFile;
        }
        const fallbackTz = this.sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
            ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
            : timezone_1.DEFAULT_RESET_TIMEZONE_CN;
        const hasExplicitTz = options.resetTimezone !== undefined || options.timezone !== undefined;
        this.resetTimezone = (0, timezone_1.normalizeResetTimezone)(options.resetTimezone ?? options.timezone, fallbackTz);
        this.creditsDayTimezone =
            !this.sourceId && !hasExplicitTz ? 'UTC' : this.resetTimezone;
        const sourceId = this.sourceId;
        const explicitSnapshotDir = typeof options.snapshotDir === 'string' && options.snapshotDir.trim()
            ? options.snapshotDir
            : undefined;
        const explicitProfileDir = typeof options.profileDir === 'string' && options.profileDir.trim()
            ? options.profileDir
            : undefined;
        if (options.freeQuotaProbe) {
            this.freeQuotaProbe = options.freeQuotaProbe;
        }
        else if (sourceId || explicitSnapshotDir || explicitProfileDir) {
            this.freeQuotaProbe = () => {
                if (explicitSnapshotDir)
                    return (0, workbuddyModels_1.probeWorkbuddyFreeQuota)({ snapshotDir: explicitSnapshotDir });
                if (sourceId) {
                    const snapshotDir = (0, workbuddyProfiles_1.snapshotWorkbuddyProfileCache)(this.hubDir, sourceId);
                    return (0, workbuddyModels_1.probeWorkbuddyFreeQuota)({ snapshotDir });
                }
                if (explicitProfileDir)
                    return (0, workbuddyModels_1.probeWorkbuddyFreeQuota)({ profileDir: explicitProfileDir });
                return { remainingPercent: null, source: 'unavailable' };
            };
        }
        else {
            this.freeQuotaProbe = () => (0, workbuddyModels_1.probeWorkbuddyFreeQuota)();
        }
        this.data = this.load();
        this.state = (0, atomicJson_1.readJsonWithBackupFallback)(this.stateFile, isValidStateStore, () => createDefaultStateStore(this.now(), this.resetTimezone));
        if (!this.state.modelCooldowns)
            this.state.modelCooldowns = {};
        if (!Number.isFinite(this.state.expiringSoonWindowHours) || this.state.expiringSoonWindowHours <= 0) {
            this.state.expiringSoonWindowHours = DEFAULT_EXPIRING_SOON_HOURS;
        }
        this.state.checkin = sanitizeCheckinState(this.state.checkin);
        this.state.freeQuotas = (0, workbuddyFreeQuota_1.sanitizeFreeQuotasMap)(this.state.freeQuotas, this.now(), this.resetTimezone);
        const persistedFreeQuota = sanitizeFreeQuota(this.state.freeQuota);
        if (persistedFreeQuota &&
            (persistedFreeQuota.source === 'reconcile' || persistedFreeQuota.source === 'cli')) {
            this.state.freeQuota = persistedFreeQuota;
        }
        else {
            this.state.freeQuota = this.probeFreeQuotaSafe();
        }
        this.freeQuotaEngine = new workbuddyFreeQuota_1.WorkbuddyFreeQuotaEngine({
            now: () => this.now(),
            initial: this.state.freeQuotas,
            resetTimezone: this.resetTimezone,
            ...(this.sourceId ? { sourceId: this.sourceId } : {}),
            persist: (freeQuotas) => {
                this.state.freeQuotas = freeQuotas;
                this.persistState();
            },
            ...(options.onFreeQuotaAlert ? { onAlert: options.onFreeQuotaAlert } : {}),
            ...(options.onMultiplierDrift ? { onMultiplierDrift: options.onMultiplierDrift } : {}),
        });
        this.state.ledgerSeen = sanitizeLedgerSeen(this.state.ledgerSeen, this.now());
        if (!isValidDateKey(this.state.ledgerDayKey))
            delete this.state.ledgerDayKey;
        const persistedActual = nonNegativeFinite(this.state.todayActualCreditsCents);
        if (persistedActual !== undefined)
            this.state.todayActualCreditsCents = persistedActual;
        else
            delete this.state.todayActualCreditsCents;
        const persistedOriginal = nonNegativeFinite(this.state.todayOriginalCreditsCents);
        if (persistedOriginal !== undefined)
            this.state.todayOriginalCreditsCents = persistedOriginal;
        else
            delete this.state.todayOriginalCreditsCents;
        const persistedSource = sanitizeCreditSource(this.state.creditSource);
        if (persistedSource)
            this.state.creditSource = persistedSource;
        else
            delete this.state.creditSource;
        this.lastFreeQuotaCacheProbeAt = this.now();
    }
    getResetTimezone() {
        return this.resetTimezone;
    }
    getCreditsDayTimezone() {
        return this.creditsDayTimezone;
    }
    setResetTimezone(tz, nowMsArg) {
        const fallback = this.sourceId === workbuddyProfiles_1.WORKBUDDY_SOURCE_INTL
            ? timezone_1.DEFAULT_RESET_TIMEZONE_INTL
            : timezone_1.DEFAULT_RESET_TIMEZONE_CN;
        const next = (0, timezone_1.normalizeResetTimezone)(tz, fallback);
        this.resetTimezone = next;
        this.creditsDayTimezone = next;
        this.freeQuotaEngine.setResetTimezone(next, nowMsArg);
        this.rollover();
        this.rolloverShanghaiDay(nowMsArg);
        return this.resetTimezone;
    }
    probeFreeQuotaSafe() {
        try {
            const probed = sanitizeFreeQuota(this.freeQuotaProbe());
            if (probed)
                return probed;
        }
        catch {
            /* read-only probe failures degrade to unavailable */
        }
        return { remainingPercent: null, source: 'unavailable' };
    }
    getFreeQuota() {
        const current = sanitizeFreeQuota(this.state.freeQuota);
        return current ? { ...current } : { remainingPercent: null, source: 'unavailable' };
    }
    /** Re-probe read-only local cache; keeps explicit reconcile/cli values unless `force` is true. */
    refreshFreeQuotaFromCache(force = false) {
        this.lastFreeQuotaCacheProbeAt = this.now();
        const existing = sanitizeFreeQuota(this.state.freeQuota);
        if (!force &&
            existing &&
            (existing.source === 'reconcile' || existing.source === 'cli') &&
            existing.remainingPercent !== null) {
            return { ...existing };
        }
        const probed = this.probeFreeQuotaSafe();
        if (!freeQuotaEquals(existing, probed)) {
            this.state.freeQuota = probed;
            this.persistState();
        }
        return { ...probed };
    }
    setFreeQuota(freeQuota) {
        const sanitized = sanitizeFreeQuota(freeQuota) ?? {
            remainingPercent: null,
            source: 'unavailable',
        };
        this.state.freeQuota = sanitized;
        this.persistState();
        return { ...sanitized };
    }
    // ───────────────────────────── WorkBuddy v3.4 Free-Quota Engine ─────────────────────────────
    getFreeQuotas(nowMs) {
        return this.freeQuotaEngine.getAll(nowMs);
    }
    getFreeQuotaForModel(modelId, nowMs) {
        return this.freeQuotaEngine.get(modelId, nowMs);
    }
    isFreeQuotaExhausted(modelId, nowMs) {
        return this.freeQuotaEngine.isExhausted(modelId, nowMs);
    }
    recordFreeQuotaRun(modelId, input, nowMs) {
        return this.freeQuotaEngine.recordRun(modelId, input, nowMs);
    }
    recordFreeQuotaHardLimit(modelId, input, options) {
        return this.freeQuotaEngine.recordHardLimitError(modelId, input, options);
    }
    recordFreeQuotaServerFrame(frame, options) {
        return this.freeQuotaEngine.recordServerFrame(frame, options);
    }
    applyFreeQuotaServerExtraction(modelId, extraction, nowMs) {
        return this.freeQuotaEngine.applyServerExtraction(modelId, extraction, nowMs);
    }
    scanCatalogFreeQuota(snapshot, options) {
        return this.freeQuotaEngine.scanSnapshotForServerQuota(snapshot, options);
    }
    recordFreeQuotaFieldEntries(source, entries) {
        this.freeQuotaEngine.recordSanitizedFieldEntries(source, entries);
    }
    setFreeQuotaOverride(modelId, unit, value, nowMs) {
        return this.freeQuotaEngine.setManualOverride(modelId, unit, value, nowMs);
    }
    clearFreeQuotaOverride(modelId, nowMs) {
        return this.freeQuotaEngine.clearManualOverride(modelId, nowMs);
    }
    resetFreeQuotaDay(modelId, nowMs, tz) {
        return this.freeQuotaEngine.resetDay(modelId, nowMs, tz);
    }
    getFreeQuotaFieldInspection() {
        return this.freeQuotaEngine.getFieldInspection();
    }
    getFreeQuotaAlerts(nowMs) {
        return this.freeQuotaEngine.getActiveAlerts(nowMs);
    }
    load() {
        try {
            const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            if (raw && raw.version === 1) {
                const now = this.now();
                const validSource = raw.source === 'oauth_api' ||
                    raw.source === 'cli_frame' ||
                    raw.source === 'manual_reconcile' ||
                    raw.source === 'jsonl_ledger' ||
                    raw.source === 'unconfigured'
                    ? raw.source
                    : 'unconfigured';
                return {
                    version: 1,
                    source: validSource,
                    ...(finiteNum(raw.remainingCredits) !== undefined ? { remainingCredits: Math.max(0, Number(raw.remainingCredits)) } : {}),
                    spentTodayCredits: finiteNum(raw.spentTodayCredits) ?? 0,
                    spentTodayOriginalCredits: nonNegativeFinite(raw.spentTodayOriginalCredits) ?? 0,
                    spentMonthCredits: finiteNum(raw.spentMonthCredits) ?? 0,
                    dayKey: typeof raw.dayKey === 'string' && raw.dayKey
                        ? raw.dayKey
                        : dayKeyForTimezone(now, this.creditsDayTimezone),
                    monthKey: typeof raw.monthKey === 'string' && raw.monthKey
                        ? raw.monthKey
                        : monthKeyForTimezone(now, this.creditsDayTimezone),
                    expiringSoon: sanitizeExpiringSoon(raw.expiringSoon),
                    ...(typeof raw.reconciledAt === 'string' ? { reconciledAt: raw.reconciledAt } : {}),
                    ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
                    ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
                    ...(sanitizeCreditSource(raw.creditSource) ? { creditSource: sanitizeCreditSource(raw.creditSource) } : {}),
                };
            }
        }
        catch {
            /* start clean */
        }
        return emptyStoreData(this.now(), this.creditsDayTimezone);
    }
    rollover(nowMs = this.now()) {
        const now = nowMs;
        const day = dayKeyForTimezone(now, this.creditsDayTimezone);
        const month = monthKeyForTimezone(now, this.creditsDayTimezone);
        if (this.data.dayKey !== day) {
            this.data.dayKey = day;
            this.data.spentTodayCredits = 0;
            this.data.spentTodayOriginalCredits = 0;
        }
        if (this.data.monthKey !== month) {
            this.data.monthKey = month;
            this.data.spentMonthCredits = 0;
        }
    }
    persist() {
        try {
            writeAtomic(this.file, this.data);
        }
        catch {
            /* persistence error must not crash tasks */
        }
    }
    persistState() {
        try {
            this.state.updatedAt = new Date(this.now()).toISOString();
            (0, atomicJson_1.atomicWriteJsonWithBackup)(this.stateFile, this.state);
        }
        catch {
            /* persistence error must not crash tasks */
        }
    }
    rolloverShanghaiDay(nowMs = this.now()) {
        const today = (0, timezone_1.getDateKeyInTimezone)(new Date(nowMs), this.resetTimezone);
        if (this.state.todayUsage.date !== today) {
            this.state.todayUsage = {
                date: today,
                inputTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                outputTokens: 0,
                estimatedCreditsSpent: 0,
            };
        }
    }
    // ───────────────────────────── WorkBuddy v2 Quad-Telemetry Methods ─────────────────────────────
    /**
     * Replace tracked credit packages and persist.
     */
    setPackages(packages) {
        this.state.packages = packages.map((pkg) => ({
            ...pkg,
            remaining: Math.max(0, Number.isFinite(pkg.remaining) ? pkg.remaining : 0),
            exhausted: pkg.exhausted ?? pkg.remaining <= 0,
        }));
        this.persistState();
        return cloneStateStore(this.state);
    }
    /**
     * Configure checkin mode / endpoint / claimUrl and persist.
     */
    configureCheckin(patch) {
        const merged = sanitizeCheckinState({ ...this.state.checkin, ...patch });
        if (patch.mode === 'manual_api' || patch.mode === 'manual_link' || patch.mode === 'client_link_only') {
            merged.mode = patch.mode;
        }
        this.state.checkin = merged;
        this.persistState();
        return { ...this.state.checkin };
    }
    /** Locally dismiss today's check-in reminder (same day key as `todayUsage.date`). */
    dismissCheckinToday(nowMs = this.now()) {
        this.rolloverShanghaiDay(nowMs);
        this.state.checkin = {
            ...sanitizeCheckinState(this.state.checkin),
            mode: 'client_link_only',
            serverVerified: false,
            localDismissedDate: (0, timezone_1.getDateKeyInTimezone)(new Date(nowMs), this.resetTimezone),
        };
        this.persistState();
        return { ...this.state.checkin, mode: 'client_link_only', serverVerified: false };
    }
    /**
     * Deduct credits across packages: earliest `expiresAt` first -> no-expiry next.
     * Sets `exhausted = true` when a package's remaining credits reach 0.
     */
    deductPackageCredits(creditsUsed) {
        const amount = finiteNum(creditsUsed);
        if (amount === undefined || amount <= 0) {
            return cloneStateStore(this.state);
        }
        const nowMs = this.now();
        // Build indexed list of eligible (non-exhausted, unexpired) packages
        const eligible = this.state.packages
            .map((pkg, idx) => {
            const expMs = pkg.expiresAt ? Date.parse(pkg.expiresAt) : Number.POSITIVE_INFINITY;
            const expired = Number.isFinite(expMs) && expMs <= nowMs;
            return { pkg, idx, expMs: Number.isFinite(expMs) ? expMs : Number.POSITIVE_INFINITY, expired };
        })
            .filter((entry) => !entry.pkg.exhausted && entry.pkg.remaining > 0 && !entry.expired)
            .sort((a, b) => a.expMs - b.expMs || a.idx - b.idx);
        let remainingToDeduct = amount;
        for (const entry of eligible) {
            if (remainingToDeduct <= 0)
                break;
            const take = Math.min(entry.pkg.remaining, remainingToDeduct);
            entry.pkg.remaining = Math.max(0, Number((entry.pkg.remaining - take).toFixed(6)));
            remainingToDeduct = Math.max(0, Number((remainingToDeduct - take).toFixed(6)));
            if (entry.pkg.remaining <= 0) {
                entry.pkg.remaining = 0;
                entry.pkg.exhausted = true;
            }
        }
        this.persistState();
        return cloneStateStore(this.state);
    }
    /**
     * Accumulate today's token usage, rolling on `Asia/Shanghai` (`YYYY-MM-DD`) boundary.
     */
    recordDailyUsage(input) {
        const nowMs = this.now();
        this.rolloverShanghaiDay(nowMs);
        const add = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
        this.state.todayUsage.inputTokens += add(input.inputTokens);
        this.state.todayUsage.cacheReadTokens += add(input.cacheReadTokens);
        this.state.todayUsage.cacheWriteTokens += add(input.cacheWriteTokens);
        this.state.todayUsage.outputTokens += add(input.outputTokens);
        this.state.todayUsage.estimatedCreditsSpent += add(input.estimatedCreditsSpent);
        this.persistState();
        return { ...this.state.todayUsage };
    }
    /**
     * Legacy alias: delegates to local dismissal (never records a claimed state).
     */
    markCheckinClaimed(_source = 'manual') {
        return this.dismissCheckinToday();
    }
    /**
     * Optional manual API check-in.
     * Only runs if `checkin.mode === 'manual_api'`, not in `blockedUntil`, and not paused.
     * Zero retries. On 401/403/429/risk sets 24h `blockedUntil` + `credentialHealth.status = 'paused'`.
     */
    async claimViaApi(fetchFn, options = {}) {
        const nowMs = this.now();
        if (this.state.checkin.mode !== 'manual_api') {
            return { ok: false, skipped: true, error: 'Check-in mode is not manual_api.' };
        }
        if (this.state.credentialHealth.status === 'paused') {
            return { ok: false, skipped: true, error: 'Credential health is paused.' };
        }
        if (this.state.checkin.blockedUntil) {
            const blockedMs = Date.parse(this.state.checkin.blockedUntil);
            if (Number.isFinite(blockedMs) && nowMs < blockedMs) {
                return { ok: false, skipped: true, error: `Check-in API blocked until ${this.state.checkin.blockedUntil}.` };
            }
        }
        const endpoint = options.endpoint ?? this.state.checkin.endpoint;
        if (!endpoint) {
            return { ok: false, skipped: true, error: 'No check-in endpoint configured.' };
        }
        this.state.checkin.lastAttemptAt = new Date(nowMs).toISOString();
        const doFetch = fetchFn ?? this.fetchImpl;
        const headers = { Accept: 'application/json' };
        if (options.token)
            headers.Authorization = `Bearer ${options.token}`;
        try {
            const res = await doFetch(endpoint, {
                method: 'GET',
                headers,
                timeoutMs: REQUEST_TIMEOUT_MS,
            });
            const bodyLower = (res.body ?? '').toLowerCase();
            const isRiskOrAuth = res.status === 401 ||
                res.status === 403 ||
                res.status === 429 ||
                bodyLower.includes('risk') ||
                bodyLower.includes('captcha');
            if (isRiskOrAuth) {
                const blockedUntil = new Date(nowMs + CHECKIN_BLOCK_DURATION_MS).toISOString();
                this.state.checkin.blockedUntil = blockedUntil;
                this.state.checkin.lastError = `HTTP ${res.status}`;
                this.pauseCredentialHealth(`Check-in API rejected (HTTP ${res.status})`, res.status);
                return { ok: false, status: res.status, error: `HTTP ${res.status}` };
            }
            if (res.status >= 200 && res.status < 300) {
                const claimedDate = (0, timezone_1.getDateKeyInTimezone)(new Date(nowMs), this.resetTimezone);
                this.state.checkin.serverVerified = false;
                delete this.state.checkin.lastError;
                delete this.state.checkin.blockedUntil;
                this.persistState();
                return { ok: true, status: res.status, claimedDate };
            }
            this.state.checkin.lastError = `HTTP ${res.status}`;
            this.persistState();
            return { ok: false, status: res.status, error: `HTTP ${res.status}` };
        }
        catch (err) {
            const message = err instanceof Error ? err.message : 'Check-in API request failed.';
            this.state.checkin.lastError = message;
            this.persistState();
            return { ok: false, error: message };
        }
    }
    pauseCredentialHealth(reason, errorCode) {
        this.state.credentialHealth.status = 'paused';
        this.state.credentialHealth.pausedReason = reason;
        if (errorCode !== undefined)
            this.state.credentialHealth.lastErrorCode = errorCode;
        this.state.credentialHealth.consecutiveFailures += 1;
        this.persistState();
        return { ...this.state.credentialHealth };
    }
    healCredentialHealth() {
        this.state.credentialHealth.status = 'healthy';
        this.state.credentialHealth.consecutiveFailures = 0;
        this.state.credentialHealth.lastVerifiedAt = new Date(this.now()).toISOString();
        delete this.state.credentialHealth.pausedReason;
        delete this.state.credentialHealth.lastErrorCode;
        this.persistState();
        return { ...this.state.credentialHealth };
    }
    resetCredentialHealth(cliInstalled, cliVersion) {
        this.state.credentialHealth = {
            status: cliInstalled ? 'unknown' : 'cli_missing',
            cliInstalled,
            ...(cliVersion ? { cliVersion } : {}),
            consecutiveFailures: 0,
        };
        delete this.state.checkin.blockedUntil;
        this.persistState();
        return { ...this.state.credentialHealth };
    }
    setModelCooldown(modelId, durationMs, reason) {
        const trimmed = modelId.trim();
        if (!trimmed || !Number.isFinite(durationMs) || durationMs <= 0)
            return;
        this.state.modelCooldowns[trimmed] = {
            untilMs: this.now() + durationMs,
            reason,
        };
        this.persistState();
    }
    isModelCoolingDown(modelId, nowMs = this.now()) {
        const entry = this.state.modelCooldowns[modelId];
        if (!entry)
            return false;
        if (nowMs < entry.untilMs)
            return true;
        delete this.state.modelCooldowns[modelId];
        this.persistState();
        return false;
    }
    /**
     * Return full v2 Quad-Telemetry state + derived metrics and action alerts.
     */
    getQuadState(nowMs = this.now(), options) {
        this.rolloverShanghaiDay(nowMs);
        const freeQuota = this.getFreeQuota();
        const freeQuotas = this.getFreeQuotas(nowMs);
        const snapshot = cloneStateStore(this.state, options?.includeLedgerSeen !== false);
        snapshot.freeQuotas = (0, workbuddyFreeQuota_1.cloneFreeQuotasMap)(freeQuotas);
        let totalRemaining = null;
        let hasAnyExpiry = false;
        let expiringSoonSum = 0;
        const windowMs = (snapshot.expiringSoonWindowHours || DEFAULT_EXPIRING_SOON_HOURS) * 3600000;
        if (snapshot.packages.length > 0) {
            totalRemaining = 0;
            for (const pkg of snapshot.packages) {
                if (pkg.exhausted || pkg.remaining <= 0)
                    continue;
                if (pkg.expiresAt) {
                    hasAnyExpiry = true;
                    const expMs = Date.parse(pkg.expiresAt);
                    if (Number.isFinite(expMs)) {
                        if (expMs <= nowMs)
                            continue; // expired
                        totalRemaining += pkg.remaining;
                        if (expMs - nowMs <= windowMs) {
                            expiringSoonSum += pkg.remaining;
                        }
                        continue;
                    }
                }
                totalRemaining += pkg.remaining;
            }
        }
        else if (typeof this.data.remainingCredits === 'number' && Number.isFinite(this.data.remainingCredits)) {
            totalRemaining = this.data.remainingCredits;
        }
        const expiringSoonCredits = hasAnyExpiry ? expiringSoonSum : null;
        const u = snapshot.todayUsage;
        const billableTokens = u.inputTokens + u.cacheWriteTokens + u.outputTokens;
        const cacheDenom = u.inputTokens + u.cacheReadTokens;
        const cacheHitRate = cacheDenom > 0 ? u.cacheReadTokens / cacheDenom : 0;
        const actionAlerts = [];
        if (snapshot.credentialHealth.status === 'paused') {
            actionAlerts.push({
                code: 'credential_paused',
                severity: 'error',
                message: snapshot.credentialHealth.pausedReason ?? 'WorkBuddy credentials paused.',
                action: 'recheck',
            });
        }
        if (expiringSoonCredits !== null && expiringSoonCredits > 0) {
            actionAlerts.push({
                code: 'credits_expiring_soon',
                severity: 'warn',
                message: `${expiringSoonCredits} credits expiring within ${snapshot.expiringSoonWindowHours}h.`,
            });
        }
        const todayStr = (0, timezone_1.getDateKeyInTimezone)(new Date(nowMs), this.resetTimezone);
        if (snapshot.checkin.localDismissedDate !== todayStr) {
            actionAlerts.push({
                code: 'checkin_unclaimed',
                severity: 'info',
                message: 'Daily check-in not claimed yet today.',
                action: 'checkin',
            });
        }
        for (const alert of this.getFreeQuotaAlerts(nowMs)) {
            actionAlerts.push({
                code: alert.code,
                severity: alert.severity,
                message: alert.message,
                ...(alert.action ? { action: alert.action } : {}),
                modelId: alert.modelId,
                ...(alert.amberOnly ? { amberOnly: true } : {}),
            });
        }
        const actualCents = snapshot.todayActualCreditsCents ?? 0;
        const originalCents = snapshot.todayOriginalCreditsCents ?? 0;
        const creditSource = snapshot.creditSource ?? this.data.creditSource;
        const jsonlActual = creditSource === 'jsonl_ledger' || actualCents > 0;
        const todayActualCredits = jsonlActual ? actualCents / 100 : snapshot.todayUsage.estimatedCreditsSpent;
        const todayOriginalCredits = originalCents / 100;
        const todayFreeSavedCredits = Math.max(0, originalCents - actualCents) / 100;
        return {
            ...snapshot,
            totalRemaining,
            expiringSoonCredits,
            billableTokens,
            cacheHitRate,
            actionAlerts,
            freeQuota,
            freeQuotas,
            todayActualCredits,
            todayOriginalCredits,
            todayFreeSavedCredits,
            ...(creditSource ? { creditSource } : {}),
            reconciledAt: this.data.reconciledAt ?? null,
        };
    }
    /** Return current store data (after UTC rollover). */
    getData() {
        this.rollover();
        return cloneData(this.data);
    }
    /**
     * Record credits spent from a CLI stream-json frame.
     * Rolls UTC day/month counters, updates remainingCredits when known, and persists atomically.
     */
    recordCliFrameCredits(creditsUsed, meta) {
        this.rollover();
        const delta = finiteNum(creditsUsed);
        const spend = delta !== undefined && delta > 0 ? delta : 0;
        this.data.spentTodayCredits += spend;
        this.data.spentMonthCredits += spend;
        const metaRemaining = finiteNum(meta?.remainingCredits);
        if (metaRemaining !== undefined) {
            this.data.remainingCredits = Math.max(0, metaRemaining);
        }
        else if (this.data.remainingCredits !== undefined && Number.isFinite(this.data.remainingCredits)) {
            this.data.remainingCredits = Math.max(0, this.data.remainingCredits - spend);
        }
        if (meta?.expiringSoon !== undefined) {
            this.data.expiringSoon = sanitizeExpiringSoon(meta.expiringSoon);
        }
        const freeQuotaUpdate = freeQuotaFromMeta(meta);
        if (freeQuotaUpdate) {
            this.state.freeQuota = freeQuotaUpdate;
            this.lastFreeQuotaCacheProbeAt = this.now();
            this.persistState();
        }
        this.data.source = this.data.source === 'manual_reconcile' ? 'manual_reconcile' : 'cli_frame';
        this.data.updatedAt = new Date(this.now()).toISOString();
        this.persist();
        return cloneData(this.data);
    }
    // ───────────────────────────── WorkBuddy P1 JSONL Ledger ─────────────────────────────
    /**
     * Apply a parsed session JSONL ledger once. `ledgerSeen` makes re-applying the
     * same records a no-op; daily cents reset on the source timezone day boundary.
     */
    applyJsonlLedger(summary, nowMs = this.now()) {
        const records = Array.isArray(summary.records) ? summary.records : [];
        const freeQuotas = summary.freeQuotas ?? {};
        const freeQuotaModels = Object.keys(freeQuotas);
        const hasLedgerData = summary.found === true && (records.length > 0 || freeQuotaModels.length > 0);
        if (!hasLedgerData) {
            this.data.creditSource = 'jsonl_missing';
            this.state.creditSource = 'jsonl_missing';
            this.persist();
            this.persistState();
            return {
                found: false,
                appliedRecords: 0,
                skippedRecords: 0,
                actualCredits: 0,
                originalCredits: 0,
                freeSavedCredits: 0,
                freeQuotasUpdated: [],
                creditSource: 'jsonl_missing',
            };
        }
        const iso = new Date(nowMs).toISOString();
        const dayKey = dayKeyForTimezone(nowMs, this.resetTimezone);
        this.rollover(nowMs);
        this.rolloverShanghaiDay(nowMs);
        if (this.state.ledgerDayKey !== dayKey) {
            this.state.ledgerDayKey = dayKey;
            this.state.todayActualCreditsCents = 0;
            this.state.todayOriginalCreditsCents = 0;
        }
        if (!this.state.ledgerSeen)
            this.state.ledgerSeen = {};
        const seen = this.state.ledgerSeen;
        const localSeen = new Set();
        let appliedRecords = 0;
        let skippedRecords = 0;
        let newActualCents = 0;
        let newOriginalCents = 0;
        for (const record of records) {
            const key = typeof record?.dedupeKey === 'string' && record.dedupeKey ? record.dedupeKey : '';
            if (!key || Object.prototype.hasOwnProperty.call(seen, key) || localSeen.has(key)) {
                skippedRecords += 1;
                continue;
            }
            localSeen.add(key);
            const creditCents = Math.max(0, Math.round(finiteNum(record.creditCents) ?? 0));
            const originalCents = Math.max(0, Math.round(finiteNum(record.originalCreditCents) ?? creditCents));
            seen[key] = { atMs: nowMs, creditCents, originalCents };
            newActualCents += creditCents;
            newOriginalCents += originalCents;
            appliedRecords += 1;
        }
        this.state.ledgerSeen = sanitizeLedgerSeen(seen, nowMs);
        this.state.todayActualCreditsCents = (this.state.todayActualCreditsCents ?? 0) + newActualCents;
        this.state.todayOriginalCreditsCents =
            (this.state.todayOriginalCreditsCents ?? 0) + newOriginalCents;
        this.state.creditSource = 'jsonl_ledger';
        const newActualCredits = newActualCents / 100;
        this.data.spentTodayCredits = Number((this.data.spentTodayCredits + newActualCredits).toFixed(2));
        this.data.spentTodayOriginalCredits = Number(((this.data.spentTodayOriginalCredits ?? 0) + newOriginalCents / 100).toFixed(2));
        this.data.spentMonthCredits = Number((this.data.spentMonthCredits + newActualCredits).toFixed(2));
        if (this.data.remainingCredits !== undefined && Number.isFinite(this.data.remainingCredits)) {
            this.data.remainingCredits = Math.max(0, Number((this.data.remainingCredits - newActualCredits).toFixed(2)));
        }
        this.data.source = 'jsonl_ledger';
        this.data.creditSource = 'jsonl_ledger';
        this.data.updatedAt = iso;
        if (newActualCents > 0)
            this.deductPackageCredits(newActualCredits);
        const freeQuotasUpdated = [];
        for (const model of freeQuotaModels) {
            const quota = freeQuotas[model];
            if (!model || !quota)
                continue;
            const remainingPercent = Math.min(100, Math.max(0, finiteNum(quota.remainingPercent) ?? 100));
            const extraction = {
                modelId: model,
                remaining: remainingPercent,
                remainingPercent,
                limit: 100,
                unit: 'percent',
                fieldPath: 'jsonl.providerData.rawUsage.quota.percent',
                ...(typeof quota.resetAt === 'string' && quota.resetAt ? { resetAt: quota.resetAt } : {}),
                hardLimit: false,
                source: 'stream_json',
                scannedAt: iso,
            };
            if (this.applyFreeQuotaServerExtraction(model, extraction, nowMs)) {
                freeQuotasUpdated.push(model);
            }
        }
        this.persist();
        this.persistState();
        return {
            found: true,
            appliedRecords,
            skippedRecords,
            actualCredits: newActualCredits,
            originalCredits: newOriginalCents / 100,
            freeSavedCredits: Math.max(0, newOriginalCents - newActualCents) / 100,
            freeQuotasUpdated,
            creditSource: 'jsonl_ledger',
        };
    }
    /** Persist the credit source marker (ledger / missing ledger / stream-json fallback). */
    markCreditSource(source) {
        const sanitized = sanitizeCreditSource(source);
        if (!sanitized)
            return;
        this.data.creditSource = sanitized;
        this.state.creditSource = sanitized;
        this.persist();
        this.persistState();
    }
    /**
     * Manually reconcile remaining credits and/or expiring-soon entries.
     */
    reconcileManual(input) {
        this.rollover();
        const remaining = finiteNum(input.remainingCredits);
        if (remaining !== undefined) {
            this.data.remainingCredits = Math.max(0, remaining);
        }
        if (input.expiringSoon !== undefined) {
            this.data.expiringSoon = sanitizeExpiringSoon(input.expiringSoon);
        }
        if (input.note !== undefined) {
            this.data.note = input.note;
        }
        if (input.freeQuotaPercent !== undefined) {
            const prev = sanitizeFreeQuota(this.state.freeQuota);
            if (input.freeQuotaPercent === null) {
                this.state.freeQuota = {
                    remainingPercent: null,
                    ...(prev?.used !== undefined ? { used: prev.used } : {}),
                    ...(prev?.limit !== undefined ? { limit: prev.limit } : {}),
                    source: 'reconcile',
                };
            }
            else if (typeof input.freeQuotaPercent === 'number' &&
                Number.isFinite(input.freeQuotaPercent)) {
                this.state.freeQuota = {
                    remainingPercent: clampFreeQuotaPercent(input.freeQuotaPercent),
                    ...(prev?.used !== undefined ? { used: prev.used } : {}),
                    ...(prev?.limit !== undefined ? { limit: prev.limit } : {}),
                    source: 'reconcile',
                };
            }
            this.lastFreeQuotaCacheProbeAt = this.now();
            this.persistState();
        }
        const iso = new Date(this.now()).toISOString();
        this.data.reconciledAt = iso;
        this.data.updatedAt = iso;
        this.data.source = 'manual_reconcile';
        this.persist();
        return cloneData(this.data);
    }
    acquireLock(lockPath) {
        fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
        const tryCreate = () => {
            try {
                const fd = fs.openSync(lockPath, 'wx', 0o600);
                try {
                    fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
                }
                finally {
                    fs.closeSync(fd);
                }
                return true;
            }
            catch (err) {
                const code = err.code;
                if (code !== 'EEXIST')
                    return false;
                return false;
            }
        };
        if (tryCreate())
            return true;
        // Clean up stale lock (>30s) and retry once
        try {
            const stat = fs.statSync(lockPath);
            if (this.now() - stat.mtimeMs > STALE_LOCK_MS) {
                fs.unlinkSync(lockPath);
                return tryCreate();
            }
        }
        catch {
            /* lock vanished or unreadable; try once more */
            return tryCreate();
        }
        return false;
    }
    releaseLock(lockPath) {
        try {
            fs.unlinkSync(lockPath);
        }
        catch {
            /* ignore */
        }
    }
    /**
     * Optional read-only endpoint refresh guarded by an in-process Single-Flight
     * promise and an exclusive `wx` lockfile (with >30s stale-lock cleanup).
     * Never overwrites valid reconciled/CLI data on failure.
     */
    refreshFromEndpoint(options) {
        if (this.inflightRefresh)
            return this.inflightRefresh;
        const runner = async () => {
            if (!options.endpoint) {
                return { ok: false, data: this.getData(), error: 'No endpoint configured.' };
            }
            const lockPath = options.lockFile ??
                path.join(this.hubDir, this.sourceId ? `${this.sourceId}-credits.lock` : 'workbuddy-credits.lock');
            if (!this.acquireLock(lockPath)) {
                return { ok: false, data: this.getData(), error: 'Credits refresh lock is held by another process.' };
            }
            try {
                const headers = { Accept: 'application/json' };
                if (options.token)
                    headers.Authorization = `Bearer ${options.token}`;
                const response = await this.fetchImpl(options.endpoint, {
                    method: 'GET',
                    headers,
                    timeoutMs: REQUEST_TIMEOUT_MS,
                });
                if (response.status !== 200) {
                    return { ok: false, data: this.getData(), error: `HTTP ${response.status}` };
                }
                let parsed;
                try {
                    parsed = JSON.parse(response.body);
                }
                catch {
                    return { ok: false, data: this.getData(), error: 'Invalid JSON response.' };
                }
                const root = asObj(parsed);
                const payload = asObj(root?.data) ?? root;
                if (!payload) {
                    return { ok: false, data: this.getData(), error: 'Empty response payload.' };
                }
                const remaining = finiteNum(payload.remainingCredits) ??
                    finiteNum(payload.remaining_credits) ??
                    finiteNum(payload.credits) ??
                    finiteNum(payload.balance);
                const hasExpiring = Array.isArray(payload.expiringSoon) || Array.isArray(payload.expiring_soon);
                if (remaining === undefined && !hasExpiring) {
                    return { ok: false, data: this.getData(), error: 'Response missing credits fields.' };
                }
                this.rollover();
                if (remaining !== undefined) {
                    this.data.remainingCredits = Math.max(0, remaining);
                }
                if (hasExpiring) {
                    this.data.expiringSoon = sanitizeExpiringSoon(payload.expiringSoon ?? payload.expiring_soon);
                }
                this.data.source = 'oauth_api';
                this.data.updatedAt = new Date(this.now()).toISOString();
                this.persist();
                return { ok: true, data: this.getData() };
            }
            catch (err) {
                return {
                    ok: false,
                    data: this.getData(),
                    error: err instanceof Error ? err.message : 'Endpoint refresh failed.',
                };
            }
            finally {
                this.releaseLock(lockPath);
            }
        };
        const promise = runner().finally(() => {
            if (this.inflightRefresh === promise) {
                this.inflightRefresh = null;
            }
        });
        this.inflightRefresh = promise;
        return promise;
    }
    /**
     * Build a ProviderQuotaSnapshot for WorkBuddy.
     * Decision 4A: never fabricates fake credits.
     */
    snapshot(provider, wbState, cliReady) {
        this.rollover();
        const updatedAt = this.data.updatedAt ?? new Date(this.now()).toISOString();
        const freeQuota = this.getFreeQuota();
        if (!wbState.enabled && this.data.source === 'unconfigured') {
            return {
                providerId: provider.id,
                driver: 'oauth_credits',
                status: 'unconfigured',
                source: 'unconfigured',
                updatedAt,
                freeQuota,
            };
        }
        const remaining = this.data.remainingCredits;
        const expiringSoon = this.data.expiringSoon.length > 0 ? this.data.expiringSoon : wbState.expiringSoon;
        let status;
        if (remaining === 0) {
            // Contract Slice B v1 §2 specifies 'exhausted' when remainingCredits === 0
            status = 'exhausted';
        }
        else if (expiringSoon.some((e) => e.daysLeft <= 7) ||
            (remaining !== undefined && remaining <= 10)) {
            status = 'warn';
        }
        else if (this.data.source !== 'unconfigured' || cliReady) {
            status = 'ok';
        }
        else {
            status = 'unconfigured';
        }
        return {
            providerId: provider.id,
            driver: 'oauth_credits',
            status,
            source: this.data.source,
            ...(remaining !== undefined ? { balance: remaining } : {}),
            currency: 'credits',
            ...(expiringSoon.length > 0 ? { expiringSoon: expiringSoon.map((item) => ({ ...item })) } : {}),
            updatedAt,
            freeQuota,
        };
    }
}
exports.OAuthCreditsQuota = OAuthCreditsQuota;
//# sourceMappingURL=oauthCredits.js.map