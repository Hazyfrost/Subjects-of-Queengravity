/**
 * Step 3 unified routing plan (Contract v1 §1–§4).
 * Pure TypeScript; zero I/O, zero Electron imports.
 *
 * Stages:
 *  1. Scope resolution (global lock → subagent lock → agent explicit → defaults)
 *  2. Hard eligibility gate + pool expansion + context budget
 *  3. Unified tuple comparator + provider priority diagnostics
 */
import type {
  HubState,
  HubToolName,
  PolicyDecision,
  ProviderConfig,
  ProviderModelSpec,
  ProvidersConfigFile,
  ThinkingLevel,
  TierConfig,
  TiersConfigFile,
  WorkbuddyRoutingModel,
  WorkbuddySourceId,
} from './types';
import {
  WORKBUDDY_LOW_COST_MAX_MULTIPLIER,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_IDS,
  WORKBUDDY_SOURCE_INTL,
  isProviderDisabled,
  nodeKey,
  normalizeLockedTarget,
  splitNodeKey,
} from './types';
import {
  blendedModelCost,
  findWorkbuddyModelOwnerSource,
  findWorkbuddyRoutingModel,
  isModelFree,
  isNodeCoolingDown,
  isWorkbuddyFreeQuotaExhausted,
  isWorkbuddyModelEligible,
  isWorkbuddyModelFree,
  isWorkbuddyNodeCoolingDown,
  isWorkbuddyProviderVisible,
  isWorkbuddySourceDisabled,
  isWorkbuddySourceEligible,
  orderedWorkbuddySourceIds,
  parseWorkbuddyActiveEntry,
  parseWorkbuddySentinelEntry,
  resolveWorkbuddyModelsForSource,
  resolveWorkbuddyProviderForSource,
  resolveWorkbuddySourceState,
  workbuddyFreeQuotaOverrideWarning,
  workbuddyModelSpec,
  workbuddySourceForProvider,
  workbuddySourceHasExpiringCredits,
  type WorkbuddyRoutingModelsInput,
} from './costRouter';
import { isWorkbuddyProviderId, normalizeWorkbuddySourceId } from './workbuddyProfiles';

// ───────────────────────────── Public types (§1) ─────────────────────────────

export interface RoutingConfigs {
  providers: ProvidersConfigFile;
  tiers: TiersConfigFile;
}

export type RoutingPlanChannel = 'hub_mcp' | 'native_subagent';

export type RoutingScopeSource =
  | 'global_lock'
  | 'subagent_lock'
  | 'agent_explicit'
  | 'subagent_default'
  | 'global_default';

export type RoutingStrategy =
  | 'single_target'
  | 'free_first'
  | 'free_then_cheap'
  | 'cheap_workhorse'
  | 'workbuddy_or_workhorse'
  | 'custom_tier';

export type RoutingRejectedCode =
  | 'POLICY_DISABLED'
  | 'NO_CANDIDATES'
  | 'CLI_NOT_CONFIGURED'
  | 'CONTEXT_TOO_LARGE';

export interface RoutingPlanRequest {
  channel: RoutingPlanChannel;
  tool?: HubToolName | 'research' | (string & {});
  subagentKey?: string;
  selector?: string;
  engine?: string;
  tier?: string;
  workbuddyModel?: string;
  estimatedTokens: number;
  visibleProviderIds?: Set<string>;
  cliReady?: boolean;
  workbuddyModels?: WorkbuddyRoutingModelsInput;
  now?: number;
  nativeTierFallbackMode?: 'passthrough_with_warning' | 'block';
}

export interface ScopeDecision {
  source: RoutingScopeSource;
  strategy: RoutingStrategy;
  target: string;
  tierId?: string;
  isExplicitLock: boolean;
  isExplicitSingleTarget: boolean;
  isCliSingleLock: boolean;
  requestedWorkbuddyModel?: string;
  thinkingLevel?: ThinkingLevel;
  ignoredArgs?: string[];
}

export interface Candidate {
  nodeKey: string;
  provider: ProviderConfig;
  model: ProviderModelSpec;
  warning?: string;
  reason?: string;
  workbuddySource?: WorkbuddySourceId;
}

export interface EligibleNode extends Candidate {
  canonicalProviderId: string;
  bucket: 0 | 1 | 2;
  costFamily: 'workbuddy' | 'api';
  nativeCost: number;
  chainIndex: number;
  pinOrder?: number;
  autoSwitched?: boolean;
  overwriteDefault?: boolean;
}

export interface RankedCandidate extends EligibleNode {
  costTier: 'free' | 'cheap';
  blendedCost: number;
  expiringSoon?: boolean;
}

export interface RoutingDecisionMeta extends PolicyDecision {
  scopeSource: RoutingScopeSource;
  rejectedCode?: RoutingRejectedCode;
  skipped: Array<{ nodeKey: string; reason: string }>;
}

export interface RoutingPlanResult {
  allowed: boolean;
  scope: ScopeDecision;
  decisionMeta: RoutingDecisionMeta;
  candidates: RankedCandidate[];
}

export interface ProviderPriorityDiagnostics {
  staleOrderIds: string[];
  disabledOrderIds: string[];
  activeOrderIds: string[];
  matchingCount: number;
}

export interface ProviderPriorityEffectiveStatus {
  active: boolean;
  state:
    | 'disabled'
    | 'active'
    | 'inactive_single_target_locked'
    | 'inactive_no_matching_providers';
  lockedTarget?: string;
  orderIds: string[];
  effectiveOrderIds: string[];
  staleOrderIds: string[];
  disabledOrderIds: string[];
  label: string;
}

export interface RankCandidatesOptions {
  preferExpiring?: boolean;
}

export interface BuildPlanCandidatesResult {
  scope: ScopeDecision;
  candidates: EligibleNode[];
  skipped: Array<{ nodeKey: string; reason: string }>;
  rejectedCode?: RoutingRejectedCode;
}

// ───────────────────────────── Internal extension types ─────────────────────────────

type ExtendedRouting = HubState['routing'] & {
  paidFamilyOrder?: 'workbuddy_first' | 'api_first';
  nativeTierFallbackMode?: 'passthrough_with_warning' | 'block';
};

type SubagentDefaultEntry = {
  strategy?: string;
  thinkingLevel?: ThinkingLevel;
};

type ExtendedHubState = HubState & {
  subagentDefaults?: Record<string, SubagentDefaultEntry>;
  subagentOverrides?: Record<
    string,
    { mode?: string; target?: string; thinkingLevel?: ThinkingLevel }
  >;
};

interface TargetClassification {
  strategy: RoutingStrategy;
  target: string;
  tierId?: string;
  isExplicitSingleTarget: boolean;
  isCliSingleLock: boolean;
}

interface ReasonHint {
  lockMode?: 'lock' | 'fixed';
  legacyOverride?: boolean;
  explicitTier?: string;
  explicitEngine?: string;
  explicitWorkbuddyModelOnly?: boolean;
}

interface ScopeResolution {
  scope: ScopeDecision;
  reasonHint: ReasonHint;
}

interface RawNode {
  provider: ProviderConfig;
  model: ProviderModelSpec;
  workbuddySource?: WorkbuddySourceId;
  meta?: WorkbuddyRoutingModel;
  chainIndex: number;
  pinOrder?: number;
  warning?: string;
  reason?: string;
  autoSwitched?: boolean;
  overwriteDefault?: boolean;
}

interface AcceptedPair {
  node: EligibleNode;
  raw: RawNode;
}

interface GateResult {
  accepted?: AcceptedPair;
  reject?: { code: RoutingRejectedCode; label: string };
}

const DEFAULT_CONFIGS: RoutingConfigs = {
  providers: { version: 1, providers: [] },
  tiers: { version: 1, tiers: {} },
};

const DEFAULT_STRATEGIES: ReadonlySet<string> = new Set([
  'free_first',
  'free_then_cheap',
  'cheap_workhorse',
]);

const DEFAULT_SUBAGENT_STRATEGIES: ReadonlySet<string> = new Set([
  'free_first',
  'free_then_cheap',
  'cheap_workhorse',
  'workbuddy_or_workhorse',
]);

const CLI_NOT_CONFIGURED_MESSAGE =
  'CLI_NOT_CONFIGURED: WorkBuddy CLI is not available. Install the `workbuddy` CLI or pick an API provider.';

// ───────────────────────────── Stage 3 helpers (§4) ─────────────────────────────

function workbuddyAliasCanonical(alias: string): string | null {
  switch (alias) {
    case 'workbuddy':
    case 'workbuddy_cli':
    case 'workbuddy-cn':
    case 'wb-cn':
    case 'cn':
      return WORKBUDDY_SOURCE_CN;
    case 'workbuddy-intl':
    case 'wb-intl':
    case 'intl':
      return WORKBUDDY_SOURCE_INTL;
    default:
      return null;
  }
}

/** Normalize ONLY WorkBuddy aliases/suffixes; all other provider ids stay exact. */
export function canonicalProviderId(providerId: string): string {
  if (typeof providerId !== 'string' || !providerId) return '';
  const colon = providerId.indexOf(':');
  const prefix = colon > 0 ? providerId.slice(0, colon) : providerId;
  const canonical = workbuddyAliasCanonical(prefix);
  if (canonical) return canonical;
  return providerId;
}

/** WorkBuddy source order honoring providerPriority, else fixed CN → INTL. */
export function getWorkbuddySourceOrder(state: HubState): WorkbuddySourceId[] {
  const base: WorkbuddySourceId[] = [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL];
  const priority = state.providerPriority;
  if (!priority?.enabled || !Array.isArray(priority.order) || priority.order.length === 0) {
    return base;
  }
  const rank = new Map<string, number>();
  priority.order.forEach((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim()) return;
    const canonical = canonicalProviderId(entry);
    if (canonical && !rank.has(canonical)) rank.set(canonical, index);
  });
  const rankOf = (id: string): number => {
    const value = rank.get(id);
    return value === undefined ? Number.MAX_SAFE_INTEGER : value;
  };
  return [...base].sort((a, b) => {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra !== rb) return ra - rb;
    return base.indexOf(a) - base.indexOf(b);
  });
}

/**
 * Context headroom budget: floor(window * maxPct) minus a reserved output
 * allowance (12k for CLI subagents, 4k for API, capped at 25% of window).
 */
export function computeContextBudget(
  model: ProviderModelSpec,
  driver: ProviderConfig['driver'],
  maxContextPct = 1,
): number {
  const window = Math.max(0, Math.floor((model?.context_window || 0) as number));
  const pct = Number.isFinite(maxContextPct) ? maxContextPct : 1;
  const reserved = Math.min(
    driver === 'cli_subagent' ? 12000 : 4096,
    Math.floor(window * 0.25),
  );
  return Math.max(0, Math.floor(window * pct) - reserved);
}

function buildPriorityRankMap(state: HubState): Map<string, number> | null {
  const priority = state.providerPriority;
  if (!priority?.enabled) return null;
  const map = new Map<string, number>();
  const order = Array.isArray(priority.order) ? priority.order : [];
  order.forEach((entry, index) => {
    if (typeof entry !== 'string' || !entry.trim()) return;
    const canonical = canonicalProviderId(entry);
    if (canonical && !map.has(canonical)) map.set(canonical, index);
  });
  return map;
}

function effectiveProviderRank(node: EligibleNode, rankMap: Map<string, number> | null): number {
  if (!rankMap) return 0;
  const rank = rankMap.get(canonicalProviderId(node.provider.id));
  return rank === undefined ? Number.MAX_SAFE_INTEGER : rank;
}

function costFamilyRank(node: EligibleNode, state: HubState): number {
  if (node.bucket !== 2) return 0;
  const paidOrder = (state.routing as ExtendedRouting | undefined)?.paidFamilyOrder ?? 'workbuddy_first';
  if (paidOrder === 'api_first') {
    return node.costFamily === 'api' ? 0 : 1;
  }
  return node.costFamily === 'workbuddy' ? 0 : 1;
}

function cmpNumber(a: number, b: number): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function cmpString(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Rank eligible nodes using the unified tuple comparator.
 * Key 0 is always `pinOrder ?? 2`; strategy tuple follows.
 */
export function rankCandidates(
  nodes: EligibleNode[],
  strategy: RoutingStrategy,
  state: HubState,
  options: RankCandidatesOptions = {},
): RankedCandidate[] {
  const preferExpiring = options.preferExpiring !== false;
  const rankMap = buildPriorityRankMap(state);
  const enriched: RankedCandidate[] = (nodes || []).map((node) => ({
    ...node,
    costTier: node.bucket === 0 ? 'free' : 'cheap',
    blendedCost: node.bucket === 0 ? 0 : node.nativeCost,
    expiringSoon: node.bucket === 1,
  }));

  const compare = (a: RankedCandidate, b: RankedCandidate): number => {
    const pinCmp = cmpNumber(a.pinOrder ?? 2, b.pinOrder ?? 2);
    if (pinCmp !== 0) return pinCmp;

    if (strategy === 'single_target') {
      const chainCmp = cmpNumber(a.chainIndex, b.chainIndex);
      if (chainCmp !== 0) return chainCmp;
      return cmpString(a.nodeKey, b.nodeKey);
    }

    if (strategy === 'free_first') {
      let cmp = cmpNumber(a.bucket, b.bucket);
      if (cmp !== 0) return cmp;
      cmp = cmpNumber(effectiveProviderRank(a, rankMap), effectiveProviderRank(b, rankMap));
      if (cmp !== 0) return cmp;
      cmp = cmpNumber(
        a.bucket === 2 ? costFamilyRank(a, state) : 0,
        b.bucket === 2 ? costFamilyRank(b, state) : 0,
      );
      if (cmp !== 0) return cmp;
      cmp = cmpNumber(a.nativeCost, b.nativeCost);
      if (cmp !== 0) return cmp;
      cmp = cmpNumber(a.chainIndex, b.chainIndex);
      if (cmp !== 0) return cmp;
      return cmpString(a.nodeKey, b.nodeKey);
    }

    if (strategy === 'free_then_cheap') {
      let cmp = cmpNumber(a.bucket, b.bucket);
      if (cmp !== 0) return cmp;
      cmp = cmpNumber(
        a.bucket === 2 ? costFamilyRank(a, state) : 0,
        b.bucket === 2 ? costFamilyRank(b, state) : 0,
      );
      if (cmp !== 0) return cmp;
      cmp = cmpNumber(
        a.bucket === 0 ? 0 : a.nativeCost,
        b.bucket === 0 ? 0 : b.nativeCost,
      );
      if (cmp !== 0) return cmp;
      cmp = cmpNumber(effectiveProviderRank(a, rankMap), effectiveProviderRank(b, rankMap));
      if (cmp !== 0) return cmp;
      cmp = cmpNumber(a.chainIndex, b.chainIndex);
      if (cmp !== 0) return cmp;
      return cmpString(a.nodeKey, b.nodeKey);
    }

    // cheap_workhorse | custom_tier | workbuddy_or_workhorse
    const aExpiringRank = preferExpiring && a.bucket === 1 ? 0 : 1;
    const bExpiringRank = preferExpiring && b.bucket === 1 ? 0 : 1;
    let cmp = cmpNumber(aExpiringRank, bExpiringRank);
    if (cmp !== 0) return cmp;
    cmp = cmpNumber(effectiveProviderRank(a, rankMap), effectiveProviderRank(b, rankMap));
    if (cmp !== 0) return cmp;
    cmp = cmpNumber(
      a.bucket === 2 ? costFamilyRank(a, state) : 0,
      b.bucket === 2 ? costFamilyRank(b, state) : 0,
    );
    if (cmp !== 0) return cmp;
    cmp = cmpNumber(a.nativeCost, b.nativeCost);
    if (cmp !== 0) return cmp;
    cmp = cmpNumber(a.chainIndex, b.chainIndex);
    if (cmp !== 0) return cmp;
    return cmpString(a.nodeKey, b.nodeKey);
  };

  return [...enriched].sort(compare);
}

/** Legacy-compatible free_then_cheap node ranking entry point. */
export function rankFreeThenCheapNodes(
  nodes: EligibleNode[],
  state: HubState,
  options?: RankCandidatesOptions,
): RankedCandidate[] {
  return rankCandidates(nodes, 'free_then_cheap', state, options);
}

// ───────────────────────────── Priority diagnostics (§4) ─────────────────────────────

export function diagnoseProviderPriority(
  priority: { enabled?: boolean; order?: string[] } | undefined,
  configuredIds: readonly string[],
  disabledIds?: readonly string[],
): ProviderPriorityDiagnostics {
  const configured = new Set(
    (configuredIds || [])
      .filter((id): id is string => typeof id === 'string')
      .map(canonicalProviderId)
      .filter(Boolean),
  );
  const disabled = new Set(
    (disabledIds || [])
      .filter((id): id is string => typeof id === 'string')
      .map(canonicalProviderId)
      .filter(Boolean),
  );
  const staleOrderIds: string[] = [];
  const disabledOrderIds: string[] = [];
  const activeOrderIds: string[] = [];
  const order = Array.isArray(priority?.order) ? priority.order : [];
  for (const raw of order) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const canonical = canonicalProviderId(raw);
    if (!configured.has(canonical)) {
      staleOrderIds.push(raw);
      continue;
    }
    if (disabled.has(canonical)) disabledOrderIds.push(raw);
    else activeOrderIds.push(raw);
  }
  return {
    staleOrderIds,
    disabledOrderIds,
    activeOrderIds,
    matchingCount: disabledOrderIds.length + activeOrderIds.length,
  };
}

export function getProviderPriorityEffectiveStatus(
  state: HubState,
  configs?: RoutingConfigs,
): ProviderPriorityEffectiveStatus {
  const priority = state.providerPriority;
  const orderIds = Array.isArray(priority?.order)
    ? priority.order.filter((id): id is string => typeof id === 'string')
    : [];
  const cfg = configs ?? DEFAULT_CONFIGS;
  const configuredIds = cfg.providers.providers.map((p) => p.id);
  const diag = diagnoseProviderPriority(priority, configuredIds, state.disabledProviders);
  const effectiveOrderIds = diag.activeOrderIds
    .map(canonicalProviderId)
    .filter((id, index, arr) => Boolean(id) && arr.indexOf(id) === index);

  if (!priority?.enabled) {
    return {
      active: false,
      state: 'disabled',
      orderIds,
      effectiveOrderIds,
      staleOrderIds: diag.staleOrderIds,
      disabledOrderIds: diag.disabledOrderIds,
      label: 'Disabled',
    };
  }

  if (!state.routing.allowAgentPickEngine) {
    const rawLock = (state.routing.lockedTarget || 'auto').trim() || 'auto';
    const classified = classifyLockTarget(rawLock, cfg, state);
    if (classified.isExplicitSingleTarget || classified.isCliSingleLock) {
      return {
        active: false,
        state: 'inactive_single_target_locked',
        lockedTarget: classified.target,
        orderIds,
        effectiveOrderIds,
        staleOrderIds: diag.staleOrderIds,
        disabledOrderIds: diag.disabledOrderIds,
        label: 'Inactive (Single Target Locked)',
      };
    }
  }

  if (diag.activeOrderIds.length === 0) {
    return {
      active: false,
      state: 'inactive_no_matching_providers',
      orderIds,
      effectiveOrderIds,
      staleOrderIds: diag.staleOrderIds,
      disabledOrderIds: diag.disabledOrderIds,
      label: 'Inactive (No matching providers)',
    };
  }

  return {
    active: true,
    state: 'active',
    orderIds,
    effectiveOrderIds,
    staleOrderIds: diag.staleOrderIds,
    disabledOrderIds: diag.disabledOrderIds,
    label: 'Active',
  };
}

// ───────────────────────────── Stage 1 scope resolution (§2) ─────────────────────────────

function resolveTierStrategy(
  raw: string,
  configs: RoutingConfigs,
): { strategy: RoutingStrategy; tierId: string } | null {
  let id = (raw || '').trim();
  if (!id) return null;
  if (id.toLowerCase().startsWith('tier:')) id = id.slice('tier:'.length).trim();
  if (!id) return null;
  const normalized = normalizeLockedTarget(id);
  if (DEFAULT_STRATEGIES.has(normalized)) {
    return { strategy: normalized as RoutingStrategy, tierId: normalized };
  }
  if (configs.tiers.tiers[normalized]) {
    return { strategy: 'custom_tier', tierId: normalized };
  }
  return null;
}

function isWorkbuddySelectorTarget(target: string): boolean {
  const trimmed = (target || '').trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  const colon = lower.indexOf(':');
  if (colon > 0) {
    return workbuddySelectorSourceIds(lower.slice(0, colon)) !== null;
  }
  if (lower === '*') return false;
  return workbuddySelectorSourceIds(lower) !== null;
}

function providerIdForSelector(
  target: string,
  configs?: RoutingConfigs,
  state?: HubState,
): string {
  const trimmed = (target || '').trim();
  if (!trimmed) return '';
  if (trimmed === 'ds' || trimmed.startsWith('ds:')) return 'deepseek';
  if (trimmed.startsWith('models/')) {
    const rest = trimmed.slice('models/'.length);
    const slash = rest.indexOf('/');
    if (slash > 0) return rest.slice(0, slash);
    const model = rest;
    if (configs) {
      const provider = configs.providers.providers.find(
        (p) =>
          Array.isArray(p.models) &&
          p.models.some((m) => m && typeof m.id === 'string' && m.id === model),
      );
      if (provider) return provider.id;
    }
    if (state && Array.isArray(state.disabledProviders)) {
      const match = state.disabledProviders.find(
        (id) => typeof id === 'string' && (model === id || model.startsWith(`${id}-`)),
      );
      if (match) return match;
    }
    return model;
  }
  const colon = trimmed.indexOf(':');
  if (colon > 0) return trimmed.slice(0, colon);
  return trimmed;
}

function classifyLockTarget(
  rawTarget: string,
  configs: RoutingConfigs,
  state?: HubState,
): TargetClassification {
  let raw = (rawTarget || '').trim();
  if (!raw) raw = 'auto';
  const normalized = normalizeLockedTarget(raw);
  const target = normalized || 'auto';
  const lower = target.toLowerCase();

  if (lower === 'auto') {
    return {
      strategy: 'cheap_workhorse',
      target,
      tierId: 'cheap_workhorse',
      isExplicitSingleTarget: false,
      isCliSingleLock: false,
    };
  }

  const tier = resolveTierStrategy(target, configs);
  if (tier) {
    return {
      strategy: tier.strategy,
      target,
      tierId: tier.tierId,
      isExplicitSingleTarget: false,
      isCliSingleLock: false,
    };
  }

  if (parseWorkbuddySentinelEntry(target)) {
    return {
      strategy: 'single_target',
      target,
      isExplicitSingleTarget: false,
      isCliSingleLock: true,
    };
  }

  if (parseWorkbuddyActiveEntry(target)) {
    return {
      strategy: 'single_target',
      target,
      isExplicitSingleTarget: true,
      isCliSingleLock: true,
    };
  }

  if (isWorkbuddySelectorTarget(target)) {
    return {
      strategy: 'single_target',
      target,
      isExplicitSingleTarget: true,
      isCliSingleLock: true,
    };
  }

  const providerId = providerIdForSelector(target, configs, state);
  const provider = configs.providers.providers.find((p) => p.id === providerId);
  return {
    strategy: 'single_target',
    target,
    isExplicitSingleTarget: true,
    isCliSingleLock: provider?.driver === 'cli_subagent',
  };
}

function lookupKeys(request: RoutingPlanRequest): string[] {
  const raw =
    request.channel === 'native_subagent'
      ? [request.subagentKey, request.selector]
      : [request.subagentKey, request.tool];
  const out: string[] = [];
  for (const key of raw) {
    if (typeof key !== 'string') continue;
    const trimmed = key.trim();
    if (!trimmed) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function providedIgnoredArgs(request: RoutingPlanRequest): string[] {
  const out: string[] = [];
  if (typeof request.engine === 'string' && request.engine.trim()) out.push('engine');
  if (typeof request.tier === 'string' && request.tier.trim()) out.push('tier');
  if (typeof request.workbuddyModel === 'string' && request.workbuddyModel.trim()) {
    out.push('workbuddyModel');
  }
  return out;
}

function tierIdForDefaultStrategy(strategy: RoutingStrategy): string {
  switch (strategy) {
    case 'free_first':
      return 'free_first';
    case 'free_then_cheap':
      return 'free_then_cheap';
    case 'cheap_workhorse':
      return 'cheap_workhorse';
    case 'workbuddy_or_workhorse':
      return 'cheap_workhorse';
    default:
      return 'cheap_workhorse';
  }
}

function resolveScope(
  request: RoutingPlanRequest,
  state: HubState,
  configs: RoutingConfigs,
): ScopeResolution {
  const routing = state.routing;
  const providedArgs = providedIgnoredArgs(request);
  const keys = lookupKeys(request);
  const extState = state as ExtendedHubState;
  const overrides = extState.subagentOverrides;
  const defaults = extState.subagentDefaults;
  const withIgnored = (scope: ScopeDecision): ScopeDecision =>
    providedArgs.length ? { ...scope, ignoredArgs: providedArgs } : scope;
  const wbModelRaw =
    typeof request.workbuddyModel === 'string' ? request.workbuddyModel.trim() : '';

  // 1. global_lock
  if (!routing.allowAgentPickEngine) {
    const raw = (routing.lockedTarget || 'auto').trim() || 'auto';
    const normalized = normalizeLockedTarget(raw);
    const classified = classifyLockTarget(normalized, configs, state);
    return {
      scope: withIgnored({
        source: 'global_lock',
        strategy: classified.strategy,
        target: classified.target,
        ...(classified.tierId ? { tierId: classified.tierId } : {}),
        isExplicitLock: true,
        isExplicitSingleTarget: classified.isExplicitSingleTarget,
        isCliSingleLock: classified.isCliSingleLock,
      }),
      reasonHint: {},
    };
  }

  // 2. subagent_lock (lock / fixed with non-empty target)
  if (overrides && keys.length > 0) {
    for (const key of keys) {
      const policy = overrides[key];
      if (!policy || typeof policy !== 'object') continue;
      const mode = String(policy.mode || '');
      if (
        (mode === 'lock' || mode === 'fixed') &&
        typeof policy.target === 'string' &&
        policy.target.trim()
      ) {
        const normalized = normalizeLockedTarget(policy.target.trim());
        const classified = classifyLockTarget(normalized, configs, state);
        return {
          scope: withIgnored({
            source: 'subagent_lock',
            strategy: classified.strategy,
            target: classified.target,
            ...(classified.tierId ? { tierId: classified.tierId } : {}),
            isExplicitLock: true,
            isExplicitSingleTarget: classified.isExplicitSingleTarget,
            isCliSingleLock: classified.isCliSingleLock,
            ...(policy.thinkingLevel ? { thinkingLevel: policy.thinkingLevel } : {}),
          }),
          reasonHint: { lockMode: mode === 'fixed' ? 'fixed' : 'lock' },
        };
      }
    }
  }

  // 3. agent_explicit
  const tierRaw = typeof request.tier === 'string' ? request.tier.trim() : '';
  const engineRaw = typeof request.engine === 'string' ? request.engine.trim() : '';
  if (tierRaw || engineRaw || wbModelRaw) {
    if (tierRaw) {
      const tier = resolveTierStrategy(tierRaw, configs);
      if (tier) {
        const target = normalizeLockedTarget(tierRaw);
        return {
          scope: {
            source: 'agent_explicit',
            strategy: tier.strategy,
            target,
            tierId: tier.tierId,
            isExplicitLock: false,
            isExplicitSingleTarget: false,
            isCliSingleLock: false,
          },
          reasonHint: { explicitTier: tierRaw },
        };
      }
      if (!engineRaw) {
        const normalized = normalizeLockedTarget(tierRaw);
        const classified = classifyLockTarget(normalized, configs, state);
        return {
          scope: {
            source: 'agent_explicit',
            strategy: classified.strategy,
            target: classified.target,
            ...(classified.tierId ? { tierId: classified.tierId } : {}),
            isExplicitLock: false,
            isExplicitSingleTarget: classified.isExplicitSingleTarget,
            isCliSingleLock: classified.isCliSingleLock,
          },
          reasonHint: { explicitTier: tierRaw },
        };
      }
    }
    if (engineRaw) {
      const normalized = normalizeLockedTarget(engineRaw);
      const classified = classifyLockTarget(normalized, configs, state);
      return {
        scope: {
          source: 'agent_explicit',
          strategy: classified.strategy,
          target: classified.target,
          ...(classified.tierId ? { tierId: classified.tierId } : {}),
          isExplicitLock: false,
          isExplicitSingleTarget: classified.isExplicitSingleTarget,
          isCliSingleLock: classified.isCliSingleLock,
          ...(wbModelRaw ? { requestedWorkbuddyModel: wbModelRaw } : {}),
        },
        reasonHint: { explicitEngine: engineRaw },
      };
    }
    if (wbModelRaw) {
      return {
        scope: {
          source: 'agent_explicit',
          strategy: 'workbuddy_or_workhorse',
          target: 'workbuddy',
          tierId: 'cheap_workhorse',
          isExplicitLock: false,
          isExplicitSingleTarget: true,
          isCliSingleLock: false,
          requestedWorkbuddyModel: wbModelRaw,
        },
        reasonHint: { explicitWorkbuddyModelOnly: true },
      };
    }
  }

  // 4a. explicit subagentDefaults
  if (defaults && typeof defaults === 'object') {
    for (const key of keys) {
      const entry = defaults[key];
      if (!entry || typeof entry !== 'object') continue;
      const rawStrategy = typeof entry.strategy === 'string' ? entry.strategy.trim() : '';
      let strategy: RoutingStrategy;
      let tierId: string;
      if (DEFAULT_SUBAGENT_STRATEGIES.has(rawStrategy)) {
        strategy = rawStrategy as RoutingStrategy;
        tierId = tierIdForDefaultStrategy(strategy);
      } else {
        const tier = resolveTierStrategy(rawStrategy, configs);
        if (tier) {
          strategy = tier.strategy;
          tierId = tier.tierId;
        } else if (rawStrategy) {
          strategy = rawStrategy as RoutingStrategy;
          tierId = rawStrategy;
        } else {
          strategy = 'cheap_workhorse';
          tierId = 'cheap_workhorse';
        }
      }
      const target =
        strategy === 'workbuddy_or_workhorse'
          ? 'workbuddy'
          : strategy === 'custom_tier'
            ? tierId
            : strategy;
      return {
        scope: {
          source: 'subagent_default',
          strategy,
          target,
          tierId,
          isExplicitLock: false,
          isExplicitSingleTarget: false,
          isCliSingleLock: false,
          ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}),
        },
        reasonHint: {},
      };
    }
  }

  // 4b. legacy subagentOverrides free_then_cheap (unmigrated fixture/defense)
  if (overrides && keys.length > 0) {
    for (const key of keys) {
      const policy = overrides[key];
      if (policy && String(policy.mode || '') === 'free_then_cheap') {
        return {
          scope: {
            source: 'subagent_default',
            strategy: 'free_then_cheap',
            target: 'free_then_cheap',
            tierId: 'free_then_cheap',
            isExplicitLock: false,
            isExplicitSingleTarget: false,
            isCliSingleLock: false,
            ...(policy.thinkingLevel ? { thinkingLevel: policy.thinkingLevel } : {}),
          },
          reasonHint: { legacyOverride: true },
        };
      }
    }
  }

  // 4c. built-ins (channel-specific key only)
  const builtinKey =
    request.channel === 'native_subagent'
      ? typeof request.selector === 'string'
        ? request.selector.trim()
        : ''
      : typeof request.tool === 'string'
        ? request.tool.trim()
        : '';
  if (request.channel === 'native_subagent') {
    if (builtinKey === 'research') {
      return {
        scope: {
          source: 'subagent_default',
          strategy: 'free_then_cheap',
          target: 'free_then_cheap',
          tierId: 'free_then_cheap',
          isExplicitLock: false,
          isExplicitSingleTarget: false,
          isCliSingleLock: false,
        },
        reasonHint: {},
      };
    }
  } else {
    if (builtinKey === 'delegate_heavy_subagent') {
      return {
        scope: {
          source: 'subagent_default',
          strategy: 'workbuddy_or_workhorse',
          target: 'workbuddy',
          tierId: 'cheap_workhorse',
          isExplicitLock: false,
          isExplicitSingleTarget: false,
          isCliSingleLock: false,
        },
        reasonHint: {},
      };
    }
    if (builtinKey === 'offload_fast_task' || builtinKey === 'research') {
      return {
        scope: {
          source: 'subagent_default',
          strategy: 'free_then_cheap',
          target: 'free_then_cheap',
          tierId: 'free_then_cheap',
          isExplicitLock: false,
          isExplicitSingleTarget: false,
          isCliSingleLock: false,
        },
        reasonHint: {},
      };
    }
  }
  return {
    scope: {
      source: 'global_default',
      strategy: 'cheap_workhorse',
      target: 'cheap_workhorse',
      tierId: 'cheap_workhorse',
      isExplicitLock: false,
      isExplicitSingleTarget: false,
      isCliSingleLock: false,
    },
    reasonHint: {},
  };
}

// ───────────────────────────── Stage 2 prechecks (§3) ─────────────────────────────

function workbuddyDisabledLabel(state: HubState, candidates: Array<string | undefined>): string {
  const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
  for (const candidate of candidates) {
    if (candidate && disabled.includes(candidate)) return candidate;
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    const source = normalizeWorkbuddySourceId(candidate);
    if (!source) continue;
    for (const id of disabled) {
      if (typeof id === 'string' && normalizeWorkbuddySourceId(id) === source) return id;
    }
  }
  return candidates.find(Boolean) ?? 'workbuddy';
}

function disabledLabelForProvider(state: HubState, providerId: string): string {
  const disabled = Array.isArray(state.disabledProviders) ? state.disabledProviders : [];
  if (disabled.includes(providerId)) return providerId;
  const canonical = normalizeWorkbuddySourceId(providerId);
  if (canonical) {
    const match = disabled.find(
      (id) => typeof id === 'string' && normalizeWorkbuddySourceId(id) === canonical,
    );
    if (match) return match;
  }
  return providerId;
}

function workbuddySelectorTargetDisabledLabel(
  request: RoutingPlanRequest,
  target: string,
  state: HubState,
  providers: readonly ProviderConfig[],
): string | undefined {
  const active = parseWorkbuddyActiveEntry(target);
  if (active) {
    const allDisabled = active.sourceIds.every((sourceId) => {
      const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
      return isWorkbuddySourceDisabled(state, sourceId, provider?.id);
    });
    if (allDisabled) {
      const sourceId = active.sourceIds[0] ?? WORKBUDDY_SOURCE_CN;
      const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
      return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
    }
    return undefined;
  }

  if (isWorkbuddySelectorTarget(target)) {
    let sourceId: WorkbuddySourceId = WORKBUDDY_SOURCE_CN;
    const colon = target.indexOf(':');
    if (colon > 0) {
      const prefix = target.slice(0, colon).trim();
      const lowerPrefix = prefix.toLowerCase();
      const modelId = target.slice(colon + 1);
      sourceId = normalizeWorkbuddySourceId(prefix) ?? WORKBUDDY_SOURCE_CN;
      if (modelId && (lowerPrefix === 'workbuddy' || lowerPrefix === 'workbuddy_cli')) {
        const owner = findWorkbuddyModelOwnerSource(
          modelId,
          request.workbuddyModels,
          state,
          providers,
        );
        if (owner) sourceId = owner;
      }
      const provider =
        resolveWorkbuddyProviderForSource(providers, sourceId) ??
        providers.find((p) => p.id === prefix);
      if (isWorkbuddySourceDisabled(state, sourceId, provider?.id)) {
        return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
      }
      return undefined;
    }
    sourceId = normalizeWorkbuddySourceId(target) ?? WORKBUDDY_SOURCE_CN;
    const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
    if (isWorkbuddySourceDisabled(state, sourceId, provider?.id)) {
      return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
    }
    return undefined;
  }
  return undefined;
}

function precheckTargetDisabled(
  request: RoutingPlanRequest,
  scope: ScopeDecision,
  state: HubState,
  configs: RoutingConfigs,
): string | undefined {
  const providers = configs.providers.providers;
  const target = (scope.target || '').trim();

  if (scope.isExplicitSingleTarget) {
    const wbLabel = workbuddySelectorTargetDisabledLabel(request, target, state, providers);
    if (parseWorkbuddyActiveEntry(target) || isWorkbuddySelectorTarget(target)) {
      return wbLabel;
    }

    const providerId = providerIdForSelector(target, configs, state);
    if (providerId && isProviderDisabled(state, providerId)) {
      return disabledLabelForProvider(state, providerId);
    }
    return undefined;
  }

  if (scope.isExplicitLock) {
    const sentinel = parseWorkbuddySentinelEntry(target);
    if (sentinel) {
      const allDisabled = sentinel.sourceIds.every((sourceId) => {
        const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
        return isWorkbuddySourceDisabled(state, sourceId, provider?.id);
      });
      if (allDisabled) {
        const sourceId = sentinel.sourceIds[0] ?? WORKBUDDY_SOURCE_CN;
        const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
        return workbuddyDisabledLabel(state, [provider?.id, sourceId, target]);
      }
      return undefined;
    }

    const wbLabel = workbuddySelectorTargetDisabledLabel(request, target, state, providers);
    if (wbLabel) return wbLabel;
    if (parseWorkbuddyActiveEntry(target) || isWorkbuddySelectorTarget(target)) {
      return undefined;
    }

    const providerId = providerIdForSelector(target, configs, state);
    if (providerId) {
      const provider = providers.find((p) => p.id === providerId);
      if (provider) {
        const wbSource = workbuddySourceForProvider(provider);
        if (isProviderDisabled(state, provider.id)) {
          return wbSource
            ? workbuddyDisabledLabel(state, [provider.id, wbSource, target])
            : disabledLabelForProvider(state, provider.id);
        }
        if (wbSource && isWorkbuddySourceDisabled(state, wbSource, provider.id)) {
          return workbuddyDisabledLabel(state, [provider.id, wbSource, target]);
        }
      }
    }
  }

  return undefined;
}

// ───────────────────────────── Stage 2 expansion (§3) ─────────────────────────────

/** Resolve a WorkBuddy selector prefix to its source(s); null for non-WorkBuddy prefixes. */
function workbuddySelectorSourceIds(prefix: string): WorkbuddySourceId[] | null {
  const lower = (prefix || '').trim().toLowerCase();
  if (!lower) return null;
  if (lower === '*' || lower === 'workbuddy') return [...WORKBUDDY_SOURCE_IDS];
  if (lower === 'workbuddy_cn') return [WORKBUDDY_SOURCE_CN];
  if (lower === 'workbuddy_intl') return [WORKBUDDY_SOURCE_INTL];
  const normalized = normalizeWorkbuddySourceId(lower);
  if (normalized) return [normalized];
  if (isWorkbuddyProviderId(lower)) return [WORKBUDDY_SOURCE_CN];
  return null;
}

function orderWorkbuddySources(sourceIds: readonly WorkbuddySourceId[]): WorkbuddySourceId[] {
  const out: WorkbuddySourceId[] = [];
  for (const sourceId of [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL]) {
    if (sourceIds.includes(sourceId) && !out.includes(sourceId)) out.push(sourceId);
  }
  return out;
}

function pickActiveModelId(
  state: HubState,
  provider: ProviderConfig,
  sourceId: WorkbuddySourceId,
): string {
  const sourceState = resolveWorkbuddySourceState(state, sourceId);
  return (
    sourceState?.selectedModel ||
    state.providerSettings?.[provider.id]?.selectedModel ||
    provider.models?.[0]?.id ||
    ''
  );
}

function resolveActiveSelection(
  state: HubState,
  sourceId: WorkbuddySourceId,
  provider: ProviderConfig,
  requested?: string,
): { modelId: string; reason?: string; autoSwitched?: boolean; overwriteDefault?: boolean } {
  const sourceState = resolveWorkbuddySourceState(state, sourceId);
  const selected = pickActiveModelId(state, provider, sourceId);
  if (requested) {
    if (sourceState?.allowAutoModelSwitch === false) {
      return { modelId: selected, reason: 'WorkBuddy model locked by user' };
    }
    const allowed = Array.isArray(sourceState?.allowedAutoModels)
      ? sourceState.allowedAutoModels
      : [];
    if (allowed.includes(requested)) {
      return {
        modelId: requested,
        reason: `Agent picked ${requested}`,
        autoSwitched: true,
        overwriteDefault: sourceState?.autoSwitchScope === 'overwrite_default',
      };
    }
    return {
      modelId: selected,
      reason: `Model ${requested} not in whitelist; fell back to ${selected}`,
    };
  }
  return { modelId: selected };
}

interface ActiveWorkbuddySelection {
  modelId: string;
  meta?: WorkbuddyRoutingModel;
  reason?: string;
  autoSwitched?: boolean;
  overwriteDefault?: boolean;
}

function resolveEligibleActiveSelection(
  state: HubState,
  request: RoutingPlanRequest,
  sourceId: WorkbuddySourceId,
  provider: ProviderConfig,
  requested?: string,
): ActiveWorkbuddySelection | null {
  const selection = resolveActiveSelection(state, sourceId, provider, requested);
  if (!selection.modelId) return null;
  const meta = metaForSource(request, sourceId, selection.modelId);
  if (selection.autoSwitched && meta && !isWorkbuddyModelEligible(meta)) {
    const fallback = pickActiveModelId(state, provider, sourceId);
    if (!fallback || fallback === selection.modelId) return null;
    const fallbackMeta = metaForSource(request, sourceId, fallback);
    if (fallbackMeta && !isWorkbuddyModelEligible(fallbackMeta)) return null;
    return {
      modelId: fallback,
      meta: fallbackMeta,
      reason: `Model ${selection.modelId} not eligible; fell back to ${fallback}`,
    };
  }
  if (meta && !isWorkbuddyModelEligible(meta)) return null;
  return {
    modelId: selection.modelId,
    meta,
    ...(selection.reason ? { reason: selection.reason } : {}),
    ...(selection.autoSwitched ? { autoSwitched: true } : {}),
    ...(selection.overwriteDefault !== undefined
      ? { overwriteDefault: selection.overwriteDefault }
      : {}),
  };
}

function metaForSource(
  request: RoutingPlanRequest,
  sourceId: WorkbuddySourceId,
  modelId: string,
): WorkbuddyRoutingModel | undefined {
  return resolveWorkbuddyModelsForSource(request.workbuddyModels, sourceId).find(
    (model) => model.id === modelId,
  );
}

function makeRawWorkbuddyNode(
  provider: ProviderConfig,
  sourceId: WorkbuddySourceId,
  modelId: string,
  chainIndex: number,
  request: RoutingPlanRequest,
  extra: Partial<RawNode> = {},
): RawNode | undefined {
  const spec = workbuddyModelSpec(provider, modelId);
  if (!spec) return undefined;
  const meta = metaForSource(request, sourceId, modelId);
  return {
    provider,
    model: spec,
    workbuddySource: sourceId,
    meta,
    chainIndex,
    ...extra,
  };
}

function expandSentinelEntry(
  entry: string,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
  startChainIndex: number,
  pinOrder?: number,
  options: { skipUnavailable?: boolean } = {},
): RawNode[] {
  const parsed = parseWorkbuddySentinelEntry(entry);
  if (!parsed) return [];
  const originalSourceIds = parsed.sourceIds;
  let sourceIds = originalSourceIds;
  if (parsed.tier !== 'free') {
    const expiring: WorkbuddySourceId[] = [];
    const rest: WorkbuddySourceId[] = [];
    for (const sourceId of originalSourceIds) {
      if (workbuddySourceHasExpiringCredits(state, sourceId, now)) expiring.push(sourceId);
      else rest.push(sourceId);
    }
    sourceIds = [...expiring, ...rest];
  }
  const out: RawNode[] = [];
  let chain = startChainIndex;
  for (const sourceId of sourceIds) {
    const provider = resolveWorkbuddyProviderForSource(configs.providers.providers, sourceId);
    if (!provider) continue;
    if (
      options.skipUnavailable &&
      (isWorkbuddySourceDisabled(state, sourceId, provider.id) ||
        !isWorkbuddySourceEligible(state, sourceId, provider))
    ) {
      continue;
    }
    const models = resolveWorkbuddyModelsForSource(request.workbuddyModels, sourceId)
      .filter(isWorkbuddyModelEligible)
      .filter((meta) => {
        if (parsed.tier === 'free') return isWorkbuddyModelFree(meta);
        return (
          !isWorkbuddyModelFree(meta) &&
          meta.multiplier > 0 &&
          meta.multiplier <= WORKBUDDY_LOW_COST_MAX_MULTIPLIER
        );
      })
      .sort((a, b) => a.multiplier - b.multiplier || a.id.localeCompare(b.id));
    for (const meta of models) {
      const spec = workbuddyModelSpec(provider, meta.id);
      if (!spec) continue;
      out.push({
        provider,
        model: spec,
        workbuddySource: sourceId,
        meta,
        chainIndex: chain,
        ...(pinOrder !== undefined ? { pinOrder } : {}),
      });
      chain += 1;
    }
  }
  return out;
}

function expandWorkbuddySourceActive(
  sourceIds: readonly WorkbuddySourceId[],
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  startChainIndex: number,
  options: { pinOrder?: number; requestedModel?: string; skipUnavailable?: boolean } = {},
): RawNode[] {
  const out: RawNode[] = [];
  let chain = startChainIndex;
  for (const sourceId of orderWorkbuddySources(sourceIds)) {
    const provider = resolveWorkbuddyProviderForSource(configs.providers.providers, sourceId);
    if (!provider) continue;
    if (
      options.skipUnavailable &&
      (isWorkbuddySourceDisabled(state, sourceId, provider.id) ||
        !isWorkbuddySourceEligible(state, sourceId, provider))
    ) {
      continue;
    }
    const selection = resolveEligibleActiveSelection(
      state,
      request,
      sourceId,
      provider,
      options.requestedModel,
    );
    if (!selection) continue;
    const spec = workbuddyModelSpec(provider, selection.modelId);
    if (!spec) continue;
    out.push({
      provider,
      model: spec,
      workbuddySource: sourceId,
      meta: selection.meta,
      chainIndex: chain,
      ...(options.pinOrder !== undefined ? { pinOrder: options.pinOrder } : {}),
      ...(selection.reason ? { reason: selection.reason } : {}),
      ...(selection.autoSwitched ? { autoSwitched: true } : {}),
      ...(selection.overwriteDefault !== undefined
        ? { overwriteDefault: selection.overwriteDefault }
        : {}),
    });
    chain += 1;
  }
  return out;
}

function expandWorkbuddyModelSelector(
  entry: string,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  startChainIndex: number,
  pinOrder?: number,
  skipUnavailable = false,
): RawNode[] {
  const split = splitNodeKey(entry);
  const rawPrefix = (split.providerId || '').trim();
  const rawModelId = (split.modelId || '').trim();
  const providers = configs.providers.providers;
  const prefixSources = workbuddySelectorSourceIds(rawPrefix);
  if (!prefixSources) {
    if (!rawPrefix || !rawModelId) return [];
    const providerId = rawPrefix === 'ds' ? 'deepseek' : rawPrefix;
    const provider = providers.find((p) => p.id === providerId);
    if (!provider) return [];
    if (skipUnavailable) {
      if (!isChainProviderAvailable(provider, state)) return [];
      if (request.visibleProviderIds && !request.visibleProviderIds.has(provider.id)) return [];
      if (request.cliReady === false && provider.driver === 'cli_subagent') return [];
    }
    const model = provider.models?.find((m) => m.id === rawModelId);
    if (!model) return [];
    return [
      {
        provider,
        model,
        chainIndex: startChainIndex,
        ...(pinOrder !== undefined ? { pinOrder } : {}),
      },
    ];
  }
  const requested =
    typeof request.workbuddyModel === 'string' ? request.workbuddyModel.trim() : '';
  const lowerModelId = rawModelId.toLowerCase();
  const isActive = !rawModelId || lowerModelId === 'active';
  if (isActive) {
    const out: RawNode[] = [];
    let chain = startChainIndex;
    for (const sourceId of orderWorkbuddySources(prefixSources)) {
      const provider = resolveWorkbuddyProviderForSource(providers, sourceId);
      if (!provider) continue;
      if (
        skipUnavailable &&
        (isWorkbuddySourceDisabled(state, sourceId, provider.id) ||
          !isWorkbuddySourceEligible(state, sourceId, provider))
      ) {
        continue;
      }
      const selection = resolveEligibleActiveSelection(
        state,
        request,
        sourceId,
        provider,
        requested || undefined,
      );
      if (!selection) continue;
      const node = makeRawWorkbuddyNode(provider, sourceId, selection.modelId, chain, request, {
        ...(pinOrder !== undefined ? { pinOrder } : {}),
        ...(selection.reason ? { reason: selection.reason } : {}),
        ...(selection.autoSwitched ? { autoSwitched: true } : {}),
        ...(selection.overwriteDefault !== undefined
          ? { overwriteDefault: selection.overwriteDefault }
          : {}),
      });
      if (!node) continue;
      out.push(node);
      chain += 1;
    }
    return out;
  }

  let sourceIds = orderWorkbuddySources(prefixSources);
  const owner = findWorkbuddyModelOwnerSource(
    rawModelId,
    request.workbuddyModels,
    state,
    providers,
  );
  if (owner) sourceIds = [owner];

  const out: RawNode[] = [];
  let chain = startChainIndex;
  for (const sourceId of sourceIds) {
    let provider = resolveWorkbuddyProviderForSource(providers, sourceId);
    if (!provider) {
      provider = providers.find(
        (p) =>
          p.id === rawPrefix ||
          normalizeWorkbuddySourceId(p.id) === sourceId ||
          workbuddySourceForProvider(p) === sourceId,
      );
    }
    if (!provider) continue;
    if (
      skipUnavailable &&
      (isWorkbuddySourceDisabled(state, sourceId, provider.id) ||
        !isWorkbuddySourceEligible(state, sourceId, provider))
    ) {
      continue;
    }
    const explicitMeta = findWorkbuddyRoutingModel(rawModelId, request.workbuddyModels, sourceId);
    const explicitEligible = Boolean(explicitMeta && isWorkbuddyModelEligible(explicitMeta));
    if (explicitEligible) {
      const node = makeRawWorkbuddyNode(provider, sourceId, rawModelId, chain, request, {
        ...(pinOrder !== undefined ? { pinOrder } : {}),
      });
      if (!node) continue;
      out.push(node);
      chain += 1;
      continue;
    }
    const fallback = resolveEligibleActiveSelection(
      state,
      request,
      sourceId,
      provider,
      requested || undefined,
    );
    if (!fallback) continue;
    const reason =
      fallback.reason ||
      (explicitMeta
        ? `Model ${rawModelId} not eligible; fell back to ${fallback.modelId}`
        : `Unknown WorkBuddy model ${rawModelId}; fell back to ${fallback.modelId}`);
    const node = makeRawWorkbuddyNode(provider, sourceId, fallback.modelId, chain, request, {
      ...(pinOrder !== undefined ? { pinOrder } : {}),
      reason,
    });
    if (!node) continue;
    out.push(node);
    chain += 1;
  }
  return out;
}

function pickApiModel(
  provider: ProviderConfig,
  state: HubState,
  explicitModelId?: string,
): ProviderModelSpec | undefined {
  if (!Array.isArray(provider.models) || provider.models.length === 0) return undefined;
  if (explicitModelId) {
    const match = provider.models.find((m) => m.id === explicitModelId);
    if (match) return match;
  }
  const selected = state.providerSettings?.[provider.id]?.selectedModel;
  if (selected) {
    const match = provider.models.find((m) => m.id === selected);
    if (match) return match;
  }
  return provider.models[0];
}

function isChainProviderAvailable(provider: ProviderConfig, state: HubState): boolean {
  if (isProviderDisabled(state, provider.id)) return false;
  const wbSource = workbuddySourceForProvider(provider);
  if (
    wbSource &&
    (isWorkbuddySourceDisabled(state, wbSource, provider.id) ||
      !isWorkbuddySourceEligible(state, wbSource, provider))
  ) {
    return false;
  }
  return true;
}

function expandChainEntry(
  entry: string,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
  startChainIndex: number,
  pinOrder?: number,
): RawNode[] {
  const trimmed = (entry || '').trim();
  if (!trimmed) return [];

  if (parseWorkbuddySentinelEntry(trimmed)) {
    return expandSentinelEntry(trimmed, state, configs, request, now, startChainIndex, pinOrder, {
      skipUnavailable: true,
    });
  }

  const active = parseWorkbuddyActiveEntry(trimmed);
  if (active) {
    return expandWorkbuddySourceActive(active.sourceIds, state, configs, request, startChainIndex, {
      ...(pinOrder !== undefined ? { pinOrder } : {}),
      skipUnavailable: true,
    });
  }

  if (!trimmed.includes(':')) {
    const wbSources = workbuddySelectorSourceIds(trimmed);
    if (wbSources) {
      return expandWorkbuddySourceActive(wbSources, state, configs, request, startChainIndex, {
        ...(pinOrder !== undefined ? { pinOrder } : {}),
        skipUnavailable: true,
      });
    }
    const wbSource = normalizeWorkbuddySourceId(trimmed);
    if (wbSource) {
      return expandWorkbuddySourceActive([wbSource], state, configs, request, startChainIndex, {
        ...(pinOrder !== undefined ? { pinOrder } : {}),
        skipUnavailable: true,
      });
    }
    const providerId = trimmed === 'ds' ? 'deepseek' : trimmed;
    const provider = configs.providers.providers.find((p) => p.id === providerId);
    if (!provider) return [];
    if (!isChainProviderAvailable(provider, state)) return [];
    const model = pickApiModel(provider, state);
    if (!model) return [];
    return [
      {
        provider,
        model,
        chainIndex: startChainIndex,
        ...(pinOrder !== undefined ? { pinOrder } : {}),
      },
    ];
  }

  const split = splitNodeKey(trimmed);
  const rawPrefix = (split.providerId || '').trim();
  if (workbuddySelectorSourceIds(rawPrefix)) {
    return expandWorkbuddyModelSelector(
      trimmed,
      state,
      configs,
      request,
      startChainIndex,
      pinOrder,
      true,
    );
  }
  const providerId = rawPrefix === 'ds' ? 'deepseek' : rawPrefix;
  const provider = configs.providers.providers.find((p) => p.id === providerId);
  if (!provider) return [];
  if (!isChainProviderAvailable(provider, state)) return [];
  const model = pickApiModel(provider, state, split.modelId || undefined);
  if (!model) return [];
  return [
    {
      provider,
      model,
      chainIndex: startChainIndex,
      ...(pinOrder !== undefined ? { pinOrder } : {}),
    },
  ];
}

function expandChainEntries(
  chain: readonly string[],
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
  pinOrder?: number,
): RawNode[] {
  const out: RawNode[] = [];
  let chainIndex = 0;
  for (const entry of chain) {
    if (typeof entry !== 'string') continue;
    const nodes = expandChainEntry(entry, state, configs, request, now, chainIndex, pinOrder);
    out.push(...nodes);
    chainIndex += nodes.length;
  }
  return out;
}

function expandSingleTarget(
  scope: ScopeDecision,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
): RawNode[] {
  const target = (scope.target || '').trim();
  if (!target) return [];

  if (parseWorkbuddySentinelEntry(target)) {
    return expandSentinelEntry(target, state, configs, request, now, 0);
  }

  const active = parseWorkbuddyActiveEntry(target);
  if (active) {
    return expandWorkbuddySourceActive(active.sourceIds, state, configs, request, 0, {
      requestedModel: scope.requestedWorkbuddyModel,
    });
  }

  if (isWorkbuddySelectorTarget(target)) {
    if (target.includes(':')) {
      return expandWorkbuddyModelSelector(target, state, configs, request, 0);
    }
    const sourceIds = workbuddySelectorSourceIds(target) ?? [
      normalizeWorkbuddySourceId(target) ?? WORKBUDDY_SOURCE_CN,
    ];
    return expandWorkbuddySourceActive(sourceIds, state, configs, request, 0, {
      requestedModel: scope.requestedWorkbuddyModel,
    });
  }

  const providerId = providerIdForSelector(target, configs, state);
  const provider = configs.providers.providers.find((p) => p.id === providerId);
  if (!provider) return [];
  let explicitModelId: string | undefined;
  if (target.startsWith('models/')) {
    const rest = target.slice('models/'.length);
    const slash = rest.indexOf('/');
    if (slash > 0) explicitModelId = rest.slice(slash + 1) || undefined;
  } else if (target.includes(':')) {
    explicitModelId = target.slice(target.indexOf(':') + 1) || undefined;
  }
  const model = pickApiModel(provider, state, explicitModelId);
  if (!model) return [];
  return [{ provider, model, chainIndex: 0 }];
}

function buildConfiguredPool(
  mode: 'all' | 'lowcost' | 'free_then_cheap',
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
): RawNode[] {
  const out: RawNode[] = [];
  let chain = 0;
  for (const provider of configs.providers.providers) {
    if (!provider) continue;
    const wbSource = workbuddySourceForProvider(provider);
    if (wbSource) {
      const models = resolveWorkbuddyModelsForSource(request.workbuddyModels, wbSource).filter(
        isWorkbuddyModelEligible,
      );
      for (const meta of models) {
        const free = isWorkbuddyModelFree(meta);
        const lowcost =
          !free && meta.multiplier > 0 && meta.multiplier <= WORKBUDDY_LOW_COST_MAX_MULTIPLIER;
        if (mode === 'lowcost' && !lowcost) continue;
        if (mode === 'free_then_cheap' && !(free || lowcost)) continue;
        const spec = workbuddyModelSpec(provider, meta.id);
        if (!spec) continue;
        out.push({
          provider,
          model: spec,
          workbuddySource: wbSource,
          meta,
          chainIndex: chain,
        });
        chain += 1;
      }
      continue;
    }
    if (provider.driver !== 'api_agent' && mode !== 'all') continue;
    if (!Array.isArray(provider.models)) continue;
    for (const model of provider.models) {
      if (!model || typeof model.id !== 'string' || !model.id) continue;
      out.push({ provider, model, chainIndex: chain });
      chain += 1;
    }
  }
  return out;
}

function buildChainNodeIndex(
  tierName: string,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
): Map<string, number> {
  const map = new Map<string, number>();
  const chain = configs.tiers.tiers[tierName]?.chain;
  if (!Array.isArray(chain)) return map;
  chain.forEach((entry, index) => {
    if (typeof entry !== 'string') return;
    const trimmed = entry.trim();
    const isBareNonWb =
      trimmed.length > 0 &&
      !trimmed.includes(':') &&
      !parseWorkbuddySentinelEntry(trimmed) &&
      !parseWorkbuddyActiveEntry(trimmed) &&
      !workbuddySelectorSourceIds(trimmed) &&
      !normalizeWorkbuddySourceId(trimmed);
    if (isBareNonWb) {
      const providerId = trimmed === 'ds' ? 'deepseek' : trimmed;
      const provider = configs.providers.providers.find((p) => p.id === providerId);
      if (provider && isChainProviderAvailable(provider, state) && Array.isArray(provider.models)) {
        for (const model of provider.models) {
          if (!model || typeof model.id !== 'string' || !model.id) continue;
          const key = nodeKey(provider.id, model.id);
          if (!map.has(key)) map.set(key, index);
        }
        return;
      }
    }
    const nodes = expandChainEntry(entry, state, configs, request, now, 0);
    for (const node of nodes) {
      const key = nodeKey(node.provider.id, node.model.id);
      if (!map.has(key)) map.set(key, index);
      const wbSource = node.workbuddySource ?? workbuddySourceForProvider(node.provider);
      if (wbSource) {
        const sourceKey = `${wbSource}:${node.model.id}`;
        if (!map.has(sourceKey)) map.set(sourceKey, index);
      }
    }
  });
  return map;
}

function assignFreeThenCheapChainIndex(
  nodes: RawNode[],
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
): RawNode[] {
  const freeChain = buildChainNodeIndex('free_first', state, configs, request, now);
  const cheapChain = buildChainNodeIndex('cheap_workhorse', state, configs, request, now);
  const sourceOrder = getWorkbuddySourceOrder(state);
  const sourceIndex = (sourceId: WorkbuddySourceId | undefined): number => {
    if (!sourceId) return 2;
    const index = sourceOrder.indexOf(sourceId);
    return index >= 0 ? index : 2;
  };
  const SOURCE_STRIDE = 1_000_000_000;
  const API_BASE = 10 * SOURCE_STRIDE;

  return nodes.map((node) => {
    const wbSource = node.workbuddySource ?? workbuddySourceForProvider(node.provider);
    const isWb = Boolean(wbSource);
    const key = nodeKey(node.provider.id, node.model.id);
    const free = isWb
      ? node.meta
        ? isWorkbuddyModelFree(node.meta)
        : false
      : isModelFree(node.provider, node.model);
    const map = free ? freeChain : cheapChain;
    let chainRank = map.get(key);
    if (chainRank === undefined && wbSource) {
      chainRank = map.get(`${wbSource}:${node.model.id}`);
    }
    const safeRank =
      chainRank === undefined ? SOURCE_STRIDE - 1 : Math.min(chainRank, SOURCE_STRIDE - 1);
    const base = isWb ? sourceIndex(wbSource) * SOURCE_STRIDE : API_BASE;
    return { ...node, chainIndex: base + safeRank };
  });
}

function expandForScope(
  scope: ScopeDecision,
  state: HubState,
  configs: RoutingConfigs,
  request: RoutingPlanRequest,
  now: number,
): RawNode[] {
  switch (scope.strategy) {
    case 'single_target':
      return expandSingleTarget(scope, state, configs, request, now);

    case 'free_first': {
      const tier = configs.tiers.tiers['free_first'];
      if (!tier || !Array.isArray(tier.chain)) {
        return buildConfiguredPool('all', state, configs, request);
      }
      return expandChainEntries(tier.chain, state, configs, request, now);
    }

    case 'free_then_cheap': {
      const pool = buildConfiguredPool('free_then_cheap', state, configs, request);
      return assignFreeThenCheapChainIndex(pool, state, configs, request, now);
    }

    case 'cheap_workhorse':
    case 'custom_tier': {
      const tierId =
        scope.tierId || (scope.strategy === 'cheap_workhorse' ? 'cheap_workhorse' : '');
      const tier = tierId ? configs.tiers.tiers[tierId] : undefined;
      const chainNodes =
        tier && Array.isArray(tier.chain)
          ? expandChainEntries(tier.chain, state, configs, request, now)
          : buildConfiguredPool('lowcost', state, configs, request);
      const legacyWorkbuddyCli =
        (typeof request.tier === 'string' && request.tier.trim() === 'workbuddy_cli') ||
        (typeof request.engine === 'string' && request.engine.trim() === 'workbuddy_cli');
      if (!legacyWorkbuddyCli) return chainNodes;
      const out: RawNode[] = [];
      const sourceOrder = getWorkbuddySourceOrder(state);
      for (let pin = 0; pin < sourceOrder.length; pin += 1) {
        const sourceId = sourceOrder[pin];
        if (!sourceId) continue;
        const provider = resolveWorkbuddyProviderForSource(configs.providers.providers, sourceId);
        if (!provider) continue;
        const nodes = expandWorkbuddySourceActive([sourceId], state, configs, request, 0, {
          pinOrder: pin,
          skipUnavailable: true,
        });
        out.push(...nodes.map((node) => ({ ...node, pinOrder: pin, chainIndex: 0 })));
      }
      out.push(...chainNodes);
      const bestByKey = new Map<string, RawNode>();
      for (const node of out) {
        const key = nodeKey(node.provider.id, node.model.id);
        const prev = bestByKey.get(key);
        if (!prev) {
          bestByKey.set(key, node);
          continue;
        }
        const prevPin = prev.pinOrder ?? Number.MAX_SAFE_INTEGER;
        const nextPin = node.pinOrder ?? Number.MAX_SAFE_INTEGER;
        const prevChain = prev.chainIndex ?? Number.MAX_SAFE_INTEGER;
        const nextChain = node.chainIndex ?? Number.MAX_SAFE_INTEGER;
        if (nextPin < prevPin || (nextPin === prevPin && nextChain < prevChain)) {
          bestByKey.set(key, node);
        }
      }
      return Array.from(bestByKey.values());
    }

    case 'workbuddy_or_workhorse': {
      const out: RawNode[] = [];
      const sourceOrder = getWorkbuddySourceOrder(state);
      for (let pin = 0; pin < 2; pin += 1) {
        const sourceId = sourceOrder[pin];
        if (!sourceId) continue;
        const provider = resolveWorkbuddyProviderForSource(configs.providers.providers, sourceId);
        if (!provider) continue;
        const nodes = expandWorkbuddySourceActive([sourceId], state, configs, request, 0, {
          pinOrder: pin,
          requestedModel: scope.requestedWorkbuddyModel,
          skipUnavailable: true,
        });
        out.push(...nodes.map((node) => ({ ...node, pinOrder: pin, chainIndex: 0 })));
      }
      const cheapTier = configs.tiers.tiers['cheap_workhorse'];
      if (cheapTier && Array.isArray(cheapTier.chain)) {
        out.push(...expandChainEntries(cheapTier.chain, state, configs, request, now, 2));
      } else {
        const pool = buildConfiguredPool('lowcost', state, configs, request);
        out.push(...pool.map((node, index) => ({ ...node, pinOrder: 2, chainIndex: index })));
      }
      const bestByKey = new Map<string, RawNode>();
      for (const node of out) {
        const key = nodeKey(node.provider.id, node.model.id);
        const prev = bestByKey.get(key);
        if (!prev) {
          bestByKey.set(key, node);
          continue;
        }
        const prevPin = prev.pinOrder ?? Number.MAX_SAFE_INTEGER;
        const nextPin = node.pinOrder ?? Number.MAX_SAFE_INTEGER;
        const prevChain = prev.chainIndex ?? Number.MAX_SAFE_INTEGER;
        const nextChain = node.chainIndex ?? Number.MAX_SAFE_INTEGER;
        if (nextPin < prevPin || (nextPin === prevPin && nextChain < prevChain)) {
          bestByKey.set(key, node);
        }
      }
      return Array.from(bestByKey.values());
    }

    default:
      return [];
  }
}

function resolveMaxContextPct(scope: ScopeDecision, configs: RoutingConfigs): number {
  let tierId: string | undefined;
  switch (scope.strategy) {
    case 'free_first':
      tierId = 'free_first';
      break;
    case 'free_then_cheap':
      tierId = 'free_then_cheap';
      break;
    case 'workbuddy_or_workhorse':
      tierId = 'cheap_workhorse';
      break;
    case 'cheap_workhorse':
      tierId = scope.tierId || 'cheap_workhorse';
      break;
    case 'custom_tier':
      tierId = scope.tierId;
      break;
    default:
      tierId = scope.tierId;
      break;
  }
  const tier = tierId ? configs.tiers.tiers[tierId] : undefined;
  return tier?.max_context_pct ?? 1;
}

// ───────────────────────────── Stage 2 hard gate (§3) ─────────────────────────────

function gateNode(
  raw: RawNode,
  scope: ScopeDecision,
  request: RoutingPlanRequest,
  state: HubState,
  now: number,
  maxContextPct: number,
  skipped: Array<{ nodeKey: string; reason: string }>,
  skippedSeen: Set<string>,
): GateResult {
  const provider = raw.provider;
  const model = raw.model;
  const key = nodeKey(provider.id, model.id);
  const wbSource = raw.workbuddySource ?? workbuddySourceForProvider(provider);
  const addSkipped = (reason: string): GateResult => {
    const token = `${key}|${reason}`;
    if (!skippedSeen.has(token)) {
      skippedSeen.add(token);
      skipped.push({ nodeKey: key, reason });
    }
    return {};
  };

  // 1. Disabled
  const disabled = wbSource
    ? isProviderDisabled(state, provider.id) || isWorkbuddySourceDisabled(state, wbSource, provider.id)
    : isProviderDisabled(state, provider.id);
  if (disabled) {
    if (scope.isExplicitSingleTarget || scope.isExplicitLock) {
      const label = wbSource
        ? workbuddyDisabledLabel(state, [provider.id, wbSource, scope.target])
        : disabledLabelForProvider(state, provider.id);
      return { reject: { code: 'POLICY_DISABLED', label } };
    }
    return addSkipped('provider_disabled');
  }

  // 2. Channel isolation
  if (request.channel === 'native_subagent') {
    if (scope.isCliSingleLock) {
      return { reject: { code: 'NO_CANDIDATES', label: scope.target } };
    }
    if (provider.driver === 'cli_subagent') {
      return addSkipped('cli_channel_isolated');
    }
  }

  // 3. Visibility / readiness / eligibility
  if (request.visibleProviderIds) {
    if (wbSource) {
      if (!isWorkbuddyProviderVisible(request.visibleProviderIds, provider, wbSource)) {
        return addSkipped('not_visible');
      }
    } else if (!request.visibleProviderIds.has(provider.id)) {
      return addSkipped('not_visible');
    }
  }
  if (request.cliReady === false && provider.driver === 'cli_subagent') {
    return addSkipped('cli_not_configured');
  }
  if (wbSource && !isWorkbuddySourceEligible(state, wbSource, provider)) {
    return addSkipped('source_unavailable');
  }

  // 4. Model eligibility (configured WorkBuddy models may lack routing meta)
  let meta = raw.meta;
  if (wbSource) {
    if (!meta) meta = metaForSource(request, wbSource, model.id);
    if (meta && !isWorkbuddyModelEligible(meta)) {
      return addSkipped('model_ineligible');
    }
  }

  // Bucket / cost family / native cost
  let bucket: 0 | 1 | 2;
  let costFamily: 'workbuddy' | 'api';
  let nativeCost: number;
  if (wbSource) {
    const free = meta ? isWorkbuddyModelFree(meta) : false;
    const expiring = !free && workbuddySourceHasExpiringCredits(state, wbSource, now);
    bucket = free ? 0 : expiring ? 1 : 2;
    nativeCost = free ? 0 : meta?.multiplier ?? 0;
    costFamily = 'workbuddy';
  } else {
    const free = isModelFree(provider, model);
    bucket = free ? 0 : 2;
    nativeCost = free ? 0 : blendedModelCost(provider, model);
    costFamily = 'api';
  }

  // 5. Free quota stoploss
  let warning = raw.warning;
  if (wbSource && meta && bucket === 0 && isWorkbuddyFreeQuotaExhausted(meta, now)) {
    if (scope.isExplicitLock || scope.isExplicitSingleTarget) {
      const overrideWarning = workbuddyFreeQuotaOverrideWarning(meta, now);
      if (overrideWarning) warning = overrideWarning;
    } else {
      return addSkipped('free_quota_exhausted');
    }
  }

  // 6. Cooldown
  if (wbSource) {
    if (isWorkbuddyNodeCoolingDown(state, provider.id, wbSource, key, now)) {
      return addSkipped('cooldown');
    }
  } else if (isNodeCoolingDown(state, provider.id, key, now)) {
    return addSkipped('cooldown');
  }

  // 7. Context budget
  const budget = computeContextBudget(model, provider.driver, maxContextPct);
  if (request.estimatedTokens > budget) {
    return addSkipped('context_window_too_small');
  }

  const node: EligibleNode = {
    nodeKey: key,
    provider,
    model,
    ...(warning ? { warning } : {}),
    ...(raw.reason ? { reason: raw.reason } : {}),
    ...(wbSource ? { workbuddySource: wbSource } : {}),
    canonicalProviderId: canonicalProviderId(provider.id),
    bucket,
    costFamily,
    nativeCost,
    chainIndex: raw.chainIndex,
    ...(raw.pinOrder !== undefined ? { pinOrder: raw.pinOrder } : {}),
    ...(raw.autoSwitched ? { autoSwitched: true } : {}),
    ...(raw.overwriteDefault !== undefined ? { overwriteDefault: raw.overwriteDefault } : {}),
  };
  return { accepted: { node, raw } };
}

function dedupeAcceptedPairs(pairs: AcceptedPair[]): AcceptedPair[] {
  const best = new Map<
    string,
    { pair: AcceptedPair; pin: number; chain: number; index: number }
  >();
  pairs.forEach((pair, index) => {
    const pin = pair.node.pinOrder ?? 2;
    const chain = pair.node.chainIndex;
    const existing = best.get(pair.node.nodeKey);
    if (
      !existing ||
      pin < existing.pin ||
      (pin === existing.pin &&
        (chain < existing.chain || (chain === existing.chain && index < existing.index)))
    ) {
      best.set(pair.node.nodeKey, { pair, pin, chain, index });
    }
  });
  return [...best.values()].sort((a, b) => a.index - b.index).map((entry) => entry.pair);
}

interface BuildEligibleResult {
  pairs: AcceptedPair[];
  skipped: Array<{ nodeKey: string; reason: string }>;
  reject?: { code: RoutingRejectedCode; label: string };
}

function buildEligible(
  scope: ScopeDecision,
  request: RoutingPlanRequest,
  state: HubState,
  configs: RoutingConfigs,
  now: number,
): BuildEligibleResult {
  const maxContextPct = resolveMaxContextPct(scope, configs);
  const rawNodes = expandForScope(scope, state, configs, request, now);
  const skipped: Array<{ nodeKey: string; reason: string }> = [];
  const skippedSeen = new Set<string>();
  const accepted: AcceptedPair[] = [];
  for (const raw of rawNodes) {
    const result = gateNode(
      raw,
      scope,
      request,
      state,
      now,
      maxContextPct,
      skipped,
      skippedSeen,
    );
    if (result.reject) {
      return { pairs: [], skipped, reject: result.reject };
    }
    if (result.accepted) accepted.push(result.accepted);
  }
  return { pairs: dedupeAcceptedPairs(accepted), skipped };
}

// ───────────────────────────── Decision metadata helpers ─────────────────────────────

function buildAllowedReason(
  reasonHint: ReasonHint,
  scope: ScopeDecision,
  first: RankedCandidate,
): string {
  if (scope.source === 'global_lock') return `Routing locked to ${scope.target}`;
  if (scope.source === 'subagent_lock') {
    return reasonHint.lockMode === 'fixed' ? 'subagent_override:fixed' : 'subagent_override:lock';
  }
  if (scope.source === 'agent_explicit') {
    if (reasonHint.explicitWorkbuddyModelOnly) {
      return first.reason ?? 'WorkBuddy default model';
    }
    if (reasonHint.explicitTier !== undefined) {
      return `Tier ${reasonHint.explicitTier}`;
    }
    if (reasonHint.explicitEngine !== undefined) {
      if (scope.strategy === 'single_target' && first.workbuddySource) {
        return first.reason ?? 'WorkBuddy default model';
      }
      return `Engine ${reasonHint.explicitEngine}`;
    }
  }
  if (scope.source === 'subagent_default') {
    if (reasonHint.legacyOverride) return 'subagent_override:free_then_cheap';
    if (scope.strategy === 'workbuddy_or_workhorse') {
      return first.reason ?? 'WorkBuddy default model';
    }
    return `Tier ${scope.tierId ?? scope.strategy}`;
  }
  return `Tier ${scope.tierId ?? 'cheap_workhorse'}`;
}

function buildDisplayBadge(
  scope: ScopeDecision,
  first: RankedCandidate,
  reasonHint: ReasonHint,
): string {
  const pair = `${first.provider.id}/${first.model.id}`;
  if (scope.source === 'global_lock' || scope.source === 'subagent_lock') {
    return `🔒 ${pair}`;
  }
  if (
    scope.source === 'subagent_default' &&
    (scope.strategy === 'free_then_cheap' || reasonHint.legacyOverride)
  ) {
    return '🆓 Free→Cheap';
  }
  if (first.workbuddySource) {
    if (first.reason === 'WorkBuddy model locked by user') return `🔒 ${pair}`;
    return `🤖 ${pair}`;
  }
  if (first.autoSwitched) return `🤖 ${pair}`;
  return pair;
}

function rejectedMeta(
  scope: ScopeDecision,
  code: RoutingRejectedCode,
  reason: string,
  displayBadge: string,
  skipped: Array<{ nodeKey: string; reason: string }>,
  providerId = '',
  targetOverride?: string,
): RoutingDecisionMeta {
  return {
    allowed: false,
    target: targetOverride ?? scope.target,
    providerId,
    modelId: '',
    ...(scope.tierId ? { tier: scope.tierId } : {}),
    reason,
    rejectedReason: reason,
    displayBadge,
    rejectedCode: code,
    scopeSource: scope.source,
    skipped,
  };
}

// ───────────────────────────── Main resolver (§1) ─────────────────────────────

export function resolveRoutingPlan(
  request: RoutingPlanRequest,
  state: HubState,
  configs?: RoutingConfigs,
): RoutingPlanResult {
  const cfg = configs ?? DEFAULT_CONFIGS;
  const now = request.now ?? Date.now();
  const { scope, reasonHint } = resolveScope(request, state, cfg);

  // Target-level disabled precheck (explicit single target / lock sentinel)
  const disabledLabel = precheckTargetDisabled(request, scope, state, cfg);
  if (disabledLabel) {
    const reason = `Provider ${disabledLabel} is disabled by user`;
    return {
      allowed: false,
      scope,
      decisionMeta: rejectedMeta(
        scope,
        'POLICY_DISABLED',
        reason,
        `⛔ ${disabledLabel} (disabled)`,
        [],
        disabledLabel,
      ),
      candidates: [],
    };
  }

  // Native channel CLI-source lock rejection
  if (request.channel === 'native_subagent' && scope.isCliSingleLock) {
    const reason = `Routing locked to CLI source (${scope.target}); use delegate_heavy_subagent instead.`;
    return {
      allowed: false,
      scope,
      decisionMeta: rejectedMeta(
        scope,
        'NO_CANDIDATES',
        reason,
        `⛔ ${scope.target} (CLI lock)`,
        [],
        '',
        scope.target,
      ),
      candidates: [],
    };
  }

  const built = buildEligible(scope, request, state, cfg, now);
  if (built.reject) {
    const label = built.reject.label;
    if (built.reject.code === 'POLICY_DISABLED') {
      const reason = `Provider ${label} is disabled by user`;
      return {
        allowed: false,
        scope,
        decisionMeta: rejectedMeta(
          scope,
          'POLICY_DISABLED',
          reason,
          `⛔ ${label} (disabled)`,
          built.skipped,
          label,
        ),
        candidates: [],
      };
    }
    const reason = `Routing locked to CLI source (${scope.target}); use delegate_heavy_subagent instead.`;
    return {
      allowed: false,
      scope,
      decisionMeta: rejectedMeta(
        scope,
        'NO_CANDIDATES',
        reason,
        `⛔ ${scope.target} (CLI lock)`,
        built.skipped,
        '',
        scope.target,
      ),
      candidates: [],
    };
  }

  const eligibleNodes = built.pairs.map((pair) => pair.node);
  if (eligibleNodes.length === 0) {
    const skipped = built.skipped;
    const skippedReasons = new Set(skipped.map((entry) => entry.reason));
    let code: RoutingRejectedCode = 'NO_CANDIDATES';
    let reason = 'No eligible provider available';
    let badge = '⛔ no eligible providers';

    if (
      skippedReasons.has('cli_not_configured') ||
      (scope.isExplicitSingleTarget && scope.isCliSingleLock)
    ) {
      code = 'CLI_NOT_CONFIGURED';
      reason = CLI_NOT_CONFIGURED_MESSAGE;
      badge = '⛔ CLI not configured';
    } else if (
      skipped.length > 0 &&
      skipped.every((entry) => entry.reason === 'context_window_too_small')
    ) {
      code = 'CONTEXT_TOO_LARGE';
      reason = 'Request exceeds the context window of all available candidates';
      badge = '⛔ context too large';
    }

    return {
      allowed: false,
      scope,
      decisionMeta: rejectedMeta(scope, code, reason, badge, skipped),
      candidates: [],
    };
  }

  const ranked = rankCandidates(eligibleNodes, scope.strategy, state);
  const first = ranked[0];
  const reason = buildAllowedReason(reasonHint, scope, first);
  const displayBadge = buildDisplayBadge(scope, first, reasonHint);

  const decisionMeta: RoutingDecisionMeta = {
    allowed: true,
    target: scope.target,
    providerId: first.provider.id,
    modelId: first.model.id,
    ...(scope.tierId ? { tier: scope.tierId } : {}),
    reason,
    displayBadge,
    ...(first.warning ? { warning: first.warning } : {}),
    ...(first.autoSwitched !== undefined ? { autoSwitched: first.autoSwitched } : {}),
    ...(first.overwriteDefault !== undefined ? { overwriteDefault: first.overwriteDefault } : {}),
    scopeSource: scope.source,
    skipped: built.skipped,
  };

  return { allowed: true, scope, decisionMeta, candidates: ranked };
}

/**
 * Build the gated eligible node pool without ranking (helper for 3b/3c).
 */
export function buildPlanCandidates(
  request: RoutingPlanRequest,
  state: HubState,
  configs?: RoutingConfigs,
): BuildPlanCandidatesResult {
  const cfg = configs ?? DEFAULT_CONFIGS;
  const now = request.now ?? Date.now();
  const { scope } = resolveScope(request, state, cfg);

  const disabledLabel = precheckTargetDisabled(request, scope, state, cfg);
  if (disabledLabel) {
    return { scope, candidates: [], skipped: [], rejectedCode: 'POLICY_DISABLED' };
  }
  if (request.channel === 'native_subagent' && scope.isCliSingleLock) {
    return { scope, candidates: [], skipped: [], rejectedCode: 'NO_CANDIDATES' };
  }
  const built = buildEligible(scope, request, state, cfg, now);
  if (built.reject) {
    return {
      scope,
      candidates: [],
      skipped: built.skipped,
      rejectedCode: built.reject.code,
    };
  }
  return {
    scope,
    candidates: built.pairs.map((pair) => pair.node),
    skipped: built.skipped,
  };
}
