/**
 * Core data contracts for the Unified Subagent Hub (Contract v1 §2, v2 §1).
 * Pure types + a few tiny helpers; no I/O, no Electron.
 */
import type {
  HudDegradedReason,
  HudVisualSignals,
  HudVisualTelemetry,
} from './hudVisualState';
import type { ContextCompactionConfig } from './contextCompactor';
export type {
  CapsuleVisualPhase,
  HudDegradedReason,
  HudVisualSignals,
  HudVisualTelemetry,
} from './hudVisualState';
export type { ContextCompactionConfig } from './contextCompactor';

export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';

export type ApiFormat = 'openai' | 'anthropic' | 'google';

export type ThinkingMapping =
  | { kind: 'model_switch'; off: string; low?: string; medium?: string; high: string }
  | { kind: 'field'; field: string; map: Record<ThinkingLevel, unknown> }
  | { kind: 'none' };

export interface ProviderModelSpec {
  id: string;
  context_window: number;
  is_free?: boolean;
  price_per_1m_in?: number;
  price_per_1m_out?: number;
}

export type ProviderDriver = 'api_agent' | 'cli_subagent';
export type QuotaDriver = 'balance_api' | 'rate_limit' | 'local_ledger' | 'oauth_credits';

export interface ProviderConfig {
  id: string;
  label?: string;
  driver: ProviderDriver;
  quota_driver: QuotaDriver;
  api_format?: ApiFormat;
  base_url?: string;
  api_key_ref?: string;
  /** Contract UI v3.7 §1 — legacy plaintext API key (auto-migrated to apiKeyEnc). */
  apiKey?: string;
  /** Contract UI v3.7 §1 — DPAPI/safeStorage encrypted API key ("dpapi:<base64>"). */
  apiKeyEnc?: string;
  thinking_mapping?: ThinkingMapping;
  cli_command?: string;
  dynamic_models?: boolean;
  category?: ProviderCategory;
  /** Contract v1 §B — WorkBuddy virtual source edition (`cn` | `intl`). */
  workbuddySource?: 'cn' | 'intl';
  /** Contract v1 §B — daily free-quota reset timezone (IANA or UTC). */
  resetTimezone?: string;
  /** Contract v1 §B — optional isolated profile directory name override. */
  profileDirName?: string;
  models: ProviderModelSpec[];
}

export interface ProvidersConfigFile {
  version: 1;
  providers: ProviderConfig[];
}

export interface TierConfig {
  label: string;
  chain: string[];
  fallback_on: string[];
  max_context_pct?: number;
  timeout_ms?: number;
  max_steps?: number;
}

export interface TiersConfigFile {
  version: 1;
  tiers: Record<string, TierConfig>;
}

export interface CooldownEntry {
  until: string;
  reason: string;
  retryAfterSec?: number;
}

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'aborted' | 'interrupted';

export type HubToolName = 'offload_fast_task' | 'delegate_heavy_subagent';

export interface TaskSnapshot {
  taskId: string;
  tool: HubToolName;
  status: TaskStatus;
  tier?: string;
  provider?: string;
  model?: string;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  spent?: string;
  spentCredits?: number;
  tokens?: { input: number; output: number; cached?: number; reasoning?: number };
  sessionId?: string;
  /** WorkBuddy credit accounting source for this task (P1 §3). */
  creditSource?: 'jsonl_ledger' | 'jsonl_missing' | 'stream_json';
  cwd?: string;
  /** Contract UI v3.6 §1 — context compaction observability. */
  compactionCount?: number;
  savedTokensEst?: number;
  logs: string[];
  error?: string;
}

export type WorkbuddyFreeQuotaSource = 'local_cache' | 'cli' | 'reconcile' | 'unavailable';

export const WORKBUDDY_EDITIONS = ['cn', 'intl', 'cloudhosted', 'selfhosted', 'iOA'] as const;

export type WorkbuddyEdition = (typeof WORKBUDDY_EDITIONS)[number];

/** Contract v1 §A — dual WorkBuddy virtual source ids. */
export const WORKBUDDY_SOURCE_CN = 'workbuddy-cn' as const;
export const WORKBUDDY_SOURCE_INTL = 'workbuddy-intl' as const;
export const WORKBUDDY_SOURCE_IDS = [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL] as const;
export type WorkbuddySourceId = (typeof WORKBUDDY_SOURCE_IDS)[number];

export const WORKBUDDY_PERMISSION_MODES = [
  'acceptEdits',
  'bypassPermissions',
  'default',
  'plan',
  'dontAsk',
  'auto',
] as const;
export type WorkbuddyPermissionMode = (typeof WORKBUDDY_PERMISSION_MODES)[number];

export function normalizeWorkbuddyEdition(value: unknown): WorkbuddyEdition {
  if (typeof value !== 'string') return 'cn';
  const trimmed = value.trim();
  if (trimmed === 'intl' || trimmed === 'external') return 'intl';
  if (trimmed === 'cloudhosted') return 'cloudhosted';
  if (trimmed === 'selfhosted') return 'selfhosted';
  if (trimmed === 'iOA' || trimmed.toLowerCase() === 'ioa') return 'iOA';
  return 'cn';
}

export interface WorkbuddyFreeQuota {
  remainingPercent: number | null;
  used?: number;
  limit?: number;
  source: WorkbuddyFreeQuotaSource;
}

/** WorkBuddy CLI model routing metadata (Contract UI v3.3 §1.1). */
export type WorkbuddyRoutingBadge = 'free_now' | 'pro_only' | 'beta' | 'new' | null;

export interface WorkbuddyRoutingModel {
  id: string;
  multiplier: number;
  badge?: WorkbuddyRoutingBadge;
  driftDetected?: boolean;
  enabled?: boolean;
  /** Contract UI v3.4 §1.2 — free-quota stoploss fields merged from the quota engine. */
  exhaustedToday?: boolean;
  resetAt?: string;
  nearLimitWarned?: boolean;
  freeQuotaMode?: 'server_exact' | 'learned_estimate' | 'uncalibrated';
}

/** Maximum WorkBuddy multiplier routed through the low-cost Workhorse tier. */
export const WORKBUDDY_LOW_COST_MAX_MULTIPLIER = 0.35;

/**
 * Backward compatibility (Contract UI v3.3 §1.1): the standalone WorkBuddy CLI
 * tier/lock was merged into `cheap_workhorse`.
 */
export function normalizeLockedTarget(target: string): string {
  return typeof target === 'string' && target.trim() === 'workbuddy_cli'
    ? 'cheap_workhorse'
    : target;
}

export interface ProviderQuotaSnapshot {
  providerId: string;
  driver: string;
  status: 'ok' | 'warn' | 'cooldown' | 'unconfigured' | 'cli_missing';
  source: string;
  balance?: number;
  currency?: string;
  remainingToday?: number;
  dailyLimit?: number;
  spentTodayUsd?: number;
  spentMonthUsd?: number;
  budgetWarnUsd?: number;
  cooldownUntil?: string;
  cooldownReason?: string;
  updatedAt?: string;
  expiringSoon?: Array<{ amount: number; daysLeft: number }>;
  freeQuota?: WorkbuddyFreeQuota;
  /** Contract UI v3.4 §2.2 — optional rolling 5h quota window telemetry. */
  window5hRemainingPct?: number;
  window5hRemainingPercent?: number;
  window5hRemainingFraction?: number;
  window5hRemaining?: number;
  window5hLimit?: number;
  remainingFraction?: number;
  fiveHourWindow?: {
    remainingPct?: number;
    remainingPercent?: number;
    remainingFraction?: number;
    remaining?: number;
    limit?: number;
  };
  rolling5hWindow?: {
    remainingPct?: number;
    remainingPercent?: number;
    remainingFraction?: number;
    remaining?: number;
    limit?: number;
  };
}

/** Per-subagent model override mode. */
export type SubagentOverrideMode = 'inherit' | 'lock' | 'fixed' | 'free_then_cheap';

/** Per-subagent model override policy. */
export interface SubagentOverridePolicy {
  mode: SubagentOverrideMode;
  target?: string;
  thinkingLevel?: ThinkingLevel;
}

/** Per-subagent default routing strategy. */
export type SubagentDefaultStrategy =
  | 'free_first'
  | 'free_then_cheap'
  | 'cheap_workhorse'
  | 'workbuddy_or_workhorse';

/** Per-subagent default routing policy. */
export interface SubagentDefaultPolicy {
  strategy: SubagentDefaultStrategy;
  thinkingLevel?: ThinkingLevel;
}

/** User-defined subagent provider priority order. */
export interface ProviderPriorityConfig {
  enabled: boolean;
  order: string[];
}

export interface WorkbuddyCredentialManagerConflict {
  risk: boolean;
  targets: number;
}

export interface WorkbuddyCredentialHealth {
  status: 'healthy' | 'paused' | 'unknown' | 'cli_missing';
  cliInstalled: boolean;
  cliVersion?: string;
  lastVerifiedAt?: string;
  pausedReason?: string;
  lastErrorCode?: string | number;
  consecutiveFailures: number;
  /** Contract v1 §A — shared Windows Credential Manager conflict warning. */
  credentialManagerConflict?: WorkbuddyCredentialManagerConflict;
  warning?: string;
}

/** Contract P0 v1 §R3.1 — five-state WorkBuddy auth model. */
export type WorkbuddyAuthState =
  | 'disconnected'
  | 'unverified_local'
  | 'connected_verified'
  | 'auth_expired'
  | 'account_restricted';

export interface WorkbuddyAuthInfo {
  state: WorkbuddyAuthState;
  verifiedAt: string | null;
  lastAuthError?: string;
  lastErrorCode?: string | number;
  lastProbeError?: string;
}

export interface WorkbuddySourceState {
  enabled: boolean;
  /** Contract UI v3.7 §2 — regional edition selector (default 'cn'). */
  edition?: WorkbuddyEdition;
  /** Persisted WorkBuddy login status (synced with local auth cache). */
  loggedIn?: boolean;
  /** Contract P0 v1 §R3.1 — five-state auth info. */
  auth?: WorkbuddyAuthInfo;
  selectedModel: string;
  allowAutoModelSwitch: boolean;
  autoSwitchScope: 'per_task' | 'overwrite_default';
  allowedAutoModels: string[];
  maxTurns: number;
  creditFuseLimit: number;
  officialCredits: number | null;
  activeTaskSpentCredits: number;
  expiringSoon: Array<{ amount: number; daysLeft: number }>;
  quotaSource: 'oauth' | 'cli_frame' | 'local_ledger' | 'unconfigured';
  lastSyncAt: string | null;
  freeQuota?: WorkbuddyFreeQuota;
  credentialHealth?: WorkbuddyCredentialHealth;
  /** Contract v1 §B — per-source free-quota reset timezone. */
  resetTimezone?: string;
  /** Optional WorkBuddy CLI permission mode override for this source. */
  permissionMode?: WorkbuddyPermissionMode;
}

export interface HubState {
  version: 1;
  updatedAt: string;
  routing: {
    allowAgentPickEngine: boolean;
    lockedTarget: string;
    paidFamilyOrder?: 'workbuddy_first' | 'api_first';
    nativeTierFallbackMode?: 'passthrough_with_warning' | 'block';
  };
  deepseek: { selectedModel: string; thinkingLevel: ThinkingLevel; balanceCny: number | null };
  /** Legacy CN mirror kept in sync with `workbuddySources['workbuddy-cn']`. */
  workbuddy: WorkbuddySourceState;
  /** Contract v1 §B — per-source WorkBuddy state (optional until integrated). */
  workbuddySources?: Record<WorkbuddySourceId, WorkbuddySourceState>;
  workbuddyActiveSource?: WorkbuddySourceId;
  providerSettings: Record<
    string,
    { selectedModel?: string; thinkingLevel?: ThinkingLevel; enabledFreeModels?: string[] }
  >;
  cooldowns: Record<string, CooldownEntry>;
  quotas: Record<string, ProviderQuotaSnapshot>;
  tasks: TaskSnapshot[];
  ui: { pinnedSlots: string[] };
  subagentOverrides?: Record<string, SubagentOverridePolicy>;
  subagentDefaults?: Record<string, SubagentDefaultPolicy>;
  disabledProviders?: string[];
  providerPriority?: ProviderPriorityConfig;
}

export interface VisibleProviderSummary {
  id: string;
  label: string;
  driver: ProviderDriver;
  quota_driver: string;
  configured: boolean;
  models: ProviderModelSpec[];
  thinkingKinds: 'none' | 'model_switch' | 'field';
  category?: ProviderCategory;
  endpoint?: string;
  hasApiKey: boolean;
  baseUrl?: string;
  workbuddySource?: 'cn' | 'intl';
  resetTimezone?: string;
  profileDirName?: string;
}

export interface ProviderStats {
  runTokens: number;
  todayTokens: number;
  tokensPerSec: number;
  cacheHitRate?: number;
  activeCount: number;
}

/** Contract UI v3.4 §2.1 — HUD cumulative metric ranges (Asia/Shanghai dates). */
export type HudMetricRange = 'today' | 'yesterday' | '7d' | '30d';

export interface RangeMetricSummary {
  tokens: number;
  spendLabel: string;
  costUsd?: number;
  costCny?: number;
  creditsSpent?: number;
  window5hUnits?: number;
}

export interface HubWindowStats {
  overall: Record<HudMetricRange, RangeMetricSummary>;
  byProvider: Record<string, Record<HudMetricRange, RangeMetricSummary>>;
}

export type WindowStats = HubWindowStats;

export interface WorkbuddySourcePublicSnapshot {
  providerId: WorkbuddySourceId;
  label: string;
  edition: 'cn' | 'intl';
  loggedIn: boolean;
  profileDir: string;
  profileIsolated: boolean;
  resetTimezone: string;
  selectedModel: string;
  config?: unknown;
  quad?: unknown;
  models?: unknown;
  freeQuota?: WorkbuddyFreeQuota;
  credentialHealth?: WorkbuddyCredentialHealth;
  /** Contract P0 v1 §R3.1 — five-state auth info. */
  auth?: WorkbuddyAuthInfo;
}

export interface HubPublicSnapshot {
  version: 1;
  /** Monotonic snapshot revision for push-driven HUD render deduplication (v28). */
  revision?: number;
  state: HubState;
  providers: VisibleProviderSummary[];
  tiers: Record<string, TierConfig>;
  cliReady: boolean;
  deepseekStats?: unknown;
  providerStats?: Record<string, ProviderStats>;
  /** Contract UI v3.4 §2.1 — multi-range cumulative tokens + spend summary. */
  windowStats?: HubWindowStats;
  activeSubagents?: SubagentActivity[];
  errorAgentCount?: number;
  tokensPerSec?: number;
  lastSessionTopBurn?: { providerId: string; modelId: string; totalTokens: number; endedAt: number };
  /** Contract UI v3.2 — HUD visual state arbitration telemetry. */
  visualState?: HudVisualTelemetry;
  /** Contract UI v3.6 §1 — 4-layer context compactor configuration. */
  compaction?: ContextCompactionConfig;
  /** Contract v1 §E — per-source WorkBuddy snapshot (optional until integrated). */
  workbuddySources?: Record<WorkbuddySourceId, WorkbuddySourcePublicSnapshot>;
  workbuddyActiveSource?: WorkbuddySourceId;
  /** Legacy active-source mirrors for back-compat. */
  workbuddyQuad?: unknown;
  workbuddyModels?: unknown;
}

/** IPC channel for the lightweight live-delta channel (additive; `hub:state` stays authoritative). */
export const HUB_LIVE_DELTA_CHANNEL = 'hub:live-delta';

/** Lightweight changed-only task summary for delta IPC (HUD leaf updates). */
export interface HubLiveTaskSummary {
  taskId: string;
  status: string;
  tool?: string;
  provider?: string;
  model?: string;
  startedAt?: string;
  updatedAt?: string;
  endedAt?: string;
  totalTokens?: number;
  spent?: string;
  spentCredits?: number;
  error?: string;
}

/** Live token/cost/balance/cooldown counters projected for the HUD leaves. */
export interface HubLiveTokenCounters {
  runTokens?: number;
  todayTokens?: number;
  sessionTokens?: number;
  deepseekTodayTokens?: number;
  costCnyToday?: number;
  costUsdToday?: number;
  creditsSpentToday?: number;
  window5hUnitsToday?: number;
  balanceCny?: number | null;
  workbuddyCredits?: number | null;
  cooldownCount?: number;
  cooldownUntilMs?: number;
}

/**
 * Additive live-delta payload (Contract v1 §A.3). Only fields whose values
 * changed since the previously emitted delta are present; unchanged nested
 * objects/arrays are omitted. `revision` is monotonic per emitted delta and
 * `snapshotRevision` identifies the full `hub:state` snapshot it is based on
 * (full snapshot/pull is the fallback when a delta cannot be applied).
 */
export interface HubLiveDelta {
  version: 1;
  /** Monotonic live-delta revision. */
  revision: number;
  /** Full-snapshot revision at emit time (full fallback / stale detection). */
  snapshotRevision?: number;
  phase?: HudVisualTelemetry['phase'];
  activeCount?: number;
  anomalyLevel?: HudVisualTelemetry['anomalyLevel'];
  anomalyCount?: number;
  routingLocked?: boolean;
  hasPendingTodo?: boolean;
  degradedReason?: HudDegradedReason | null;
  waitingSinceMs?: number | null;
  settledSeq?: number;
  tokensPerSec?: number;
  errorAgentCount?: number;
  lastSessionTopBurn?: {
    providerId: string;
    modelId: string;
    totalTokens: number;
    endedAt: number;
  } | null;
  visualState?: HudVisualTelemetry;
  hudSignals?: HudVisualSignals;
  /** Only providers whose stats changed since the last emitted delta. */
  providerStats?: Record<string, ProviderStats>;
  /** Providers removed since the last emitted delta. */
  removedProviders?: string[];
  /** Full fresh activity array, only when any activity changed. */
  activeSubagents?: SubagentActivity[];
  /** Changed task status/id summaries (full list whenever anything changed). */
  tasks?: HubLiveTaskSummary[];
  tokenCounters?: HubLiveTokenCounters;
  /** Live cooldown map, only when changed. */
  cooldowns?: Record<string, CooldownEntry>;
}

export type HubLiveDeltaListener = (delta: HubLiveDelta) => void;

/** Additive preload-world subscription API exposed as `window.__agyHubPreload`. */
export interface AgyHubPreloadApi {
  onHubLiveDelta(listener: HubLiveDeltaListener): () => void;
}

export interface HubFlashEvent {
  kind: 'fallback' | 'auto_model' | 'fuse' | 'warning' | 'login_success' | 'login_status';
  text: string;
  provider?: string;
  providerId?: string;
  sourceId?: WorkbuddySourceId;
  edition?: WorkbuddyEdition;
  status?: 'pending' | 'success' | 'error';
  message?: string;
  model?: string;
  timestamp: number;
}

export interface PolicyDecision {
  allowed: boolean;
  target: string;
  providerId: string;
  modelId: string;
  tier?: string;
  reason: string;
  displayBadge: string;
  autoSwitched?: boolean;
  overwriteDefault?: boolean;
  rejectedReason?: string;
  /** Set when an explicit HUD lock overrides an exhausted free-quota stoploss. */
  warning?: string;
}

export interface HubRuntimeInfo {
  version: 1;
  port: number;
  pid: number;
  instance: string;
  token: string;
}

/* ------------------------------------------------------------------ *
 * Contract v2 §1 — Telemetry, anomalies, analytics
 * ------------------------------------------------------------------ */

export type ProviderCategory = 'official' | 'cli' | 'relay' | 'local';

export type AnomalyKind =
  | 'tool_loop'
  | 'retry_storm'
  | 'hanging'
  | 'awaiting_approval'
  | 'provider_auth_401'
  | 'provider_billing_402'
  | 'provider_rate_limit_429'
  | 'context_high'
  | 'fatal'
  | 'circuit_broken';

export type AnomalySeverity = 'urgent_loop' | 'blocking' | 'hanging' | 'context' | 'fatal_transient';

export interface SubagentAnomaly {
  kind: AnomalyKind;
  severity: AnomalySeverity;
  message: string;
  detectedAt: number;
  flashUntil?: number;
  displayUntil?: number;
}

export interface SubagentCheckpoint {
  providerId: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
  sessionId?: string;
  prompt?: string;
  cwd?: string;
  savedAt: number;
}

export interface SubagentActivity {
  id: string;
  source: 'native_subagent' | 'hub_mcp' | 'orchestrator';
  providerId: string;
  modelId: string;
  status: 'running' | 'waiting' | 'completed' | 'failed' | 'aborted' | 'recovered';
  startedAt: number;
  lastActivityAt: number;
  endedAt?: number;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  totalTokens: number;
  tokensPerSec?: number;
  contextUsagePct?: number;
  retryCount: number;
  anomaly?: SubagentAnomaly;
  checkpoint?: SubagentCheckpoint;
}

export type AnalyticsRange = 'hour' | 'week' | 'month' | 'year';

export interface AnalyticsBucket {
  key: string;
  label: string;
  inputCacheHit: number;
  inputCacheMiss: number;
  output: number;
  totalTokens: number;
  requests: number;
  avgSpeed?: number;
}

export interface AnalyticsSeries {
  providerId: string;
  range: AnalyticsRange;
  totalTokens: number;
  totalRequests: number;
  avgSpeed?: number;
  hasCacheData: boolean;
  hasSpeedData: boolean;
  buckets: AnalyticsBucket[];
}

/** Node key used for cooldowns / candidate identity: `<providerId>:<modelId>`. */
export function nodeKey(providerId: string, modelId: string): string {
  return `${providerId}:${modelId}`;
}

/** Split a node key back into provider/model. Model ids may contain `:`. */
export function splitNodeKey(key: string): { providerId: string; modelId: string } {
  const index = key.indexOf(':');
  if (index < 0) return { providerId: key, modelId: '' };
  return { providerId: key.slice(0, index), modelId: key.slice(index + 1) };
}

export const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'low', 'medium', 'high'];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);
}

function canonicalWorkbuddyDisabledId(providerId: string): 'workbuddy-cn' | 'workbuddy-intl' | null {
  if (!providerId) return null;
  const id = providerId.trim().toLowerCase();
  if (
    id === WORKBUDDY_SOURCE_CN ||
    id === 'workbuddy' ||
    id === 'workbuddy_cli' ||
    id === 'workbuddy:active'
  ) {
    return WORKBUDDY_SOURCE_CN;
  }
  if (id === WORKBUDDY_SOURCE_INTL) return WORKBUDDY_SOURCE_INTL;
  return null;
}

/** True when the user has explicitly disabled `providerId` in HubState. */
export function isProviderDisabled(state: HubState, providerId: string): boolean {
  if (!providerId || !Array.isArray(state.disabledProviders)) return false;
  const disabled = state.disabledProviders;
  if (disabled.includes(providerId)) return true;
  // Legacy `workbuddy`/`workbuddy_cli`/`workbuddy:active` alias -> `workbuddy-cn`.
  const canonical = canonicalWorkbuddyDisabledId(providerId);
  if (canonical && disabled.includes(canonical)) return true;
  if (canonical === WORKBUDDY_SOURCE_CN) {
    return (
      disabled.includes('workbuddy') ||
      disabled.includes('workbuddy_cli') ||
      disabled.includes('workbuddy:active')
    );
  }
  return false;
}
