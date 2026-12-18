import type { ApiFormat, ProviderConfig, ProviderModelSpec, ThinkingLevel, ThinkingMapping } from '../types';
import { type ContextCompactionConfig, type ContextMessage, type SemanticSummarizer } from '../contextCompactor';
export type ApiAgentErrorCode = 'rate_limit' | 'quota_exhausted' | 'timeout' | 'context' | 'http' | 'network' | 'config' | 'aborted';
export declare class ApiAgentError extends Error {
    readonly code: ApiAgentErrorCode;
    readonly status?: number;
    readonly retryAfterSec?: number;
    constructor(code: ApiAgentErrorCode, message: string, options?: {
        status?: number;
        retryAfterSec?: number;
    });
}
/**
 * Apply a thinking level to a request body. Returns the (possibly new) model id
 * for `model_switch` mappings and mutates `body` for `field` mappings.
 *
 * For `api_format === 'google'`, `field` mappings are placed under
 * `generationConfig` (e.g. `thinkingConfig.thinkingBudget`) rather than at the
 * root of the body. For `api_format === 'openai'`, an `extra_body.` prefix is
 * stripped so the field lands at the root (OpenAI-compatible providers).
 */
export declare function applyThinkingLevel(mapping: ThinkingMapping | undefined, level: ThinkingLevel, body: Record<string, unknown>, modelId: string, apiFormat?: ApiFormat): string;
export interface PackContextOptions {
    cwd?: string;
    maxBytes?: number;
}
/**
 * Read and concatenate context files, bound to `cwd` (or process.cwd()), with a
 * byte cap. Rejects secret-like names (including parent directories such as
 * `secrets/`, `credentials/`, `.ssh/`, `.aws/`), binary files, and paths
 * escaping the root.
 */
export declare function packContextFiles(files: string[] | undefined, options?: PackContextOptions): string;
export interface ApiAgentUsage {
    input: number;
    output: number;
    cached?: number;
    reasoning?: number;
}
export interface ApiAgentResult {
    text: string;
    model: string;
    usage?: ApiAgentUsage;
    rateLimit?: Record<string, string>;
    /** Contract UI v3.6 §1 — compaction observability. */
    compactionCount?: number;
    savedTokensEst?: number;
    compactionPhase?: 'none' | 'A' | 'B';
    messages?: ContextMessage[];
}
export interface RunApiAgentOptions {
    provider: ProviderConfig;
    model: ProviderModelSpec;
    apiKey: string;
    prompt: string;
    context?: string;
    /** Multi-turn message history (triggers folding, compaction & directive injection). */
    messages?: ContextMessage[];
    compaction?: Partial<ContextCompactionConfig>;
    summarize?: SemanticSummarizer;
    injectReturnDirective?: boolean;
    thinkingLevel?: ThinkingLevel;
    signal?: AbortSignal;
    timeoutMs?: number;
    fetch?: typeof fetch;
}
/** Run a single API-agent completion. Never includes the API key in errors. */
export declare function runApiAgentTask(options: RunApiAgentOptions): Promise<ApiAgentResult>;
//# sourceMappingURL=apiAgent.d.ts.map