import type * as http from 'node:http';
export type DeepseekFormat = 'openai' | 'anthropic';
export interface DeepseekUsage {
    inputTokens: number;
    outputTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    reasoningTokens: number;
}
export interface Totals {
    inputTokens: number;
    outputTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    requests: number;
}
export interface BalanceInfo {
    currency: string;
    totalBalance: string;
    grantedBalance: string;
    toppedUpBalance: string;
}
export interface BalanceSnapshot {
    isAvailable: boolean;
    balances: BalanceInfo[];
    fetchedAt: number;
}
export interface BalanceSummary {
    isAvailable: boolean;
    currency: string | null;
    totalBalance: string | null;
    grantedBalance: string | null;
    toppedUpBalance: string | null;
    fetchedAt: number | null;
    refreshing: boolean;
}
export interface RecentRequest extends DeepseekUsage {
    model: string;
    timestamp: number;
    totalTokens: number;
    balance: {
        currency: string;
        totalBalance: string;
    } | null;
}
export interface DeepseekStats {
    success: true;
    configured: boolean;
    balance: BalanceSummary | null;
    lastRequest: RecentRequest | null;
    session: Totals;
    today: Totals;
    recent: RecentRequest[];
    sessionEffort: string | null;
    orchestrator: OrchestratorState;
    orchestratorEffort: string | null;
    subagentEffort: string | null;
    subagentModel: string | null;
}
export interface OrchestratorState {
    model: string | null;
    isDeepseek: boolean;
}
export type DeepseekRequestRole = 'orchestrator' | 'subagent';
/** Detects a DeepSeek-routed model by provider id or upstream host. */
export declare function isDeepseekModel(model: {
    provider?: unknown;
    apiUrl?: unknown;
}): boolean;
/**
 * Inject `stream_options.include_usage` only for OpenAI-compatible streaming
 * bodies that do not already carry `stream_options`. Non-stream bodies are left
 * untouched (DeepSeek rejects the field with HTTP 400 otherwise).
 */
export declare function injectStreamOptions(payload: Record<string, unknown>): boolean;
/** Extract DeepSeek/OpenAI `usage` fields (stream final chunk or non-stream body). */
export declare function parseOpenAiUsageChunk(chunk: unknown): Partial<DeepseekUsage>;
/**
 * Parse an Anthropic stream/response chunk. Returns a usage patch plus whether
 * outputTokens is additive (message_delta) rather than a total.
 */
export declare function parseAnthropicUsageChunk(chunk: unknown): {
    patch: Partial<DeepseekUsage>;
    additiveOutput: boolean;
};
/** Parse `GET /user/balance` into `{ isAvailable, balances }`. */
export declare function parseBalanceResponse(json: unknown): {
    isAvailable: boolean;
    balances: BalanceInfo[];
};
/** Cache hit ratio in [0, 1]; 0 when there is nothing to divide. */
export declare function cacheHitRate(hit: number, miss: number): number;
export interface DeepseekMonitorHooks {
    onUpdate?: () => void;
}
/** Register lifecycle hooks notified whenever balance or usage stats change. */
export declare function setDeepseekMonitorHooks(hooks: DeepseekMonitorHooks | undefined): void;
export declare function configureDeepseekMonitor(options?: {
    dataDirectory?: string;
    resolveKey?: () => string | undefined;
}): void;
/** Begin (or reset) the current DeepSeek request accumulator. */
export declare function beginDeepseekRequest(modelName: string, key: string): void;
/** Merge a stream/response chunk into the current DeepSeek request. */
export declare function observeDeepseekUsage(chunk: unknown, format: string): void;
/** Finalize the current DeepSeek request and schedule a debounced balance refresh. */
export declare function endDeepseekRequest(success: boolean): void;
/**
 * Record a DeepSeek run that happened outside the proxy (e.g. Hub MCP). Shares
 * the exact same Session/Today/recent/lastRequest counters as proxied requests
 * and schedules the same debounced balance refresh.
 */
export declare function recordExternalDeepseekUsage(entry: {
    model: string;
    inputTokens: number;
    outputTokens: number;
    cacheHitTokens?: number;
    cacheMissTokens?: number;
    reasoningTokens?: number;
}): void;
export interface RefreshDeepseekBalanceOptions {
    /** Contract UI v3.6 §2: bypass the 5s throttle on manual refresh / top-up. */
    force?: boolean;
}
export declare function refreshDeepseekBalance(options?: RefreshDeepseekBalanceOptions): Promise<BalanceSnapshot | null>;
export declare function resetDeepseekSession(): {
    success: boolean;
};
/** Per-session reasoning effort override, applied to the next DeepSeek request. */
export declare function setSessionReasoningEffort(effort: string | null): void;
export declare function requestOverlayDump(): void;
export declare function consumeOverlayDumpRequest(): boolean;
export declare function recordOverlayDump(payload: string): void;
export declare function getSessionReasoningEffort(): string | null;
/** Reasoning effort for one request role; null = provider default. */
export declare function getReasoningEffort(role: DeepseekRequestRole): string | null;
export declare function setReasoningEffort(role: DeepseekRequestRole, effort: string | null): void;
/** Configured DeepSeek model that `Model: "deepseek"` selectors resolve to. */
export declare function getSubagentModel(): string | null;
export declare function setSubagentModel(name: string | null): void;
/** Remember the last orchestrator (non-subagent) model for the HUD. */
export declare function noteOrchestrator(model: string, deepseek: boolean): void;
export declare function getDeepseekStats(): DeepseekStats;
/**
 * Loopback-only management routes. Returns true when the request was consumed.
 * Mounted at the top of the proxy request handler so both the desktop in-process
 * proxy and the owned standalone service expose the same endpoints.
 */
export declare function handleDeepseekRoutes(req: http.IncomingMessage, res: http.ServerResponse): boolean;
//# sourceMappingURL=deepseekMonitor.d.ts.map