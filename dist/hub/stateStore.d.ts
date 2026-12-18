import { createDefaultProvidersConfig, createDefaultTiersConfig, type AddProviderInput, type CustomModelLike, type UpdateProviderConfigInput } from './config';
import type { CooldownEntry, HubFlashEvent, HubPublicSnapshot, HubRuntimeInfo, HubState, ProviderPriorityConfig, ProviderQuotaSnapshot, ProvidersConfigFile, SubagentDefaultPolicy, SubagentOverridePolicy, TaskSnapshot, ThinkingLevel, TiersConfigFile, VisibleProviderSummary, WorkbuddySourceId, WorkbuddySourceState } from './types';
import { type ContextCompactionConfig } from './contextCompactor';
/** Contract UI v3.4 §2.3 — maximum pinned favorite providers (excluding Hub keystone). */
export declare const MAX_PINNED_SLOTS = 6;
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
/** Read per-source WorkBuddy state (legacy aliases and omitted ids resolve to CN). */
export declare function getWorkbuddySourceState(state: HubState, sourceId?: WorkbuddySourceId | string | null): WorkbuddySourceState;
export declare class HubStateStore {
    private readonly hubDir;
    private readonly statePath;
    private readonly now;
    private readonly loadCustomModels?;
    private readonly env?;
    private cliReady;
    private state;
    private configs;
    private compaction;
    private readonly compactionOverride?;
    private visible;
    private fingerprint;
    private revision;
    private stateListeners;
    private schemaListeners;
    private flashListeners;
    private watcher;
    private disposed;
    constructor(options: HubStateStoreOptions);
    private loadState;
    private persist;
    private computeVisible;
    private commit;
    /** Emit state + schema-dirty notifications synchronously to all listeners. */
    private flush;
    getState(): HubState;
    getConfigs(): {
        providers: ProvidersConfigFile;
        tiers: TiersConfigFile;
        compaction: ContextCompactionConfig;
    };
    getCompactionConfig(): ContextCompactionConfig;
    setCompactionConfig(patch: Partial<ContextCompactionConfig>): ContextCompactionConfig;
    getVisibleProviders(): VisibleProviderSummary[];
    /** Contract UI v3.6 §2 — refresh CLI readiness after login/re-probe. */
    setCliReady(ready: boolean): boolean;
    private buildWorkbuddySourceSnapshot;
    getPublicSnapshot(deepseekStats?: unknown): HubPublicSnapshot;
    setRouting(patch: Partial<HubState['routing']>): HubState;
    getWorkbuddyActiveSource(): WorkbuddySourceId;
    getWorkbuddySourceState(sourceId?: WorkbuddySourceId | string | null): WorkbuddySourceState;
    setWorkbuddyActiveSource(sourceId: string): HubState;
    setWorkbuddyConfig(patch: Partial<WorkbuddySourceState> & {
        sourceId?: string;
        providerId?: string;
        source?: string;
    }, sourceIdOrOptions?: string | {
        sourceId?: string;
        providerId?: string;
        source?: string;
        edition?: string;
        setActive?: boolean;
    }): HubState;
    setProviderSetting(providerId: string, patch: {
        selectedModel?: string;
        thinkingLevel?: ThinkingLevel;
        enabledFreeModels?: string[];
    }): HubState;
    setPinnedSlots(slots: string[]): HubState;
    /** Atomically update a provider's credential/endpoint, reload configs, and return the public snapshot. */
    updateProviderConfig(providerId: string, patch: UpdateProviderConfigInput): HubPublicSnapshot;
    /** Atomically append a new custom provider, reload configs, and return the public snapshot. */
    addProvider(input: AddProviderInput): HubPublicSnapshot;
    /** Enable or disable a provider, maintaining a deduplicated sorted list. */
    setProviderDisabled(providerId: string, disabled: boolean): HubState;
    /** Update the user-defined subagent provider priority order and enabled flag. */
    setProviderPriority(patch: Partial<ProviderPriorityConfig>): HubState;
    /** Set or clear a per-subagent model override policy. */
    setSubagentOverride(subagentKey: string, policy: SubagentOverridePolicy | null): HubState;
    /** Set or clear a per-subagent default routing strategy. */
    setSubagentDefault(subagentKey: string, policy: SubagentDefaultPolicy | null): HubState;
    setCooldown(nodeKey: string, entry: CooldownEntry): HubState;
    clearExpiredCooldowns(): boolean;
    isCoolingDown(nodeKey: string): boolean;
    updateQuota(snapshot: ProviderQuotaSnapshot): HubState;
    /** Contract UI v3.6 §2 — atomically sync live DeepSeek balance into state + quotas. */
    syncDeepseekBalance(balanceCny: number | null, patch?: Partial<ProviderQuotaSnapshot>): HubState;
    upsertTask(task: TaskSnapshot): HubState;
    appendTaskLog(taskId: string, line: string): void;
    emitFlash(event: Omit<HubFlashEvent, 'timestamp'>): HubFlashEvent;
    reloadConfigs(): void;
    onStateChange(fn: (snapshot: HubPublicSnapshot) => void): () => void;
    onSchemaDirty(fn: (reason: string, snapshot: HubPublicSnapshot) => void): () => void;
    onFlash(fn: (event: HubFlashEvent) => void): () => void;
    dispose(): void;
}
/** Atomically write runtime.json (mode 0o600). Rejects symlinked targets. */
export declare function writeRuntimeFile(hubDir: string, info: HubRuntimeInfo): string;
/** Remove runtime.json only when it belongs to `instance` (or when no instance is given). */
export declare function removeRuntimeFile(hubDir: string, instance?: string): void;
export { createDefaultProvidersConfig, createDefaultTiersConfig };
export { isProviderDisabled } from './types';
//# sourceMappingURL=stateStore.d.ts.map