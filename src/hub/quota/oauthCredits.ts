/**
 * WorkBuddy OAuth / CLI-frame / manual-reconcile credits quota driver
 * (Contract Slice B v1 §2, Decision 4A: never fabricates fake credits).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HubState, ProviderConfig, ProviderQuotaSnapshot } from '../types';
import type { WorkbuddyFreeQuota, WorkbuddyFreeQuotaSource } from '../types';
import { atomicWriteJsonWithBackup, readJsonWithBackupFallback } from '../atomicJson';
import { nodeFetch, type FetchLike } from './balanceApi';
import { probeWorkbuddyFreeQuota } from '../workbuddyModels';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  getDateKeyInTimezone,
  normalizeResetTimezone,
} from '../timezone';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  normalizeWorkbuddySourceId,
  snapshotWorkbuddyProfileCache,
  workbuddySourceJsonPath,
  type WorkbuddySourceId,
} from '../workbuddyProfiles';
import {
  WorkbuddyFreeQuotaEngine,
  cloneFreeQuotasMap,
  sanitizeFreeQuotasMap,
  type FreeModelDailyQuota,
  type FreeQuotaAlert,
  type FreeQuotaFieldInspection,
  type FreeQuotaHardLimitOptions,
  type FreeQuotaRunInput,
  type FreeQuotaRunResult,
  type FreeQuotaUnit,
  type SanitizedFieldEntry,
  type ServerFreeQuotaExtraction,
  type ServerFreeQuotaSource,
} from '../workbuddyFreeQuota';
import type {
  WorkbuddyJsonlSessionSummary,
} from './workbuddyJsonlLedger';

export type { WorkbuddyFreeQuota, WorkbuddyFreeQuotaSource } from '../types';

export interface WorkbuddyExpiringCredit {
  amount: number;
  daysLeft: number;
}

export type WorkbuddyCreditSource = 'jsonl_ledger' | 'jsonl_missing' | 'stream_json';

const WORKBUDDY_CREDIT_SOURCES: readonly WorkbuddyCreditSource[] = [
  'jsonl_ledger',
  'jsonl_missing',
  'stream_json',
];

function sanitizeCreditSource(value: unknown): WorkbuddyCreditSource | undefined {
  return typeof value === 'string' && WORKBUDDY_CREDIT_SOURCES.includes(value as WorkbuddyCreditSource)
    ? (value as WorkbuddyCreditSource)
    : undefined;
}

export interface WorkbuddyCreditsStoreData {
  version: 1;
  source: 'oauth_api' | 'cli_frame' | 'manual_reconcile' | 'jsonl_ledger' | 'unconfigured';
  remainingCredits?: number;
  spentTodayCredits: number;
  spentTodayOriginalCredits?: number;
  spentMonthCredits: number;
  dayKey: string;
  monthKey: string;
  expiringSoon: WorkbuddyExpiringCredit[];
  reconciledAt?: string;
  updatedAt?: string;
  note?: string;
  creditSource?: WorkbuddyCreditSource;
}

export interface RecordCliFrameCreditsMeta {
  remainingCredits?: number;
  expiringSoon?: WorkbuddyExpiringCredit[];
  freeQuota?: { remainingPercent?: number | null; used?: number; limit?: number };
  freeQuotaPercent?: number | null;
  freeQuotaUsed?: number;
  freeQuotaLimit?: number;
}

export interface ReconcileManualInput {
  remainingCredits?: number;
  expiringSoon?: WorkbuddyExpiringCredit[];
  note?: string;
  freeQuotaPercent?: number | null;
}

export interface RefreshCreditsEndpointOptions {
  endpoint?: string;
  token?: string;
  lockFile?: string;
}

export interface RefreshCreditsEndpointResult {
  ok: boolean;
  data: WorkbuddyCreditsStoreData;
  error?: string;
}

// ───────────────────────────── WorkBuddy v2 Quad-Telemetry Types ─────────────────────────────

export interface CreditPackage {
  id: string;
  label?: string;
  remaining: number;
  total?: number;
  expiresAt?: string;
  exhausted?: boolean;
}

export interface DailyTokenUsage {
  date: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  estimatedCreditsSpent: number;
}

export interface CheckinState {
  mode: 'client_link_only' | 'manual_link' | 'manual_api';
  localDismissedDate?: string;
  serverVerified?: boolean;
  lastAttemptAt?: string;
  blockedUntil?: string;
  lastError?: string;
  claimUrl?: string;
  endpoint?: string;
}

export interface CredentialHealthLedger {
  status: 'healthy' | 'paused' | 'unknown' | 'cli_missing';
  cliInstalled: boolean;
  cliVersion?: string;
  lastVerifiedAt?: string;
  pausedReason?: string;
  lastErrorCode?: string | number;
  consecutiveFailures: number;
}

export interface WorkbuddyActionAlert {
  code: string;
  severity: 'info' | 'warn' | 'error';
  message: string;
  action?: string;
  modelId?: string;
  /** Near-limit warnings render an amber todo dot only (no red anomaly glow). */
  amberOnly?: boolean;
}

export interface ModelCooldownEntry {
  untilMs: number;
  reason: string;
}

export interface LedgerSeenEntry {
  atMs: number;
  creditCents?: number;
  originalCents?: number;
}

export interface WorkbuddyStateStore {
  version: 2;
  packages: CreditPackage[];
  expiringSoonWindowHours: number;
  todayUsage: DailyTokenUsage;
  checkin: CheckinState;
  credentialHealth: CredentialHealthLedger;
  modelCooldowns: Record<string, ModelCooldownEntry>;
  freeQuotas: Record<string, FreeModelDailyQuota>;
  updatedAt?: string;
  freeQuota?: WorkbuddyFreeQuota;
  todayActualCreditsCents?: number;
  todayOriginalCreditsCents?: number;
  ledgerDayKey?: string;
  creditSource?: WorkbuddyCreditSource;
  ledgerSeen?: Record<string, LedgerSeenEntry>;
}

export interface WorkbuddyQuadState extends WorkbuddyStateStore {
  totalRemaining: number | null;
  expiringSoonCredits: number | null;
  billableTokens: number;
  cacheHitRate: number;
  actionAlerts: WorkbuddyActionAlert[];
  freeQuota?: WorkbuddyFreeQuota;
  freeQuotas: Record<string, FreeModelDailyQuota>;
  todayActualCredits?: number;
  todayOriginalCredits?: number;
  todayFreeSavedCredits?: number;
  creditSource?: WorkbuddyCreditSource;
  reconciledAt?: string | null;
}

export interface WorkbuddyJsonlLedgerApplyResult {
  found: boolean;
  appliedRecords: number;
  skippedRecords: number;
  actualCredits: number;
  originalCredits: number;
  freeSavedCredits: number;
  freeQuotasUpdated: string[];
  creditSource: 'jsonl_ledger' | 'jsonl_missing';
}

export interface RecordDailyUsageInput {
  inputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens?: number;
  estimatedCreditsSpent?: number;
}

export interface ClaimViaApiOptions {
  endpoint?: string;
  token?: string;
}

export interface ClaimViaApiResult {
  ok: boolean;
  skipped?: boolean;
  claimedDate?: string;
  error?: string;
  status?: number;
}

export interface OAuthCreditsQuotaOptions {
  freeQuotaProbe?: () => WorkbuddyFreeQuota;
  onFreeQuotaAlert?: (alert: FreeQuotaAlert) => void;
  onMultiplierDrift?: (modelId: string, creditsUsed: number) => void;
  /** Per-source WorkBuddy selector (enables `workbuddy-cn-*` / `workbuddy-intl-*` files). */
  sourceId?: WorkbuddySourceId | string;
  /** Source reset timezone for free quota + daily counters (defaults: CN Asia/Shanghai, INTL UTC). */
  resetTimezone?: string;
  timezone?: string;
  /** Explicit copied profile snapshot directory for read-only free-quota probing. */
  snapshotDir?: string;
  /** Isolated profile directory (read-only fallback when probing without sourceId). */
  profileDir?: string;
}

const STALE_LOCK_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_EXPIRING_SOON_HOURS = 48;
const CHECKIN_BLOCK_DURATION_MS = 24 * 3600_000;
const FREE_QUOTA_SOURCES: readonly WorkbuddyFreeQuotaSource[] = [
  'local_cache',
  'cli',
  'reconcile',
  'unavailable',
];
let atomicWriteSeq = 0;

function createDefaultStateStore(
  nowMs: number,
  tz: string = DEFAULT_RESET_TIMEZONE_CN,
): WorkbuddyStateStore {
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

function isValidStateStore(value: unknown): value is WorkbuddyStateStore {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.version === 2 &&
    Array.isArray(obj.packages) &&
    typeof obj.todayUsage === 'object' &&
    obj.todayUsage !== null &&
    typeof obj.checkin === 'object' &&
    obj.checkin !== null &&
    typeof obj.credentialHealth === 'object' &&
    obj.credentialHealth !== null
  );
}

function cloneStateStore(
  state: WorkbuddyStateStore,
  includeLedgerSeen = true,
): WorkbuddyStateStore {
  const { ledgerSeen: _ledgerSeen, ...stateWithoutLedgerSeen } = state;
  return {
    ...(includeLedgerSeen ? state : stateWithoutLedgerSeen),
    packages: state.packages.map((p) => ({ ...p })),
    todayUsage: { ...state.todayUsage },
    checkin: { ...state.checkin },
    credentialHealth: { ...state.credentialHealth },
    modelCooldowns: Object.fromEntries(
      Object.entries(state.modelCooldowns).map(([k, v]) => [k, { ...v }]),
    ),
    freeQuotas: cloneFreeQuotasMap(state.freeQuotas),
    ...(state.freeQuota ? { freeQuota: { ...state.freeQuota } } : {}),
    ...(includeLedgerSeen && state.ledgerSeen
      ? {
          ledgerSeen: Object.fromEntries(
            Object.entries(state.ledgerSeen).map(([k, v]) => [k, { ...v }]),
          ),
        }
      : {}),
  };
}

/** Strip internal persisted bookkeeping that is not part of the public HUD snapshot. */
export function projectPublicWorkbuddyQuad<T extends object>(quad: T): T {
  if (!quad || typeof quad !== 'object') return quad;
  if (!Object.prototype.hasOwnProperty.call(quad, 'ledgerSeen')) return quad;
  const { ledgerSeen: _ledgerSeen, ...publicQuad } = quad as T & { ledgerSeen?: unknown };
  return publicQuad as T;
}

function dayKeyForTimezone(now: number, tz: string): string {
  return getDateKeyInTimezone(new Date(now), tz);
}

function isValidDateKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function sanitizeCheckinState(raw: unknown): CheckinState {
  const src = asObj(raw) ?? {};
  const out: CheckinState = {
    mode: 'client_link_only',
    serverVerified: false,
  };
  if (isValidDateKey(src.localDismissedDate)) out.localDismissedDate = src.localDismissedDate;
  if (typeof src.lastAttemptAt === 'string') out.lastAttemptAt = src.lastAttemptAt;
  if (typeof src.blockedUntil === 'string') out.blockedUntil = src.blockedUntil;
  if (typeof src.lastError === 'string') out.lastError = src.lastError;
  if (typeof src.claimUrl === 'string') out.claimUrl = src.claimUrl;
  if (typeof src.endpoint === 'string') out.endpoint = src.endpoint;
  return out;
}

function monthKeyForTimezone(now: number, tz: string): string {
  return dayKeyForTimezone(now, tz).slice(0, 7);
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function nonNegativeFinite(value: unknown): number | undefined {
  const parsed = finiteNum(value);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
}

const LEDGER_SEEN_MAX_AGE_MS = 7 * 24 * 3600_000;
const LEDGER_SEEN_MAX_ENTRIES = 5000;

/** Sanitize persisted ledgerSeen: drop stale/invalid entries and keep the 5000 newest. */
function sanitizeLedgerSeen(
  raw: unknown,
  nowMs: number,
): Record<string, LedgerSeenEntry> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const kept: Array<{ key: string; entry: LedgerSeenEntry }> = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const obj = asObj(value);
    if (!obj || !key) continue;
    const atMs = finiteNum(obj.atMs);
    if (
      atMs === undefined ||
      atMs < 0 ||
      atMs > nowMs ||
      nowMs - atMs > LEDGER_SEEN_MAX_AGE_MS
    ) {
      continue;
    }
    const entry: LedgerSeenEntry = { atMs };
    const creditCents = nonNegativeFinite(obj.creditCents);
    const originalCents = nonNegativeFinite(obj.originalCents);
    if (creditCents !== undefined) entry.creditCents = creditCents;
    if (originalCents !== undefined) entry.originalCents = originalCents;
    kept.push({ key, entry });
  }
  kept.sort((a, b) => a.entry.atMs - b.entry.atMs);
  const trimmed = kept.length > LEDGER_SEEN_MAX_ENTRIES ? kept.slice(-LEDGER_SEEN_MAX_ENTRIES) : kept;
  return Object.fromEntries(trimmed.map(({ key, entry }) => [key, entry]));
}

function sanitizeExpiringSoon(list: unknown): WorkbuddyExpiringCredit[] {
  if (!Array.isArray(list)) return [];
  const out: WorkbuddyExpiringCredit[] = [];
  for (const item of list) {
    const obj = asObj(item);
    if (!obj) continue;
    const amount = finiteNum(obj.amount);
    const daysLeft = finiteNum(obj.daysLeft ?? obj.days_left);
    if (amount !== undefined && amount >= 0 && daysLeft !== undefined && daysLeft >= 0) {
      out.push({ amount, daysLeft });
    }
  }
  return out;
}

function clampFreeQuotaPercent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
}

function freeQuotaEquals(
  a: WorkbuddyFreeQuota | undefined,
  b: WorkbuddyFreeQuota | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.remainingPercent === b.remainingPercent &&
    a.used === b.used &&
    a.limit === b.limit &&
    a.source === b.source
  );
}

function sanitizeFreeQuota(raw: unknown): WorkbuddyFreeQuota | undefined {
  const obj = asObj(raw);
  if (!obj) return undefined;
  const source: WorkbuddyFreeQuotaSource = (FREE_QUOTA_SOURCES as readonly string[]).includes(
    String(obj.source),
  )
    ? (obj.source as WorkbuddyFreeQuotaSource)
    : 'unavailable';
  let remainingPercent: number | null = null;
  if (obj.remainingPercent === null) {
    remainingPercent = null;
  } else {
    const pct = finiteNum(obj.remainingPercent);
    if (pct !== undefined) remainingPercent = clampFreeQuotaPercent(pct);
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

function freeQuotaFromMeta(meta?: RecordCliFrameCreditsMeta): WorkbuddyFreeQuota | undefined {
  if (!meta) return undefined;
  const container = meta.freeQuota;
  let percentInput: unknown = meta.freeQuotaPercent;
  let usedInput: unknown = container?.used ?? meta.freeQuotaUsed;
  let limitInput: unknown = container?.limit ?? meta.freeQuotaLimit;
  if (container && container.remainingPercent !== undefined) {
    percentInput = container.remainingPercent;
  }
  if (percentInput === undefined && usedInput === undefined && limitInput === undefined) {
    return undefined;
  }
  let remainingPercent: number | null = null;
  if (percentInput === null) {
    remainingPercent = null;
  } else {
    const pct = finiteNum(percentInput);
    if (pct !== undefined) remainingPercent = clampFreeQuotaPercent(pct);
  }
  const used = finiteNum(usedInput);
  const limit = finiteNum(limitInput);
  if (remainingPercent === null && used !== undefined && limit !== undefined && limit > 0) {
    remainingPercent = clampFreeQuotaPercent(100 - (used / limit) * 100);
  }
  if (remainingPercent === null && percentInput === undefined) return undefined;
  return {
    remainingPercent,
    ...(used !== undefined && used >= 0 ? { used } : {}),
    ...(limit !== undefined && limit >= 0 ? { limit } : {}),
    source: 'cli',
  };
}

function writeAtomic(file: string, value: unknown): void {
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
  } finally {
    if (fs.existsSync(temporary)) {
      try {
        fs.unlinkSync(temporary);
      } catch {
        /* ignore cleanup error */
      }
    }
  }
}

function cloneData(data: WorkbuddyCreditsStoreData): WorkbuddyCreditsStoreData {
  return {
    ...data,
    expiringSoon: data.expiringSoon.map((item) => ({ ...item })),
  };
}

function emptyStoreData(now: number, tz: string = 'UTC'): WorkbuddyCreditsStoreData {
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

function copyLegacyJsonIfMissing(legacyFile: string, targetFile: string): void {
  try {
    if (fs.existsSync(targetFile)) return;
    if (!fs.existsSync(legacyFile)) return;
    const stat = fs.statSync(legacyFile);
    if (!stat.isFile()) return;
    fs.mkdirSync(path.dirname(targetFile), { recursive: true, mode: 0o700 });
    fs.copyFileSync(legacyFile, targetFile);
  } catch {
    /* best-effort legacy migration copy; never move/delete legacy file */
  }
}

export class OAuthCreditsQuota {
  private readonly hubDir: string;
  private readonly file: string;
  private readonly stateFile: string;
  private readonly now: () => number;
  private readonly fetchImpl: FetchLike;
  private readonly freeQuotaProbe: () => WorkbuddyFreeQuota;
  readonly freeQuotaEngine: WorkbuddyFreeQuotaEngine;
  readonly sourceId?: WorkbuddySourceId;
  private resetTimezone: string;
  private creditsDayTimezone: string;
  private data: WorkbuddyCreditsStoreData;
  private state: WorkbuddyStateStore;
  private inflightRefresh: Promise<RefreshCreditsEndpointResult> | null = null;
  private lastFreeQuotaCacheProbeAt = 0;

  constructor(
    hubDir: string,
    now: () => number = Date.now,
    fetchImpl: FetchLike = nodeFetch,
    options: OAuthCreditsQuotaOptions = {},
  ) {
    this.hubDir = hubDir;
    this.now = now;
    this.fetchImpl = fetchImpl;
    const requestedSourceId =
      options.sourceId !== undefined
        ? normalizeWorkbuddySourceId(options.sourceId) ?? WORKBUDDY_SOURCE_CN
        : undefined;
    this.sourceId = requestedSourceId;
    const legacyCreditsFile = path.join(hubDir, 'workbuddy-credits.json');
    const legacyStateFile = path.join(hubDir, 'workbuddy-state.json');
    if (this.sourceId) {
      const sourceCreditsFile = workbuddySourceJsonPath(hubDir, this.sourceId, 'credits');
      const sourceStateFile = workbuddySourceJsonPath(hubDir, this.sourceId, 'state');
      if (this.sourceId === WORKBUDDY_SOURCE_CN) {
        copyLegacyJsonIfMissing(legacyCreditsFile, sourceCreditsFile);
        copyLegacyJsonIfMissing(legacyStateFile, sourceStateFile);
      }
      this.file = sourceCreditsFile;
      this.stateFile = sourceStateFile;
    } else {
      this.file = legacyCreditsFile;
      this.stateFile = legacyStateFile;
    }
    const fallbackTz =
      this.sourceId === WORKBUDDY_SOURCE_INTL
        ? DEFAULT_RESET_TIMEZONE_INTL
        : DEFAULT_RESET_TIMEZONE_CN;
    const hasExplicitTz = options.resetTimezone !== undefined || options.timezone !== undefined;
    this.resetTimezone = normalizeResetTimezone(
      options.resetTimezone ?? options.timezone,
      fallbackTz,
    );
    this.creditsDayTimezone =
      !this.sourceId && !hasExplicitTz ? 'UTC' : this.resetTimezone;

    const sourceId = this.sourceId;
    const explicitSnapshotDir =
      typeof options.snapshotDir === 'string' && options.snapshotDir.trim()
        ? options.snapshotDir
        : undefined;
    const explicitProfileDir =
      typeof options.profileDir === 'string' && options.profileDir.trim()
        ? options.profileDir
        : undefined;
    if (options.freeQuotaProbe) {
      this.freeQuotaProbe = options.freeQuotaProbe;
    } else if (sourceId || explicitSnapshotDir || explicitProfileDir) {
      this.freeQuotaProbe = () => {
        if (explicitSnapshotDir) return probeWorkbuddyFreeQuota({ snapshotDir: explicitSnapshotDir });
        if (sourceId) {
          const snapshotDir = snapshotWorkbuddyProfileCache(this.hubDir, sourceId);
          return probeWorkbuddyFreeQuota({ snapshotDir });
        }
        if (explicitProfileDir) return probeWorkbuddyFreeQuota({ profileDir: explicitProfileDir });
        return { remainingPercent: null, source: 'unavailable' };
      };
    } else {
      this.freeQuotaProbe = () => probeWorkbuddyFreeQuota();
    }

    this.data = this.load();
    this.state = readJsonWithBackupFallback<WorkbuddyStateStore>(
      this.stateFile,
      isValidStateStore,
      () => createDefaultStateStore(this.now(), this.resetTimezone),
    );
    if (!this.state.modelCooldowns) this.state.modelCooldowns = {};
    if (!Number.isFinite(this.state.expiringSoonWindowHours) || this.state.expiringSoonWindowHours <= 0) {
      this.state.expiringSoonWindowHours = DEFAULT_EXPIRING_SOON_HOURS;
    }
    this.state.checkin = sanitizeCheckinState(this.state.checkin);
    this.state.freeQuotas = sanitizeFreeQuotasMap(
      this.state.freeQuotas,
      this.now(),
      this.resetTimezone,
    );
    const persistedFreeQuota = sanitizeFreeQuota(this.state.freeQuota);
    if (
      persistedFreeQuota &&
      (persistedFreeQuota.source === 'reconcile' || persistedFreeQuota.source === 'cli')
    ) {
      this.state.freeQuota = persistedFreeQuota;
    } else {
      this.state.freeQuota = this.probeFreeQuotaSafe();
    }
    this.freeQuotaEngine = new WorkbuddyFreeQuotaEngine({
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
    if (!isValidDateKey(this.state.ledgerDayKey)) delete this.state.ledgerDayKey;
    const persistedActual = nonNegativeFinite(this.state.todayActualCreditsCents);
    if (persistedActual !== undefined) this.state.todayActualCreditsCents = persistedActual;
    else delete this.state.todayActualCreditsCents;
    const persistedOriginal = nonNegativeFinite(this.state.todayOriginalCreditsCents);
    if (persistedOriginal !== undefined) this.state.todayOriginalCreditsCents = persistedOriginal;
    else delete this.state.todayOriginalCreditsCents;
    const persistedSource = sanitizeCreditSource(this.state.creditSource);
    if (persistedSource) this.state.creditSource = persistedSource;
    else delete this.state.creditSource;
    this.lastFreeQuotaCacheProbeAt = this.now();
  }

  getResetTimezone(): string {
    return this.resetTimezone;
  }

  getCreditsDayTimezone(): string {
    return this.creditsDayTimezone;
  }

  setResetTimezone(tz?: string | null, nowMsArg?: number): string {
    const fallback =
      this.sourceId === WORKBUDDY_SOURCE_INTL
        ? DEFAULT_RESET_TIMEZONE_INTL
        : DEFAULT_RESET_TIMEZONE_CN;
    const next = normalizeResetTimezone(tz, fallback);
    this.resetTimezone = next;
    this.creditsDayTimezone = next;
    this.freeQuotaEngine.setResetTimezone(next, nowMsArg);
    this.rollover();
    this.rolloverShanghaiDay(nowMsArg);
    return this.resetTimezone;
  }

  private probeFreeQuotaSafe(): WorkbuddyFreeQuota {
    try {
      const probed = sanitizeFreeQuota(this.freeQuotaProbe());
      if (probed) return probed;
    } catch {
      /* read-only probe failures degrade to unavailable */
    }
    return { remainingPercent: null, source: 'unavailable' };
  }

  getFreeQuota(): WorkbuddyFreeQuota {
    const current = sanitizeFreeQuota(this.state.freeQuota);
    return current ? { ...current } : { remainingPercent: null, source: 'unavailable' };
  }

  /** Re-probe read-only local cache; keeps explicit reconcile/cli values unless `force` is true. */
  refreshFreeQuotaFromCache(force = false): WorkbuddyFreeQuota {
    this.lastFreeQuotaCacheProbeAt = this.now();
    const existing = sanitizeFreeQuota(this.state.freeQuota);
    if (
      !force &&
      existing &&
      (existing.source === 'reconcile' || existing.source === 'cli') &&
      existing.remainingPercent !== null
    ) {
      return { ...existing };
    }
    const probed = this.probeFreeQuotaSafe();
    if (!freeQuotaEquals(existing, probed)) {
      this.state.freeQuota = probed;
      this.persistState();
    }
    return { ...probed };
  }

  setFreeQuota(freeQuota: WorkbuddyFreeQuota): WorkbuddyFreeQuota {
    const sanitized = sanitizeFreeQuota(freeQuota) ?? {
      remainingPercent: null,
      source: 'unavailable' as const,
    };
    this.state.freeQuota = sanitized;
    this.persistState();
    return { ...sanitized };
  }

  // ───────────────────────────── WorkBuddy v3.4 Free-Quota Engine ─────────────────────────────

  getFreeQuotas(nowMs?: number): Record<string, FreeModelDailyQuota> {
    return this.freeQuotaEngine.getAll(nowMs);
  }

  getFreeQuotaForModel(modelId: string, nowMs?: number): FreeModelDailyQuota | undefined {
    return this.freeQuotaEngine.get(modelId, nowMs);
  }

  isFreeQuotaExhausted(modelId: string, nowMs?: number): boolean {
    return this.freeQuotaEngine.isExhausted(modelId, nowMs);
  }

  recordFreeQuotaRun(
    modelId: string,
    input: FreeQuotaRunInput,
    nowMs?: number,
  ): FreeQuotaRunResult | undefined {
    return this.freeQuotaEngine.recordRun(modelId, input, nowMs);
  }

  recordFreeQuotaHardLimit(
    modelId: string,
    input: unknown,
    options?: FreeQuotaHardLimitOptions,
  ): FreeQuotaRunResult | undefined {
    return this.freeQuotaEngine.recordHardLimitError(modelId, input, options);
  }

  recordFreeQuotaServerFrame(
    frame: unknown,
    options?: {
      modelId?: string;
      fallbackModelId?: string;
      nowMs?: number;
      source?: ServerFreeQuotaSource;
    },
  ): ServerFreeQuotaExtraction | undefined {
    return this.freeQuotaEngine.recordServerFrame(frame, options);
  }

  applyFreeQuotaServerExtraction(
    modelId: string,
    extraction: ServerFreeQuotaExtraction,
    nowMs?: number,
  ): FreeModelDailyQuota | undefined {
    return this.freeQuotaEngine.applyServerExtraction(modelId, extraction, nowMs);
  }

  scanCatalogFreeQuota(
    snapshot: unknown,
    options?: { source?: ServerFreeQuotaSource; nowMs?: number },
  ): ServerFreeQuotaExtraction[] {
    return this.freeQuotaEngine.scanSnapshotForServerQuota(snapshot, options);
  }

  recordFreeQuotaFieldEntries(source: string, entries: SanitizedFieldEntry[]): void {
    this.freeQuotaEngine.recordSanitizedFieldEntries(source, entries);
  }

  setFreeQuotaOverride(
    modelId: string,
    unit: FreeQuotaUnit | string,
    value: number,
    nowMs?: number,
  ): FreeModelDailyQuota {
    return this.freeQuotaEngine.setManualOverride(modelId, unit, value, nowMs);
  }

  clearFreeQuotaOverride(modelId: string, nowMs?: number): FreeModelDailyQuota | undefined {
    return this.freeQuotaEngine.clearManualOverride(modelId, nowMs);
  }

  resetFreeQuotaDay(
    modelId?: string,
    nowMs?: number,
    tz?: string,
  ): Record<string, FreeModelDailyQuota> {
    return this.freeQuotaEngine.resetDay(modelId, nowMs, tz);
  }

  getFreeQuotaFieldInspection(): FreeQuotaFieldInspection {
    return this.freeQuotaEngine.getFieldInspection();
  }

  getFreeQuotaAlerts(nowMs?: number): FreeQuotaAlert[] {
    return this.freeQuotaEngine.getActiveAlerts(nowMs);
  }

  private load(): WorkbuddyCreditsStoreData {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<WorkbuddyCreditsStoreData>;
      if (raw && raw.version === 1) {
        const now = this.now();
        const validSource =
          raw.source === 'oauth_api' ||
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
          dayKey:
            typeof raw.dayKey === 'string' && raw.dayKey
              ? raw.dayKey
              : dayKeyForTimezone(now, this.creditsDayTimezone),
          monthKey:
            typeof raw.monthKey === 'string' && raw.monthKey
              ? raw.monthKey
              : monthKeyForTimezone(now, this.creditsDayTimezone),
          expiringSoon: sanitizeExpiringSoon(raw.expiringSoon),
          ...(typeof raw.reconciledAt === 'string' ? { reconciledAt: raw.reconciledAt } : {}),
          ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
          ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
          ...(sanitizeCreditSource(raw.creditSource) ? { creditSource: sanitizeCreditSource(raw.creditSource) } : {}),
        };
      }
    } catch {
      /* start clean */
    }
    return emptyStoreData(this.now(), this.creditsDayTimezone);
  }

  private rollover(nowMs: number = this.now()): void {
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

  private persist(): void {
    try {
      writeAtomic(this.file, this.data);
    } catch {
      /* persistence error must not crash tasks */
    }
  }

  private persistState(): void {
    try {
      this.state.updatedAt = new Date(this.now()).toISOString();
      atomicWriteJsonWithBackup(this.stateFile, this.state);
    } catch {
      /* persistence error must not crash tasks */
    }
  }

  private rolloverShanghaiDay(nowMs: number = this.now()): void {
    const today = getDateKeyInTimezone(new Date(nowMs), this.resetTimezone);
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
  setPackages(packages: CreditPackage[]): WorkbuddyStateStore {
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
  configureCheckin(patch: Partial<CheckinState>): CheckinState {
    const merged = sanitizeCheckinState({ ...this.state.checkin, ...patch });
    if (patch.mode === 'manual_api' || patch.mode === 'manual_link' || patch.mode === 'client_link_only') {
      merged.mode = patch.mode;
    }
    this.state.checkin = merged;
    this.persistState();
    return { ...this.state.checkin };
  }

  /** Locally dismiss today's check-in reminder (same day key as `todayUsage.date`). */
  dismissCheckinToday(nowMs: number = this.now()): CheckinState {
    this.rolloverShanghaiDay(nowMs);
    this.state.checkin = {
      ...sanitizeCheckinState(this.state.checkin),
      mode: 'client_link_only',
      serverVerified: false,
      localDismissedDate: getDateKeyInTimezone(new Date(nowMs), this.resetTimezone),
    };
    this.persistState();
    return { ...this.state.checkin, mode: 'client_link_only', serverVerified: false };
  }

  /**
   * Deduct credits across packages: earliest `expiresAt` first -> no-expiry next.
   * Sets `exhausted = true` when a package's remaining credits reach 0.
   */
  deductPackageCredits(creditsUsed: number): WorkbuddyStateStore {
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
      if (remainingToDeduct <= 0) break;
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
  recordDailyUsage(input: RecordDailyUsageInput): DailyTokenUsage {
    const nowMs = this.now();
    this.rolloverShanghaiDay(nowMs);

    const add = (v: number | undefined): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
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
  markCheckinClaimed(_source: string = 'manual'): CheckinState {
    return this.dismissCheckinToday();
  }

  /**
   * Optional manual API check-in.
   * Only runs if `checkin.mode === 'manual_api'`, not in `blockedUntil`, and not paused.
   * Zero retries. On 401/403/429/risk sets 24h `blockedUntil` + `credentialHealth.status = 'paused'`.
   */
  async claimViaApi(fetchFn?: FetchLike, options: ClaimViaApiOptions = {}): Promise<ClaimViaApiResult> {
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
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;

    try {
      const res = await doFetch(endpoint, {
        method: 'GET',
        headers,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });

      const bodyLower = (res.body ?? '').toLowerCase();
      const isRiskOrAuth =
        res.status === 401 ||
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
        const claimedDate = getDateKeyInTimezone(new Date(nowMs), this.resetTimezone);
        this.state.checkin.serverVerified = false;
        delete this.state.checkin.lastError;
        delete this.state.checkin.blockedUntil;
        this.persistState();
        return { ok: true, status: res.status, claimedDate };
      }

      this.state.checkin.lastError = `HTTP ${res.status}`;
      this.persistState();
      return { ok: false, status: res.status, error: `HTTP ${res.status}` };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Check-in API request failed.';
      this.state.checkin.lastError = message;
      this.persistState();
      return { ok: false, error: message };
    }
  }

  pauseCredentialHealth(reason: string, errorCode?: string | number): CredentialHealthLedger {
    this.state.credentialHealth.status = 'paused';
    this.state.credentialHealth.pausedReason = reason;
    if (errorCode !== undefined) this.state.credentialHealth.lastErrorCode = errorCode;
    this.state.credentialHealth.consecutiveFailures += 1;
    this.persistState();
    return { ...this.state.credentialHealth };
  }

  healCredentialHealth(): CredentialHealthLedger {
    this.state.credentialHealth.status = 'healthy';
    this.state.credentialHealth.consecutiveFailures = 0;
    this.state.credentialHealth.lastVerifiedAt = new Date(this.now()).toISOString();
    delete this.state.credentialHealth.pausedReason;
    delete this.state.credentialHealth.lastErrorCode;
    this.persistState();
    return { ...this.state.credentialHealth };
  }

  resetCredentialHealth(cliInstalled: boolean, cliVersion?: string): CredentialHealthLedger {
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

  setModelCooldown(modelId: string, durationMs: number, reason: string): void {
    const trimmed = modelId.trim();
    if (!trimmed || !Number.isFinite(durationMs) || durationMs <= 0) return;
    this.state.modelCooldowns[trimmed] = {
      untilMs: this.now() + durationMs,
      reason,
    };
    this.persistState();
  }

  isModelCoolingDown(modelId: string, nowMs: number = this.now()): boolean {
    const entry = this.state.modelCooldowns[modelId];
    if (!entry) return false;
    if (nowMs < entry.untilMs) return true;
    delete this.state.modelCooldowns[modelId];
    this.persistState();
    return false;
  }

  /**
   * Return full v2 Quad-Telemetry state + derived metrics and action alerts.
   */
  getQuadState(
    nowMs: number = this.now(),
    options?: { includeLedgerSeen?: boolean },
  ): WorkbuddyQuadState {
    this.rolloverShanghaiDay(nowMs);
    const freeQuota = this.getFreeQuota();
    const freeQuotas = this.getFreeQuotas(nowMs);
    const snapshot = cloneStateStore(this.state, options?.includeLedgerSeen !== false);
    snapshot.freeQuotas = cloneFreeQuotasMap(freeQuotas);

    let totalRemaining: number | null = null;
    let hasAnyExpiry = false;
    let expiringSoonSum = 0;
    const windowMs = (snapshot.expiringSoonWindowHours || DEFAULT_EXPIRING_SOON_HOURS) * 3600_000;

    if (snapshot.packages.length > 0) {
      totalRemaining = 0;
      for (const pkg of snapshot.packages) {
        if (pkg.exhausted || pkg.remaining <= 0) continue;
        if (pkg.expiresAt) {
          hasAnyExpiry = true;
          const expMs = Date.parse(pkg.expiresAt);
          if (Number.isFinite(expMs)) {
            if (expMs <= nowMs) continue; // expired
            totalRemaining += pkg.remaining;
            if (expMs - nowMs <= windowMs) {
              expiringSoonSum += pkg.remaining;
            }
            continue;
          }
        }
        totalRemaining += pkg.remaining;
      }
    } else if (typeof this.data.remainingCredits === 'number' && Number.isFinite(this.data.remainingCredits)) {
      totalRemaining = this.data.remainingCredits;
    }

    const expiringSoonCredits: number | null = hasAnyExpiry ? expiringSoonSum : null;

    const u = snapshot.todayUsage;
    const billableTokens = u.inputTokens + u.cacheWriteTokens + u.outputTokens;
    const cacheDenom = u.inputTokens + u.cacheReadTokens;
    const cacheHitRate = cacheDenom > 0 ? u.cacheReadTokens / cacheDenom : 0;

    const actionAlerts: WorkbuddyActionAlert[] = [];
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
    const todayStr = getDateKeyInTimezone(new Date(nowMs), this.resetTimezone);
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
  getData(): WorkbuddyCreditsStoreData {
    this.rollover();
    return cloneData(this.data);
  }

  /**
   * Record credits spent from a CLI stream-json frame.
   * Rolls UTC day/month counters, updates remainingCredits when known, and persists atomically.
   */
  recordCliFrameCredits(creditsUsed: number, meta?: RecordCliFrameCreditsMeta): WorkbuddyCreditsStoreData {
    this.rollover();
    const delta = finiteNum(creditsUsed);
    const spend = delta !== undefined && delta > 0 ? delta : 0;

    this.data.spentTodayCredits += spend;
    this.data.spentMonthCredits += spend;

    const metaRemaining = finiteNum(meta?.remainingCredits);
    if (metaRemaining !== undefined) {
      this.data.remainingCredits = Math.max(0, metaRemaining);
    } else if (this.data.remainingCredits !== undefined && Number.isFinite(this.data.remainingCredits)) {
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
  applyJsonlLedger(
    summary: Pick<WorkbuddyJsonlSessionSummary, 'found' | 'sessionId' | 'records' | 'freeQuotas'>,
    nowMs: number = this.now(),
  ): WorkbuddyJsonlLedgerApplyResult {
    const records = Array.isArray(summary.records) ? summary.records : [];
    const freeQuotas = summary.freeQuotas ?? {};
    const freeQuotaModels = Object.keys(freeQuotas);
    const hasLedgerData =
      summary.found === true && (records.length > 0 || freeQuotaModels.length > 0);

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

    if (!this.state.ledgerSeen) this.state.ledgerSeen = {};
    const seen = this.state.ledgerSeen;
    const localSeen = new Set<string>();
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
      const originalCents = Math.max(
        0,
        Math.round(finiteNum(record.originalCreditCents) ?? creditCents),
      );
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
    this.data.spentTodayOriginalCredits = Number(
      ((this.data.spentTodayOriginalCredits ?? 0) + newOriginalCents / 100).toFixed(2),
    );
    this.data.spentMonthCredits = Number((this.data.spentMonthCredits + newActualCredits).toFixed(2));
    if (this.data.remainingCredits !== undefined && Number.isFinite(this.data.remainingCredits)) {
      this.data.remainingCredits = Math.max(
        0,
        Number((this.data.remainingCredits - newActualCredits).toFixed(2)),
      );
    }
    this.data.source = 'jsonl_ledger';
    this.data.creditSource = 'jsonl_ledger';
    this.data.updatedAt = iso;

    if (newActualCents > 0) this.deductPackageCredits(newActualCredits);

    const freeQuotasUpdated: string[] = [];
    for (const model of freeQuotaModels) {
      const quota = freeQuotas[model];
      if (!model || !quota) continue;
      const remainingPercent = Math.min(
        100,
        Math.max(0, finiteNum(quota.remainingPercent) ?? 100),
      );
      const extraction: ServerFreeQuotaExtraction = {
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
  markCreditSource(source: WorkbuddyCreditSource): void {
    const sanitized = sanitizeCreditSource(source);
    if (!sanitized) return;
    this.data.creditSource = sanitized;
    this.state.creditSource = sanitized;
    this.persist();
    this.persistState();
  }

  /**
   * Manually reconcile remaining credits and/or expiring-soon entries.
   */
  reconcileManual(input: ReconcileManualInput): WorkbuddyCreditsStoreData {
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
      } else if (
        typeof input.freeQuotaPercent === 'number' &&
        Number.isFinite(input.freeQuotaPercent)
      ) {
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

  private acquireLock(lockPath: string): boolean {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
    const tryCreate = (): boolean => {
      try {
        const fd = fs.openSync(lockPath, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        return true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') return false;
        return false;
      }
    };

    if (tryCreate()) return true;

    // Clean up stale lock (>30s) and retry once
    try {
      const stat = fs.statSync(lockPath);
      if (this.now() - stat.mtimeMs > STALE_LOCK_MS) {
        fs.unlinkSync(lockPath);
        return tryCreate();
      }
    } catch {
      /* lock vanished or unreadable; try once more */
      return tryCreate();
    }
    return false;
  }

  private releaseLock(lockPath: string): void {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      /* ignore */
    }
  }

  /**
   * Optional read-only endpoint refresh guarded by an in-process Single-Flight
   * promise and an exclusive `wx` lockfile (with >30s stale-lock cleanup).
   * Never overwrites valid reconciled/CLI data on failure.
   */
  refreshFromEndpoint(options: RefreshCreditsEndpointOptions): Promise<RefreshCreditsEndpointResult> {
    if (this.inflightRefresh) return this.inflightRefresh;

    const runner = async (): Promise<RefreshCreditsEndpointResult> => {
      if (!options.endpoint) {
        return { ok: false, data: this.getData(), error: 'No endpoint configured.' };
      }
      const lockPath =
        options.lockFile ??
        path.join(
          this.hubDir,
          this.sourceId ? `${this.sourceId}-credits.lock` : 'workbuddy-credits.lock',
        );
      if (!this.acquireLock(lockPath)) {
        return { ok: false, data: this.getData(), error: 'Credits refresh lock is held by another process.' };
      }
      try {
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (options.token) headers.Authorization = `Bearer ${options.token}`;
        const response = await this.fetchImpl(options.endpoint, {
          method: 'GET',
          headers,
          timeoutMs: REQUEST_TIMEOUT_MS,
        });
        if (response.status !== 200) {
          return { ok: false, data: this.getData(), error: `HTTP ${response.status}` };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(response.body);
        } catch {
          return { ok: false, data: this.getData(), error: 'Invalid JSON response.' };
        }
        const root = asObj(parsed);
        const payload = asObj(root?.data) ?? root;
        if (!payload) {
          return { ok: false, data: this.getData(), error: 'Empty response payload.' };
        }

        const remaining =
          finiteNum(payload.remainingCredits) ??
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
      } catch (err) {
        return {
          ok: false,
          data: this.getData(),
          error: err instanceof Error ? err.message : 'Endpoint refresh failed.',
        };
      } finally {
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
  snapshot(
    provider: ProviderConfig,
    wbState: HubState['workbuddy'],
    cliReady: boolean,
  ): ProviderQuotaSnapshot {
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

    let status: ProviderQuotaSnapshot['status'];
    if (remaining === 0) {
      // Contract Slice B v1 §2 specifies 'exhausted' when remainingCredits === 0
      status = 'exhausted' as ProviderQuotaSnapshot['status'];
    } else if (
      expiringSoon.some((e) => e.daysLeft <= 7) ||
      (remaining !== undefined && remaining <= 10)
    ) {
      status = 'warn';
    } else if (this.data.source !== 'unconfigured' || cliReady) {
      status = 'ok';
    } else {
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
