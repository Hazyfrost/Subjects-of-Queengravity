/**
 * Hub runtime factory + singleton lifecycle (Contract v1 §1, §4, §5; v2 §2-§5).
 * Node stdlib only; no Electron imports.
 */
import * as http from 'node:http';
import { HubStateStore } from './stateStore';
import { QuotaManager } from './quota/index';
import { TaskManager } from './taskManager';
export { createHudVisualStateTracker, createHudVisualTracker, deriveHudVisualTelemetry, HudVisualStateTracker, } from './hudVisualState';
export type { CapsuleVisualPhase, HudVisualTelemetry } from './hudVisualState';
import { HubAnalyticsStore } from './analytics';
import { SubagentTelemetry } from './telemetry';
import { WorkbuddyModelsManager } from './workbuddyModels';
import { type ResolvedCliBinary } from './drivers/cliSubagent';
import { type WorkbuddyAuthService } from './workbuddyAuthService';
import { type WorkbuddySourceId } from './workbuddyProfiles';
import type { ResolveDeps } from './config';
import type { ContextCompactionConfig } from './contextCompactor';
import type { HubFlashEvent, HubLiveDelta, HubPublicSnapshot, HubRuntimeInfo, SubagentActivity, SubagentCheckpoint } from './types';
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
    error?: {
        status?: number;
        code?: string;
        message: string;
        fatal?: boolean;
        circuitBroken?: boolean;
    };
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
export declare function createHubRuntime(options: HubRuntimeOptions): Promise<HubRuntime>;
export declare function initHubRuntime(options: HubRuntimeOptions): Promise<HubRuntime>;
export declare function getHubRuntime(): HubRuntime | null;
export declare function stopHubRuntime(): Promise<void>;
//# sourceMappingURL=index.d.ts.map