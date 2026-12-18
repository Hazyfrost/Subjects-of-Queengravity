/**
 * Hub runtime factory + singleton lifecycle (Contract v1 §1, §4, §5; v2 §2-§5).
 * Node stdlib only; no Electron imports.
 */
import * as http from 'node:http';
import * as path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { HubStateStore, removeRuntimeFile, writeRuntimeFile } from './stateStore';
import { QuotaManager } from './quota/index';
import { projectPublicWorkbuddyQuad } from './quota/oauthCredits';
import { TaskManager } from './taskManager';
import { handleHubRequest } from './httpRoutes';
import {
  createHudVisualStateTracker,
  FALLBACK_SIGNAL_TTL_MS,
  SETTLED_DURATION_MS,
  type HudVisualSignals,
} from './hudVisualState';

export {
  createHudVisualStateTracker,
  createHudVisualTracker,
  deriveHudVisualTelemetry,
  HudVisualStateTracker,
} from './hudVisualState';
export type { CapsuleVisualPhase, HudVisualTelemetry } from './hudVisualState';
import { HubAnalyticsStore } from './analytics';
import {
  SnapshotFingerprint,
  SubagentTelemetry,
  applyDeepseekStatsFallback,
  buildProviderStats,
} from './telemetry';
import { WorkbuddyModelsManager } from './workbuddyModels';
import { resolveCliBinary, type ResolvedCliBinary } from './drivers/cliSubagent';
import { createWorkbuddyAuthService, type WorkbuddyAuthService } from './workbuddyAuthService';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  WORKBUDDY_SOURCE_IDS,
  editionForSourceId,
  ensureWorkbuddyProfileDirs,
  getWorkbuddyProfileDir,
  isWorkbuddyAuthLoggedIn,
  labelForWorkbuddySource,
  migrateLegacyWorkbuddyProfile,
  normalizeWorkbuddyAuthInfo,
  normalizeWorkbuddySourceId,
  reconcileWorkbuddyAuthForProfile,
  sourceIdForEdition,
  type WorkbuddySourceId,
} from './workbuddyProfiles';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
} from './timezone';
import type { ResolveDeps } from './config';
import type { ContextCompactionConfig } from './contextCompactor';
import type {
  CooldownEntry,
  HudVisualTelemetry,
  HubFlashEvent,
  HubLiveDelta,
  HubLiveTaskSummary,
  HubLiveTokenCounters,
  HubPublicSnapshot,
  HubRuntimeInfo,
  ProviderStats,
  SubagentActivity,
  SubagentAnomaly,
  SubagentCheckpoint,
  TaskSnapshot,
  WorkbuddyAuthInfo,
  WorkbuddySourcePublicSnapshot,
  WorkbuddySourceState,
} from './types';

export interface HubRuntimeOptions {
  dataDir: string;
  port?: number;
  host?: string;
  loadCustomModels?: ResolveDeps['loadCustomModels'];
  env?: NodeJS.ProcessEnv;
  cliReady?: boolean;
  watch?: boolean;
  attachToExternalServer?: boolean;
  /** Contract UI v3.6 §1 — optional runtime context compaction overrides. */
  compaction?: Partial<ContextCompactionConfig>;
  onStateBroadcast?: (snapshot: HubPublicSnapshot) => void;
  /** Additive changed-fields-only live delta channel (Contract v1 §A.3). */
  onLiveDeltaBroadcast?: (delta: HubLiveDelta) => void;
  onFlashBroadcast?: (event: HubFlashEvent) => void;
  getDeepseekStats?: () => unknown;
  onDeepseekUsage?: (usage: {
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    cacheHitTokens?: number;
    cacheMissTokens?: number;
    reasoningTokens?: number;
    totalTokens?: number;
    tokensPerSec?: number;
    requests?: number;
  }) => void;
  workbuddyAuth?: WorkbuddyAuthService;
  openExternal?: (url: string) => Promise<boolean> | boolean;
}

/**
 * Proxy/customRequest activity event consumed by `handleProxyActivity`.
 * `start`/`chunk`/`error`/`end` mirror the lifecycle of a single subagent task.
 */
export interface ProxyActivityEvent {
  phase: 'start' | 'chunk' | 'update' | 'error' | 'end';
  id: string;
  source?: SubagentActivity['source'];
  providerId: string;
  modelId: string;
  contextUsagePct?: number;
  checkpoint?: SubagentCheckpoint;
  inputTokens?: number;
  outputTokens?: number;
  cacheHitTokens?: number;
  cachedTokens?: number;
  cacheMissTokens?: number;
  totalTokens?: number;
  tokensPerSec?: number;
  requests?: number;
  costUsd?: number;
  costCny?: number;
  creditsSpent?: number;
  creditsUsed?: number;
  window5hUnits?: number;
  status?: 'running' | 'waiting';
  toolFailure?: boolean;
  retryIncrement?: number;
  awaitingApproval?: boolean;
  error?: { status?: number; code?: string; message: string; fatal?: boolean; circuitBroken?: boolean };
  outcome?: 'completed' | 'failed' | 'aborted';
  errorMessage?: string;
}

export interface HubRuntime {
  readonly instance: string;
  readonly port: number;
  readonly token: string;
  readonly store: HubStateStore;
  readonly tasks: TaskManager;
  readonly quota: QuotaManager;
  readonly analytics: HubAnalyticsStore;
  readonly telemetry: SubagentTelemetry;
  readonly workbuddyModels: WorkbuddyModelsManager;
  readonly workbuddyAuth: WorkbuddyAuthService;
  readonly hubDir: string;
  readonly workbuddyModelsBySource: Record<WorkbuddySourceId, WorkbuddyModelsManager>;
  readonly server: http.Server;
  handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): boolean;
  bindRuntimePort(port: number): HubRuntimeInfo;
  getPublicSnapshot(): HubPublicSnapshot;
  handleProxyActivity(event: ProxyActivityEvent): void;
  reportProxyActivity(event: ProxyActivityEvent): void;
  broadcastState(immediate?: boolean): void;
  /** Emit a hub flash event to all connected HUD renderers. */
  emitFlash?(event: Omit<HubFlashEvent, 'timestamp'>): HubFlashEvent;
  /** Contract UI v3.6 §2 — sync a fresh DeepSeek balance into state + quotas and broadcast. */
  syncDeepseekBalance?(stats?: unknown): number | undefined;
  /** Contract UI v3.6 §2 — re-detect WorkBuddy CLI and refresh credential health. */
  reprobeCli?(): ResolvedCliBinary;
  stop(): Promise<void>;
}

function generateToken(): string {
  return randomBytes(32).toString('hex');
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function numberOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function providerStatsEquals(a: ProviderStats, b: ProviderStats): boolean {
  return (
    a.runTokens === b.runTokens &&
    a.todayTokens === b.todayTokens &&
    a.tokensPerSec === b.tokensPerSec &&
    a.activeCount === b.activeCount &&
    a.cacheHitRate === b.cacheHitRate
  );
}

function anomalyEquals(a: SubagentAnomaly | undefined, b: SubagentAnomaly | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.kind === b.kind &&
    a.severity === b.severity &&
    a.message === b.message &&
    a.detectedAt === b.detectedAt &&
    a.flashUntil === b.flashUntil &&
    a.displayUntil === b.displayUntil
  );
}

function checkpointEquals(a: SubagentCheckpoint | undefined, b: SubagentCheckpoint | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.providerId === b.providerId &&
    a.modelId === b.modelId &&
    a.thinkingLevel === b.thinkingLevel &&
    a.sessionId === b.sessionId &&
    a.prompt === b.prompt &&
    a.cwd === b.cwd &&
    a.savedAt === b.savedAt
  );
}

function activityEquals(a: SubagentActivity, b: SubagentActivity): boolean {
  if (a === b) return true;
  return (
    a.id === b.id &&
    a.source === b.source &&
    a.providerId === b.providerId &&
    a.modelId === b.modelId &&
    a.status === b.status &&
    a.startedAt === b.startedAt &&
    a.lastActivityAt === b.lastActivityAt &&
    a.endedAt === b.endedAt &&
    a.inputTokens === b.inputTokens &&
    a.outputTokens === b.outputTokens &&
    a.cacheHitTokens === b.cacheHitTokens &&
    a.cacheMissTokens === b.cacheMissTokens &&
    a.totalTokens === b.totalTokens &&
    a.tokensPerSec === b.tokensPerSec &&
    a.contextUsagePct === b.contextUsagePct &&
    a.retryCount === b.retryCount &&
    anomalyEquals(a.anomaly, b.anomaly) &&
    checkpointEquals(a.checkpoint, b.checkpoint)
  );
}

function activeSubagentsEqual(a: SubagentActivity[], b: SubagentActivity[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!activityEquals(a[i]!, b[i]!)) return false;
  }
  return true;
}

function hudVisualStateEquals(a: HudVisualTelemetry | undefined, b: HudVisualTelemetry | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.phase === b.phase &&
    a.activeCount === b.activeCount &&
    a.anomalyLevel === b.anomalyLevel &&
    a.anomalyCount === b.anomalyCount &&
    a.routingLocked === b.routingLocked &&
    a.hasPendingTodo === b.hasPendingTodo &&
    a.degradedReason === b.degradedReason &&
    a.waitingSinceMs === b.waitingSinceMs &&
    a.settledSeq === b.settledSeq
  );
}

function hudSignalsEquals(a: HudVisualSignals | undefined, b: HudVisualSignals | undefined): boolean {
  if (a === b) return true;
  return (
    a?.fallbackActive === b?.fallbackActive &&
    a?.fallbackAtMs === b?.fallbackAtMs &&
    a?.modelCooldown === b?.modelCooldown &&
    a?.multiplierDrift === b?.multiplierDrift &&
    a?.multiplierDriftAtMs === b?.multiplierDriftAtMs &&
    a?.credentialPaused === b?.credentialPaused &&
    a?.checkinPending === b?.checkinPending &&
    a?.expiringSoon === b?.expiringSoon &&
    a?.hasPendingTodo === b?.hasPendingTodo &&
    a?.cliColdStart === b?.cliColdStart &&
    a?.anomalyLevel === b?.anomalyLevel &&
    a?.anomalyCount === b?.anomalyCount
  );
}

function topBurnEquals(
  a: { providerId: string; modelId: string; totalTokens: number; endedAt: number } | undefined,
  b: { providerId: string; modelId: string; totalTokens: number; endedAt: number } | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.providerId === b.providerId &&
    a.modelId === b.modelId &&
    a.totalTokens === b.totalTokens &&
    a.endedAt === b.endedAt
  );
}

function taskTotalTokens(task: TaskSnapshot): number {
  const tokens = task.tokens;
  if (!tokens) return 0;
  return (
    numberOrZero(tokens.input) + numberOrZero(tokens.output) + numberOrZero(tokens.cached) + numberOrZero(tokens.reasoning)
  );
}

function buildTaskSummary(task: TaskSnapshot): HubLiveTaskSummary {
  const out: HubLiveTaskSummary = { taskId: task.taskId, status: task.status };
  if (task.tool !== undefined) out.tool = task.tool;
  if (task.provider !== undefined) out.provider = task.provider;
  if (task.model !== undefined) out.model = task.model;
  if (task.startedAt !== undefined) out.startedAt = task.startedAt;
  if (task.updatedAt !== undefined) out.updatedAt = task.updatedAt;
  if (task.endedAt !== undefined) out.endedAt = task.endedAt;
  if (task.tokens) out.totalTokens = taskTotalTokens(task);
  if (task.spent !== undefined) out.spent = task.spent;
  if (task.spentCredits !== undefined) out.spentCredits = task.spentCredits;
  if (task.error !== undefined) out.error = task.error;
  return out;
}

function taskSummaryMatches(task: TaskSnapshot, summary: HubLiveTaskSummary): boolean {
  return (
    task.taskId === summary.taskId &&
    task.status === summary.status &&
    task.tool === summary.tool &&
    task.provider === summary.provider &&
    task.model === summary.model &&
    task.startedAt === summary.startedAt &&
    task.updatedAt === summary.updatedAt &&
    task.endedAt === summary.endedAt &&
    (task.tokens ? taskTotalTokens(task) : undefined) === summary.totalTokens &&
    task.spent === summary.spent &&
    task.spentCredits === summary.spentCredits &&
    task.error === summary.error
  );
}

function cooldownEntryEquals(a: CooldownEntry, b: CooldownEntry): boolean {
  return a.until === b.until && a.reason === b.reason && a.retryAfterSec === b.retryAfterSec;
}

function cooldownMapMatches(
  current: Record<string, CooldownEntry> | undefined,
  baseline: Record<string, CooldownEntry>,
): boolean {
  if (!current) return Object.keys(baseline).length === 0;
  for (const key in current) {
    if (!Object.prototype.hasOwnProperty.call(current, key)) continue;
    const entry = current[key];
    const prev = baseline[key];
    if (!entry || !prev || !cooldownEntryEquals(entry, prev)) return false;
  }
  for (const key in baseline) {
    if (!Object.prototype.hasOwnProperty.call(baseline, key)) continue;
    if (!Object.prototype.hasOwnProperty.call(current, key)) return false;
  }
  return true;
}

function copyCooldownMap(map: Record<string, CooldownEntry>): Record<string, CooldownEntry> {
  const out: Record<string, CooldownEntry> = {};
  for (const key in map) {
    if (!Object.prototype.hasOwnProperty.call(map, key)) continue;
    const entry = map[key]!;
    out[key] = { ...entry };
  }
  return out;
}

const EMPTY_ACTIVITIES: SubagentActivity[] = [];
const EMPTY_TASKS: TaskSnapshot[] = [];
const EMPTY_COOLDOWNS: Record<string, CooldownEntry> = {};

function writeCounterIfChanged(
  patch: HubLiveTokenCounters,
  baseline: HubLiveTokenCounters,
  key: keyof HubLiveTokenCounters,
  value: number | null,
): boolean {
  const prev = baseline[key];
  if (prev === value) return false;
  (patch as Record<string, number | null>)[key] = value;
  (baseline as Record<string, number | null>)[key] = value;
  return true;
}

interface LiveDeepseekBalance {
  balance: number;
  currency: string;
  isAvailable: boolean;
  updatedAt?: string;
}

function extractDeepseekBalanceFromStats(stats: unknown): LiveDeepseekBalance | null {
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return null;
  const root = stats as Record<string, unknown>;
  const summary =
    root.balance && typeof root.balance === 'object' && !Array.isArray(root.balance)
      ? (root.balance as Record<string, unknown>)
      : root;
  const rawTotal = summary.totalBalance ?? summary.total_balance ?? summary.balance;
  const balance =
    typeof rawTotal === 'number'
      ? Number.isFinite(rawTotal)
        ? rawTotal
        : NaN
      : typeof rawTotal === 'string' && rawTotal.trim() !== ''
        ? Number(rawTotal)
        : NaN;
  if (!Number.isFinite(balance)) return null;
  const currency =
    typeof summary.currency === 'string' && summary.currency.trim()
      ? summary.currency.trim().toUpperCase()
      : 'CNY';
  const isAvailable = summary.isAvailable !== false;
  const fetchedAt = num(summary.fetchedAt);
  const updatedAt =
    fetchedAt !== undefined && fetchedAt > 0
      ? new Date(fetchedAt).toISOString()
      : typeof summary.updatedAt === 'string' && summary.updatedAt
        ? summary.updatedAt
        : undefined;
  return { balance, currency, isAvailable, ...(updatedAt ? { updatedAt } : {}) };
}

export async function createHubRuntime(options: HubRuntimeOptions): Promise<HubRuntime> {
  const instance = randomUUID();
  const token = generateToken();
  const hubDir = path.join(options.dataDir, 'hub');
  const detectedCli: ResolvedCliBinary | undefined =
    options.cliReady === undefined ? resolveCliBinary({ env: options.env }) : undefined;
  let cliReady = options.cliReady !== undefined ? options.cliReady : Boolean(detectedCli?.available);
  const store = new HubStateStore({
    dataDir: options.dataDir,
    ...(options.loadCustomModels ? { loadCustomModels: options.loadCustomModels } : {}),
    ...(options.env ? { env: options.env } : {}),
    cliReady,
    ...(options.watch !== undefined ? { watch: options.watch } : {}),
    ...(options.compaction ? { compaction: options.compaction } : {}),
  });
  const reconcileWorkbuddyAuthSource = (sourceId: WorkbuddySourceId): void => {
    const current = store.getWorkbuddySourceState(sourceId);
    const profileDir = getWorkbuddyProfileDir(hubDir, sourceId);
    const nextAuth = reconcileWorkbuddyAuthForProfile(
      profileDir,
      current?.auth,
      current?.loggedIn,
    );
    const currentAuth = normalizeWorkbuddyAuthInfo(current?.auth);
    const nextLoggedIn = isWorkbuddyAuthLoggedIn(nextAuth.state);
    const authChanged =
      !current?.auth ||
      currentAuth.state !== nextAuth.state ||
      currentAuth.verifiedAt !== nextAuth.verifiedAt ||
      currentAuth.lastAuthError !== nextAuth.lastAuthError ||
      currentAuth.lastErrorCode !== nextAuth.lastErrorCode ||
      (current?.loggedIn === true) !== nextLoggedIn;
    const patch: Partial<WorkbuddySourceState> = {};
    if (authChanged) {
      patch.auth = nextAuth;
    }
    if (
      nextAuth.state !== 'connected_verified' &&
      current?.credentialHealth?.status === 'healthy'
    ) {
      patch.credentialHealth = { ...current.credentialHealth, status: 'unknown' };
    }
    if (Object.keys(patch).length > 0) {
      store.setWorkbuddyConfig(patch, sourceId);
    }
  };
  try {
    for (const sourceId of WORKBUDDY_SOURCE_IDS) {
      try {
        ensureWorkbuddyProfileDirs(hubDir, sourceId);
      } catch {
        /* profile directory creation is best-effort */
      }
    }
    const legacyEdition = store.getState().workbuddy?.edition;
    const legacySource = sourceIdForEdition(legacyEdition);
    try {
      migrateLegacyWorkbuddyProfile({
        hubDir,
        sourceId: legacySource,
        ...(legacyEdition ? { edition: legacyEdition } : {}),
      });
    } catch {
      /* one-time legacy profile migration is best-effort */
    }
    for (const sourceId of WORKBUDDY_SOURCE_IDS) {
      try {
        reconcileWorkbuddyAuthSource(sourceId);
      } catch {
        /* best-effort per-profile login status sync */
      }
    }
  } catch {
    /* best-effort initial login status sync */
  }
  const resolveDeps: ResolveDeps = {
    ...(options.loadCustomModels ? { loadCustomModels: options.loadCustomModels } : {}),
    ...(options.env ? { env: options.env } : {}),
  };

  const analytics = new HubAnalyticsStore(hubDir);

  // Throttled state broadcast: coalesce telemetry-driven updates to <= 1 per 250ms.
  let lastBroadcastAt = 0;
  let lastFullBroadcastRevision = -1;
  let pendingBroadcast: NodeJS.Timeout | null = null;
  let coalesceTimer: NodeJS.Timeout | null = null;
  let settledTimer: NodeJS.Timeout | null = null;
  let suppressTelemetryBroadcast = false;
  let hubStopped = false;
  let snapshotRevision = 0;
  let hasSnapshotFingerprint = false;
  let lastFingerprintFirst = 0;
  let lastFingerprintSecond = 0;
  const snapshotHasher = new SnapshotFingerprint();
  let lastSnapshotNowMs = 0;
  let lastComputedHudSignals: HudVisualSignals | undefined;
  const hasBroadcastSink = Boolean(options.onStateBroadcast || options.onLiveDeltaBroadcast);
  let liveDeltaRevision = 0;
  const deltaFrame: Partial<HubLiveDelta> = {};
  const deltaKeys: Array<keyof HubLiveDelta> = [];
  const changedProviderIds: string[] = [];
  const removedProviderIds: string[] = [];
  let prevVisualState: HudVisualTelemetry | undefined;
  let prevHudSignals: HudVisualSignals | undefined;
  let prevTokensPerSec: number | undefined;
  let prevErrorAgentCount: number | undefined;
  let prevTopBurn:
    | { providerId: string; modelId: string; totalTokens: number; endedAt: number }
    | null = null;
  const prevProviderStats: Record<string, ProviderStats> = {};
  let prevActiveSubagents: SubagentActivity[] = [];
  let prevTasks: HubLiveTaskSummary[] = [];
  let prevCooldowns: Record<string, CooldownEntry> = {};
  const prevTokenCounters: HubLiveTokenCounters = {};
  const visualInputHasher = new SnapshotFingerprint();
  const visualInputScratch: Record<string, unknown> = {};
  let hasVisualCache = false;
  let lastVisualHashFirst = 0;
  let lastVisualHashSecond = 0;
  let lastVisualNowMs = 0;
  let lastVisualState: HudVisualTelemetry | undefined;
  let lastVisualStaticIdle = false;
  const cachedProviderIds: string[] = [];
  let currencyMap: Record<string, string> = {};
  const windowStatsOptions: {
    currencyByProvider: Record<string, string>;
    providerIds: string[];
    deepseekStats: unknown;
  } = { currencyByProvider: currencyMap, providerIds: cachedProviderIds, deepseekStats: undefined };
  const refreshCurrencyMap = (quotas: unknown): Record<string, string> => {
    let changed = false;
    let nextCount = 0;
    if (quotas && typeof quotas === 'object') {
      const record = quotas as Record<string, { currency?: unknown } | undefined>;
      for (const providerId in record) {
        if (!Object.prototype.hasOwnProperty.call(record, providerId)) continue;
        const snapshot = record[providerId];
        if (!snapshot || typeof snapshot.currency !== 'string' || !snapshot.currency) continue;
        nextCount += 1;
        if (currencyMap[providerId] !== snapshot.currency) changed = true;
      }
    }
    let prevCount = 0;
    for (const key in currencyMap) {
      if (Object.prototype.hasOwnProperty.call(currencyMap, key)) prevCount += 1;
    }
    if (!changed && nextCount === prevCount) return currencyMap;
    const next: Record<string, string> = {};
    if (quotas && typeof quotas === 'object') {
      const record = quotas as Record<string, { currency?: unknown } | undefined>;
      for (const providerId in record) {
        if (!Object.prototype.hasOwnProperty.call(record, providerId)) continue;
        const snapshot = record[providerId];
        if (!snapshot || typeof snapshot.currency !== 'string' || !snapshot.currency) continue;
        next[providerId] = snapshot.currency;
      }
    }
    currencyMap = next;
    return currencyMap;
  };
  const buildLiveDelta = (snapshot: HubPublicSnapshot): HubLiveDelta | undefined => {
    deltaKeys.length = 0;
    changedProviderIds.length = 0;
    removedProviderIds.length = 0;
    const vs = snapshot.visualState;
    if (vs && !hudVisualStateEquals(prevVisualState, vs)) {
      const prev = prevVisualState;
      const copy: HudVisualTelemetry = {
        phase: vs.phase,
        activeCount: vs.activeCount,
        anomalyLevel: vs.anomalyLevel,
        anomalyCount: vs.anomalyCount,
        routingLocked: vs.routingLocked,
        hasPendingTodo: vs.hasPendingTodo,
      };
      if (vs.degradedReason !== undefined) copy.degradedReason = vs.degradedReason;
      if (vs.waitingSinceMs !== undefined) copy.waitingSinceMs = vs.waitingSinceMs;
      if (vs.settledSeq !== undefined) copy.settledSeq = vs.settledSeq;
      deltaFrame.visualState = copy;
      deltaKeys.push('visualState');
      if (!prev || prev.phase !== vs.phase) { deltaFrame.phase = vs.phase; deltaKeys.push('phase'); }
      if (!prev || prev.activeCount !== vs.activeCount) { deltaFrame.activeCount = vs.activeCount; deltaKeys.push('activeCount'); }
      if (!prev || prev.anomalyLevel !== vs.anomalyLevel) { deltaFrame.anomalyLevel = vs.anomalyLevel; deltaKeys.push('anomalyLevel'); }
      if (!prev || prev.anomalyCount !== vs.anomalyCount) { deltaFrame.anomalyCount = vs.anomalyCount; deltaKeys.push('anomalyCount'); }
      if (!prev || prev.routingLocked !== vs.routingLocked) { deltaFrame.routingLocked = vs.routingLocked; deltaKeys.push('routingLocked'); }
      if (!prev || prev.hasPendingTodo !== vs.hasPendingTodo) { deltaFrame.hasPendingTodo = vs.hasPendingTodo; deltaKeys.push('hasPendingTodo'); }
      if (!prev || prev.degradedReason !== vs.degradedReason) { deltaFrame.degradedReason = vs.degradedReason ?? null; deltaKeys.push('degradedReason'); }
      if (!prev || prev.waitingSinceMs !== vs.waitingSinceMs) { deltaFrame.waitingSinceMs = vs.waitingSinceMs ?? null; deltaKeys.push('waitingSinceMs'); }
      if (!prev || prev.settledSeq !== vs.settledSeq) { deltaFrame.settledSeq = vs.settledSeq ?? 0; deltaKeys.push('settledSeq'); }
      prevVisualState = { ...copy };
    }
    const signals = lastComputedHudSignals ?? {};
    if (!hudSignalsEquals(prevHudSignals, signals)) {
      deltaFrame.hudSignals = { ...signals };
      deltaKeys.push('hudSignals');
      prevHudSignals = { ...signals };
    }
    const tokensPerSec = snapshot.tokensPerSec ?? 0;
    if (prevTokensPerSec !== tokensPerSec) {
      deltaFrame.tokensPerSec = tokensPerSec;
      deltaKeys.push('tokensPerSec');
      prevTokensPerSec = tokensPerSec;
    }
    const errorAgentCount = snapshot.errorAgentCount ?? 0;
    if (prevErrorAgentCount !== errorAgentCount) {
      deltaFrame.errorAgentCount = errorAgentCount;
      deltaKeys.push('errorAgentCount');
      prevErrorAgentCount = errorAgentCount;
    }
    const nextTopBurn = snapshot.lastSessionTopBurn;
    if (nextTopBurn) {
      if (!prevTopBurn || !topBurnEquals(prevTopBurn, nextTopBurn)) {
        const copy = {
          providerId: nextTopBurn.providerId,
          modelId: nextTopBurn.modelId,
          totalTokens: nextTopBurn.totalTokens,
          endedAt: nextTopBurn.endedAt,
        };
        deltaFrame.lastSessionTopBurn = copy;
        deltaKeys.push('lastSessionTopBurn');
        prevTopBurn = copy;
      }
    } else if (prevTopBurn !== null) {
      deltaFrame.lastSessionTopBurn = null;
      deltaKeys.push('lastSessionTopBurn');
      prevTopBurn = null;
    }
    const nextStats = snapshot.providerStats;
    let runTokens = 0;
    if (nextStats) {
      for (const id in nextStats) {
        if (!Object.prototype.hasOwnProperty.call(nextStats, id)) continue;
        const stat = nextStats[id]!;
        runTokens += stat.runTokens;
        const prev = Object.prototype.hasOwnProperty.call(prevProviderStats, id)
          ? prevProviderStats[id]
          : undefined;
        if (!prev || !providerStatsEquals(prev, stat)) changedProviderIds.push(id);
      }
      for (const id in prevProviderStats) {
        if (!Object.prototype.hasOwnProperty.call(prevProviderStats, id)) continue;
        if (!Object.prototype.hasOwnProperty.call(nextStats, id)) removedProviderIds.push(id);
      }
    } else {
      for (const id in prevProviderStats) {
        if (Object.prototype.hasOwnProperty.call(prevProviderStats, id)) removedProviderIds.push(id);
      }
    }
    if (changedProviderIds.length > 0 || removedProviderIds.length > 0) {
      if (changedProviderIds.length > 0) {
        const patch: Record<string, ProviderStats> = {};
        for (let i = 0; i < changedProviderIds.length; i += 1) {
          const id = changedProviderIds[i]!;
          const stat = nextStats![id]!;
          const copy: ProviderStats = {
            runTokens: stat.runTokens,
            todayTokens: stat.todayTokens,
            tokensPerSec: stat.tokensPerSec,
            activeCount: stat.activeCount,
          };
          if (stat.cacheHitRate !== undefined) copy.cacheHitRate = stat.cacheHitRate;
          patch[id] = copy;
        }
        deltaFrame.providerStats = patch;
        deltaKeys.push('providerStats');
      }
      if (removedProviderIds.length > 0) {
        deltaFrame.removedProviders = removedProviderIds.slice();
        deltaKeys.push('removedProviders');
      }
      for (let i = 0; i < removedProviderIds.length; i += 1) delete prevProviderStats[removedProviderIds[i]!];
      for (let i = 0; i < changedProviderIds.length; i += 1) {
        const id = changedProviderIds[i]!;
        const stat = nextStats![id]!;
        const copy: ProviderStats = {
          runTokens: stat.runTokens,
          todayTokens: stat.todayTokens,
          tokensPerSec: stat.tokensPerSec,
          activeCount: stat.activeCount,
        };
        if (stat.cacheHitRate !== undefined) copy.cacheHitRate = stat.cacheHitRate;
        prevProviderStats[id] = copy;
      }
    }
    const nextActivities = snapshot.activeSubagents ?? EMPTY_ACTIVITIES;
    if (!activeSubagentsEqual(prevActiveSubagents, nextActivities)) {
      deltaFrame.activeSubagents = nextActivities;
      deltaKeys.push('activeSubagents');
      prevActiveSubagents = nextActivities;
    }
    const nextTasksRaw = snapshot.state?.tasks ?? EMPTY_TASKS;
    let tasksChanged = nextTasksRaw.length !== prevTasks.length;
    if (!tasksChanged) {
      for (let i = 0; i < nextTasksRaw.length; i += 1) {
        if (!taskSummaryMatches(nextTasksRaw[i]!, prevTasks[i]!)) {
          tasksChanged = true;
          break;
        }
      }
    }
    if (tasksChanged) {
      const summaries: HubLiveTaskSummary[] = new Array(nextTasksRaw.length);
      for (let i = 0; i < nextTasksRaw.length; i += 1) summaries[i] = buildTaskSummary(nextTasksRaw[i]!);
      deltaFrame.tasks = summaries;
      deltaKeys.push('tasks');
      prevTasks = summaries;
    }
    const nextCooldowns = snapshot.state?.cooldowns;
    if (!cooldownMapMatches(nextCooldowns, prevCooldowns)) {
      deltaFrame.cooldowns = copyCooldownMap(nextCooldowns ?? EMPTY_COOLDOWNS);
      deltaKeys.push('cooldowns');
      prevCooldowns = copyCooldownMap(nextCooldowns ?? EMPTY_COOLDOWNS);
    }
    const overallToday = snapshot.windowStats?.overall?.today;
    const ds = snapshot.deepseekStats as
      | { session?: { totalTokens?: unknown }; today?: { totalTokens?: unknown } }
      | null
      | undefined;
    let cooldownCount = 0;
    let cooldownUntilMs = 0;
    if (nextCooldowns) {
      for (const key in nextCooldowns) {
        if (!Object.prototype.hasOwnProperty.call(nextCooldowns, key)) continue;
        const entry = nextCooldowns[key];
        if (!entry) continue;
        const untilMs = Date.parse(entry.until);
        if (Number.isFinite(untilMs) && untilMs > lastSnapshotNowMs) {
          cooldownCount += 1;
          if (untilMs > cooldownUntilMs) cooldownUntilMs = untilMs;
        }
      }
    }
    const stateDeepseek = snapshot.state?.deepseek;
    const balanceCny =
      typeof stateDeepseek?.balanceCny === 'number' && Number.isFinite(stateDeepseek.balanceCny)
        ? stateDeepseek.balanceCny
        : null;
    const wbCreditsRaw = snapshot.state?.workbuddy?.officialCredits;
    const workbuddyCredits =
      typeof wbCreditsRaw === 'number' && Number.isFinite(wbCreditsRaw) ? wbCreditsRaw : null;
    const counterPatch: HubLiveTokenCounters = {};
    let counterChanged = false;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'runTokens', runTokens) || counterChanged;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'todayTokens', numberOrZero(overallToday?.tokens)) || counterChanged;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'sessionTokens', numberOrZero(ds?.session?.totalTokens)) || counterChanged;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'deepseekTodayTokens', numberOrZero(ds?.today?.totalTokens)) || counterChanged;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'costCnyToday', numberOrZero(overallToday?.costCny)) || counterChanged;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'costUsdToday', numberOrZero(overallToday?.costUsd)) || counterChanged;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'creditsSpentToday', numberOrZero(overallToday?.creditsSpent)) || counterChanged;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'window5hUnitsToday', numberOrZero(overallToday?.window5hUnits)) || counterChanged;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'balanceCny', balanceCny) || counterChanged;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'workbuddyCredits', workbuddyCredits) || counterChanged;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'cooldownCount', cooldownCount) || counterChanged;
    counterChanged = writeCounterIfChanged(counterPatch, prevTokenCounters, 'cooldownUntilMs', cooldownUntilMs) || counterChanged;
    if (counterChanged) {
      deltaFrame.tokenCounters = counterPatch;
      deltaKeys.push('tokenCounters');
    }
    if (deltaKeys.length === 0) return undefined;
    const delta: HubLiveDelta = {
      version: 1,
      revision: liveDeltaRevision + 1,
    };
    if (snapshot.revision !== undefined) delta.snapshotRevision = snapshot.revision;
    for (let i = 0; i < deltaKeys.length; i += 1) {
      const key = deltaKeys[i]!;
      (delta as unknown as Record<string, unknown>)[key] = (deltaFrame as unknown as Record<string, unknown>)[key];
    }
    for (let i = 0; i < deltaKeys.length; i += 1) {
      delete (deltaFrame as unknown as Record<string, unknown>)[deltaKeys[i]!];
    }
    liveDeltaRevision += 1;
    return delta;
  };
  const clearCoalesceTimer = (): void => {
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
  };
  const clearSettledTimer = (): void => {
    if (settledTimer) {
      clearTimeout(settledTimer);
      settledTimer = null;
    }
  };
  const emitEnrichedState = (forceFull = true): void => {
    if (hubStopped || !hasBroadcastSink) return;
    let snapshot: HubPublicSnapshot;
    try {
      snapshot = runtime.getPublicSnapshot();
    } catch {
      return;
    }
    if (options.onStateBroadcast) {
      const snapshotRevision = typeof snapshot.revision === 'number' ? snapshot.revision : -1;
      if (forceFull || snapshotRevision !== lastFullBroadcastRevision) {
        lastFullBroadcastRevision = snapshotRevision;
        try {
          options.onStateBroadcast(snapshot);
        } catch {
          /* broadcast listeners must not break the hub */
        }
      }
    }
    if (options.onLiveDeltaBroadcast) {
      try {
        const delta = buildLiveDelta(snapshot);
        if (delta) options.onLiveDeltaBroadcast(delta);
      } catch {
        /* live delta listeners must not break the hub */
      }
    }
    // Push the one-shot settled -> idle transition without polling.
    if (snapshot.visualState?.phase === 'settled') {
      if (!settledTimer) {
        settledTimer = setTimeout(() => {
          settledTimer = null;
          emitEnrichedState(true);
        }, SETTLED_DURATION_MS + 25);
        settledTimer.unref?.();
      }
    } else {
      clearSettledTimer();
    }
  };
  const emitImmediateState = (): void => {
    if (hubStopped) return;
    lastBroadcastAt = Date.now();
    clearCoalesceTimer();
    if (pendingBroadcast) {
      clearTimeout(pendingBroadcast);
      pendingBroadcast = null;
    }
    emitEnrichedState(true);
  };
  const throttledBroadcast = (): void => {
    if (suppressTelemetryBroadcast || hubStopped) return;
    if (!hasBroadcastSink) return;
    const now = Date.now();
    const elapsed = now - lastBroadcastAt;
    if (elapsed >= 250) {
      lastBroadcastAt = now;
      clearCoalesceTimer();
      if (pendingBroadcast) {
        clearTimeout(pendingBroadcast);
        pendingBroadcast = null;
      }
      emitEnrichedState(false);
      return;
    }
    if (pendingBroadcast) return;
    pendingBroadcast = setTimeout(() => {
      pendingBroadcast = null;
      lastBroadcastAt = Date.now();
      emitEnrichedState(false);
    }, 250 - elapsed);
    pendingBroadcast.unref?.();
  };
  // v28 T2 — coalesce store-driven state changes (50-250ms) instead of
  // broadcasting synchronously on every commit.
  const STATE_BROADCAST_COALESCE_MS = 100;
  const scheduleBroadcast = (): void => {
    if (hubStopped || !hasBroadcastSink) return;
    const now = Date.now();
    // Leading-edge immediate when the broadcast window is clear; bursts within
    // the window coalesce into one trailing broadcast (bounded <= 250ms).
    if (!coalesceTimer && !pendingBroadcast && now - lastBroadcastAt >= STATE_BROADCAST_COALESCE_MS) {
      lastBroadcastAt = now;
      emitEnrichedState(false);
      return;
    }
    if (coalesceTimer || pendingBroadcast) return;
    coalesceTimer = setTimeout(() => {
      coalesceTimer = null;
      throttledBroadcast();
    }, STATE_BROADCAST_COALESCE_MS);
    coalesceTimer.unref?.();
  };

  const telemetry = new SubagentTelemetry({
    onUpdate: throttledBroadcast,
    onAbort: (id: string) => {
      try {
        return Boolean(tasks.abortTask(id));
      } catch {
        return false;
      }
    },
    onRecover: (activity: SubagentActivity) => {
      const checkpoint = activity.checkpoint;
      if (!checkpoint) return;
      try {
        store.setProviderSetting(checkpoint.providerId, {
          selectedModel: checkpoint.modelId,
          ...(checkpoint.thinkingLevel ? { thinkingLevel: checkpoint.thinkingLevel } : {}),
        });
      } catch {
        /* recovery best-effort */
      }
    },
  });

  let workbuddyModelsRef: WorkbuddyModelsManager | undefined;
  let workbuddyModelsRefs: WorkbuddyModelsManager[] = [];
  const quota = new QuotaManager({
    store,
    hubDir,
    resolveDeps,
    onFreeQuotaAlert: (alert) => {
      try {
        store.emitFlash({
          kind: alert.code === 'free_quota_exhausted_fallback' ? 'fallback' : 'warning',
          text: `${alert.code}: ${alert.message}`,
          provider: 'workbuddy',
          model: alert.modelId,
        });
      } catch {
        /* flash broadcast errors must not break the quota engine */
      }
    },
    onMultiplierDrift: (modelId, creditsUsed) => {
      for (const manager of workbuddyModelsRefs) {
        try {
          manager.verifyMultiplierDrift(modelId, creditsUsed);
        } catch {
          /* drift strip is best-effort */
        }
      }
    },
  });
  const getWbConfigSourceProvider = (sourceId: WorkbuddySourceId) => {
    const providers = store.getConfigs().providers.providers;
    return (
      providers.find((provider) => provider.id === sourceId) ??
      (sourceId === WORKBUDDY_SOURCE_CN
        ? providers.find((provider) => provider.id === 'workbuddy')
        : undefined)
    );
  };
  const buildWorkbuddyModelsManager = (sourceId: WorkbuddySourceId): WorkbuddyModelsManager => {
    const sourceState = store.getWorkbuddySourceState(sourceId);
    const provider = getWbConfigSourceProvider(sourceId);
    const fallbackTimezone =
      sourceId === WORKBUDDY_SOURCE_INTL
        ? DEFAULT_RESET_TIMEZONE_INTL
        : DEFAULT_RESET_TIMEZONE_CN;
    const resetTimezone = normalizeResetTimezone(
      sourceState?.resetTimezone ?? provider?.resetTimezone,
      fallbackTimezone,
    );
    return new WorkbuddyModelsManager(hubDir, Date.now, undefined, {
      sourceId,
      resetTimezone,
      profileDir: getWorkbuddyProfileDir(hubDir, sourceId),
      getFreeQuotas: (nowMs) => quota.getOAuthCredits(sourceId).getFreeQuotas(nowMs),
      onCatalogServerQuota: (snapshot, nowMs) => {
        try {
          quota.getOAuthCredits(sourceId).scanCatalogFreeQuota(snapshot, { source: 'local_cache', nowMs });
        } catch {
          /* passive catalog scan must never break runtime startup */
        }
      },
    });
  };
  const workbuddyModels = buildWorkbuddyModelsManager(WORKBUDDY_SOURCE_CN);
  const workbuddyModelsBySource: Record<WorkbuddySourceId, WorkbuddyModelsManager> = {
    [WORKBUDDY_SOURCE_CN]: workbuddyModels,
    [WORKBUDDY_SOURCE_INTL]: buildWorkbuddyModelsManager(WORKBUDDY_SOURCE_INTL),
  };
  workbuddyModelsRef = workbuddyModels;
  workbuddyModelsRefs = [workbuddyModelsBySource[WORKBUDDY_SOURCE_CN], workbuddyModelsBySource[WORKBUDDY_SOURCE_INTL]];
  const workbuddyAuth =
    options.workbuddyAuth ??
    createWorkbuddyAuthService({
      hubDir,
      store,
      quota,
      resolveBinary: () => resolveCliBinary({ env: options.env }),
      ...(options.openExternal
        ? { openExternal: options.openExternal as (url: string) => void | Promise<unknown> }
        : {}),
      onBroadcast: () => scheduleBroadcast(),
    });
  const visualTracker = createHudVisualStateTracker();
  let lastFallbackAtMs: number | undefined;
  let lastWarningAtMs: number | undefined;
  let lastWarningText = '';
  const buildHudSignals = (
    snapshot: HubPublicSnapshot,
    nowMs: number,
    precomputedQuad?: ReturnType<typeof quota.oauthCredits.getQuadState>,
    precomputedModels?: ReturnType<typeof workbuddyModels.getSnapshot>,
    precomputedQuadsBySource?: Partial<Record<WorkbuddySourceId, ReturnType<typeof quota.oauthCredits.getQuadState>>>,
    precomputedModelsBySource?: Partial<Record<WorkbuddySourceId, ReturnType<typeof workbuddyModels.getSnapshot>>>,
  ): HudVisualSignals => {
    const signals: HudVisualSignals = {};
    const processQuad = (
      quad: ReturnType<typeof quota.oauthCredits.getQuadState> | undefined,
      wbState: WorkbuddySourceState | undefined,
    ): void => {
      if (!quad) return;
      const wbEnabled =
        Boolean(wbState?.enabled) ||
        (typeof wbState?.quotaSource === 'string' && wbState.quotaSource !== 'unconfigured');
      try {
        if (quad.credentialHealth?.status === 'paused') signals.credentialPaused = true;
        if (
          wbEnabled &&
          Array.isArray(quad.actionAlerts) &&
          quad.actionAlerts.some(
            (alert) => alert && (alert.code === 'checkin_unclaimed' || alert.code === 'checkin_pending'),
          )
        ) {
          signals.checkinPending = true;
        }
        if (typeof quad.expiringSoonCredits === 'number' && quad.expiringSoonCredits > 0) {
          signals.expiringSoon = true;
        }
        const modelCooldowns = quad.modelCooldowns;
        if (modelCooldowns && typeof modelCooldowns === 'object') {
          for (const entry of Object.values(modelCooldowns)) {
            if (entry && typeof entry.untilMs === 'number' && entry.untilMs > nowMs) {
              signals.modelCooldown = true;
              break;
            }
          }
        }
        // Amber todo dot only for >=85% free-quota near-limit; no red anomaly glow.
        if (
          Array.isArray(quad.actionAlerts) &&
          quad.actionAlerts.some((alert) => alert && alert.code === 'free_quota_near_limit')
        ) {
          signals.hasPendingTodo = true;
        }
      } catch {
        /* WorkBuddy quad telemetry is best-effort */
      }
    };
    const processModels = (
      models: ReturnType<typeof workbuddyModels.getSnapshot> | undefined,
    ): void => {
      try {
        if (
          Array.isArray(models?.models) &&
          models.models.some((model) => model.driftDetected === true)
        ) {
          signals.multiplierDrift = true;
        }
      } catch {
        /* multiplier drift check is best-effort */
      }
    };
    for (const sourceId of WORKBUDDY_SOURCE_IDS) {
      const wbState =
        sourceId === WORKBUDDY_SOURCE_CN
          ? (snapshot.state?.workbuddySources?.[sourceId] ?? snapshot.state?.workbuddy)
          : snapshot.state?.workbuddySources?.[sourceId];
      let quad = precomputedQuadsBySource?.[sourceId];
      if (quad === undefined) {
        try {
          quad = quota.getOAuthCredits(sourceId).getQuadState(nowMs);
        } catch {
          quad = undefined;
        }
      }
      if (
        quad === undefined &&
        sourceId === WORKBUDDY_SOURCE_CN &&
        precomputedQuad !== undefined
      ) {
        quad = precomputedQuad;
      }
      processQuad(quad, wbState);
      let models = precomputedModelsBySource?.[sourceId];
      if (models === undefined) {
        try {
          models = workbuddyModelsBySource[sourceId].getSnapshot(nowMs);
        } catch {
          models = undefined;
        }
      }
      if (
        models === undefined &&
        sourceId === WORKBUDDY_SOURCE_CN &&
        precomputedModels !== undefined
      ) {
        models = precomputedModels;
      }
      processModels(models);
    }
    if (
      typeof lastFallbackAtMs === 'number' &&
      nowMs - lastFallbackAtMs >= 0 &&
      nowMs - lastFallbackAtMs < FALLBACK_SIGNAL_TTL_MS
    ) {
      signals.fallbackActive = true;
    }
    if (
      typeof lastWarningAtMs === 'number' &&
      nowMs - lastWarningAtMs >= 0 &&
      nowMs - lastWarningAtMs < FALLBACK_SIGNAL_TTL_MS &&
      /drift|multiplier/i.test(lastWarningText)
    ) {
      signals.multiplierDrift = true;
    }
    return signals;
  };
  const tasks = new TaskManager({
    store,
    quota,
    workbuddyModels,
    workbuddyModelsBySource,
    hubDir,
    telemetry,
    analytics,
    ...(options.onDeepseekUsage ? { onDeepseekUsage: options.onDeepseekUsage } : {}),
    ...(options.loadCustomModels ? { resolveDeps } : {}),
    cliReady,
    ...(detectedCli?.available ? { cliBinary: detectedCli } : {}),
    ...(options.compaction ? { compaction: options.compaction } : {}),
  });

  const unsubState = hasBroadcastSink
    ? store.onStateChange(() => {
        scheduleBroadcast();
      })
    : () => undefined;
  const unsubFlash = store.onFlash((event: HubFlashEvent) => {
    if (event.kind === 'fallback') {
      lastFallbackAtMs = event.timestamp;
    } else if (event.kind === 'warning') {
      lastWarningAtMs = event.timestamp;
      lastWarningText = event.text || '';
    }
    try {
      options.onFlashBroadcast?.(event);
    } catch {
      /* flash listeners must not break the hub */
    }
  });

  /**
   * Handle a `POST /_hub/telemetry/report` payload from external workers
   * (e.g. ds_job.py). Feeds telemetry, analytics, and deepseek usage.
   */
  const onTelemetryReport = (payload: Record<string, unknown>): void => {
    const id = typeof payload.id === 'string' ? payload.id : '';
    if (!id) return;
    const phase = payload.phase;
    const providerId =
      typeof payload.providerId === 'string' && payload.providerId ? payload.providerId : 'deepseek';
    const modelId =
      typeof payload.modelId === 'string' && payload.modelId ? payload.modelId : providerId;

    if (phase === 'start') {
      telemetry.beginActivity({
        id,
        source: (payload.source as SubagentActivity['source']) || 'hub_mcp',
        providerId,
        modelId,
      });
      emitImmediateState();
      return;
    }

    if (phase === 'error') {
      const message = String(payload.errorMessage || 'Worker error');
      telemetry.recordProviderError(id, {
        status: typeof payload.status === 'number' ? payload.status : undefined,
        message,
        fatal: true,
      });
      telemetry.endActivity(id, { status: 'failed', errorMessage: message });
      emitImmediateState();
      return;
    }

    if (phase === 'end') {
      const inputTokens = num(payload.inputTokens);
      const outputTokens = num(payload.outputTokens);
      const cacheHitTokens = num(payload.cacheHitTokens);
      const cacheMissTokens = num(payload.cacheMissTokens);
      const reasoningTokens = num(payload.reasoningTokens);
      const totalTokens = num(payload.totalTokens);
      const elapsedSec = num(payload.elapsedSec);
      const tokensPerSec =
        elapsedSec !== undefined && elapsedSec > 0
          ? Math.round(((outputTokens || totalTokens || 0) / elapsedSec) * 10) / 10
          : undefined;

      const status =
        payload.status === 'failed' ? 'failed' : payload.status === 'aborted' ? 'aborted' : 'completed';
      const costUsd = num(payload.costUsd);
      const costCny = num(payload.costCny);
      const creditsSpent = num(payload.creditsSpent) ?? num(payload.creditsUsed);
      const window5hUnits = num(payload.window5hUnits);

      telemetry.endActivity(id, {
        status,
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cacheHitTokens !== undefined ? { cacheHitTokens } : {}),
        ...(cacheMissTokens !== undefined ? { cacheMissTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
      });

      analytics.record({
        providerId,
        ...(cacheHitTokens !== undefined ? { inputCacheHit: cacheHitTokens } : {}),
        ...(cacheMissTokens !== undefined ? { inputCacheMiss: cacheMissTokens } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
        ...(costCny !== undefined ? { costCny } : {}),
        ...(creditsSpent !== undefined ? { creditsSpent } : {}),
        ...(window5hUnits !== undefined ? { window5hUnits } : {}),
      });

      if (providerId === 'deepseek' && (inputTokens || outputTokens || totalTokens)) {
        const prevSuppress = suppressTelemetryBroadcast;
        suppressTelemetryBroadcast = true;
        try {
          options.onDeepseekUsage?.({
            model: modelId,
            inputTokens: inputTokens || 0,
            outputTokens: outputTokens || 0,
            ...(cacheHitTokens !== undefined ? { cacheHitTokens } : {}),
            ...(cacheMissTokens !== undefined ? { cacheMissTokens } : {}),
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
          });
        } catch {
          /* usage listeners must not break telemetry */
        } finally {
          suppressTelemetryBroadcast = prevSuppress;
        }
      }

      emitImmediateState();
    }
  };

  const handleHttpRequest = (req: http.IncomingMessage, res: http.ServerResponse): boolean =>
    handleHubRequest(req, res, {
      store,
      tasks,
      quota,
      workbuddyModels,
      workbuddyModelsBySource,
      workbuddyAuth,
      ...(options.openExternal ? { openExternal: options.openExternal } : {}),
      hubDir,
      cliReady,
      token,
      instance,
      telemetry,
      analytics,
      onTelemetryReport,
      visualTracker,
      getHudSignals: buildHudSignals,
      getCompactionConfig: () => store.getCompactionConfig(),
      ...(options.getDeepseekStats ? { getDeepseekStats: options.getDeepseekStats } : {}),
    });

  const attachToExternalServer = options.attachToExternalServer === true;

  let server: http.Server;
  if (attachToExternalServer) {
    // External server (e.g. the proxy) owns the socket; we only expose handleHttpRequest.
    server = undefined as unknown as http.Server;
  } else {
    server = http.createServer((req, res) => {
      const handled = handleHttpRequest(req, res);
      if (!handled) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      }
    });
  }

  let boundPort = 0;
  const host = options.host ?? '127.0.0.1';

  // Declared with `let` so `stop()` can clear and null them without a
  // "Assignment to constant variable" TypeError.
  let hangingTimer: NodeJS.Timeout | null = null;

  const runtime: HubRuntime = {
    instance,
    get port() {
      return boundPort;
    },
    token,
    store,
    tasks,
    quota,
    analytics,
    telemetry,
    workbuddyModels,
    workbuddyAuth,
    hubDir,
    workbuddyModelsBySource,
    server,
    handleHttpRequest,
    bindRuntimePort(port: number): HubRuntimeInfo {
      boundPort = port;
      const info: HubRuntimeInfo = { version: 1, port, pid: process.pid, instance, token };
      writeRuntimeFile(hubDir, info);
      return info;
    },
    getPublicSnapshot(): HubPublicSnapshot {
      const nowMs = Date.now();
      lastSnapshotNowMs = nowMs;
      const deepseekStats = options.getDeepseekStats ? options.getDeepseekStats() : undefined;
      const liveDeepseek = extractDeepseekBalanceFromStats(deepseekStats);
      const base = store.getPublicSnapshot(deepseekStats);
      if (liveDeepseek) {
        const prevState = base.state;
        const prevQuota = prevState.quotas?.deepseek;
        if (
          prevState.deepseek?.balanceCny !== liveDeepseek.balance ||
          prevQuota?.balance !== liveDeepseek.balance ||
          prevQuota?.currency !== liveDeepseek.currency
        ) {
          base.state = {
            ...prevState,
            deepseek: { ...prevState.deepseek, balanceCny: liveDeepseek.balance },
            quotas: {
              ...(prevState.quotas ?? {}),
              deepseek: {
                ...(prevQuota ?? {
                  providerId: 'deepseek',
                  driver: 'balance_api',
                  source: 'deepseek_monitor',
                }),
                providerId: 'deepseek',
                driver: prevQuota?.driver || 'balance_api',
                source: prevQuota?.source || 'deepseek_monitor',
                status: liveDeepseek.isAvailable ? 'ok' : 'warn',
                balance: liveDeepseek.balance,
                currency: liveDeepseek.currency,
                updatedAt: liveDeepseek.updatedAt || prevQuota?.updatedAt || new Date(nowMs).toISOString(),
              },
            },
          };
        }
      }
      const telemetrySnapshot = telemetry.getSnapshot(nowMs);
      const dailyStats = analytics.getProviderDailyStats(nowMs);
      const providers = base.providers;
      let providerIdsValid = cachedProviderIds.length === providers.length;
      if (providerIdsValid) {
        for (let i = 0; i < providers.length; i += 1) {
          if (providers[i]!.id !== cachedProviderIds[i]) {
            providerIdsValid = false;
            break;
          }
        }
      }
      if (!providerIdsValid) {
        cachedProviderIds.length = providers.length;
        for (let i = 0; i < providers.length; i += 1) cachedProviderIds[i] = providers[i]!.id;
      }
      const providerStats = applyDeepseekStatsFallback(
        buildProviderStats(telemetrySnapshot.providerStats, dailyStats, cachedProviderIds),
        deepseekStats,
      );
      const currencyByProvider = refreshCurrencyMap(base.state?.quotas);
      windowStatsOptions.currencyByProvider = currencyByProvider;
      windowStatsOptions.providerIds = cachedProviderIds;
      windowStatsOptions.deepseekStats = deepseekStats;
      const windowStats = analytics.getWindowStats(nowMs, windowStatsOptions);
      base.activeSubagents = telemetrySnapshot.activeSubagents;
      base.errorAgentCount = telemetrySnapshot.errorAgentCount;
      base.tokensPerSec = telemetrySnapshot.tokensPerSec;
      base.providerStats = providerStats;
      base.windowStats = windowStats;
      if (telemetrySnapshot.lastSessionTopBurn) {
        base.lastSessionTopBurn = telemetrySnapshot.lastSessionTopBurn;
      } else {
        delete base.lastSessionTopBurn;
      }
      const activeSource: WorkbuddySourceId =
        normalizeWorkbuddySourceId(base.workbuddyActiveSource) ??
        store.getWorkbuddyActiveSource?.() ??
        WORKBUDDY_SOURCE_CN;
      const quadsBySource: Partial<
        Record<WorkbuddySourceId, ReturnType<typeof quota.oauthCredits.getQuadState>>
      > = {};
      const modelsBySource: Partial<
        Record<WorkbuddySourceId, ReturnType<typeof workbuddyModels.getSnapshot>>
      > = {};
      const enrichedSources = {} as Record<WorkbuddySourceId, WorkbuddySourcePublicSnapshot>;
      let cnLoggedIn: boolean | undefined;
      let intlLoggedIn: boolean | undefined;
      let cnAuth: WorkbuddyAuthInfo | undefined;
      let intlAuth: WorkbuddyAuthInfo | undefined;
      const authEquals = (a: WorkbuddyAuthInfo, b: WorkbuddyAuthInfo): boolean =>
        a.state === b.state &&
        a.verifiedAt === b.verifiedAt &&
        a.lastAuthError === b.lastAuthError &&
        a.lastErrorCode === b.lastErrorCode;
      for (const sourceId of WORKBUDDY_SOURCE_IDS) {
        const baseSource = base.workbuddySources?.[sourceId];
        const sourceState =
          base.state?.workbuddySources?.[sourceId] ??
          (sourceId === WORKBUDDY_SOURCE_CN ? base.state?.workbuddy : undefined) ??
          store.getWorkbuddySourceState(sourceId);
        const profileDir = baseSource?.profileDir || getWorkbuddyProfileDir(hubDir, sourceId);
        const persistedAuth = sourceState?.auth
          ? normalizeWorkbuddyAuthInfo(sourceState.auth)
          : undefined;
        const auth = persistedAuth
          ? persistedAuth
          : reconcileWorkbuddyAuthForProfile(
              profileDir,
              undefined,
              sourceState?.loggedIn ?? baseSource?.loggedIn,
            );
        if (!persistedAuth || !authEquals(persistedAuth, auth)) {
          try {
            store.setWorkbuddyConfig({ auth }, sourceId);
          } catch {
            /* best-effort persistence */
          }
        }
        const loggedIn = isWorkbuddyAuthLoggedIn(auth.state);
        if (sourceId === WORKBUDDY_SOURCE_CN) {
          cnLoggedIn = loggedIn;
          cnAuth = auth;
        } else {
          intlLoggedIn = loggedIn;
          intlAuth = auth;
        }
        const provider = getWbConfigSourceProvider(sourceId);
        const resetTimezone = normalizeResetTimezone(
          sourceState?.resetTimezone ?? baseSource?.resetTimezone ?? provider?.resetTimezone,
          sourceId === WORKBUDDY_SOURCE_INTL
            ? DEFAULT_RESET_TIMEZONE_INTL
            : DEFAULT_RESET_TIMEZONE_CN,
        );
        let quad: ReturnType<typeof quota.oauthCredits.getQuadState> | undefined;
        try {
          quad = projectPublicWorkbuddyQuad(
            quota.getOAuthCredits(sourceId).getQuadState(nowMs, { includeLedgerSeen: false }),
          );
          quadsBySource[sourceId] = quad;
        } catch {
          /* WorkBuddy quad telemetry is best-effort */
        }
        let modelsSnapshot: ReturnType<typeof workbuddyModels.getSnapshot> | undefined;
        try {
          modelsSnapshot = workbuddyModelsBySource[sourceId].getSnapshot(nowMs);
          modelsBySource[sourceId] = modelsSnapshot;
        } catch {
          /* WorkBuddy models snapshot is best-effort */
        }
        let freeQuota: WorkbuddySourcePublicSnapshot['freeQuota'];
        try {
          freeQuota = quota.getOAuthCredits(sourceId).getFreeQuota();
        } catch {
          freeQuota = baseSource?.freeQuota;
        }
        const credentialHealth =
          quad?.credentialHealth ?? sourceState?.credentialHealth ?? baseSource?.credentialHealth;
        enrichedSources[sourceId] = {
          ...(baseSource ?? {
            providerId: sourceId,
            label: provider?.label ?? labelForWorkbuddySource(sourceId),
            edition: editionForSourceId(sourceId),
            loggedIn,
            auth,
            profileDir,
            profileIsolated: true,
            resetTimezone,
            selectedModel: sourceState?.selectedModel ?? 'workbuddy-default',
          }),
          providerId: sourceId,
          label: baseSource?.label ?? provider?.label ?? labelForWorkbuddySource(sourceId),
          edition: editionForSourceId(sourceId),
          loggedIn,
          auth,
          profileDir,
          profileIsolated: true,
          resetTimezone,
          selectedModel: sourceState?.selectedModel ?? baseSource?.selectedModel ?? 'workbuddy-default',
          ...(baseSource?.config ? { config: baseSource.config } : {}),
          ...(quad !== undefined ? { quad } : {}),
          ...(modelsSnapshot !== undefined ? { models: modelsSnapshot } : {}),
          ...(freeQuota !== undefined ? { freeQuota } : {}),
          ...(credentialHealth !== undefined ? { credentialHealth } : {}),
        };
      }
      const prevState = base.state;
      const prevSources = prevState.workbuddySources;
      const cnAuthChanged =
        cnAuth !== undefined &&
        (prevState.workbuddy === undefined ||
          prevState.workbuddy.loggedIn !== cnLoggedIn ||
          !prevState.workbuddy.auth ||
          !authEquals(normalizeWorkbuddyAuthInfo(prevState.workbuddy.auth), cnAuth));
      const nextCnState = cnAuthChanged
        ? {
            ...prevState.workbuddy,
            ...(cnAuth !== undefined ? { auth: cnAuth } : {}),
            ...(cnLoggedIn !== undefined ? { loggedIn: cnLoggedIn } : {}),
          }
        : prevState.workbuddy;
      const prevIntlState = prevSources?.[WORKBUDDY_SOURCE_INTL];
      const intlAuthChanged =
        prevIntlState !== undefined &&
        intlAuth !== undefined &&
        (prevIntlState.loggedIn !== intlLoggedIn ||
          !prevIntlState.auth ||
          !authEquals(normalizeWorkbuddyAuthInfo(prevIntlState.auth), intlAuth));
      const nextIntlState = intlAuthChanged
        ? {
            ...prevIntlState,
            ...(intlAuth !== undefined ? { auth: intlAuth } : {}),
            ...(intlLoggedIn !== undefined ? { loggedIn: intlLoggedIn } : {}),
          }
        : prevIntlState;
      if (nextCnState !== prevState.workbuddy || nextIntlState !== prevIntlState) {
        const nextSources: Record<WorkbuddySourceId, WorkbuddySourceState> = {
          ...(prevSources ?? {}),
          [WORKBUDDY_SOURCE_CN]:
            nextCnState ?? prevSources?.[WORKBUDDY_SOURCE_CN] ?? prevState.workbuddy,
          ...(nextIntlState ? { [WORKBUDDY_SOURCE_INTL]: nextIntlState } : {}),
        } as Record<WorkbuddySourceId, WorkbuddySourceState>;
        base.state = {
          ...prevState,
          workbuddy: nextSources[WORKBUDDY_SOURCE_CN] ?? prevState.workbuddy,
          workbuddySources: nextSources,
        };
      }
      base.workbuddySources = enrichedSources;
      base.workbuddyActiveSource = activeSource;
      const workbuddyQuad =
        quadsBySource[activeSource] ?? quadsBySource[WORKBUDDY_SOURCE_CN];
      const workbuddyModelsSnapshot =
        modelsBySource[activeSource] ?? modelsBySource[WORKBUDDY_SOURCE_CN];
      if (workbuddyQuad !== undefined) base.workbuddyQuad = workbuddyQuad;
      if (workbuddyModelsSnapshot !== undefined) base.workbuddyModels = workbuddyModelsSnapshot;
      const hudSignals = buildHudSignals(
        base,
        nowMs,
        workbuddyQuad,
        workbuddyModelsSnapshot,
        quadsBySource,
        modelsBySource,
      );
      lastComputedHudSignals = hudSignals;
      visualInputScratch.version = 1;
      visualInputScratch.state = base.state;
      visualInputScratch.providers = base.providers;
      visualInputScratch.deepseekStats = deepseekStats;
      visualInputScratch.activeSubagents = base.activeSubagents;
      visualInputScratch.errorAgentCount = base.errorAgentCount;
      visualInputScratch.hudSignals = hudSignals;
      visualInputScratch.workbuddyQuad = workbuddyQuad;
      visualInputScratch.workbuddyModels = workbuddyModelsSnapshot;
      visualInputScratch.workbuddySources = base.workbuddySources;
      visualInputScratch.workbuddyActiveSource = base.workbuddyActiveSource;
      visualInputHasher.writeObjectExcludingKey(visualInputScratch);
      const visualHashFirst = visualInputHasher.first;
      const visualHashSecond = visualInputHasher.second;
      let visualState: HudVisualTelemetry;
      const canReuseVisual =
        hasVisualCache &&
        lastVisualState !== undefined &&
        visualHashFirst === lastVisualHashFirst &&
        visualHashSecond === lastVisualHashSecond &&
        (nowMs === lastVisualNowMs || lastVisualStaticIdle);
      if (canReuseVisual) {
        visualState = lastVisualState!;
        lastVisualNowMs = nowMs;
      } else {
        visualState = visualTracker.update(visualInputScratch as unknown as HubPublicSnapshot, nowMs);
        hasVisualCache = true;
        lastVisualHashFirst = visualHashFirst;
        lastVisualHashSecond = visualHashSecond;
        lastVisualNowMs = nowMs;
        lastVisualState = visualState;
        lastVisualStaticIdle =
          visualState.phase === 'idle' &&
          visualState.activeCount === 0 &&
          visualState.anomalyLevel === 0 &&
          visualState.anomalyCount === 0 &&
          visualState.degradedReason === undefined &&
          visualState.waitingSinceMs === undefined;
      }
      base.visualState = visualState;
      let snapshotChanged = false;
      try {
        snapshotHasher.writeObjectExcludingKey(base as unknown as object, 'revision');
        const fpFirst = snapshotHasher.first;
        const fpSecond = snapshotHasher.second;
        if (
          !hasSnapshotFingerprint ||
          fpFirst !== lastFingerprintFirst ||
          fpSecond !== lastFingerprintSecond
        ) {
          hasSnapshotFingerprint = true;
          lastFingerprintFirst = fpFirst;
          lastFingerprintSecond = fpSecond;
          snapshotChanged = true;
        }
      } catch {
        snapshotChanged = true;
      }
      if (snapshotChanged) snapshotRevision += 1;
      base.revision = snapshotRevision;
      return base;
    },
    handleProxyActivity(event: ProxyActivityEvent): void {
      if (!event || typeof event.id !== 'string' || !event.id) return;
      const phase = event.phase;
      const immediate = phase === 'start' || phase === 'end' || phase === 'error';
      const providerId =
        typeof event.providerId === 'string' && event.providerId ? event.providerId : 'custom';
      const modelId =
        typeof event.modelId === 'string' && event.modelId ? event.modelId : providerId;
      const cacheHitTokens =
        typeof event.cacheHitTokens === 'number'
          ? event.cacheHitTokens
          : typeof event.cachedTokens === 'number'
            ? event.cachedTokens
            : undefined;
      let changed = false;
      const prevSuppress = suppressTelemetryBroadcast;
      suppressTelemetryBroadcast = true;
      try {
        switch (phase) {
          case 'start': {
            telemetry.beginActivity({
              id: event.id,
              source: event.source ?? 'hub_mcp',
              providerId,
              modelId,
              ...(typeof event.contextUsagePct === 'number' ? { contextUsagePct: event.contextUsagePct } : {}),
              ...(event.checkpoint ? { checkpoint: event.checkpoint } : {}),
            });
            changed = true;
            break;
          }
          case 'chunk':
          case 'update': {
            const updated = telemetry.updateActivity(event.id, {
              ...(typeof event.inputTokens === 'number' ? { inputTokens: event.inputTokens } : {}),
              ...(typeof event.outputTokens === 'number' ? { outputTokens: event.outputTokens } : {}),
              ...(typeof cacheHitTokens === 'number' ? { cacheHitTokens } : {}),
              ...(typeof event.cacheMissTokens === 'number' ? { cacheMissTokens: event.cacheMissTokens } : {}),
              ...(typeof event.totalTokens === 'number' ? { totalTokens: event.totalTokens } : {}),
              ...(typeof event.contextUsagePct === 'number' ? { contextUsagePct: event.contextUsagePct } : {}),
              ...(event.status ? { status: event.status } : {}),
              ...(event.toolFailure !== undefined ? { toolFailure: event.toolFailure } : {}),
              ...(typeof event.retryIncrement === 'number' ? { retryIncrement: event.retryIncrement } : {}),
              ...(event.awaitingApproval !== undefined ? { awaitingApproval: event.awaitingApproval } : {}),
              ...(typeof event.tokensPerSec === 'number' ? { tokensPerSec: event.tokensPerSec } : {}),
            });
            changed = Boolean(updated);
            break;
          }
          case 'error': {
            const raw = event as unknown as Record<string, unknown>;
            const errorInput =
              event.error ??
              (typeof event.errorMessage === 'string' && event.errorMessage
                ? { message: event.errorMessage, fatal: true }
                : typeof raw.message === 'string' && raw.message
                  ? {
                      message: raw.message,
                      ...(typeof raw.status === 'number' ? { status: raw.status } : {}),
                    }
                  : undefined);
            if (errorInput) {
              changed = Boolean(telemetry.recordProviderError(event.id, errorInput));
            }
            break;
          }
          case 'end': {
            const raw = event as unknown as Record<string, unknown>;
            const outcome: 'completed' | 'failed' | 'aborted' =
              event.outcome ??
              (raw.status === 'failed' || raw.status === 'aborted' ? raw.status : 'completed');
            const ended = telemetry.endActivity(event.id, {
              status: outcome,
              ...(typeof event.inputTokens === 'number' ? { inputTokens: event.inputTokens } : {}),
              ...(typeof event.outputTokens === 'number' ? { outputTokens: event.outputTokens } : {}),
              ...(typeof cacheHitTokens === 'number' ? { cacheHitTokens } : {}),
              ...(typeof event.cacheMissTokens === 'number' ? { cacheMissTokens: event.cacheMissTokens } : {}),
              ...(typeof event.totalTokens === 'number' ? { totalTokens: event.totalTokens } : {}),
              ...(typeof event.tokensPerSec === 'number' ? { tokensPerSec: event.tokensPerSec } : {}),
              ...(event.errorMessage ? { errorMessage: event.errorMessage } : {}),
            });
            changed = true;
            const total = ended?.totalTokens ?? event.totalTokens ?? 0;
            const costUsd = num(event.costUsd);
            const costCny = num(event.costCny);
            const creditsSpent = num(event.creditsSpent) ?? num(event.creditsUsed);
            const window5hUnits = num(event.window5hUnits);
            const hasSpend =
              (costUsd ?? 0) > 0 ||
              (costCny ?? 0) > 0 ||
              (creditsSpent ?? 0) > 0 ||
              (window5hUnits ?? 0) > 0;
            if (total > 0 || event.requests || hasSpend) {
              analytics.record({
                providerId,
                ...(typeof event.inputTokens === 'number' ? { inputTokens: event.inputTokens } : {}),
                ...(typeof event.outputTokens === 'number' ? { outputTokens: event.outputTokens } : {}),
                ...(typeof cacheHitTokens === 'number' ? { inputCacheHit: cacheHitTokens } : {}),
                ...(typeof event.cacheMissTokens === 'number' ? { inputCacheMiss: event.cacheMissTokens } : {}),
                ...(typeof event.tokensPerSec === 'number' ? { tokensPerSec: event.tokensPerSec } : {}),
                ...(costUsd !== undefined ? { costUsd } : {}),
                ...(costCny !== undefined ? { costCny } : {}),
                ...(creditsSpent !== undefined ? { creditsSpent } : {}),
                ...(window5hUnits !== undefined ? { window5hUnits } : {}),
                requests: event.requests ?? 1,
              });
            }
            break;
          }
          default:
            break;
        }
      } catch {
        /* telemetry/analytics must never throw into the proxy path */
      } finally {
        suppressTelemetryBroadcast = prevSuppress;
      }
      if (immediate) {
        emitImmediateState();
      } else if ((phase === 'chunk' || phase === 'update') && changed) {
        throttledBroadcast();
      }
    },
    reportProxyActivity(event: ProxyActivityEvent): void {
      runtime.handleProxyActivity(event);
    },
    broadcastState(immediate = false): void {
      if (immediate) emitImmediateState();
      else throttledBroadcast();
    },
    emitFlash(event: Omit<HubFlashEvent, 'timestamp'>): HubFlashEvent {
      return store.emitFlash(event);
    },
    syncDeepseekBalance(stats?: unknown): number | undefined {
      const source = stats !== undefined ? stats : options.getDeepseekStats ? options.getDeepseekStats() : undefined;
      const live = extractDeepseekBalanceFromStats(source);
      if (!live) return undefined;
      store.syncDeepseekBalance(live.balance, {
        driver: 'balance_api',
        status: live.isAvailable ? 'ok' : 'warn',
        source: 'deepseek_monitor',
        currency: live.currency,
        ...(live.updatedAt ? { updatedAt: live.updatedAt } : {}),
      });
      emitImmediateState();
      return live.balance;
    },
    reprobeCli(): ResolvedCliBinary {
      const detected = resolveCliBinary({ env: options.env });
      const nextReady = options.cliReady !== undefined ? Boolean(options.cliReady) : Boolean(detected.available);
      if (nextReady !== cliReady) {
        cliReady = nextReady;
        store.setCliReady(cliReady);
        tasks.setCliReady(cliReady);
      }
      if (detected.available) {
        tasks.setCliBinary(detected);
      } else {
        tasks.setCliBinary(undefined);
      }
      for (const sourceId of WORKBUDDY_SOURCE_IDS) {
        try {
          const driver = quota.getOAuthCredits(sourceId);
          if (detected.version) {
            driver.resetCredentialHealth(detected.available, detected.version);
          } else {
            driver.resetCredentialHealth(detected.available);
          }
        } catch {
          /* credential health re-probe is best-effort */
        }
        try {
          reconcileWorkbuddyAuthSource(sourceId);
        } catch {
          /* best-effort login status sync */
        }
      }
      emitImmediateState();
      return detected;
    },
    async stop(): Promise<void> {
      hubStopped = true;
      if (hangingTimer) {
        clearInterval(hangingTimer);
        hangingTimer = null;
      }
      if (pendingBroadcast) {
        clearTimeout(pendingBroadcast);
        pendingBroadcast = null;
      }
      clearCoalesceTimer();
      clearSettledTimer();
      unsubState();
      unsubFlash();
      tasks.abortAll();
      store.dispose();
      removeRuntimeFile(hubDir, instance);
      if (attachToExternalServer) return;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };

  // Periodic hang detection (5s). `.unref()` so it never keeps the process alive.
  hangingTimer = setInterval(() => {
    try {
      if (telemetry.checkHanging()) emitImmediateState();
    } catch {
      /* ignore */
    }
  }, 5_000);
  hangingTimer.unref?.();

  if (!attachToExternalServer) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(options.port ?? 0, host, () => {
        server.removeListener('error', reject);
        const address = server.address();
        boundPort = typeof address === 'object' && address ? address.port : 0;
        resolve();
      });
    });
    runtime.bindRuntimePort(boundPort);
  }

  return runtime;
}

let current: HubRuntime | null = null;

export async function initHubRuntime(options: HubRuntimeOptions): Promise<HubRuntime> {
  if (current) return current;
  current = await createHubRuntime(options);
  return current;
}

export function getHubRuntime(): HubRuntime | null {
  return current;
}

export async function stopHubRuntime(): Promise<void> {
  const runtime = current;
  current = null;
  if (runtime) await runtime.stop();
}
