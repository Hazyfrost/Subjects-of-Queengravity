/**
 * Contract UI v3.6 §1 — 4-Layer Context Compactor & Anti-Stutter Engine.
 *
 * Pure Node stdlib only; no I/O, no Electron.
 *
 * Layers:
 *   1. Fast token estimate (utf8 bytes / 3.2) with high/low watermark hysteresis
 *      so turns below `highWaterTokens` are returned untouched for 100% KV
 *      prompt-cache prefix preservation.
 *   2. Deterministic tool-output folding (`foldToolOutput`) + Phase A
 *      single-line tombstones for middle tool messages (0 LLM tokens).
 *   3. Phase B lightweight semantic summary (`max_tokens: 600`, `8000ms`
 *      timeout) wrapped in `<compacted_context>`, with graceful fallback to
 *      Phase A + dropping oldest middle turns.
 *   4. Concise return directive + zero-body SSE/history guard utilities.
 */
export declare const DEFAULT_TOKEN_DIVISOR = 3.2;
export declare const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 3200;
export declare const DEFAULT_TOOL_OUTPUT_MAX_LINES = 80;
export declare const DEFAULT_TOOL_OUTPUT_HEAD_LINES = 30;
export declare const DEFAULT_TOOL_OUTPUT_TAIL_LINES = 50;
export declare const DEFAULT_MAX_LINE_CHARS = 1000;
export declare const DEFAULT_SEMANTIC_SUMMARY_MAX_TOKENS = 600;
export declare const DEFAULT_SEMANTIC_SUMMARY_TIMEOUT_MS = 8000;
export declare const DEFAULT_COMPACT_RETURN_MAX_TOKENS = 800;
export declare const COMPACTED_CONTEXT_SECTIONS: readonly ["已修改文件与关键改动", "已验证事实与测试结论", "当前阻塞点与下一步待办"];
export interface ContextCompactionConfig {
    enabled: boolean;
    highWaterTokens: number;
    lowWaterTokens: number;
    preserveRecentMessages: number;
    toolOutputMaxChars: number;
    cliSegmentMaxTurns: number;
    semanticSummaryEnabled: boolean;
}
export declare const DEFAULT_CONTEXT_COMPACTION_CONFIG: Readonly<ContextCompactionConfig>;
export interface ContextMessage {
    role: string;
    content?: unknown;
    name?: string;
    toolName?: string;
    tool_call_id?: string;
    tool_calls?: Array<Record<string, unknown>>;
    target?: string;
    status?: string;
    compacted?: boolean;
    compactionPhase?: 'A' | 'B';
    [key: string]: unknown;
}
export interface SemanticSummaryRequest {
    messages: ContextMessage[];
    prompt: string;
    maxTokens: number;
    timeoutMs: number;
    targetTokens: number;
}
export type SemanticSummarizer = (messages: ContextMessage[], options: SemanticSummaryRequest) => Promise<string> | string;
export interface CompactMessagesOptions extends Partial<ContextCompactionConfig> {
    config?: Partial<ContextCompactionConfig>;
    compaction?: Partial<ContextCompactionConfig>;
    summarize?: SemanticSummarizer;
    summarizer?: SemanticSummarizer;
    timeoutMs?: number;
    maxSummaryTokens?: number;
}
export interface ContextCompactionResult {
    messages: ContextMessage[];
    compacted: boolean;
    compactionCount: number;
    savedTokensEst: number;
    phase: 'none' | 'A' | 'B';
    beforeTokens: number;
    afterTokens: number;
    droppedMessages?: number;
    fallbackUsed?: boolean;
    summary?: string;
}
export interface FoldToolOutputOptions {
    maxChars?: number;
    toolOutputMaxChars?: number;
    maxLines?: number;
    maxLineLength?: number;
    firstLines?: number;
    lastLines?: number;
}
/**
 * Merge an untrusted/partial compaction config object onto safe defaults.
 */
export declare function normalizeCompactionConfig(raw: unknown, base?: Partial<ContextCompactionConfig>): ContextCompactionConfig;
export declare function createDefaultCompactionConfig(overrides?: Partial<ContextCompactionConfig>): ContextCompactionConfig;
/** Fast token estimate: `Math.ceil(utf8Bytes / 3.2)`. */
export declare function estimateTokens(text: string | undefined | null): number;
export declare function stringifyValue(value: unknown): string;
export declare function estimateMessageTokens(message: ContextMessage): number;
export declare function estimateMessagesTokens(messages: ContextMessage[]): number;
export declare function stripAnsi(text: string): string;
/**
 * Fold potentially huge tool output while keeping head/tail context:
 *  - Strip ANSI escape codes.
 *  - Truncate single minified/base64 lines >1000 chars with
 *    `[minified/binary content truncated]`.
 *  - If > `toolOutputMaxChars` (default 3200) or >80 lines, keep first 30 +
 *    last 50 lines with a middle placeholder.
 */
export declare function foldToolOutput(text: string, opts?: FoldToolOutputOptions): string;
export declare function buildToolTombstone(toolName: string, targetArg: string, status: string, origTokens: number): string;
interface FoldMessagesResult {
    messages: ContextMessage[];
    foldedCount: number;
    savedTokensEst: number;
    changed: boolean;
}
/**
 * Layer 2 input hygiene: fold oversized tool outputs inside a message list.
 * Never mutates input objects; returns the original array when nothing changed.
 */
export declare function foldMessageToolOutputs(messages: ContextMessage[], opts?: FoldToolOutputOptions): FoldMessagesResult;
/**
 * Compact a multi-turn message list if estimated tokens exceed `highWaterTokens`.
 *
 * - `<= highWaterTokens`: returns the original array reference untouched (100%
 *   KV prompt-cache prefix preservation).
 * - Phase A (0 tokens): locks system + first user + last `preserveRecentMessages`,
 *   replaces middle tool messages / tool-result blocks with single-line tombstones.
 * - Phase B: if still > `lowWaterTokens` and `semanticSummaryEnabled`, calls the
 *   lightweight summarizer (<=600 tokens, 8000ms timeout) and replaces the middle
 *   zone with `<compacted_context>`; falls back gracefully to Phase A + dropping
 *   oldest middle turns on error/timeout.
 */
export declare function compactMessagesIfNeeded(messages: ContextMessage[], opts?: CompactMessagesOptions): Promise<ContextCompactionResult>;
export interface BuildCompactReturnDirectiveOptions {
    maxTokens?: number;
    prompt?: string;
}
/**
 * Build (or append to `prompt`) the structured concise return constraint:
 * target <= 800 tokens covering modified files, core changes, verification
 * results, and open issues; no full-file dumps or huge logs.
 */
export declare function buildCompactReturnDirective(opts?: BuildCompactReturnDirectiveOptions): string;
export declare function injectCompactReturnDirective(messages: ContextMessage[], opts?: BuildCompactReturnDirectiveOptions): ContextMessage[];
/** True when a string looks like raw `stream-json` NDJSON output (possibly oversized). */
export declare function isRawStreamJsonChunk(text: string): boolean;
/**
 * Sanitize a task-history log line. Returns `null` for raw `stream-json`
 * chunks that must be omitted from `/_hub/events` and history storage.
 */
export declare function sanitizeHistoryLogLine(line: unknown): string | null;
/**
 * Zero-body guard for `/_hub/events` SSE payloads and task/history records:
 * recursively strips full `messages`, raw tool outputs/results, and oversized
 * `stream-json` chunks, while preserving scalar telemetry and state fields.
 */
export declare function sanitizeZeroBodyPayload<T = unknown>(payload: T, depth?: number, seen?: WeakSet<object>): T;
export {};
//# sourceMappingURL=contextCompactor.d.ts.map