/**
 * Task orchestration (Contract v1 §3-§4): policy -> workspace lock -> context
 * packing -> candidate selection -> fallback execution -> quota accounting.
 * Contract v2 §3-§5: telemetry + analytics wiring.
 * Node stdlib only; no Electron imports.
 */
import { randomUUID } from 'node:crypto';
import { packContextFiles, runApiAgentTask, ApiAgentError } from './drivers/apiAgent';
import {
  runCliSubagentTask,
  CliSubagentError,
  normalizeWorkbuddyPermissionMode,
  isMaxTurnsErrorText,
  isNonInteractivePermissionErrorText,
  type ResolvedCliBinary,
} from './drivers/cliSubagent';
import { resolveProviderApiKey, type ResolveDeps } from './config';
import { estimateRequestTokens, type Candidate } from './fallbackRouter';
import { resolveRoutingPlan } from './routingPlan';
import {
  findWorkbuddyRoutingModel,
  isWorkbuddyFreeQuotaExhausted,
  isWorkbuddyNodeCoolingDown,
  isWorkbuddySourceDisabled,
  isWorkbuddySourceUnavailable,
  resolveWorkbuddyProviderForSource,
  resolveWorkbuddySourceState,
  workbuddyFreeQuotaOverrideWarning,
  workbuddySourceForProvider,
  type WorkbuddyRoutingModelsBySource,
  type WorkbuddyRoutingModelsInput,
} from './costRouter';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  WORKBUDDY_SOURCE_IDS,
  isProviderDisabled,
  normalizeLockedTarget,
  type HubState,
  type ProviderConfig,
  type ProviderModelSpec,
  type WorkbuddyAuthInfo,
  type WorkbuddySourceId,
} from './types';
import {
  editionForSourceId,
  getWorkbuddyProfileDir,
  normalizeWorkbuddySourceId,
} from './workbuddyProfiles';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
} from './timezone';
import { extractServerFreeQuotaFromText } from './workbuddyFreeQuota';
import type { QuotaManager } from './quota';
import type { WorkbuddyModelsManager } from './workbuddyModels';
import type { HubStateStore } from './stateStore';
import { USD_TO_CNY, type HubAnalyticsStore } from './analytics';
import type { SubagentTelemetry } from './telemetry';
import type {
  HubToolName,
  SubagentCheckpoint,
  TaskSnapshot,
  ThinkingLevel,
} from './types';
import { WorkspaceLock } from './workspaceLock';
import {
  createDefaultCompactionConfig,
  normalizeCompactionConfig,
  type ContextCompactionConfig,
  type ContextMessage,
  type SemanticSummarizer,
} from './contextCompactor';

export interface DeepseekUsageEvent {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
  reasoningTokens?: number;
}

export interface TaskManagerOptions {
  store: HubStateStore;
  quota: QuotaManager;
  workbuddyModels?: WorkbuddyModelsManager;
  workbuddyModelsBySource?: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>>;
  hubDir?: string;
  lock?: WorkspaceLock;
  resolveDeps?: ResolveDeps;
  cliReady?: boolean;
  cliBinary?: ResolvedCliBinary;
  runCliTask?: typeof runCliSubagentTask;
  fetch?: typeof fetch;
  now?: () => number;
  telemetry?: SubagentTelemetry;
  analytics?: HubAnalyticsStore;
  onDeepseekUsage?: (usage: DeepseekUsageEvent) => void;
  /** Contract UI v3.6 §1 — context compaction config overrides. */
  compaction?: Partial<ContextCompactionConfig>;
  summarize?: SemanticSummarizer;
}

export interface OffloadRequest {
  prompt: string;
  context?: string;
  files?: string[];
  tier?: string;
  engine?: string;
  workbuddy_model?: string;
  session_id?: string;
  thinking_level?: ThinkingLevel;
  permission_mode?: string;
  cwd?: string;
  messages?: ContextMessage[];
  compaction?: Partial<ContextCompactionConfig>;
}

export interface DelegateRequest {
  prompt: string;
  context?: string;
  files?: string[];
  engine?: string;
  tier?: string;
  workbuddy_model?: string;
  session_id?: string;
  thinking_level?: ThinkingLevel;
  permission_mode?: string;
  cwd?: string;
  messages?: ContextMessage[];
  compaction?: Partial<ContextCompactionConfig>;
}

export interface TaskResult {
  taskId: string;
  text: string;
  metaLine: string;
  provider: string;
  model: string;
  spent: string;
  tokens: { input: number; output: number; cached?: number; reasoning?: number };
  sessionId: string;
  /** Set when an explicit HUD lock overrides an exhausted free-quota stoploss. */
  warning?: string;
  /** Contract UI v3.6 §1 — context compaction observability. */
  compactionCount?: number;
  savedTokensEst?: number;
}

export class TaskManagerError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly details?: Record<string, unknown>;
  constructor(
    code: string,
    message: string,
    options: { status?: number; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'TaskManagerError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.details !== undefined) this.details = options.details;
  }
}

const CLI_NOT_CONFIGURED =
  'CLI_NOT_CONFIGURED: WorkBuddy CLI is not available. Install the `workbuddy` CLI or pick an API provider.';

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function formatSpent(provider: string, model: ProviderModelSpec, input: number, output: number): string {
  const inRate = model.price_per_1m_in;
  const outRate = model.price_per_1m_out;
  if (inRate === undefined && outRate === undefined) return model.is_free ? 'free' : 'n/a';
  const usd = ((inRate ?? 0) * input + (outRate ?? 0) * output) / 1_000_000;
  return `$${usd.toFixed(4)}`;
}

function metaFooter(result: TaskResult): string {
  return `\n[subagent_meta: task_id="${result.taskId}" | session_id="${result.sessionId}" | provider="${result.provider}" | model="${result.model}" | spent="${result.spent}" | pass session_id to refine]`;
}

function errorStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { status?: unknown; statusCode?: unknown; code?: unknown };
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.statusCode === 'number') return candidate.statusCode;
  if (typeof candidate.code === 'string' && /^\d{3}$/.test(candidate.code)) return Number(candidate.code);
  return undefined;
}

function isFatalError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { fatal?: unknown; circuitBroken?: unknown };
  return candidate.fatal === true || candidate.circuitBroken === true;
}

const DEFAULT_FALLBACK_ON = ['rate_limit', 'quota', 'error', 'timeout', 'context'];
const MAX_RELAY_CANDIDATES = 12;

interface FallbackClassification {
  kind: string;
  retryAfterSec?: number;
}

function classifyFallbackError(error: unknown): FallbackClassification {
  const e = (error ?? {}) as {
    status?: number;
    statusCode?: number;
    code?: string;
    name?: string;
    message?: string;
    retryAfterSec?: number;
    errorCategory?: string;
  };
  const status =
    typeof e.status === 'number'
      ? e.status
      : typeof e.statusCode === 'number'
        ? e.statusCode
        : undefined;
  const code = typeof e.code === 'string' ? e.code : '';
  const message = typeof e.message === 'string' ? e.message : '';
  const retryAfterSec = typeof e.retryAfterSec === 'number' ? e.retryAfterSec : undefined;

  if (error instanceof CliSubagentError) {
    if (e.errorCategory === 'quota_exhausted' || code === 'QUOTA_EXHAUSTED') {
      return { kind: 'quota_exhausted', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (code === 'TIMEOUT' || /timed? ?out/i.test(message)) {
      return { kind: 'timeout', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (
      e.errorCategory === 'model_rate_limited' ||
      /rate[_ ]?limit|too many requests|\b429\b/i.test(message)
    ) {
      return { kind: '429', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (e.errorCategory === 'context_overflow' || /context (window|length)|too many tokens/i.test(message)) {
      return { kind: 'context', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    if (/quota[_ ]?exhausted|insufficient[_ ]?(balance|quota|credits)/i.test(message)) {
      return { kind: 'quota_exhausted', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
    }
    return { kind: 'error', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
  }

  if (code === 'quota_exhausted' || /quota[_ ]?exhausted|insufficient[_ ]?(balance|quota|credits)/i.test(message)) {
    return { kind: 'quota_exhausted', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
  }
  if (status === 429 || code === 'rate_limit' || /rate[_ ]?limit|too many requests/i.test(message)) {
    return { kind: '429', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
  }
  if (status === 503 || code === 'unavailable' || /service unavailable|overloaded/i.test(message)) {
    return { kind: '503', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
  }
  if (status === 408 || code === 'timeout' || e.name === 'AbortError' || /timed? ?out/i.test(message)) {
    return { kind: 'timeout', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
  }
  if (code === 'context' || /context (window|length)|too many tokens/i.test(message)) {
    return { kind: 'context', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
  }
  if (status !== undefined && status >= 500) {
    return { kind: '503', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
  }
  return { kind: 'error', ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
}

interface TerminalTaskFailure {
  code: 'MAX_TURNS_EXCEEDED' | 'APPROVAL_REQUIRED';
  kind: 'max_turns' | 'permission_required';
  message: string;
}

function classifyTerminalTaskError(error: unknown): TerminalTaskFailure | null {
  const e = (error ?? {}) as { code?: unknown; errorCategory?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  const category = typeof e.errorCategory === 'string' ? e.errorCategory : '';
  const message = typeof e.message === 'string' ? e.message : String(error ?? '');
  if (code === 'MAX_TURNS_EXCEEDED' || category === 'max_turns' || isMaxTurnsErrorText(message)) {
    return {
      code: 'MAX_TURNS_EXCEEDED',
      kind: 'max_turns',
      message: /max\s*[_-]?turns?/i.test(message)
        ? message
        : message
          ? `Max turns exceeded: ${message}`
          : 'Max turns exceeded.',
    };
  }
  if (
    code === 'APPROVAL_REQUIRED' ||
    category === 'permission_required' ||
    isNonInteractivePermissionErrorText(message)
  ) {
    return {
      code: 'APPROVAL_REQUIRED',
      kind: 'permission_required',
      message: message || 'Non-interactive approval or permission required.',
    };
  }
  return null;
}

function canonicalFallbackToken(token: string): string {
  const t = token.trim().toLowerCase();
  switch (t) {
    case '429':
    case 'rate_limit':
    case 'rate-limit':
    case 'ratelimit':
      return '429';
    case 'quota_exhausted':
    case 'quota':
    case 'quota-exhausted':
      return 'quota_exhausted';
    case '503':
    case 'server_error':
    case 'server-error':
    case 'error':
      return '503';
    case 'timeout':
    case 'timed_out':
    case 'timed-out':
      return 'timeout';
    default:
      return t;
  }
}

function shouldFallback(kind: string, fallbackOn: string[]): boolean {
  const canonicalKind = canonicalFallbackToken(kind);
  const normalized = fallbackOn.map(canonicalFallbackToken);
  if (normalized.includes(canonicalKind)) return true;
  if (canonicalKind === 'quota_exhausted' && normalized.includes('429')) return true;
  return false;
}

export class TaskManager {
  private readonly store: HubStateStore;
  private readonly quota: QuotaManager;
  private readonly workbuddyModels?: WorkbuddyModelsManager;
  private readonly workbuddyModelsBySource?: Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>>;
  private readonly hubDir?: string;
  private readonly lock: WorkspaceLock;
  private readonly resolveDeps: ResolveDeps;
  private cliReady: boolean;
  private cliBinary?: ResolvedCliBinary;
  private readonly runCliTask: typeof runCliSubagentTask;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;
  private readonly telemetry?: SubagentTelemetry;
  private readonly analytics?: HubAnalyticsStore;
  private readonly onDeepseekUsage?: (usage: DeepseekUsageEvent) => void;
  private readonly compaction?: Partial<ContextCompactionConfig>;
  private readonly summarize?: SemanticSummarizer;
  private readonly controllers = new Map<string, AbortController>();

  constructor(options: TaskManagerOptions) {
    this.store = options.store;
    this.quota = options.quota;
    this.workbuddyModels = options.workbuddyModels;
    this.workbuddyModelsBySource = options.workbuddyModelsBySource;
    this.hubDir = options.hubDir;
    this.lock = options.lock ?? new WorkspaceLock();
    this.resolveDeps = options.resolveDeps ?? {};
    this.cliReady = options.cliReady === true;
    this.cliBinary = options.cliBinary;
    this.runCliTask = options.runCliTask ?? runCliSubagentTask;
    this.fetchImpl = options.fetch;
    this.now = options.now ?? Date.now;
    this.telemetry = options.telemetry;
    this.analytics = options.analytics;
    this.onDeepseekUsage = options.onDeepseekUsage;
  }

  /** Contract UI v3.6 §2 — update CLI readiness after a fresh login/re-probe. */
  setCliReady(ready: boolean): void {
    this.cliReady = Boolean(ready);
  }

  /** Contract UI v3.6 §2 — update the resolved CLI binary after a fresh re-probe. */
  setCliBinary(binary: ResolvedCliBinary | undefined): void {
    this.cliBinary = binary;
  }

  private getEffectiveCompaction(override?: Partial<ContextCompactionConfig>): ContextCompactionConfig {
    const storeGetter = (this.store as unknown as { getCompactionConfig?: () => ContextCompactionConfig })
      .getCompactionConfig;
    const stored = typeof storeGetter === 'function' ? storeGetter.call(this.store) : undefined;
    return normalizeCompactionConfig({
      ...(stored ?? createDefaultCompactionConfig()),
      ...(this.compaction ?? {}),
      ...(override ?? {}),
    });
  }

  private createTask(tool: HubToolName, request: { tier?: string; cwd?: string; session_id?: string }): TaskSnapshot {
    const now = iso(this.now());
    const task: TaskSnapshot = {
      taskId: randomUUID(),
      tool,
      status: 'queued',
      startedAt: now,
      updatedAt: now,
      logs: [],
      ...(request.tier ? { tier: request.tier } : {}),
      ...(request.cwd ? { cwd: request.cwd } : {}),
      ...(request.session_id ? { sessionId: request.session_id } : {}),
    };
    this.store.upsertTask(task);
    return task;
  }

  private patchTask(taskId: string, patch: Partial<TaskSnapshot>): void {
    const current = this.store.getState().tasks.find((t) => t.taskId === taskId);
    if (!current) return;
    this.store.upsertTask({ ...current, ...patch, updatedAt: iso(this.now()) });
  }

  private log(taskId: string, line: string): void {
    this.store.appendTaskLog(taskId, line);
  }

  /**
   * Contract P0 v1 §R2.3 — persist the failing source's auth state. The store
   * commit derives `loggedIn:false` and notifies state listeners (hub broadcast).
   */
  private recordWorkbuddyAuthFailure(sourceId: WorkbuddySourceId, auth: WorkbuddyAuthInfo): void {
    try {
      this.store.setWorkbuddyConfig({ auth, loggedIn: false }, sourceId);
    } catch {
      /* best-effort persistence */
    }
  }

  /** Synchronously mark a task aborted in the store (before aborting its controller). */
  private markAborted(taskId: string): void {
    const current = this.store.getState().tasks.find((t) => t.taskId === taskId);
    if (!current) return;
    if (current.status === 'completed' || current.status === 'failed' || current.status === 'aborted') return;
    const now = iso(this.now());
    this.store.upsertTask({ ...current, status: 'aborted', endedAt: now, updatedAt: now });
    this.store.appendTaskLog(taskId, 'aborted: user requested');
  }

  private isCliTarget(target: string, tier?: string): boolean {
    const normalized = normalizeWorkbuddySourceId(target);
    if (
      normalized ||
      target === 'workbuddy_cli' ||
      target.startsWith('workbuddy:') ||
      target.startsWith('wb-cn:') ||
      target.startsWith('wb-intl:') ||
      target.startsWith('cn:') ||
      target.startsWith('intl:')
    ) {
      return true;
    }
    if (!tier) return false;
    const tiers = this.store.getConfigs().tiers.tiers;
    const tierConfig = tiers[tier] ?? tiers[normalizeLockedTarget(tier)];
    return (
      tierConfig?.chain.some(
        (entry) =>
          entry === 'workbuddy_cli' ||
          entry.startsWith('workbuddy:') ||
          entry.startsWith('wb-cn:') ||
          entry.startsWith('wb-intl:') ||
          normalizeWorkbuddySourceId(entry.split(':')[0]) !== null,
      ) === true
    );
  }

  private getWorkbuddyDriver(sourceId: WorkbuddySourceId) {
    const quota = this.quota as unknown as {
      oauthCreditsBySource?: Partial<Record<WorkbuddySourceId, QuotaManager['oauthCredits']>>;
      getOAuthCredits?: (selector?: string) => QuotaManager['oauthCredits'];
    };
    const fromMap = quota.oauthCreditsBySource?.[sourceId];
    if (fromMap) return fromMap;
    if (typeof quota.getOAuthCredits === 'function') {
      try {
        const driver = quota.getOAuthCredits(sourceId);
        if (driver) return driver;
      } catch {
        /* fall back to legacy CN driver */
      }
    }
    return this.quota.oauthCredits;
  }

  private getWorkbuddyModelsManager(sourceId: WorkbuddySourceId): WorkbuddyModelsManager | undefined {
    const map = this.workbuddyModelsBySource as
      | Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>>
      | Map<WorkbuddySourceId, WorkbuddyModelsManager>
      | undefined;
    if (map) {
      if (typeof (map as Map<WorkbuddySourceId, WorkbuddyModelsManager>).get === 'function') {
        const found = (map as Map<WorkbuddySourceId, WorkbuddyModelsManager>).get(sourceId);
        if (found) return found;
      } else {
        const found = (map as Partial<Record<WorkbuddySourceId, WorkbuddyModelsManager>>)[sourceId];
        if (found) return found;
      }
    }
    if (sourceId === WORKBUDDY_SOURCE_CN && this.workbuddyModels) return this.workbuddyModels;
    return undefined;
  }

  private getWorkbuddyRoutingModels(nowMs: number): WorkbuddyRoutingModelsInput | undefined {
    const bySource: WorkbuddyRoutingModelsBySource = {};
    let hasAny = false;
    for (const sourceId of WORKBUDDY_SOURCE_IDS) {
      const manager = this.getWorkbuddyModelsManager(sourceId);
      if (!manager) continue;
      try {
        const snapshot = manager.getSnapshot(nowMs);
        if (snapshot?.models?.length) {
          bySource[sourceId] = snapshot.models as unknown as WorkbuddyRoutingModelsBySource[string];
          hasAny = true;
        }
      } catch {
        /* best-effort snapshot lookup */
      }
    }
    return hasAny ? bySource : undefined;
  }

  private resolveSourceIdForProvider(
    provider: ProviderConfig | undefined,
    providerId?: string,
  ): WorkbuddySourceId | undefined {
    const fromProvider = workbuddySourceForProvider(provider);
    if (fromProvider) return fromProvider;
    const fromProviderId = normalizeWorkbuddySourceId(providerId);
    if (fromProviderId) return fromProviderId;
    const fromProviderConfigId = normalizeWorkbuddySourceId(provider?.id);
    if (fromProviderConfigId) return fromProviderConfigId;
    const fromField = normalizeWorkbuddySourceId(provider?.workbuddySource);
    return fromField ?? undefined;
  }

  private findDecisionProvider(
    providers: readonly ProviderConfig[],
    providerId: string,
  ): ProviderConfig | undefined {
    const exact = providers.find((p) => p.id === providerId);
    if (exact) return exact;
    const bySource = resolveWorkbuddyProviderForSource(providers, providerId);
    if (bySource) return bySource;
    const source = normalizeWorkbuddySourceId(providerId);
    if (!source) return undefined;
    return providers.find(
      (p) =>
        workbuddySourceForProvider(p) === source ||
        normalizeWorkbuddySourceId(p.id) === source,
    );
  }

  private resolveResetTimezone(
    sourceId: WorkbuddySourceId,
    state: HubState,
    provider: ProviderConfig | undefined,
    manager: WorkbuddyModelsManager | undefined,
  ): string {
    const fallback =
      sourceId === WORKBUDDY_SOURCE_INTL
        ? DEFAULT_RESET_TIMEZONE_INTL
        : DEFAULT_RESET_TIMEZONE_CN;
    const sourceState = resolveWorkbuddySourceState(state, sourceId);
    const candidate =
      sourceState?.resetTimezone ??
      provider?.resetTimezone ??
      (typeof manager?.getResetTimezone === 'function' ? manager.getResetTimezone() : undefined);
    return normalizeResetTimezone(candidate, fallback);
  }

  private async run(
    tool: HubToolName,
    request: { prompt: string; context?: string; files?: string[]; tier?: string; engine?: string; thinking_level?: ThinkingLevel; permission_mode?: string; cwd?: string; workbuddy_model?: string; session_id?: string; messages?: ContextMessage[]; compaction?: Partial<ContextCompactionConfig> },
  ): Promise<TaskResult> {
    const initialState = this.store.getState();
    const initialConfigs = this.store.getConfigs();
    const initialNow = this.now();
    const triedCandidates: string[] = [];
    const skippedReasons: string[] = [];
    let contextWindowFloor: number | undefined;
    let contextFailure: { nodeKey: string; contextWindow: number } | undefined;
    const candidateWindow = (candidate: Candidate): number => {
      const raw = Number(
        (candidate.model as { context_window?: unknown } | undefined)?.context_window,
      );
      return Number.isFinite(raw) ? raw : 0;
    };
    const collectAvailableProviders = (): string[] => {
      try {
        const state = this.store.getState();
        const configs = this.store.getConfigs();
        let visible: { id: string; configured?: boolean }[] | undefined;
        try {
          visible = this.store.getVisibleProviders();
        } catch {
          visible = undefined;
        }
        const visibleConfigured = new Map<string, boolean>();
        if (Array.isArray(visible)) {
          for (const item of visible) {
            if (item && typeof item.id === 'string') {
              visibleConfigured.set(item.id, item.configured !== false);
            }
          }
        }
        const out: string[] = [];
        const seen = new Set<string>();
        const add = (id: string) => {
          if (!id || seen.has(id)) return;
          seen.add(id);
          out.push(id);
        };
        for (const provider of configs.providers.providers) {
          if (isProviderDisabled(state, provider.id)) continue;
          const sourceId = this.resolveSourceIdForProvider(provider, provider.id);
          const providerIsCli =
            Boolean(sourceId) ||
            provider.driver === 'cli_subagent' ||
            normalizeWorkbuddySourceId(provider.id) !== null;
          if (providerIsCli) {
            if (!this.cliReady) continue;
            const canonical = sourceId ?? normalizeWorkbuddySourceId(provider.id) ?? WORKBUDDY_SOURCE_CN;
            const wb =
              resolveWorkbuddySourceState(state, canonical) ??
              (canonical === WORKBUDDY_SOURCE_CN ? state.workbuddy : undefined);
            if (wb && wb.enabled === false) continue;
            if (isWorkbuddySourceDisabled(state, canonical, provider.id)) continue;
            if (isWorkbuddySourceUnavailable(state, canonical)) continue;
            add(canonical);
          } else {
            if (visibleConfigured.size > 0 && visibleConfigured.get(provider.id) === false) continue;
            add(provider.id);
          }
        }
        return out;
      } catch {
        return [];
      }
    };
    const buildErrorDetails = (extra: Record<string, unknown> = {}): Record<string, unknown> => {
      const state = this.store.getState();
      const disabled = Array.isArray(state.disabledProviders) ? [...state.disabledProviders] : [];
      return {
        tried_candidates: [...new Set(triedCandidates)],
        available_providers: collectAvailableProviders(),
        routing: {
          locked: !state.routing.allowAgentPickEngine,
          locked_target: state.routing.lockedTarget,
        },
        ...(disabled.length ? { disabled_providers: disabled } : {}),
        ...(skippedReasons.length ? { skipped_candidates: [...new Set(skippedReasons)] } : {}),
        ...extra,
      };
    };
    const contextTooLargeError = (
      failure: { nodeKey: string; contextWindow: number },
    ): TaskManagerError =>
      new TaskManagerError(
        'CONTEXT_TOO_LARGE',
        `Request exceeds the context window of ${failure.nodeKey} (${failure.contextWindow} tokens) and no larger-window candidate is available.`,
        {
          status: 422,
          details: buildErrorDetails({
            failed_candidate: failure.nodeKey,
            context_window: failure.contextWindow,
            failure_kind: 'context_too_large',
          }),
        },
      );
    const initialRoutingModels = this.getWorkbuddyRoutingModels(initialNow);
    const packed = request.files?.length ? packContextFiles(request.files, { cwd: request.cwd }) : '';
    const context = [request.context, packed].filter(Boolean).join('\n\n') || undefined;
    const estimatedTokens = estimateRequestTokens(request.prompt, context);
    let visibleProviderIds: Set<string>;
    try {
      visibleProviderIds = new Set(
        this.store
          .getVisibleProviders()
          .filter((p) => p.configured || p.driver === 'cli_subagent')
          .map((p) => p.id),
      );
    } catch {
      visibleProviderIds = new Set(initialConfigs.providers.providers.map((p) => p.id));
    }
    const plan = resolveRoutingPlan(
      {
        channel: 'hub_mcp',
        tool,
        ...(request.engine ? { engine: request.engine } : {}),
        ...(request.tier ? { tier: request.tier } : {}),
        ...(request.workbuddy_model ? { workbuddyModel: request.workbuddy_model } : {}),
        estimatedTokens,
        visibleProviderIds,
        cliReady: this.cliReady,
        ...(initialRoutingModels ? { workbuddyModels: initialRoutingModels } : {}),
        now: initialNow,
      },
      initialState,
      initialConfigs,
    );
    const decision = plan.decisionMeta;
    for (const entry of plan.decisionMeta.skipped) {
      skippedReasons.push(`skipped: ${entry.nodeKey} (${entry.reason})`);
    }
    if (!plan.allowed) {
      const baseDetails = buildErrorDetails({
        target: decision.target,
        ...(decision.providerId ? { provider: decision.providerId } : {}),
        ...(decision.modelId ? { model: decision.modelId } : {}),
      });
      if (decision.rejectedCode === 'CLI_NOT_CONFIGURED') {
        throw new TaskManagerError('CLI_NOT_CONFIGURED', CLI_NOT_CONFIGURED, {
          status: 409,
          details: baseDetails,
        });
      }
      if (decision.rejectedCode === 'CONTEXT_TOO_LARGE') {
        throw new TaskManagerError(
          'CONTEXT_TOO_LARGE',
          decision.reason || 'Request exceeds the context window of all available candidates',
          {
            status: 422,
            details: buildErrorDetails({
              target: decision.target,
              failure_kind: 'context_too_large',
            }),
          },
        );
      }
      throw new TaskManagerError(
        'NO_CANDIDATES',
        decision.reason || `No eligible provider for target "${decision.target}".`,
        { status: 422, details: baseDetails },
      );
    }

    const target = decision.target;
    const explicitSingleTarget = plan.scope.isExplicitSingleTarget;
    const explicitLock = plan.scope.isExplicitLock;
    const cliSingleLock = plan.scope.isCliSingleLock;

    const task = this.createTask(tool, {
      ...(request.tier ? { tier: request.tier } : {}),
      ...(request.cwd ? { cwd: request.cwd } : {}),
      ...(request.session_id ? { sessionId: request.session_id } : {}),
    });
    const controller = new AbortController();
    this.controllers.set(task.taskId, controller);
    this.patchTask(task.taskId, { status: 'running' });
    this.log(task.taskId, `policy: ${decision.reason} (${decision.displayBadge})`);

    // Telemetry activity id mirrors the task id so abort/recover can be routed.
    const activityId = task.taskId;
    let activityStarted = false;
    let chosenProviderId: string | undefined;
    let chosenModelId: string | undefined;
    let lastUsage: { input: number; output: number; cached?: number; reasoning?: number } | undefined;
    let lastCostUsd: number | undefined;
    let lastCostCny: number | undefined;
    let lastCreditsSpent: number | undefined;

    const beginTelemetry = (providerId: string, modelId: string): void => {
      if (!this.telemetry || activityStarted) return;
      const checkpoint: SubagentCheckpoint = {
        providerId,
        modelId,
        ...(request.thinking_level ? { thinkingLevel: request.thinking_level } : {}),
        ...(request.session_id ? { sessionId: request.session_id } : {}),
        prompt: request.prompt,
        ...(request.cwd ? { cwd: request.cwd } : {}),
        savedAt: this.now(),
      };
      this.telemetry.beginActivity({
        id: activityId,
        source: 'hub_mcp',
        providerId,
        modelId,
        checkpoint,
      });
      activityStarted = true;
    };

    const runBody = async (): Promise<TaskResult> => {
      const effectiveTierId = request.tier ?? decision.tier;
      const tierConfig =
        (effectiveTierId ? initialConfigs.tiers.tiers[effectiveTierId] : undefined) ??
        (effectiveTierId
          ? initialConfigs.tiers.tiers[normalizeLockedTarget(effectiveTierId)]
          : undefined);
      const fallbackOn = tierConfig?.fallback_on ?? DEFAULT_FALLBACK_ON;
      const timeoutMs = tierConfig?.timeout_ms;

      const selected: Candidate[] = plan.candidates.map((c) => ({
        nodeKey: c.nodeKey,
        provider: c.provider,
        model: c.model,
        ...(c.warning ? { warning: c.warning } : {}),
        ...(c.workbuddySource ? { workbuddySource: c.workbuddySource } : {}),
      }));

      const seenCandidates = new Set<string>();
      const candidates: Candidate[] = [];
      for (const candidate of selected) {
        if (!candidate || !candidate.provider || !candidate.model) continue;
        const sourceId =
          (candidate.workbuddySource ? normalizeWorkbuddySourceId(candidate.workbuddySource) : undefined) ??
          this.resolveSourceIdForProvider(candidate.provider, candidate.provider.id);
        const key = sourceId ? `${sourceId}:${candidate.model.id}` : candidate.nodeKey;
        if (seenCandidates.has(key)) continue;
        seenCandidates.add(key);
        candidates.push(candidate);
        if (candidates.length >= MAX_RELAY_CANDIDATES) break;
      }
      if (!candidates.length) {
        throw new TaskManagerError('NO_CANDIDATES', `No eligible provider for target "${target}".`, {
          status: 422,
          details: buildErrorDetails({ target }),
        });
      }

      let lastError: unknown;

      for (let index = 0; index < candidates.length; index += 1) {
        if (controller.signal.aborted) {
          if (lastError !== undefined) throw lastError;
          throw new CliSubagentError('ABORTED', 'Task aborted.');
        }

        const candidate = candidates[index];
        const freshState = this.store.getState();
        const freshConfigs = this.store.getConfigs();
        const freshProvider =
          freshConfigs.providers.providers.find((p) => p.id === candidate.provider.id) ??
          this.findDecisionProvider(freshConfigs.providers.providers, candidate.provider.id) ??
          candidate.provider;
        const resolvedSourceId =
          this.resolveSourceIdForProvider(freshProvider, freshProvider.id) ??
          (candidate.workbuddySource ? normalizeWorkbuddySourceId(candidate.workbuddySource) : undefined) ??
          this.resolveSourceIdForProvider(candidate.provider, candidate.provider.id);
        const candidateIsCli =
          Boolean(resolvedSourceId) ||
          freshProvider.driver === 'cli_subagent' ||
          normalizeWorkbuddySourceId(freshProvider.id) !== null;
        const effectiveSourceId: WorkbuddySourceId | undefined = candidateIsCli
          ? (resolvedSourceId ?? WORKBUDDY_SOURCE_CN)
          : undefined;
        const nodeKey = `${freshProvider.id}:${candidate.model.id}`;
        const modelWindow = candidateWindow(candidate);
        if (contextWindowFloor !== undefined && modelWindow <= contextWindowFloor) {
          const reason = `skipped: ${nodeKey} (context_window_too_small)`;
          this.log(task.taskId, reason);
          skippedReasons.push(reason);
          continue;
        }

        const disabled =
          isProviderDisabled(freshState, freshProvider.id) ||
          (effectiveSourceId
            ? isWorkbuddySourceDisabled(freshState, effectiveSourceId, freshProvider.id)
            : false);
        if (disabled) {
          if (explicitSingleTarget) {
            throw new TaskManagerError(
              'NO_CANDIDATES',
              `Provider ${freshProvider.id} is disabled by user`,
              {
                status: 422,
                details: buildErrorDetails({
                  failed_candidate: nodeKey,
                  failure_kind: 'provider_disabled',
                }),
              },
            );
          }
          const reason = `skipped: ${nodeKey} (provider_disabled)`;
          this.log(task.taskId, reason);
          skippedReasons.push(reason);
          continue;
        }

        if (!explicitSingleTarget) {
          if (candidateIsCli) {
            if (!this.cliReady) {
              const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (cli_not_configured)`;
              this.log(task.taskId, reason);
              skippedReasons.push(reason);
              continue;
            }
            if (effectiveSourceId && isWorkbuddySourceUnavailable(freshState, effectiveSourceId)) {
              const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (source_unavailable)`;
              this.log(task.taskId, reason);
              skippedReasons.push(reason);
              continue;
            }
            const checkNow = this.now();
            const routeModels = this.getWorkbuddyRoutingModels(checkNow);
            const routeMeta = effectiveSourceId
              ? findWorkbuddyRoutingModel(candidate.model.id, routeModels, effectiveSourceId)
              : undefined;
            if (effectiveSourceId && isWorkbuddyFreeQuotaExhausted(routeMeta, checkNow)) {
              const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (free_quota_exhausted)`;
              this.log(task.taskId, reason);
              skippedReasons.push(reason);
              continue;
            }
            const checkDriver = effectiveSourceId ? this.getWorkbuddyDriver(effectiveSourceId) : undefined;
            const driverCooling =
              checkDriver &&
              typeof (checkDriver as { isModelCoolingDown?: (id: string, now?: number) => boolean })
                .isModelCoolingDown === 'function' &&
              (checkDriver as { isModelCoolingDown: (id: string, now?: number) => boolean }).isModelCoolingDown(
                candidate.model.id,
                checkNow,
              );
            if (
              driverCooling ||
              isWorkbuddyNodeCoolingDown(
                freshState,
                freshProvider.id,
                effectiveSourceId,
                nodeKey,
                checkNow,
              )
            ) {
              const reason = `skipped: ${effectiveSourceId}:${candidate.model.id} (cooldown)`;
              this.log(task.taskId, reason);
              skippedReasons.push(reason);
              continue;
            }
          }
        }

        if (candidateIsCli && effectiveSourceId && this.cliReady) {
          const sourceId = effectiveSourceId;
          const wb = resolveWorkbuddySourceState(freshState, sourceId) ?? freshState.workbuddy;
          const driver = this.getWorkbuddyDriver(sourceId);
          const manager = this.getWorkbuddyModelsManager(sourceId);
          const edition = editionForSourceId(sourceId);
          const resetTimezone = this.resolveResetTimezone(sourceId, freshState, freshProvider, manager);
          const profileDir = this.hubDir ? getWorkbuddyProfileDir(this.hubDir, sourceId) : undefined;
          const cliModel =
            candidate.model.id || decision.modelId || request.workbuddy_model || wb.selectedModel || 'workbuddy-default';
          const permissionMode =
            normalizeWorkbuddyPermissionMode(request.permission_mode) ??
            normalizeWorkbuddyPermissionMode(wb.permissionMode) ??
            'acceptEdits';
          const attemptNow = this.now();
          const attemptRoutingModels = this.getWorkbuddyRoutingModels(attemptNow);
          const wbModelMeta = findWorkbuddyRoutingModel(cliModel, attemptRoutingModels, sourceId);
          const isFreeModel = wbModelMeta
            ? wbModelMeta.multiplier === 0 ||
              wbModelMeta.badge === 'free_now' ||
              Boolean((wbModelMeta as { freeQuota?: unknown } | undefined)?.freeQuota) ||
              wbModelMeta.freeQuotaMode !== undefined
            : sourceId === WORKBUDDY_SOURCE_CN
              ? cliModel === 'Hy4 flash' || cliModel === 'Deepseek-V4.1-Flash'
              : false;
          const explicitWorkbuddyLock =
            !freshState.routing.allowAgentPickEngine ||
            explicitLock ||
            explicitSingleTarget ||
            cliSingleLock ||
            Boolean(request.workbuddy_model) ||
            Boolean(request.engine && this.isCliTarget(request.engine));
          const modelExhaustedNow =
            wbModelMeta?.exhaustedToday === true &&
            (!wbModelMeta.resetAt ||
              !Number.isFinite(Date.parse(wbModelMeta.resetAt)) ||
              attemptNow < Date.parse(wbModelMeta.resetAt));
          const lockWarning = explicitSingleTarget
            ? decision.warning ??
              candidate.warning ??
              (modelExhaustedNow && explicitWorkbuddyLock ? 'free_quota_exhausted_override' : undefined)
            : candidate.warning ??
              (modelExhaustedNow && explicitWorkbuddyLock ? 'free_quota_exhausted_override' : undefined);

          if (lockWarning) {
            this.log(task.taskId, `warning: ${lockWarning} ${sourceId}:${cliModel}`);
            this.store.emitFlash({
              kind: 'warning',
              text: `WorkBuddy explicit lock warning (${lockWarning}) for ${sourceId}:${cliModel}`,
              provider: 'workbuddy',
              providerId: sourceId,
              sourceId,
              edition,
              model: cliModel,
            });
          }

          chosenProviderId = sourceId;
          chosenModelId = cliModel;
          beginTelemetry(sourceId, cliModel);
          triedCandidates.push(nodeKey);
          this.log(task.taskId, `attempt: ${sourceId}:${cliModel} (cli)`);
          const compactionConfig = this.getEffectiveCompaction(request.compaction);

          let attemptSessionId: string | undefined = request.session_id;
          try {
            const cliResult = await this.runCliTask({
              prompt: request.prompt,
              ...(context ? { context } : {}),
              ...(request.cwd ? { cwd: request.cwd } : {}),
              ...(cliModel ? { model: cliModel } : {}),
              permissionMode,
              ...(wb.maxTurns > 0 ? { maxTurns: wb.maxTurns } : {}),
              ...(request.session_id ? { resumeSessionId: request.session_id } : {}),
              ...(wb.creditFuseLimit > 0 ? { creditFuseLimit: wb.creditFuseLimit } : {}),
              ...(timeoutMs ? { timeoutMs } : {}),
              compaction: compactionConfig,
              signal: controller.signal,
              ...(this.cliBinary ? { binary: this.cliBinary } : {}),
              sourceId,
              edition,
              resetTimezone,
              ...(profileDir ? { profileDir } : {}),
              ...(this.hubDir ? { hubDir: this.hubDir } : {}),
              onProgress: (info) => {
                const t = info.totals;
                const cacheHit = t.cached > 0 ? t.cached : undefined;
                const cacheMiss =
                  cacheHit !== undefined ? Math.max(0, t.input - cacheHit) : undefined;
                this.telemetry?.updateActivity(activityId, {
                  inputTokens: t.input,
                  outputTokens: t.output,
                  ...(cacheHit !== undefined ? { cacheHitTokens: cacheHit } : {}),
                  ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
                  totalTokens: t.input + t.output,
                });
                if (info.sessionId) {
                  attemptSessionId = info.sessionId;
                  this.patchTask(task.taskId, { sessionId: info.sessionId });
                }
              },
            });

            const usage = {
              input: cliResult.usage.input,
              output: cliResult.usage.output,
              ...(cliResult.usage.cached > 0 ? { cached: cliResult.usage.cached } : {}),
              ...(cliResult.usage.reasoning > 0 ? { reasoning: cliResult.usage.reasoning } : {}),
            };
            lastUsage = usage;

            const creditsUsed = cliResult.usage.creditsUsed;
            const quotaWithLedger = this.quota as unknown as {
              recordWorkbuddyJsonlUsage?: (
                profileDir: string,
                sessionId: string | undefined,
                sourceId?: string,
              ) => {
                summary: { totals: { actualCredits: number } };
                result: { creditSource: string };
              };
            };
            const ledgerSessionId = cliResult.sessionId || attemptSessionId || request.session_id;
            if (ledgerSessionId) attemptSessionId = ledgerSessionId;
            const ledgerOutcome =
              profileDir && typeof quotaWithLedger.recordWorkbuddyJsonlUsage === 'function'
                ? quotaWithLedger.recordWorkbuddyJsonlUsage(profileDir, ledgerSessionId, sourceId)
                : undefined;
            const ledgerUsed = ledgerOutcome?.result.creditSource === 'jsonl_ledger';
            const effectiveCreditsUsed = ledgerUsed
              ? (ledgerOutcome?.summary.totals.actualCredits ?? 0)
              : creditsUsed;
            if (effectiveCreditsUsed > 0) {
              lastCreditsSpent = effectiveCreditsUsed;
            } else if (cliResult.usage.costUsd > 0) {
              lastCostUsd = cliResult.usage.costUsd;
            }
            const resolvedModel = cliModel || cliResult.model;
            if (!ledgerUsed) {
              this.quota.recordWorkbuddyCredits(
                creditsUsed,
                cliResult.freeQuota
                  ? {
                      freeQuota: {
                        remainingPercent: cliResult.freeQuota.remainingPercent,
                        ...(cliResult.freeQuota.used !== undefined
                          ? { used: cliResult.freeQuota.used }
                          : {}),
                        ...(cliResult.freeQuota.limit !== undefined
                          ? { limit: cliResult.freeQuota.limit }
                          : {}),
                      },
                    }
                  : undefined,
                sourceId,
              );
              if (creditsUsed > 0) {
                driver.deductPackageCredits(creditsUsed);
              }
            }
            driver.recordDailyUsage({
              inputTokens: cliResult.usage.input,
              cacheReadTokens: cliResult.usage.cached,
              cacheWriteTokens: cliResult.usage.cacheWrite ?? 0,
              outputTokens: cliResult.usage.output,
              estimatedCreditsSpent: ledgerUsed ? 0 : creditsUsed,
            });
            driver.healCredentialHealth();

            // Contract UI v3.4 §1 — dual-signal decoupled free-quota accounting.
            if (cliResult.freeQuotaFieldEntries?.length) {
              driver.recordFreeQuotaFieldEntries('stream_json', cliResult.freeQuotaFieldEntries);
            }
            const freeQuotaRun = driver.recordFreeQuotaRun(
              resolvedModel,
              {
                creditsUsed,
                requests: 1,
                inputTokens: cliResult.usage.input,
                cacheReadTokens: cliResult.usage.cached,
                outputTokens: cliResult.usage.output,
                isFreeModel,
              },
              this.now(),
            );
            if (cliResult.serverFreeQuota) {
              driver.applyFreeQuotaServerExtraction(
                resolvedModel,
                cliResult.serverFreeQuota,
                this.now(),
              );
            }

            const spent =
              effectiveCreditsUsed > 0
                ? `${Number.isInteger(effectiveCreditsUsed) ? effectiveCreditsUsed : effectiveCreditsUsed.toFixed(2)} credits`
                : cliResult.usage.costUsd > 0
                  ? `$${cliResult.usage.costUsd.toFixed(4)}`
                  : '0 credits';
            const sessionId = cliResult.sessionId || attemptSessionId || request.session_id || randomUUID();
            const compactionCount = Math.max(0, Math.floor(cliResult.compactionCount ?? 0));
            const savedTokensEst = Math.max(0, Math.floor(cliResult.savedTokensEst ?? 0));
            if (compactionCount > 0) {
              this.log(task.taskId, `compaction: count=${compactionCount} saved~${savedTokensEst} tokens`);
            }

            if (freeQuotaRun?.signal === 'credit_fallback_detected') {
              // Temporary daily fallback: kick out of today's free_first, never strip free_now.
              this.log(task.taskId, `free-quota: credit_fallback_detected (${resolvedModel})`);
              this.store.emitFlash({
                kind: 'fallback',
                text: `free_quota_exhausted_fallback (${resolvedModel})`,
                provider: 'workbuddy',
                providerId: sourceId,
                sourceId,
                edition,
                model: resolvedModel,
              });
            } else if (freeQuotaRun?.signal === 'multiplier_drift') {
              const drift = manager?.verifyMultiplierDrift(resolvedModel, creditsUsed);
              if (drift?.drifted) {
                this.store.emitFlash({
                  kind: 'warning',
                  text: drift.reason ?? `Multiplier drift detected for ${resolvedModel}`,
                  provider: 'workbuddy',
                  providerId: sourceId,
                  sourceId,
                  edition,
                  model: resolvedModel,
                });
              }
            }

            const final: TaskResult = {
              taskId: task.taskId,
              text: cliResult.text,
              metaLine: '',
              provider: sourceId,
              model: resolvedModel,
              spent,
              tokens: usage,
              sessionId,
              ...(lockWarning ? { warning: lockWarning } : {}),
              compactionCount,
              savedTokensEst,
            };
            final.metaLine = metaFooter(final);
            this.patchTask(task.taskId, {
              status: 'completed',
              provider: sourceId,
              model: resolvedModel,
              spent,
              spentCredits: effectiveCreditsUsed,
              creditSource: ledgerUsed ? 'jsonl_ledger' : 'jsonl_missing',
              tokens: usage,
              sessionId,
              compactionCount,
              savedTokensEst,
              endedAt: iso(this.now()),
            });
            this.log(task.taskId, `completed: ${sourceId}:${resolvedModel} spent=${spent}`);
            return final;
          } catch (error) {
            if (error instanceof CliSubagentError) {
              const quotaWithLedger = this.quota as unknown as {
                recordWorkbuddyJsonlUsage?: (
                  profileDir: string,
                  sessionId: string | undefined,
                  sourceId?: string,
                ) => {
                  summary: { totals: { actualCredits: number } };
                  result: { creditSource: string };
                };
              };
              const errSessionId = error.sessionId || attemptSessionId || request.session_id;
              if (errSessionId) attemptSessionId = errSessionId;
              const ledgerOutcomeErr =
                profileDir && typeof quotaWithLedger.recordWorkbuddyJsonlUsage === 'function'
                  ? quotaWithLedger.recordWorkbuddyJsonlUsage(profileDir, errSessionId, sourceId)
                  : undefined;
              const ledgerUsedErr = ledgerOutcomeErr?.result.creditSource === 'jsonl_ledger';
              if (!ledgerUsedErr && error.usage && error.usage.creditsUsed > 0) {
                this.quota.recordWorkbuddyCredits(error.usage.creditsUsed, undefined, sourceId);
              }
              if (ledgerUsedErr) {
                const ledgerErrCredits = ledgerOutcomeErr?.summary.totals.actualCredits ?? 0;
                if (ledgerErrCredits > 0) lastCreditsSpent = ledgerErrCredits;
                this.patchTask(task.taskId, {
                  ...(errSessionId ? { sessionId: errSessionId } : {}),
                  creditSource: 'jsonl_ledger',
                  spentCredits: ledgerErrCredits,
                  spent: `${Number.isInteger(ledgerErrCredits) ? ledgerErrCredits : ledgerErrCredits.toFixed(2)} credits`,
                });
              } else {
                this.patchTask(task.taskId, {
                  ...(errSessionId ? { sessionId: errSessionId } : {}),
                  creditSource: 'jsonl_missing',
                });
              }
              const errNow = this.now();
              const errExtraction =
                error.freeQuotaExtraction ??
                extractServerFreeQuotaFromText(error.message || '', {
                  source: 'error_text',
                  modelId: cliModel,
                  nowMs: errNow,
                  resetTimezone,
                });
              if (error.freeQuotaFieldEntries?.length) {
                driver.recordFreeQuotaFieldEntries('error_text', error.freeQuotaFieldEntries);
              }
              if (errExtraction) {
                const hardLimitRun = driver.recordFreeQuotaHardLimit(cliModel, errExtraction, {
                  nowMs: errNow,
                  isFreeModel,
                  ...(error.usage
                    ? {
                        usage: {
                          requests: 1,
                          inputTokens: error.usage.input,
                          cacheReadTokens: error.usage.cached,
                          outputTokens: error.usage.output,
                        },
                      }
                    : {}),
                });
                if (hardLimitRun?.signal === 'hard_limit_error') {
                  this.log(task.taskId, `free-quota: hard_limit_error (${cliModel})`);
                  this.store.emitFlash({
                    kind: 'warning',
                    text: `free-quota hard_limit_error (${cliModel})`,
                    provider: 'workbuddy',
                    providerId: sourceId,
                    sourceId,
                    edition,
                    model: cliModel,
                  });
                }
              }
              if (error.usage) {
                lastUsage = {
                  input: error.usage.input,
                  output: error.usage.output,
                  ...(error.usage.cached > 0 ? { cached: error.usage.cached } : {}),
                  ...(error.usage.reasoning > 0 ? { reasoning: error.usage.reasoning } : {}),
                };
              }
              if (error.code === 'CREDIT_FUSE_TRIPPED') {
                this.store.emitFlash({
                  kind: 'fuse',
                  text: error.message,
                  provider: 'workbuddy',
                  providerId: sourceId,
                  sourceId,
                  edition,
                  model: cliModel,
                });
              }
              if (error.errorCategory === 'auth_expired' || error.code === 'AUTH_ERROR') {
                this.recordWorkbuddyAuthFailure(sourceId, {
                  state: 'auth_expired',
                  verifiedAt: null,
                  lastAuthError: error.message,
                  lastErrorCode: error.code,
                });
                driver.pauseCredentialHealth(error.message, error.code);
              } else if (
                error.errorCategory === 'account_restricted' ||
                error.code === 'ACCOUNT_RESTRICTED'
              ) {
                const restrictedCode: string | number =
                  /\b11140\b/.test(error.message ?? '') || String(error.code) === '11140'
                    ? 11140
                    : error.code;
                this.recordWorkbuddyAuthFailure(sourceId, {
                  state: 'account_restricted',
                  verifiedAt: null,
                  lastAuthError: error.message,
                  lastErrorCode: restrictedCode,
                });
                driver.pauseCredentialHealth(error.message, restrictedCode);
              } else if (error.errorCategory === 'pro_required') {
                driver.setModelCooldown(cliModel, 24 * 3600_000, 'pro_required');
              } else if (error.errorCategory === 'model_rate_limited') {
                driver.setModelCooldown(cliModel, 10 * 60_000, 'model_rate_limited');
              }
            }
            if (!controller.signal.aborted) {
              const status = errorStatus(error);
              this.telemetry?.recordProviderError(activityId, {
                ...(status !== undefined ? { status } : {}),
                message: error instanceof Error ? error.message : String(error),
                ...(isFatalError(error) ? { fatal: true } : {}),
              });
            }
            if (
              controller.signal.aborted ||
              (error instanceof CliSubagentError &&
                (error.code === 'ABORTED' || error.code === 'CREDIT_FUSE_TRIPPED'))
            ) {
              throw error;
            }
            const terminal = classifyTerminalTaskError(error);
            if (terminal) {
              this.log(task.taskId, `fail-fast: ${terminal.kind} (${nodeKey})`);
              throw new TaskManagerError(terminal.code, terminal.message, {
                status: 422,
                details: buildErrorDetails({
                  failed_candidate: nodeKey,
                  failure_kind: terminal.kind,
                }),
              });
            }
            const { kind, retryAfterSec } = classifyFallbackError(error);
            if (kind === 'context') {
              const failedWindow = candidateWindow(candidate);
              contextWindowFloor = Math.max(contextWindowFloor ?? 0, failedWindow);
              contextFailure = { nodeKey, contextWindow: failedWindow };
              lastError = error;
              const hasLarger = candidates
                .slice(index + 1)
                .some((next) => candidateWindow(next) > contextWindowFloor!);
              if (!hasLarger) {
                this.log(task.taskId, `fail-fast: context_too_large (${nodeKey}, window=${failedWindow})`);
                throw contextTooLargeError(contextFailure);
              }
              this.log(
                task.taskId,
                `context escalation: ${nodeKey} (window=${failedWindow}) -> larger window only`,
              );
              this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
              continue;
            }
            if (explicitSingleTarget || !shouldFallback(kind, fallbackOn)) throw error;
            lastError = error;
            const cooldownKey = nodeKey;
            const until = iso(this.now() + (retryAfterSec ?? 60) * 1000);
            this.store.setCooldown(cooldownKey, {
              until,
              reason: kind,
              ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
            });
            this.store.emitFlash({
              kind: 'fallback',
              text: `Cooling down ${cooldownKey} (${kind})`,
              provider: cooldownKey.split(':')[0],
              providerId: sourceId,
              sourceId,
              edition,
            });
            this.log(task.taskId, `cooldown: ${cooldownKey} (${kind})`);
            this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
            const next = candidates[index + 1];
            if (next && !controller.signal.aborted) {
              const nextSource =
                (next.workbuddySource ? normalizeWorkbuddySourceId(next.workbuddySource) : undefined) ??
                this.resolveSourceIdForProvider(next.provider, next.provider.id);
              this.store.emitFlash({
                kind: 'fallback',
                text: `Fallback ${cooldownKey} -> ${next.nodeKey} (${kind})`,
                provider: nextSource ?? next.provider.id,
                ...(nextSource
                  ? {
                      providerId: nextSource,
                      sourceId: nextSource,
                      edition: editionForSourceId(nextSource),
                    }
                  : {}),
                model: next.model.id,
              });
              this.log(task.taskId, `fallback: ${cooldownKey} -> ${next.nodeKey} (${kind})`);
              this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
              continue;
            }
            throw error;
          }
        }

        // ---- API provider candidate branch ----
        triedCandidates.push(nodeKey);
        this.log(task.taskId, `attempt: ${nodeKey}`);
        chosenProviderId = freshProvider.id;
        chosenModelId = candidate.model.id;
        if (candidate.warning) {
          this.log(task.taskId, `warning: ${candidate.warning} ${nodeKey}`);
          this.store.emitFlash({
            kind: 'warning',
            text: `WorkBuddy explicit lock warning (${candidate.warning}) for ${nodeKey}`,
            provider: freshProvider.id,
            model: candidate.model.id,
          });
        }
        beginTelemetry(freshProvider.id, candidate.model.id);
        const compactionConfig = this.getEffectiveCompaction(request.compaction);
        try {
          const apiKey = resolveProviderApiKey(freshProvider, this.resolveDeps);
          if (!apiKey) throw new ApiAgentError('config', `Provider ${freshProvider.id} has no API key.`);
          const apiResult = await runApiAgentTask({
            provider: freshProvider,
            model: candidate.model,
            apiKey,
            prompt: request.prompt,
            ...(context ? { context } : {}),
            ...(request.messages ? { messages: request.messages } : {}),
            compaction: compactionConfig,
            ...(this.summarize ? { summarize: this.summarize } : {}),
            injectReturnDirective: true,
            ...(request.thinking_level ? { thinkingLevel: request.thinking_level } : {}),
            signal: controller.signal,
            ...(timeoutMs ? { timeoutMs } : {}),
            ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
          });
          const usage = apiResult.usage ?? { input: 0, output: 0 };
          lastUsage = usage;
          const spent = formatSpent(freshProvider.id, candidate.model, usage.input, usage.output);
          const rawCostUsd =
            ((candidate.model.price_per_1m_in ?? 0) * usage.input +
              (candidate.model.price_per_1m_out ?? 0) * usage.output) /
            1_000_000;
          if (Number.isFinite(rawCostUsd) && rawCostUsd > 0 && candidate.model.is_free !== true) {
            const quotaCurrency = this.store
              .getState()
              .quotas[freshProvider.id]?.currency?.toUpperCase();
            const providerIdLower = freshProvider.id.toLowerCase();
            const isCny =
              quotaCurrency === 'CNY' || quotaCurrency === 'RMB'
                ? true
                : quotaCurrency === 'USD'
                  ? false
                  : providerIdLower === 'deepseek' || providerIdLower.startsWith('deepseek');
            if (isCny) lastCostCny = rawCostUsd * USD_TO_CNY;
            else lastCostUsd = rawCostUsd;
          }
          this.quota.recordUsage(freshProvider.id, candidate.model, usage.input, usage.output);

          const cacheHit = typeof usage.cached === 'number' ? usage.cached : undefined;
          const cacheMiss =
            cacheHit !== undefined ? Math.max(0, usage.input - cacheHit) : undefined;
          this.telemetry?.updateActivity(activityId, {
            inputTokens: usage.input,
            outputTokens: usage.output,
            ...(cacheHit !== undefined ? { cacheHitTokens: cacheHit } : {}),
            ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
          });

          const sessionId = request.session_id ?? randomUUID();
          const compactionCount = Math.max(0, Math.floor(apiResult.compactionCount ?? 0));
          const savedTokensEst = Math.max(0, Math.floor(apiResult.savedTokensEst ?? 0));
          if (compactionCount > 0) {
            this.log(
              task.taskId,
              `compaction: count=${compactionCount} saved~${savedTokensEst} tokens`,
            );
          }
          const final: TaskResult = {
            taskId: task.taskId,
            text: apiResult.text,
            metaLine: '',
            provider: freshProvider.id,
            model: apiResult.model,
            spent,
            tokens: usage,
            sessionId,
            compactionCount,
            savedTokensEst,
          };
          final.metaLine = metaFooter(final);
          this.patchTask(task.taskId, {
            status: 'completed',
            provider: freshProvider.id,
            model: apiResult.model,
            spent,
            tokens: usage,
            sessionId,
            compactionCount,
            savedTokensEst,
            endedAt: iso(this.now()),
          });
          this.log(task.taskId, `completed: ${nodeKey} spent=${spent}`);
          return final;
        } catch (error) {
          const status = errorStatus(error);
          this.telemetry?.recordProviderError(activityId, {
            ...(status !== undefined ? { status } : {}),
            message: error instanceof Error ? error.message : String(error),
            ...(isFatalError(error) ? { fatal: true } : {}),
          });
          if (controller.signal.aborted) throw error;
          const terminal = classifyTerminalTaskError(error);
          if (terminal) {
            this.log(task.taskId, `fail-fast: ${terminal.kind} (${nodeKey})`);
            throw new TaskManagerError(terminal.code, terminal.message, {
              status: 422,
              details: buildErrorDetails({
                failed_candidate: nodeKey,
                failure_kind: terminal.kind,
              }),
            });
          }
          const { kind, retryAfterSec } = classifyFallbackError(error);
          if (kind === 'context') {
            const failedWindow = candidateWindow(candidate);
            contextWindowFloor = Math.max(contextWindowFloor ?? 0, failedWindow);
            contextFailure = { nodeKey, contextWindow: failedWindow };
            lastError = error;
            const hasLarger = candidates
              .slice(index + 1)
              .some((next) => candidateWindow(next) > contextWindowFloor!);
            if (!hasLarger) {
              this.log(task.taskId, `fail-fast: context_too_large (${nodeKey}, window=${failedWindow})`);
              throw contextTooLargeError(contextFailure);
            }
            this.log(
              task.taskId,
              `context escalation: ${nodeKey} (window=${failedWindow}) -> larger window only`,
            );
            this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
            continue;
          }
          if (!shouldFallback(kind, fallbackOn)) throw error;
          lastError = error;
          const cooldownKey = nodeKey;
          const until = iso(this.now() + (retryAfterSec ?? 60) * 1000);
          this.store.setCooldown(cooldownKey, {
            until,
            reason: kind,
            ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
          });
          this.store.emitFlash({
            kind: 'fallback',
            text: `Cooling down ${cooldownKey} (${kind})`,
            provider: cooldownKey.split(':')[0],
          });
          this.log(task.taskId, `cooldown: ${cooldownKey} (${kind})`);
          this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
          const next = candidates[index + 1];
          if (next && !controller.signal.aborted) {
            this.store.emitFlash({
              kind: 'fallback',
              text: `Fallback ${cooldownKey} -> ${next.nodeKey} (${kind})`,
              provider: next.provider.id,
              model: next.model.id,
            });
            this.log(task.taskId, `fallback: ${cooldownKey} -> ${next.nodeKey} (${kind})`);
            this.telemetry?.updateActivity(activityId, { retryIncrement: 1 });
            continue;
          }
          throw error;
        }
      }

      if (lastError !== undefined) {
        if (contextFailure && classifyFallbackError(lastError).kind === 'context') {
          throw contextTooLargeError(contextFailure);
        }
        throw lastError;
      }
      const detail = skippedReasons.length ? ` (${skippedReasons.join('; ')})` : '';
      throw new TaskManagerError(
        'NO_CANDIDATES',
        `No eligible provider for target "${target}".${detail}`,
        { status: 422, details: buildErrorDetails({ target }) },
      );
    };

    try {
      const result = request.cwd ? await this.lock.withLock(request.cwd, runBody, { signal: controller.signal }) : await runBody();

      const usage = lastUsage ?? { input: 0, output: 0 };
      const cacheHit = typeof usage.cached === 'number' ? usage.cached : undefined;
      const cacheMiss = cacheHit !== undefined ? Math.max(0, usage.input - cacheHit) : undefined;
      const totalTokens = usage.input + usage.output;
      const endedAt = this.now();
      const startedAt = Date.parse(task.startedAt);
      const elapsedSec = Number.isFinite(startedAt) ? (endedAt - startedAt) / 1000 : 0;
      const tokensPerSec = elapsedSec > 0 && usage.output > 0 ? usage.output / elapsedSec : undefined;

      this.telemetry?.endActivity(activityId, {
        status: 'completed',
        inputTokens: usage.input,
        outputTokens: usage.output,
        ...(cacheHit !== undefined ? { cacheHitTokens: cacheHit } : {}),
        ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
        totalTokens,
      });

      if (chosenProviderId) {
        this.analytics?.record({
          providerId: chosenProviderId,
          timestamp: endedAt,
          ...(cacheHit !== undefined ? { inputCacheHit: cacheHit } : {}),
          ...(cacheMiss !== undefined ? { inputCacheMiss: cacheMiss } : {}),
          inputTokens: usage.input,
          outputTokens: usage.output,
          requests: 1,
          ...(tokensPerSec !== undefined ? { tokensPerSec } : {}),
          ...(lastCostUsd !== undefined ? { costUsd: lastCostUsd } : {}),
          ...(lastCostCny !== undefined ? { costCny: lastCostCny } : {}),
          ...(lastCreditsSpent !== undefined ? { creditsSpent: lastCreditsSpent } : {}),
        });
        if (chosenProviderId === 'deepseek') {
          try {
            this.onDeepseekUsage?.({
              model: result.model,
              inputTokens: usage.input,
              outputTokens: usage.output,
              ...(cacheHit !== undefined ? { cacheHitTokens: cacheHit } : {}),
              ...(cacheMiss !== undefined ? { cacheMissTokens: cacheMiss } : {}),
              ...(typeof usage.reasoning === 'number' ? { reasoningTokens: usage.reasoning } : {}),
            });
          } catch {
            /* usage callback must not break task completion */
          }
        }
      }

      return result;
    } catch (error) {
      const aborted = controller.signal.aborted;
      const message = error instanceof Error ? error.message : String(error);
      const errSessionId = error instanceof CliSubagentError ? error.sessionId : undefined;
      this.patchTask(task.taskId, {
        status: aborted ? 'aborted' : 'failed',
        error: message,
        ...(errSessionId ? { sessionId: errSessionId } : {}),
        endedAt: iso(this.now()),
      });
      this.log(task.taskId, `${aborted ? 'aborted' : 'failed'}: ${message}`);

      if (activityStarted) {
        const usage = lastUsage;
        this.telemetry?.endActivity(activityId, {
          status: aborted ? 'aborted' : 'failed',
          ...(usage ? { inputTokens: usage.input, outputTokens: usage.output } : {}),
          ...(usage && typeof usage.cached === 'number' ? { cacheHitTokens: usage.cached } : {}),
          ...(usage && typeof usage.cached === 'number'
            ? { cacheMissTokens: Math.max(0, usage.input - usage.cached) }
            : {}),
          errorMessage: message,
        });
      }
      if (error instanceof TaskManagerError) {
        if (!error.details) {
          throw new TaskManagerError(error.code, error.message, {
            ...(error.status !== undefined ? { status: error.status } : {}),
            details: buildErrorDetails(),
          });
        }
        throw error;
      }
      const rawDetails = (error as { details?: unknown } | null)?.details;
      const extraDetails =
        rawDetails && typeof rawDetails === 'object' && !Array.isArray(rawDetails)
          ? (rawDetails as Record<string, unknown>)
          : {};
      const rawCode = (error as { code?: unknown } | null)?.code;
      const code =
        typeof rawCode === 'string' && rawCode.trim()
          ? rawCode
          : error instanceof Error && error.name
            ? error.name
            : 'TASK_FAILED';
      const status = errorStatus(error);
      throw new TaskManagerError(code, message, {
        ...(status !== undefined ? { status } : {}),
        details: { ...buildErrorDetails(), ...extraDetails },
      });
    } finally {
      this.controllers.delete(task.taskId);
    }
  }

  runOffload(request: OffloadRequest): Promise<TaskResult> {
    return this.run('offload_fast_task', request);
  }

  runDelegate(request: DelegateRequest): Promise<TaskResult> {
    return this.run('delegate_heavy_subagent', request);
  }

  abortTask(taskId: string): { ok: boolean; taskId: string; status: string } {
    const controller = this.controllers.get(taskId);
    const task = this.store.getState().tasks.find((t) => t.taskId === taskId);
    if (!task) return { ok: false, taskId, status: 'unknown' };
    if (controller) {
      // Update the snapshot synchronously first so immediate reads never see 'running'.
      this.markAborted(taskId);
      controller.abort();
      return { ok: true, taskId, status: 'aborted' };
    }
    return { ok: false, taskId, status: task.status };
  }

  abortAll(): void {
    for (const [taskId, controller] of this.controllers) {
      this.markAborted(taskId);
      controller.abort();
    }
    this.controllers.clear();
  }
}
