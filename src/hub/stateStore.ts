/**
 * Hub persistent state + runtime discovery file (Contract v1 §1, §3).
 * Node stdlib only; no Electron imports.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  addProviderToConfigFile,
  createDefaultProvidersConfig,
  createDefaultTiersConfig,
  ensureHubConfigFiles,
  getVisibleProviders,
  loadHubConfigs,
  updateProviderConfigInFile,
  watchHubConfigs,
  type AddProviderInput,
  type CustomModelLike,
  type UpdateProviderConfigInput,
} from './config';
import type {
  CooldownEntry,
  HubFlashEvent,
  HubPublicSnapshot,
  HubRuntimeInfo,
  HubState,
  ProviderConfig,
  ProviderPriorityConfig,
  ProviderQuotaSnapshot,
  ProvidersConfigFile,
  SubagentDefaultPolicy,
  SubagentDefaultStrategy,
  SubagentOverridePolicy,
  TaskSnapshot,
  ThinkingLevel,
  TiersConfigFile,
  VisibleProviderSummary,
  WorkbuddySourceId,
  WorkbuddySourcePublicSnapshot,
  WorkbuddySourceState,
} from './types';
import { normalizeLockedTarget, normalizeWorkbuddyEdition } from './types';
import { normalizeWorkbuddyPermissionMode } from './drivers/cliSubagent';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  editionForSourceId,
  getWorkbuddyProfileDir,
  isWorkbuddyAuthLoggedIn,
  labelForWorkbuddySource,
  migrateLegacyWorkbuddyStateFiles,
  normalizeWorkbuddyAuthInfo,
  normalizeWorkbuddySourceId,
} from './workbuddyProfiles';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
} from './timezone';
import {
  createDefaultCompactionConfig,
  normalizeCompactionConfig,
  sanitizeHistoryLogLine,
  sanitizeZeroBodyPayload,
  type ContextCompactionConfig,
} from './contextCompactor';

const MAX_TASKS = 50;
const MAX_LOGS_PER_TASK = 200;
/** Contract UI v3.4 §2.3 — maximum pinned favorite providers (excluding Hub keystone). */
export const MAX_PINNED_SLOTS = 6;

export interface HubStateStoreOptions {
  dataDir: string;
  now?: () => number;
  loadCustomModels?: () => CustomModelLike[];
  env?: NodeJS.ProcessEnv;
  cliReady?: boolean;
  watch?: boolean;
  /** Contract UI v3.6 §1 — optional runtime compaction overrides. */
  compaction?: Partial<ContextCompactionConfig>;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function createDefaultWorkbuddySourceState(sourceId: WorkbuddySourceId): WorkbuddySourceState {
  const isIntl = sourceId === WORKBUDDY_SOURCE_INTL;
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
    resetTimezone: isIntl ? DEFAULT_RESET_TIMEZONE_INTL : DEFAULT_RESET_TIMEZONE_CN,
  };
}

function createDefaultState(now: number): HubState {
  const cnState = createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_CN);
  const intlState = createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_INTL);
  return {
    version: 1,
    updatedAt: iso(now),
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
    workbuddy: cnState,
    workbuddySources: {
      [WORKBUDDY_SOURCE_CN]: cnState,
      [WORKBUDDY_SOURCE_INTL]: intlState,
    },
    workbuddyActiveSource: WORKBUDDY_SOURCE_CN,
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

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function clampPinned(slots: unknown): string[] {
  if (!Array.isArray(slots)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const slot of slots) {
    if (typeof slot !== 'string' || !slot || seen.has(slot)) continue;
    // The Subagent Hub keystone (Overview) is always slot 1 and never counts toward favorites.
    if (slot === 'overview') continue;
    seen.add(slot);
    out.push(slot);
    if (out.length >= MAX_PINNED_SLOTS) break;
  }
  return out;
}

const SUBAGENT_OVERRIDE_MODES: ReadonlyArray<string> = [
  'inherit',
  'lock',
  'fixed',
  'free_then_cheap',
];
const SUBAGENT_DEFAULT_STRATEGIES: ReadonlyArray<string> = [
  'free_first',
  'free_then_cheap',
  'cheap_workhorse',
  'workbuddy_or_workhorse',
];

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return value === 'off' || value === 'low' || value === 'medium' || value === 'high';
}

function isSubagentDefaultStrategy(value: unknown): value is SubagentDefaultStrategy {
  return typeof value === 'string' && SUBAGENT_DEFAULT_STRATEGIES.includes(value);
}

/** Sanitize a persisted subagentOverrides map into a clean record. */
function sanitizeSubagentOverrides(raw: unknown): Record<string, SubagentOverridePolicy> {
  const out: Record<string, SubagentOverridePolicy> = {};
  if (!isObject(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || !key || !isObject(value)) continue;
    const mode = value.mode;
    if (typeof mode !== 'string' || !SUBAGENT_OVERRIDE_MODES.includes(mode)) continue;
    const policy: SubagentOverridePolicy = { mode: mode as SubagentOverridePolicy['mode'] };
    if (typeof value.target === 'string') policy.target = value.target;
    if (isThinkingLevel(value.thinkingLevel)) policy.thinkingLevel = value.thinkingLevel;
    out[key] = policy;
  }
  return out;
}

/** Sanitize a persisted subagentDefaults map into a clean record. */
function sanitizeSubagentDefaults(raw: unknown): Record<string, SubagentDefaultPolicy> {
  const out: Record<string, SubagentDefaultPolicy> = {};
  if (!isObject(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || !key || !isObject(value)) continue;
    if (!isSubagentDefaultStrategy(value.strategy)) continue;
    const policy: SubagentDefaultPolicy = { strategy: value.strategy };
    if (isThinkingLevel(value.thinkingLevel)) policy.thinkingLevel = value.thinkingLevel;
    out[key] = policy;
  }
  return out;
}

function sanitizeDisabledProviders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) seen.add(item.trim());
  }
  return [...seen].sort();
}

const PROVIDER_PRIORITY_ALIAS_EXPANSIONS: Record<string, ReadonlyArray<string>> = {
  workbuddy: ['workbuddy-cn', 'workbuddy-intl'],
  workbuddy_cli: ['workbuddy-cn', 'workbuddy-intl'],
  'wb-cn': ['workbuddy-cn'],
  cn: ['workbuddy-cn'],
  'wb-intl': ['workbuddy-intl'],
  intl: ['workbuddy-intl'],
};

function sanitizeProviderPriorityOrder(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string): void => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    const expanded = PROVIDER_PRIORITY_ALIAS_EXPANSIONS[lower];
    if (expanded) {
      for (const key of expanded) push(key);
    } else if (lower === 'workbuddy-cn' || lower === 'workbuddy-intl') {
      push(lower);
    } else {
      push(trimmed);
    }
  }
  return out;
}

function sanitizeProviderPriority(raw: unknown): ProviderPriorityConfig {
  if (!isObject(raw)) return { enabled: false, order: [] };
  return {
    enabled: raw.enabled === true,
    order: sanitizeProviderPriorityOrder(raw.order),
  };
}

function sanitizeWorkbuddySourceState(
  raw: unknown,
  defaults: WorkbuddySourceState,
  sourceId: WorkbuddySourceId,
): WorkbuddySourceState {
  const out: WorkbuddySourceState = {
    ...defaults,
    allowedAutoModels: [...defaults.allowedAutoModels],
    expiringSoon: defaults.expiringSoon.map((entry) => ({ ...entry })),
  };
  if (isObject(raw)) {
    for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
      if (raw[key] !== undefined) {
        (out as unknown as Record<string, unknown>)[key] = raw[key];
      }
    }
  }
  out.edition = normalizeWorkbuddyEdition(out.edition ?? defaults.edition);
  if (Array.isArray(out.allowedAutoModels)) {
    out.allowedAutoModels = out.allowedAutoModels.filter((m): m is string => typeof m === 'string');
  } else {
    out.allowedAutoModels = [...defaults.allowedAutoModels];
  }
  if (!Array.isArray(out.expiringSoon)) out.expiringSoon = [];
  out.resetTimezone = normalizeResetTimezone(
    out.resetTimezone,
    sourceId === WORKBUDDY_SOURCE_INTL ? DEFAULT_RESET_TIMEZONE_INTL : DEFAULT_RESET_TIMEZONE_CN,
  );
  const permissionMode = normalizeWorkbuddyPermissionMode(out.permissionMode);
  if (permissionMode) out.permissionMode = permissionMode;
  else delete out.permissionMode;
  // Contract P0 v1 §R3.3: legacy hub-state.json has no `auth`; preserve
  // legacy loggedIn and leave auth unset so index/httpRoutes can reconcile
  // strict local auth and persist it.
  const isLegacyWithoutAuth =
    isObject(raw) && !Object.prototype.hasOwnProperty.call(raw, 'auth');
  if (isLegacyWithoutAuth) {
    delete out.auth;
    out.loggedIn = (raw as Record<string, unknown>).loggedIn === true;
    return out;
  }
  out.auth = normalizeWorkbuddyAuthInfo(out.auth);
  out.loggedIn = isWorkbuddyAuthLoggedIn(out.auth.state);
  return out;
}

function ensureWorkbuddySources(
  state: HubState,
): Record<WorkbuddySourceId, WorkbuddySourceState> {
  const existingSources = state.workbuddySources;
  const cnSource = existingSources?.[WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
  const intlSource =
    existingSources?.[WORKBUDDY_SOURCE_INTL] ?? createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_INTL);
  if (cnSource !== state.workbuddy) {
    Object.assign(state.workbuddy, cnSource);
  }
  state.workbuddySources = {
    [WORKBUDDY_SOURCE_CN]: state.workbuddy,
    [WORKBUDDY_SOURCE_INTL]: intlSource,
  };
  state.workbuddyActiveSource =
    normalizeWorkbuddySourceId(state.workbuddyActiveSource) ?? WORKBUDDY_SOURCE_CN;
  return state.workbuddySources;
}

/** Read per-source WorkBuddy state (legacy aliases and omitted ids resolve to CN). */
export function getWorkbuddySourceState(
  state: HubState,
  sourceId?: WorkbuddySourceId | string | null,
): WorkbuddySourceState {
  const canonical = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
  if (canonical === WORKBUDDY_SOURCE_CN) {
    return state.workbuddySources?.[WORKBUDDY_SOURCE_CN] ?? state.workbuddy;
  }
  return (
    state.workbuddySources?.[WORKBUDDY_SOURCE_INTL] ??
    createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_INTL)
  );
}

/** Merge a persisted (possibly older) state document onto defaults. */
function migrateState(raw: unknown, now: number): HubState {
  const base = createDefaultState(now);
  if (!isObject(raw)) return base;
  const state = base;
  if (isObject(raw.routing)) {
    if (typeof raw.routing.allowAgentPickEngine === 'boolean')
      state.routing.allowAgentPickEngine = raw.routing.allowAgentPickEngine;
    if (typeof raw.routing.lockedTarget === 'string')
      state.routing.lockedTarget = normalizeLockedTarget(raw.routing.lockedTarget);
    if (raw.routing.paidFamilyOrder === 'workbuddy_first' || raw.routing.paidFamilyOrder === 'api_first')
      state.routing.paidFamilyOrder = raw.routing.paidFamilyOrder;
    if (
      raw.routing.nativeTierFallbackMode === 'passthrough_with_warning' ||
      raw.routing.nativeTierFallbackMode === 'block'
    )
      state.routing.nativeTierFallbackMode = raw.routing.nativeTierFallbackMode;
  }
  if (isObject(raw.deepseek)) {
    if (typeof raw.deepseek.selectedModel === 'string') state.deepseek.selectedModel = raw.deepseek.selectedModel;
    if (typeof raw.deepseek.thinkingLevel === 'string')
      state.deepseek.thinkingLevel = raw.deepseek.thinkingLevel as ThinkingLevel;
    if (typeof raw.deepseek.balanceCny === 'number' || raw.deepseek.balanceCny === null)
      state.deepseek.balanceCny = raw.deepseek.balanceCny as number | null;
  }
  const rawWorkbuddySources = isObject(raw.workbuddySources) ? raw.workbuddySources : undefined;
  const findRawWorkbuddySource = (sourceId: WorkbuddySourceId): unknown => {
    if (!rawWorkbuddySources) return undefined;
    for (const [key, value] of Object.entries(rawWorkbuddySources)) {
      if (normalizeWorkbuddySourceId(key) === sourceId && value !== undefined) return value;
    }
    return undefined;
  };
  const legacyWorkbuddyPresent = isObject(raw.workbuddy);
  const legacyWorkbuddy = legacyWorkbuddyPresent
    ? (raw.workbuddy as Record<string, unknown>)
    : {};
  const explicitCn = findRawWorkbuddySource(WORKBUDDY_SOURCE_CN);
  const cnSeed: Record<string, unknown> = {
    ...legacyWorkbuddy,
    ...(isObject(explicitCn) ? explicitCn : {}),
  };
  // One-time legacy migration: pre-dual-source state persisted a single
  // `workbuddy` object that could be `enabled: false` even when logged in.
  // Only apply while there is no explicit per-source CN state so later user
  // disables in `workbuddySources` are respected on subsequent loads.
  if (
    legacyWorkbuddyPresent &&
    !isObject(explicitCn) &&
    legacyWorkbuddy.loggedIn === true &&
    cnSeed.enabled !== true
  ) {
    cnSeed.enabled = true;
  }
  const cnState = sanitizeWorkbuddySourceState(
    cnSeed,
    createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_CN),
    WORKBUDDY_SOURCE_CN,
  );
  const explicitIntl = findRawWorkbuddySource(WORKBUDDY_SOURCE_INTL);
  const intlState = sanitizeWorkbuddySourceState(
    isObject(explicitIntl) ? explicitIntl : undefined,
    createDefaultWorkbuddySourceState(WORKBUDDY_SOURCE_INTL),
    WORKBUDDY_SOURCE_INTL,
  );
  state.workbuddySources = {
    [WORKBUDDY_SOURCE_CN]: cnState,
    [WORKBUDDY_SOURCE_INTL]: intlState,
  };
  // Legacy `workbuddy` mirrors CN for backward compatibility.
  state.workbuddy = cnState;
  state.workbuddyActiveSource =
    normalizeWorkbuddySourceId(raw.workbuddyActiveSource) ?? WORKBUDDY_SOURCE_CN;
  if (isObject(raw.providerSettings)) state.providerSettings = raw.providerSettings as HubState['providerSettings'];
  if (isObject(raw.cooldowns)) state.cooldowns = raw.cooldowns as Record<string, CooldownEntry>;
  if (isObject(raw.quotas)) state.quotas = raw.quotas as Record<string, ProviderQuotaSnapshot>;
  if (Array.isArray(raw.tasks)) {
    let recoveredOrphan = false;
    state.tasks = (raw.tasks as TaskSnapshot[])
      .filter((task) => isObject(task) && typeof task.taskId === 'string')
      .map((task): TaskSnapshot => {
        // Boot recovery: anything still queued/running was orphaned by the previous process.
        let recovered: TaskSnapshot = task;
        if (task.status === 'queued' || task.status === 'running') {
          recoveredOrphan = true;
          recovered = { ...task, status: 'interrupted', updatedAt: iso(now), endedAt: iso(now) };
        }
        // Zero-body history guard for previously persisted records.
        return sanitizeZeroBodyPayload(recovered) as TaskSnapshot;
      })
      .slice(-MAX_TASKS);
    // Crashed tasks must not leave stale deducted credits behind.
    if (recoveredOrphan) {
      state.workbuddySources![WORKBUDDY_SOURCE_CN].activeTaskSpentCredits = 0;
      state.workbuddySources![WORKBUDDY_SOURCE_INTL].activeTaskSpentCredits = 0;
      state.workbuddy = state.workbuddySources![WORKBUDDY_SOURCE_CN];
    }
  }
  if (isObject(raw.ui) && Array.isArray(raw.ui.pinnedSlots)) {
    state.ui.pinnedSlots = clampPinned(raw.ui.pinnedSlots);
  }
  const migratedOverrides = sanitizeSubagentOverrides(raw.subagentOverrides);
  const migratedDefaults = sanitizeSubagentDefaults(raw.subagentDefaults);
  for (const [key, policy] of Object.entries(migratedOverrides)) {
    if (policy.mode === 'free_then_cheap') {
      const def: SubagentDefaultPolicy = { strategy: 'free_then_cheap' };
      if (policy.thinkingLevel) def.thinkingLevel = policy.thinkingLevel;
      migratedDefaults[key] = def;
      delete migratedOverrides[key];
    } else if (policy.mode === 'fixed') {
      const normalized: SubagentOverridePolicy = { mode: 'lock' };
      if (policy.target !== undefined) normalized.target = policy.target;
      if (policy.thinkingLevel !== undefined) normalized.thinkingLevel = policy.thinkingLevel;
      migratedOverrides[key] = normalized;
    }
  }
  state.subagentOverrides = migratedOverrides;
  if (Object.keys(migratedDefaults).length > 0) state.subagentDefaults = migratedDefaults;
  else delete state.subagentDefaults;
  state.disabledProviders = sanitizeDisabledProviders(raw.disabledProviders);
  state.providerPriority = sanitizeProviderPriority(raw.providerPriority);
  state.updatedAt = iso(now);
  return state;
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

const WORKBUDDY_SOURCE_STATE_KEYS: ReadonlyArray<keyof WorkbuddySourceState> = [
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

function normalizedSubagentOverrides(
  raw: Record<string, SubagentOverridePolicy> | undefined,
): Array<[string, SubagentOverridePolicy]> {
  const clean = sanitizeSubagentOverrides(raw ?? {});
  return Object.keys(clean)
    .sort()
    .map((key) => [key, clean[key]]);
}

function normalizedSubagentDefaults(
  raw: Record<string, SubagentDefaultPolicy> | undefined,
): Array<[string, SubagentDefaultPolicy]> {
  const clean = sanitizeSubagentDefaults(raw ?? {});
  return Object.keys(clean)
    .sort()
    .map((key) => [key, clean[key]]);
}

/** Canonical fingerprint of the schema-relevant slice of state. */
function schemaFingerprint(state: HubState, providers: VisibleProviderSummary[]): string {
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
          [WORKBUDDY_SOURCE_CN]: {
            enabled: state.workbuddySources[WORKBUDDY_SOURCE_CN].enabled,
            selectedModel: state.workbuddySources[WORKBUDDY_SOURCE_CN].selectedModel,
            allowAutoModelSwitch: state.workbuddySources[WORKBUDDY_SOURCE_CN].allowAutoModelSwitch,
            allowedAutoModels: state.workbuddySources[WORKBUDDY_SOURCE_CN].allowedAutoModels,
          },
          [WORKBUDDY_SOURCE_INTL]: {
            enabled: state.workbuddySources[WORKBUDDY_SOURCE_INTL].enabled,
            selectedModel: state.workbuddySources[WORKBUDDY_SOURCE_INTL].selectedModel,
            allowAutoModelSwitch: state.workbuddySources[WORKBUDDY_SOURCE_INTL].allowAutoModelSwitch,
            allowedAutoModels: state.workbuddySources[WORKBUDDY_SOURCE_INTL].allowedAutoModels,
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

export class HubStateStore {
  private readonly hubDir: string;
  private readonly statePath: string;
  private readonly now: () => number;
  private readonly loadCustomModels?: () => CustomModelLike[];
  private readonly env?: NodeJS.ProcessEnv;
  private cliReady: boolean;
  private state: HubState;
  private configs: {
    providers: ProvidersConfigFile;
    tiers: TiersConfigFile;
    compaction: ContextCompactionConfig;
  };
  private compaction: ContextCompactionConfig;
  private readonly compactionOverride?: Partial<ContextCompactionConfig>;
  private visible: VisibleProviderSummary[];
  private fingerprint: string;
  private revision = 0;
  private stateListeners = new Set<(snapshot: HubPublicSnapshot) => void>();
  private schemaListeners = new Set<(reason: string, snapshot: HubPublicSnapshot) => void>();
  private flashListeners = new Set<(event: HubFlashEvent) => void>();
  private watcher: { close(): void } | null = null;
  private disposed = false;

  constructor(options: HubStateStoreOptions) {
    this.hubDir = path.join(options.dataDir, 'hub');
    this.statePath = path.join(this.hubDir, 'hub-state.json');
    this.now = options.now ?? Date.now;
    this.loadCustomModels = options.loadCustomModels;
    this.env = options.env;
    this.cliReady = options.cliReady === true;
    this.compactionOverride = options.compaction;
    ensureHubConfigFiles(this.hubDir);
    try {
      migrateLegacyWorkbuddyStateFiles(this.hubDir);
    } catch {
      /* best-effort legacy per-source file copy */
    }
    this.configs = loadHubConfigs(this.hubDir);
    this.compaction = normalizeCompactionConfig(
      { ...this.configs.compaction, ...(this.compactionOverride ?? {}) },
      createDefaultCompactionConfig(),
    );
    this.state = this.loadState();
    this.visible = this.computeVisible();
    this.fingerprint = schemaFingerprint(this.state, this.visible);
    if (options.watch) {
      this.watcher = watchHubConfigs(this.hubDir, () => this.reloadConfigs());
    }
  }

  private loadState(): HubState {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
    } catch {
      raw = undefined;
    }
    const state = migrateState(raw, this.now());
    this.persist(state);
    return state;
  }

  private persist(state: HubState): void {
    try {
      writeJsonAtomic(this.statePath, state);
    } catch {
      /* persistence failures must not crash the hub */
    }
  }

  private computeVisible(): VisibleProviderSummary[] {
    return getVisibleProviders(this.configs.providers, {
      env: this.env,
      loadCustomModels: this.loadCustomModels,
      cliReady: this.cliReady,
    });
  }

  private commit(mutate: (state: HubState) => void): HubState {
    mutate(this.state);
    this.state.updatedAt = iso(this.now());
    this.persist(this.state);
    this.flush();
    return this.state;
  }

  /** Emit state + schema-dirty notifications synchronously to all listeners. */
  private flush(): void {
    if (this.disposed) return;
    this.revision += 1;
    const snapshot = this.getPublicSnapshot();
    for (const fn of this.stateListeners) {
      try {
        fn(snapshot);
      } catch {
        /* listener errors are isolated */
      }
    }
    const next = schemaFingerprint(this.state, this.visible);
    if (next !== this.fingerprint) {
      this.fingerprint = next;
      for (const fn of this.schemaListeners) {
        try {
          fn('state', snapshot);
        } catch {
          /* isolated */
        }
      }
    }
  }

  getState(): HubState {
    return this.state;
  }

  getConfigs(): {
    providers: ProvidersConfigFile;
    tiers: TiersConfigFile;
    compaction: ContextCompactionConfig;
  } {
    return this.configs;
  }

  getCompactionConfig(): ContextCompactionConfig {
    return { ...this.compaction };
  }

  setCompactionConfig(patch: Partial<ContextCompactionConfig>): ContextCompactionConfig {
    this.compaction = normalizeCompactionConfig({ ...this.compaction, ...(patch ?? {}) });
    this.flush();
    return { ...this.compaction };
  }

  getVisibleProviders(): VisibleProviderSummary[] {
    return this.visible;
  }

  /** Contract UI v3.6 §2 — refresh CLI readiness after login/re-probe. */
  setCliReady(ready: boolean): boolean {
    const next = Boolean(ready);
    if (next === this.cliReady) return false;
    this.cliReady = next;
    this.visible = this.computeVisible();
    this.flush();
    return true;
  }

  private buildWorkbuddySourceSnapshot(sourceId: WorkbuddySourceId): WorkbuddySourcePublicSnapshot {
    const sourceState = getWorkbuddySourceState(this.state, sourceId);
    const provider = this.configs.providers.providers.find((p) => p.id === sourceId);
    const edition = editionForSourceId(sourceId);
    const resetTimezone = normalizeResetTimezone(
      sourceState.resetTimezone ?? provider?.resetTimezone,
      edition === 'intl' ? DEFAULT_RESET_TIMEZONE_INTL : DEFAULT_RESET_TIMEZONE_CN,
    );
    let safeConfig: ProviderConfig | undefined;
    if (provider) {
      const { apiKey: _apiKey, apiKeyEnc: _apiKeyEnc, ...rest } = provider;
      const cleaned: ProviderConfig = { ...rest };
      if (cleaned.api_key_ref?.startsWith('inline:')) delete cleaned.api_key_ref;
      safeConfig = cleaned;
    }
    return {
      providerId: sourceId,
      label: provider?.label ?? labelForWorkbuddySource(sourceId),
      edition,
      loggedIn: sourceState.loggedIn ?? false,
      profileDir: getWorkbuddyProfileDir(this.hubDir, sourceId),
      profileIsolated: true,
      resetTimezone,
      selectedModel: sourceState.selectedModel,
      ...(safeConfig ? { config: safeConfig } : {}),
      ...(sourceState.freeQuota ? { freeQuota: sourceState.freeQuota } : {}),
      ...(sourceState.credentialHealth ? { credentialHealth: sourceState.credentialHealth } : {}),
    };
  }

  getPublicSnapshot(deepseekStats?: unknown): HubPublicSnapshot {
    return {
      version: 1,
      revision: this.revision,
      state: this.state,
      providers: this.visible,
      tiers: this.configs.tiers.tiers,
      cliReady: this.cliReady,
      ...(deepseekStats !== undefined ? { deepseekStats } : {}),
      compaction: { ...this.compaction },
      workbuddyActiveSource:
        normalizeWorkbuddySourceId(this.state.workbuddyActiveSource) ?? WORKBUDDY_SOURCE_CN,
      workbuddySources: {
        [WORKBUDDY_SOURCE_CN]: this.buildWorkbuddySourceSnapshot(WORKBUDDY_SOURCE_CN),
        [WORKBUDDY_SOURCE_INTL]: this.buildWorkbuddySourceSnapshot(WORKBUDDY_SOURCE_INTL),
      },
    };
  }

  setRouting(patch: Partial<HubState['routing']>): HubState {
    return this.commit((state) => {
      if (typeof patch.allowAgentPickEngine === 'boolean')
        state.routing.allowAgentPickEngine = patch.allowAgentPickEngine;
      if (typeof patch.lockedTarget === 'string')
        state.routing.lockedTarget = normalizeLockedTarget(patch.lockedTarget);
      if (patch.paidFamilyOrder === 'workbuddy_first' || patch.paidFamilyOrder === 'api_first')
        state.routing.paidFamilyOrder = patch.paidFamilyOrder;
      if (
        patch.nativeTierFallbackMode === 'passthrough_with_warning' ||
        patch.nativeTierFallbackMode === 'block'
      )
        state.routing.nativeTierFallbackMode = patch.nativeTierFallbackMode;
    });
  }

  getWorkbuddyActiveSource(): WorkbuddySourceId {
    return normalizeWorkbuddySourceId(this.state.workbuddyActiveSource) ?? WORKBUDDY_SOURCE_CN;
  }

  getWorkbuddySourceState(sourceId?: WorkbuddySourceId | string | null): WorkbuddySourceState {
    return getWorkbuddySourceState(this.state, sourceId);
  }

  setWorkbuddyActiveSource(sourceId: string): HubState {
    return this.commit((state) => {
      ensureWorkbuddySources(state);
      state.workbuddyActiveSource = normalizeWorkbuddySourceId(sourceId) ?? WORKBUDDY_SOURCE_CN;
    });
  }

  setWorkbuddyConfig(
    patch: Partial<WorkbuddySourceState> & { sourceId?: string; providerId?: string; source?: string },
    sourceIdOrOptions?:
      | string
      | { sourceId?: string; providerId?: string; source?: string; edition?: string; setActive?: boolean },
  ): HubState {
    return this.commit((state) => {
      const sources = ensureWorkbuddySources(state);
      let selector: unknown;
      let patchSelectedSource = false;
      if (typeof sourceIdOrOptions === 'string') {
        selector = sourceIdOrOptions;
      } else if (isObject(sourceIdOrOptions)) {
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
      const canonical = normalizeWorkbuddySourceId(selector) ?? WORKBUDDY_SOURCE_CN;
      const target = sources[canonical];
      const cleanPatch: Partial<WorkbuddySourceState> = {};
      for (const key of WORKBUDDY_SOURCE_STATE_KEYS) {
        const value = (patch as Record<string, unknown>)[key];
        if (value !== undefined) {
          (cleanPatch as Record<string, unknown>)[key] = value;
        }
      }
      if (cleanPatch.edition !== undefined) {
        cleanPatch.edition = normalizeWorkbuddyEdition(cleanPatch.edition);
      }
      if (cleanPatch.allowedAutoModels !== undefined) {
        cleanPatch.allowedAutoModels = Array.isArray(cleanPatch.allowedAutoModels)
          ? cleanPatch.allowedAutoModels.filter((m): m is string => typeof m === 'string')
          : [];
      }
      if (cleanPatch.resetTimezone !== undefined) {
        cleanPatch.resetTimezone = normalizeResetTimezone(
          cleanPatch.resetTimezone,
          canonical === WORKBUDDY_SOURCE_INTL
            ? DEFAULT_RESET_TIMEZONE_INTL
            : DEFAULT_RESET_TIMEZONE_CN,
        );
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
        target.auth = normalizeWorkbuddyAuthInfo(patch.auth);
      } else if (loggedInPatched) {
        if (patch.loggedIn === true) {
          target.auth = { state: 'unverified_local', verifiedAt: null };
        } else {
          const existingState = normalizeWorkbuddyAuthInfo(target.auth).state;
          if (existingState !== 'auth_expired' && existingState !== 'account_restricted') {
            target.auth = { state: 'disconnected', verifiedAt: null };
          } else {
            target.auth = normalizeWorkbuddyAuthInfo(target.auth);
          }
        }
      } else if (target.auth !== undefined) {
        target.auth = normalizeWorkbuddyAuthInfo(target.auth);
      }
      if (target.auth !== undefined) {
        target.loggedIn = isWorkbuddyAuthLoggedIn(target.auth.state);
      }
      if (canonical === WORKBUDDY_SOURCE_CN) {
        if (state.workbuddy !== target) {
          Object.assign(state.workbuddy, target);
        }
        state.workbuddySources = {
          [WORKBUDDY_SOURCE_CN]: state.workbuddy,
          [WORKBUDDY_SOURCE_INTL]: sources[WORKBUDDY_SOURCE_INTL],
        };
      } else {
        state.workbuddySources = {
          [WORKBUDDY_SOURCE_CN]: state.workbuddy,
          [WORKBUDDY_SOURCE_INTL]: target,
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

  setProviderSetting(
    providerId: string,
    patch: { selectedModel?: string; thinkingLevel?: ThinkingLevel; enabledFreeModels?: string[] },
  ): HubState {
    return this.commit((state) => {
      const current = state.providerSettings[providerId] ?? {};
      state.providerSettings[providerId] = { ...current, ...patch };
    });
  }

  setPinnedSlots(slots: string[]): HubState {
    return this.commit((state) => {
      state.ui.pinnedSlots = clampPinned(slots);
    });
  }

  /** Atomically update a provider's credential/endpoint, reload configs, and return the public snapshot. */
  updateProviderConfig(providerId: string, patch: UpdateProviderConfigInput): HubPublicSnapshot {
    updateProviderConfigInFile(this.hubDir, providerId, patch);
    this.reloadConfigs();
    return this.getPublicSnapshot();
  }

  /** Atomically append a new custom provider, reload configs, and return the public snapshot. */
  addProvider(input: AddProviderInput): HubPublicSnapshot {
    addProviderToConfigFile(this.hubDir, input);
    this.reloadConfigs();
    return this.getPublicSnapshot();
  }

  /** Enable or disable a provider, maintaining a deduplicated sorted list. */
  setProviderDisabled(providerId: string, disabled: boolean): HubState {
    const id = typeof providerId === 'string' ? providerId.trim() : '';
    if (!id) return this.state;
    return this.commit((state) => {
      const set = new Set(state.disabledProviders ?? []);
      if (disabled) set.add(id);
      else set.delete(id);
      state.disabledProviders = [...set].sort();
    });
  }

  /** Update the user-defined subagent provider priority order and enabled flag. */
  setProviderPriority(patch: Partial<ProviderPriorityConfig>): HubState {
    return this.commit((state) => {
      const current = sanitizeProviderPriority(state.providerPriority);
      const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled;
      const nextOrder =
        patch.order !== undefined ? sanitizeProviderPriorityOrder(patch.order) : current.order;
      state.providerPriority = { enabled: nextEnabled, order: nextOrder };
    });
  }

  /** Set or clear a per-subagent model override policy. */
  setSubagentOverride(subagentKey: string, policy: SubagentOverridePolicy | null): HubState {
    return this.commit((state) => {
      if (!subagentKey) return;
      if (!state.subagentOverrides) state.subagentOverrides = {};
      if (policy == null || policy.mode === 'inherit') {
        delete state.subagentOverrides[subagentKey];
        if (state.subagentDefaults) {
          delete state.subagentDefaults[subagentKey];
          if (Object.keys(state.subagentDefaults).length === 0) delete state.subagentDefaults;
        }
        return;
      }
      if (policy.mode === 'free_then_cheap') {
        delete state.subagentOverrides[subagentKey];
        const clean: SubagentDefaultPolicy = { strategy: 'free_then_cheap' };
        if (isThinkingLevel(policy.thinkingLevel)) clean.thinkingLevel = policy.thinkingLevel;
        if (!state.subagentDefaults) state.subagentDefaults = {};
        state.subagentDefaults[subagentKey] = clean;
        return;
      }
      if (policy.mode === 'lock' || policy.mode === 'fixed') {
        const clean: SubagentOverridePolicy = { mode: 'lock' };
        if (typeof policy.target === 'string') clean.target = policy.target;
        if (isThinkingLevel(policy.thinkingLevel)) clean.thinkingLevel = policy.thinkingLevel;
        state.subagentOverrides[subagentKey] = clean;
        if (state.subagentDefaults) {
          delete state.subagentDefaults[subagentKey];
          if (Object.keys(state.subagentDefaults).length === 0) delete state.subagentDefaults;
        }
      }
    });
  }

  /** Set or clear a per-subagent default routing strategy. */
  setSubagentDefault(subagentKey: string, policy: SubagentDefaultPolicy | null): HubState {
    return this.commit((state) => {
      if (!subagentKey) return;
      if (policy == null) {
        if (state.subagentDefaults) {
          delete state.subagentDefaults[subagentKey];
          if (Object.keys(state.subagentDefaults).length === 0) delete state.subagentDefaults;
        }
        return;
      }
      if (!isSubagentDefaultStrategy(policy.strategy)) return;
      const clean: SubagentDefaultPolicy = { strategy: policy.strategy };
      if (isThinkingLevel(policy.thinkingLevel)) clean.thinkingLevel = policy.thinkingLevel;
      if (!state.subagentDefaults) state.subagentDefaults = {};
      state.subagentDefaults[subagentKey] = clean;
    });
  }

  setCooldown(nodeKey: string, entry: CooldownEntry): HubState {
    return this.commit((state) => {
      state.cooldowns[nodeKey] = entry;
    });
  }

  clearExpiredCooldowns(): boolean {
    const now = this.now();
    let changed = false;
    for (const [key, entry] of Object.entries(this.state.cooldowns)) {
      const until = Date.parse(entry.until);
      if (!Number.isFinite(until) || until <= now) {
        delete this.state.cooldowns[key];
        changed = true;
      }
    }
    if (changed) this.commit(() => undefined);
    return changed;
  }

  isCoolingDown(nodeKey: string): boolean {
    const entry = this.state.cooldowns[nodeKey];
    if (!entry) return false;
    const until = Date.parse(entry.until);
    return Number.isFinite(until) && until > this.now();
  }

  updateQuota(snapshot: ProviderQuotaSnapshot): HubState {
    return this.commit((state) => {
      state.quotas[snapshot.providerId] = snapshot;
      if (
        snapshot.providerId === 'deepseek' &&
        typeof snapshot.balance === 'number' &&
        Number.isFinite(snapshot.balance)
      ) {
        state.deepseek.balanceCny = snapshot.balance;
      }
    });
  }

  /** Contract UI v3.6 §2 — atomically sync live DeepSeek balance into state + quotas. */
  syncDeepseekBalance(
    balanceCny: number | null,
    patch: Partial<ProviderQuotaSnapshot> = {},
  ): HubState {
    return this.commit((state) => {
      const hasBalance = typeof balanceCny === 'number' && Number.isFinite(balanceCny);
      if (hasBalance) state.deepseek.balanceCny = balanceCny as number;
      if (!hasBalance && patch.balance === undefined) return;
      const prev = state.quotas.deepseek;
      const next: ProviderQuotaSnapshot = {
        ...(prev ?? {}),
        providerId: 'deepseek',
        driver: patch.driver ?? prev?.driver ?? 'balance_api',
        status: patch.status ?? prev?.status ?? 'ok',
        source: patch.source ?? prev?.source ?? 'deepseek_monitor',
        currency: patch.currency ?? prev?.currency ?? 'CNY',
        updatedAt: patch.updatedAt ?? new Date(this.now()).toISOString(),
        ...(hasBalance ? { balance: balanceCny as number } : {}),
        ...(patch.balance !== undefined ? { balance: patch.balance } : {}),
      };
      state.quotas.deepseek = next;
    });
  }

  upsertTask(task: TaskSnapshot): HubState {
    return this.commit((state) => {
      const index = state.tasks.findIndex((t) => t.taskId === task.taskId);
      // Contract UI v3.6 §1 zero-body history guard: omit messages, raw tool
      // outputs and oversized stream-json chunks from persisted task history.
      const sanitized = sanitizeZeroBodyPayload(task) as TaskSnapshot;
      const logs = Array.isArray(sanitized.logs)
        ? sanitized.logs
            .map((line) => sanitizeHistoryLogLine(line))
            .filter((line): line is string => line !== null)
            .slice(-MAX_LOGS_PER_TASK)
        : [];
      const trimmed: TaskSnapshot = { ...sanitized, logs };
      if (index < 0) state.tasks.push(trimmed);
      else state.tasks[index] = trimmed;
      if (state.tasks.length > MAX_TASKS) state.tasks = state.tasks.slice(-MAX_TASKS);
    });
  }

  appendTaskLog(taskId: string, line: string): void {
    const task = this.state.tasks.find((t) => t.taskId === taskId);
    if (!task) return;
    const sanitizedLine = sanitizeHistoryLogLine(line);
    if (sanitizedLine === null) return;
    task.logs.push(sanitizedLine);
    if (task.logs.length > MAX_LOGS_PER_TASK) task.logs = task.logs.slice(-MAX_LOGS_PER_TASK);
    task.updatedAt = iso(this.now());
    this.persist(this.state);
    this.flush();
  }

  emitFlash(event: Omit<HubFlashEvent, 'timestamp'>): HubFlashEvent {
    const full: HubFlashEvent = { ...event, timestamp: this.now() };
    for (const fn of this.flashListeners) {
      try {
        fn(full);
      } catch {
        /* isolated */
      }
    }
    return full;
  }

  reloadConfigs(): void {
    try {
      this.configs = loadHubConfigs(this.hubDir);
      this.compaction = normalizeCompactionConfig({
        ...this.configs.compaction,
        ...(this.compactionOverride ?? {}),
      });
      this.visible = this.computeVisible();
      this.flush();
    } catch {
      /* keep previous configs on reload failure */
    }
  }

  onStateChange(fn: (snapshot: HubPublicSnapshot) => void): () => void {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }

  onSchemaDirty(fn: (reason: string, snapshot: HubPublicSnapshot) => void): () => void {
    this.schemaListeners.add(fn);
    return () => this.schemaListeners.delete(fn);
  }

  onFlash(fn: (event: HubFlashEvent) => void): () => void {
    this.flashListeners.add(fn);
    return () => this.flashListeners.delete(fn);
  }

  dispose(): void {
    this.disposed = true;
    this.watcher?.close();
    this.watcher = null;
    this.stateListeners.clear();
    this.schemaListeners.clear();
    this.flashListeners.clear();
  }
}

// ───────────────────────────── runtime.json ─────────────────────────────

function lstatOrNull(file: string): fs.Stats | null {
  try {
    return fs.lstatSync(file);
  } catch {
    return null;
  }
}

/** Atomically write runtime.json (mode 0o600). Rejects symlinked targets. */
export function writeRuntimeFile(hubDir: string, info: HubRuntimeInfo): string {
  const file = path.join(hubDir, 'runtime.json');
  fs.mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  const existing = lstatOrNull(file);
  if (existing && existing.isSymbolicLink()) throw new Error('Refusing to write runtime.json: symlink detected');
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(info, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return file;
}

/** Remove runtime.json only when it belongs to `instance` (or when no instance is given). */
export function removeRuntimeFile(hubDir: string, instance?: string): void {
  const file = path.join(hubDir, 'runtime.json');
  const stat = lstatOrNull(file);
  if (!stat || stat.isSymbolicLink()) return;
  if (instance) {
    try {
      const current = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<HubRuntimeInfo>;
      if (current.instance && current.instance !== instance) return;
    } catch {
      return;
    }
  }
  try {
    fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

export { createDefaultProvidersConfig, createDefaultTiersConfig };
export { isProviderDisabled } from './types';
