import { runCliSubagentTask, type ResolvedCliBinary } from './drivers/cliSubagent';
import { type ResolveDeps } from './config';
import { type WorkbuddySourceId } from './types';
import type { QuotaManager } from './quota';
import type { WorkbuddyModelsManager } from './workbuddyModels';
import type { HubStateStore } from './stateStore';
import { type HubAnalyticsStore } from './analytics';
import type { SubagentTelemetry } from './telemetry';
import type { ThinkingLevel } from './types';
import { WorkspaceLock } from './workspaceLock';
import { type ContextCompactionConfig, type ContextMessage, type SemanticSummarizer } from './contextCompactor';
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
    tokens: {
        input: number;
        output: number;
        cached?: number;
        reasoning?: number;
    };
    sessionId: string;
    /** Set when an explicit HUD lock overrides an exhausted free-quota stoploss. */
    warning?: string;
    /** Contract UI v3.6 §1 — context compaction observability. */
    compactionCount?: number;
    savedTokensEst?: number;
}
export declare class TaskManagerError extends Error {
    readonly code: string;
    readonly status?: number;
    readonly details?: Record<string, unknown>;
    constructor(code: string, message: string, options?: {
        status?: number;
        details?: Record<string, unknown>;
    });
}
export declare class TaskManager {
    private readonly store;
    private readonly quota;
    private readonly workbuddyModels?;
    private readonly workbuddyModelsBySource?;
    private readonly hubDir?;
    private readonly lock;
    private readonly resolveDeps;
    private cliReady;
    private cliBinary?;
    private readonly runCliTask;
    private readonly fetchImpl?;
    private readonly now;
    private readonly telemetry?;
    private readonly analytics?;
    private readonly onDeepseekUsage?;
    private readonly compaction?;
    private readonly summarize?;
    private readonly controllers;
    constructor(options: TaskManagerOptions);
    /** Contract UI v3.6 §2 — update CLI readiness after a fresh login/re-probe. */
    setCliReady(ready: boolean): void;
    /** Contract UI v3.6 §2 — update the resolved CLI binary after a fresh re-probe. */
    setCliBinary(binary: ResolvedCliBinary | undefined): void;
    private getEffectiveCompaction;
    private createTask;
    private patchTask;
    private log;
    /**
     * Contract P0 v1 §R2.3 — persist the failing source's auth state. The store
     * commit derives `loggedIn:false` and notifies state listeners (hub broadcast).
     */
    private recordWorkbuddyAuthFailure;
    /** Synchronously mark a task aborted in the store (before aborting its controller). */
    private markAborted;
    private isCliTarget;
    private getWorkbuddyDriver;
    private getWorkbuddyModelsManager;
    private getWorkbuddyRoutingModels;
    private resolveSourceIdForProvider;
    private findDecisionProvider;
    private resolveResetTimezone;
    private run;
    runOffload(request: OffloadRequest): Promise<TaskResult>;
    runDelegate(request: DelegateRequest): Promise<TaskResult>;
    abortTask(taskId: string): {
        ok: boolean;
        taskId: string;
        status: string;
    };
    abortAll(): void;
}
//# sourceMappingURL=taskManager.d.ts.map