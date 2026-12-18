/**
 * Fallback routing: token estimation, candidate selection, and sequential
 * execution with cooldown classification (Contract v1 §3; UI v3.3 §1.1).
 */
import type {
  HubState,
  ProviderConfig,
  ProviderModelSpec,
  ProvidersConfigFile,
  TiersConfigFile,
  WorkbuddySourceId,
} from './types';
import type { WorkbuddyRoutingModelsInput } from './costRouter';
import { resolveRoutingPlan } from './routingPlan';

export interface Candidate {
  nodeKey: string;
  provider: ProviderConfig;
  model: ProviderModelSpec;
  /** Explicit HUD lock warning flag (e.g. free_quota_exhausted_override). */
  warning?: string;
  /** Canonical WorkBuddy virtual source for WorkBuddy CLI candidates. */
  workbuddySource?: WorkbuddySourceId;
}

export interface SelectOptions {
  target: string;
  tier?: string;
  state: HubState;
  configs: { providers: ProvidersConfigFile; tiers: TiersConfigFile };
  visibleProviderIds: Set<string>;
  estimatedTokens: number;
  now?: number;
  /** Live WorkBuddy routing metadata: per-source map or legacy single snapshot. */
  workbuddyModels?: WorkbuddyRoutingModelsInput;
}

/** Rough token estimate: ~3.5 chars/token plus prior history tokens. */
export function estimateRequestTokens(prompt: string, context?: string, historyTokens?: number): number {
  return Math.ceil((prompt.length + (context?.length ?? 0)) / 3.5) + (historyTokens ?? 0);
}

/**
 * Build the ordered candidate list for a request via the unified routing plan
 * (Contract v1 §7.2). Disabled/cooldown/context/visibility filtering and
 * strategy ranking all live in `resolveRoutingPlan`.
 */
export function selectCandidates(options: SelectOptions): Candidate[] {
  const plan = resolveRoutingPlan(
    {
      channel: 'hub_mcp',
      engine: options.target,
      tier: options.tier,
      estimatedTokens: options.estimatedTokens,
      visibleProviderIds: options.visibleProviderIds,
      cliReady: true,
      workbuddyModels: options.workbuddyModels,
      now: options.now ?? Date.now(),
    },
    options.state,
    options.configs,
  );
  return plan.candidates.map((c) => ({
    nodeKey: c.nodeKey,
    provider: c.provider,
    model: c.model,
    ...(c.warning ? { warning: c.warning } : {}),
    ...(c.workbuddySource ? { workbuddySource: c.workbuddySource } : {}),
  }));
}

// ───────────────────────────── Error classification ─────────────────────────────

interface ErrorLike {
  status?: number;
  code?: string;
  name?: string;
  message?: string;
  retryAfterSec?: number;
}

/**
 * Classify an error into a canonical Contract v1 reason token. The returned
 * `kind` is always one of: '429' | '503' | 'timeout' | 'quota_exhausted' |
 * 'context' | 'error'.
 */
function classifyError(error: unknown): { kind: string; retryAfterSec?: number } {
  const e = (error ?? {}) as ErrorLike;
  const status = typeof e.status === 'number' ? e.status : undefined;
  const code = typeof e.code === 'string' ? e.code : '';
  const message = typeof e.message === 'string' ? e.message : '';
  const retryAfterSec = typeof e.retryAfterSec === 'number' ? e.retryAfterSec : undefined;

  if (code === 'quota_exhausted' || /quota[_ ]?exhausted|insufficient[_ ]?(balance|quota|credits)/i.test(message))
    return { kind: 'quota_exhausted', retryAfterSec };
  if (status === 429 || code === 'rate_limit' || /rate[_ ]?limit|too many requests/i.test(message))
    return { kind: '429', retryAfterSec };
  if (status === 503 || code === 'unavailable' || /service unavailable|overloaded/i.test(message))
    return { kind: '503', retryAfterSec };
  if (status === 408 || code === 'timeout' || e.name === 'AbortError' || /timed? ?out/i.test(message))
    return { kind: 'timeout', retryAfterSec };
  if (code === 'context' || /context (window|length)|too many tokens/i.test(message))
    return { kind: 'context', retryAfterSec };
  if (status !== undefined && status >= 500) return { kind: '503', retryAfterSec };
  return { kind: 'error', retryAfterSec };
}

/**
 * Canonical fallback tokens. Both contract tokens (`429`, `503`, `timeout`,
 * `quota_exhausted`) and human aliases (`rate_limit`, `quota`, `server_error`)
 * normalize to the same canonical key so matching is symmetric.
 */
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
  // `quota_exhausted` and `429` are commonly grouped.
  if (canonicalKind === 'quota_exhausted' && normalized.includes('429')) return true;
  return false;
}

export interface ExecuteOptions<T> {
  candidates: Candidate[];
  fallbackOn: string[];
  execute: (candidate: Candidate, index: number) => Promise<T>;
  onCooldown: (nodeKey: string, reason: string, retryAfterSec?: number) => void;
  onSwitch?: (fromNode: string, toCandidate: Candidate, reason: string) => void;
}

export interface ExecuteResult<T> {
  result: T;
  candidate: Candidate;
  attempts: Array<{ nodeKey: string; error?: string }>;
}

/**
 * Run candidates in order until one succeeds. On a fallback-eligible error the
 * node is cooled down and the next candidate is tried; otherwise the error is
 * rethrown immediately. Cooldown/switch callbacks receive the canonical
 * Contract v1 reason token.
 */
export async function executeWithFallback<T>(options: ExecuteOptions<T>): Promise<ExecuteResult<T>> {
  const { candidates, fallbackOn, execute, onCooldown, onSwitch } = options;
  const attempts: Array<{ nodeKey: string; error?: string }> = [];
  if (!candidates.length) throw new Error('No eligible candidates for request.');

  let lastError: unknown;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    try {
      const result = await execute(candidate, index);
      attempts.push({ nodeKey: candidate.nodeKey });
      return { result, candidate, attempts };
    } catch (error) {
      const { kind, retryAfterSec } = classifyError(error);
      const message = error instanceof Error ? error.message : String(error);
      attempts.push({ nodeKey: candidate.nodeKey, error: message });
      lastError = error;
      if (!shouldFallback(kind, fallbackOn)) throw error;
      onCooldown(candidate.nodeKey, kind, retryAfterSec);
      const next = candidates[index + 1];
      if (next && onSwitch) onSwitch(candidate.nodeKey, next, kind);
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}
