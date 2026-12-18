import * as http from 'http';
import * as https from 'https';
import { createHash, randomUUID } from 'crypto';
import { StringDecoder } from 'string_decoder';
import type { CustomModel } from '../proxy';
import { describeOpencodeAccessError, isOpencodeEndpoint, resolveApiFormat } from '../providers';
import {
  acquireGoogleAccount,
  googleAccountEndpoint,
  GoogleAccountError,
  GoogleAccountLease,
  GOOGLE_CLOUD_CODE_USER_AGENT,
} from '../googleAccounts';
import { classifyGoogleRateLimit, type GoogleRateLimitDecision } from '../googlePoolPolicy';
import { describeGoogleAccessError } from '../googleAccessErrors';
import { beginDiagnosticRequest } from '../diagnostics';
import {
  beginDeepseekRequest,
  endDeepseekRequest,
  getReasoningEffort,
  getSubagentModel,
  injectStreamOptions,
  isDeepseekModel,
  observeDeepseekUsage,
} from './deepseekMonitor';
import * as registry from './registry';
import { CircuitBreaker } from './circuitBreaker';
import {
  appendModelSystemPrompt,
  applyRequestOptions,
  GeminiBody,
  isAntigravityCompactionRequest,
  parseRetryAfter,
  trimContext,
} from './requestOptions';
import { activeStreamContexts, modelReasoningContent, modelToolCallIds, stateTimestamps } from './shared';
import { collectToolSchemas } from './translators/utils';
import { collectArtifactContext } from './artifactMetadata';
import { omitUnsupportedToolImages } from './translators/images';
import { slimDeepseekTools } from './leanShell';
import { detectModelCapabilities } from './modelUtils';
import { subagentRouting, SubagentRoutingError } from './subagentRouting';
import { resolveConfiguredSubagentModel } from './subagentModels';
import { isGoogleQuotaFailure } from './googlePoolFailover';
import { reasoningReplayCache } from './reasoningReplay';

const circuits = new CircuitBreaker();
function createKeepAliveAgent(mod: typeof http | typeof https): http.Agent | undefined {
  let AgentCtor: (new (options?: http.AgentOptions) => http.Agent) | undefined;
  try {
    AgentCtor = (mod as { Agent?: new (options?: http.AgentOptions) => http.Agent }).Agent;
  } catch {
    return undefined;
  }
  if (typeof AgentCtor !== 'function') return undefined;
  try {
    return new AgentCtor({
      keepAlive: true,
      keepAliveMsecs: 30_000,
      maxSockets: 64,
      maxFreeSockets: 16,
    });
  } catch {
    return undefined;
  }
}
const keepAliveHttpAgent = createKeepAliveAgent(http);
const keepAliveHttpsAgent = createKeepAliveAgent(https);
const controllers = new Set<AbortController>();
const counts = {
  requests: 0,
  active: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
  upstreamAttempts: 0,
  retries: 0,
  fallbacks: 0,
  circuitSkips: 0,
  accountSwitches: 0,
};
export function getProxyMetrics() {
  return { ...counts, circuits: circuits.snapshot() };
}
export function stopCustomRequests(): void {
  for (const controller of controllers) controller.abort();
  reasoningReplayCache.clear();
}

class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    readonly retryable = true,
    readonly retryAfter = 0,
    readonly mayFallback = true,
    readonly googleRateLimit?: GoogleRateLimitDecision,
  ) {
    super(message);
  }
}
function asUpstreamError(error: unknown): UpstreamError {
  if (error instanceof SubagentRoutingError) return new UpstreamError(error.message, error.status, false, 0, false);
  if (error instanceof GoogleAccountError) return new UpstreamError(error.message, error.status, false);
  return error instanceof UpstreamError ? error : new UpstreamError('Upstream connection failed.');
}
function clearRequestState(key: string): void {
  activeStreamContexts.delete(key);
  modelReasoningContent.delete(key);
  modelToolCallIds.delete(key);
  for (const timestamps of Object.values(stateTimestamps)) timestamps.delete(key);
}
function envelope(value: unknown, cloud: boolean): unknown {
  return cloud ? { response: value, traceId: '', metadata: {} } : value;
}
function validateToolArguments(value: unknown): void {
  let parsed: unknown = value;
  try {
    if (typeof value === 'string') parsed = JSON.parse(value || '{}');
  } catch {
    throw new UpstreamError('Upstream returned incomplete tool arguments.', 502, false, 0, false);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new UpstreamError('Upstream returned invalid tool arguments.', 502, false, 0, false);
}

/** Read only a bounded error body for classification; never expose or persist its contents. */
async function boundedErrorBody(upstream: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  const limit = 16 * 1024;
  const timer = setTimeout(() => upstream.destroy(), 1000);
  timer.unref();
  try {
    for await (const chunk of upstream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const bounded = bytes.subarray(0, limit - size);
      chunks.push(bounded);
      size += bounded.length;
      if (size >= limit) break;
    }
  } catch {
    // Diagnostics must not replace the original HTTP status on a broken response.
  } finally {
    clearTimeout(timer);
    upstream.destroy();
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

/** Classify schema errors without returning provider text, credentials or echoed prompts. */
function toolSchemaErrorHint(body: string): string {
  let message = body;
  if (message.startsWith('{') || message.startsWith('[')) {
    try {
      const data = JSON.parse(message) as {
        message?: unknown;
        error?: { message?: unknown };
        errors?: { message?: unknown }[];
      };
      message = [
        data?.message,
        data?.error?.message,
        ...(Array.isArray(data?.errors) ? data.errors.map((item) => item?.message) : []),
      ]
        .filter((value): value is string => typeof value === 'string')
        .join('\n');
    } catch {
      return '';
    }
  }
  if (!/\b(?:schema|parameters)\b/i.test(message) || !/\b(?:invalid|rejected|not of type|must be)\b/i.test(message))
    return '';
  const bounds = [
    'minLength',
    'maxLength',
    'minItems',
    'maxItems',
    'minProperties',
    'maxProperties',
    'minContains',
    'maxContains',
  ].filter((keyword) => new RegExp(`\\b${keyword}\\b`).test(message));
  return bounds.length
    ? ` Tool schema rejected; check non-negative integer constraints (${bounds.join(', ')}).`
    : ' Tool schema rejected; check the declared parameter types and constraints.';
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('Cancelled'));
      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}
function waitForDrain(res: http.ServerResponse): Promise<void> {
  if (!res.writableNeedDrain) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const drain = () => {
      res.removeListener('close', closed);
      resolve();
    };
    const closed = () => {
      res.removeListener('drain', drain);
      reject(new Error('Cancelled'));
    };
    res.once('drain', drain);
    res.once('close', closed);
  });
}

export function buildFallbackChain(primary: CustomModel, allModels: CustomModel[]): CustomModel[] {
  const names = new Set([primary.name]);
  const chain = [primary];
  for (const name of primary.fallbackModels || []) {
    const model = allModels.find((candidate) => candidate.name === name && candidate.enabled !== false);
    if (model && !names.has(name)) {
      names.add(name);
      chain.push(model);
    }
  }
  return chain;
}

const ACTIVITY_STREAM_THROTTLE_MS = 250;

interface ActivityUsageDelta {
  input?: number;
  output?: number;
  cacheHit?: number;
  cacheMiss?: number;
  total?: number;
}

function finiteTokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}

function extractActivityUsage(raw: unknown): ActivityUsageDelta {
  if (!raw || typeof raw !== 'object') return {};
  const root = raw as Record<string, any>;
  const usage = (root.usage || root.usageMetadata || {}) as Record<string, any>;
  if (!usage || typeof usage !== 'object') return {};
  const promptDetails = usage.prompt_tokens_details as Record<string, any> | undefined;
  const input =
    finiteTokenCount(usage.prompt_tokens) ??
    finiteTokenCount(usage.input_tokens) ??
    finiteTokenCount(usage.promptTokenCount);
  const output =
    finiteTokenCount(usage.completion_tokens) ??
    finiteTokenCount(usage.output_tokens) ??
    finiteTokenCount(usage.candidatesTokenCount);
  const cacheHit =
    finiteTokenCount(usage.prompt_cache_hit_tokens) ??
    finiteTokenCount(promptDetails?.cached_tokens) ??
    finiteTokenCount(usage.cached_tokens) ??
    finiteTokenCount(usage.cachedContentTokenCount) ??
    finiteTokenCount(usage.cache_read_input_tokens);
  const cacheMiss =
    finiteTokenCount(usage.prompt_cache_miss_tokens) ??
    (input !== undefined && cacheHit !== undefined ? Math.max(0, input - cacheHit) : undefined);
  const total = finiteTokenCount(usage.total_tokens) ?? finiteTokenCount(usage.totalTokenCount);
  return { input, output, cacheHit, cacheMiss, total };
}

function streamedOutputChars(chunk: Record<string, any>): number {
  let chars = 0;
  const add = (value: unknown) => {
    if (typeof value === 'string') chars += value.length;
  };
  const delta = chunk.choices?.[0]?.delta;
  if (delta && typeof delta === 'object') {
    add(delta.content);
    add(delta.reasoning_content);
    add(delta.reasoning);
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) add(call?.function?.arguments);
    }
  }
  if (chunk.delta && typeof chunk.delta === 'object') {
    add(chunk.delta.text);
    add(chunk.delta.thinking);
    add(chunk.delta.partial_json);
  }
  const parts = chunk.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (part && part.thought !== true) add(part.text);
    }
  }
  return chars;
}

function responseOutputChars(parsed: Record<string, any>): number {
  let chars = 0;
  const add = (value: unknown) => {
    if (typeof value === 'string') chars += value.length;
  };
  const message = parsed.choices?.[0]?.message;
  if (message && typeof message === 'object') {
    add(message.content);
    add(message.reasoning_content);
    add(message.reasoning);
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) add(call?.function?.arguments);
    }
  }
  if (Array.isArray(parsed.content)) {
    for (const block of parsed.content) {
      if (block && typeof block === 'object') {
        add(block.text);
        add(block.thinking);
      }
    }
  }
  const parts = parsed.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (part && part.thought !== true) add(part.text);
    }
  }
  return chars;
}

/** The sole retry/fallback owner; nothing is retried after any model output was received. */
export async function runCustomModelRequest(
  res: http.ServerResponse,
  primary: CustomModel,
  originalBody: GeminiBody,
  isStream: boolean,
  allModels: CustomModel[],
  cloudEnvelope = true,
  kind: 'request' | 'generation-test' = 'request',
  reportProxyActivity?: (ev: Record<string, unknown>) => void,
  preparedSubagent?: ReturnType<typeof subagentRouting.prepareRequest>,
): Promise<void> {
  const resolveSubagent = (selector: string) =>
    resolveConfiguredSubagentModel(allModels, selector, getSubagentModel())?.name;
  let prepared: ReturnType<typeof subagentRouting.prepareRequest>;
  try {
    if (preparedSubagent) {
      prepared = preparedSubagent;
      originalBody = prepared.body;
    } else {
      prepared = subagentRouting.prepareRequest(originalBody, resolveSubagent, primary.name);
      originalBody = prepared.body;
    }
    if (prepared.modelName) primary = resolveConfiguredSubagentModel(allModels, prepared.modelName)!;
  } catch (error) {
    res.writeHead(error instanceof SubagentRoutingError ? error.status : 400, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { message: error instanceof SubagentRoutingError ? error.message : 'Invalid subagent routing request.' },
      }),
    );
    return;
  }
  // A routed subagent keeps `prepared.modelName` set through its binding, so
  // the per-role reasoning effort can be selected without new plumbing.
  const requestRole: 'orchestrator' | 'subagent' = prepared.modelName ? 'subagent' : 'orchestrator';
  // Resolve once before trimming/translating; retries and fallback providers
  // must preserve the primary model's choice for this compaction operation.
  const compactionEffort = isAntigravityCompactionRequest(originalBody) ? primary.compactionReasoningEffort : undefined;
  const toolSchemas = collectToolSchemas(originalBody);
  const artifactContext = collectArtifactContext(originalBody, toolSchemas);
  const controller = new AbortController();
  const { signal } = controller;
  const requestId = randomUUID();
  controllers.add(controller);
  counts.requests += 1;
  counts.active += 1;
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once('close', onClose);
  let completed = false;
  let upstreamOutput = false;
  const deadline = Date.now() + (primary.retryBudgetMs ?? Math.max(primary.timeout ?? 120_000, 120_000));
  let failure = new UpstreamError('No configured model is currently available.', 503);
  let effectiveModel = primary;
  let deepseekActive = false;
  const diagnostic = beginDiagnosticRequest({
    model: primary.name,
    provider: primary.provider,
    stream: isStream,
    kind,
  });

  // Live proxy-activity reporting: start, throttled streaming updates (~250ms
  // with incremental tokens + tokensPerSec), end, and error.
  let activityStarted = false;
  let activityStartedAt = 0;
  let activityLastEmitAt = 0;
  let activityStreamChars = 0;
  let activityEstimatedOutput = 0;
  let activityTokensPerSec = 0;
  let activityProviderId = isDeepseekModel(primary) ? 'deepseek' : primary.provider || 'custom';
  let activityModelId = primary.externalModelName || primary.name;
  const providerUsage = { input: 0, output: 0, cacheHit: 0, cacheMiss: 0, total: 0 };
  const reportedUsage = { input: 0, output: 0, cacheHit: 0, cacheMiss: 0, total: 0 };
  const canReportActivity = (): boolean =>
    Boolean(reportProxyActivity && (requestRole === 'subagent' || deepseekActive || activityStarted));
  const callReportActivity = (ev: Record<string, unknown>): void => {
    if (!reportProxyActivity) return;
    try {
      reportProxyActivity(ev);
    } catch {
      /* activity listeners must not break the request */
    }
  };
  const currentActivityTotals = () => {
    const input = Math.max(0, providerUsage.input);
    const output =
      providerUsage.output > 0 ? providerUsage.output : Math.max(0, activityEstimatedOutput);
    const cacheHit = Math.max(0, providerUsage.cacheHit);
    const cacheMiss = Math.max(0, providerUsage.cacheMiss);
    const total = providerUsage.total > 0 ? providerUsage.total : input + output;
    return { input, output, cacheHit, cacheMiss, total };
  };
  const startActivity = (model: CustomModel): void => {
    if (activityStarted || !canReportActivity()) return;
    activityStartedAt = Date.now();
    activityLastEmitAt = activityStartedAt;
    activityProviderId = isDeepseekModel(model) ? 'deepseek' : model.provider || 'custom';
    activityModelId = model.externalModelName || model.name;
    callReportActivity({
      phase: 'start',
      id: requestId,
      source: requestRole === 'subagent' ? 'native_subagent' : 'orchestrator',
      providerId: activityProviderId,
      modelId: activityModelId,
    });
    activityStarted = true;
  };
  const flushActivity = (force = false): void => {
    if (!activityStarted || !reportProxyActivity) return;
    const now = Date.now();
    if (!force && now - activityLastEmitAt < ACTIVITY_STREAM_THROTTLE_MS) return;
    const totals = currentActivityTotals();
    const deltaInput = Math.max(0, totals.input - reportedUsage.input);
    const deltaOutput = Math.max(0, totals.output - reportedUsage.output);
    const deltaCacheHit = Math.max(0, totals.cacheHit - reportedUsage.cacheHit);
    const deltaCacheMiss = Math.max(0, totals.cacheMiss - reportedUsage.cacheMiss);
    const deltaTotal = Math.max(0, totals.total - reportedUsage.total);
    if (!deltaInput && !deltaOutput && !deltaCacheHit && !deltaCacheMiss && !deltaTotal) return;
    activityLastEmitAt = now;
    const elapsedMs = Math.max(1, now - activityStartedAt);
    const produced = totals.output > 0 ? totals.output : totals.total;
    if (produced > 0) {
      activityTokensPerSec = Math.round((produced / (elapsedMs / 1000)) * 10) / 10;
    }
    reportedUsage.input = totals.input;
    reportedUsage.output = totals.output;
    reportedUsage.cacheHit = totals.cacheHit;
    reportedUsage.cacheMiss = totals.cacheMiss;
    reportedUsage.total = totals.total;
    callReportActivity({
      phase: 'chunk',
      id: requestId,
      ...(deltaInput > 0 ? { inputTokens: deltaInput } : {}),
      ...(deltaOutput > 0 ? { outputTokens: deltaOutput } : {}),
      ...(deltaCacheHit > 0 ? { cacheHitTokens: deltaCacheHit, cachedTokens: deltaCacheHit } : {}),
      ...(deltaCacheMiss > 0 ? { cacheMissTokens: deltaCacheMiss } : {}),
      ...(deltaTotal > 0 ? { totalTokens: deltaTotal } : {}),
      ...(activityTokensPerSec > 0 ? { tokensPerSec: activityTokensPerSec } : {}),
    });
  };
  const observeActivityChunk = (chunk: Record<string, any>, completeResponse = false): void => {
    if (!activityStarted || !canReportActivity()) return;
    const usage = extractActivityUsage(chunk);
    if (usage.input !== undefined) providerUsage.input = Math.max(providerUsage.input, usage.input);
    if (usage.output !== undefined) providerUsage.output = Math.max(providerUsage.output, usage.output);
    if (usage.cacheHit !== undefined) providerUsage.cacheHit = Math.max(providerUsage.cacheHit, usage.cacheHit);
    if (usage.cacheMiss !== undefined) providerUsage.cacheMiss = Math.max(providerUsage.cacheMiss, usage.cacheMiss);
    if (usage.total !== undefined) providerUsage.total = Math.max(providerUsage.total, usage.total);
    const chars = completeResponse ? responseOutputChars(chunk) : streamedOutputChars(chunk);
    if (chars > 0) {
      activityStreamChars += chars;
      activityEstimatedOutput = Math.max(activityEstimatedOutput, Math.ceil(activityStreamChars / 4));
    }
    flushActivity(completeResponse);
  };

  const writeCandidate = (candidate: unknown) => {
    if (signal.aborted || res.destroyed) throw new Error('Cancelled');
    prepared.context.modelName = effectiveModel.name;
    const routed = subagentRouting.rewriteCandidate(candidate, prepared.context, resolveSubagent);
    if (!res.headersSent)
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
      });
    res.write(`data: ${JSON.stringify(envelope({ candidates: [routed] }, cloudEnvelope))}\n\n`);
  };

  try {
    const chain = buildFallbackChain(primary, allModels);
    modelLoop: for (let modelIndex = 0; modelIndex < chain.length; modelIndex++) {
      const model = chain[modelIndex];
      if (signal.aborted) break;
      if (Date.now() >= deadline) {
        failure = new UpstreamError('Request retry budget exhausted.', 504, false);
        break;
      }
      // Include transport configuration so editing a broken endpoint does not retain its open circuit.
      const circuitKey = JSON.stringify([model.name, model.apiUrl, model.apiFormat || model.provider]);
      if (!circuits.acquire(circuitKey, model.circuitBreaker)) {
        counts.circuitSkips += 1;
        continue;
      }
      if (modelIndex > 0) counts.fallbacks += 1;
      let modelFailed = false;
      const retries = kind === 'generation-test' ? 0 : Math.min(5, Math.max(0, model.maxRetries ?? 3));
      const cloudCode = model.provider === 'google-cloudcode';
      const opencode = !cloudCode && isOpencodeEndpoint(model.apiUrl, model.provider);
      const accountCount =
        cloudCode && kind !== 'generation-test'
          ? (model.googleAccounts || []).filter((account) => account.enabled !== false).length
          : 0;
      const attemptsAllowed = retries + Math.max(0, accountCount - 1);
      for (let attempt = 0; attempt <= attemptsAllowed; attempt++) {
        const stateKey = randomUUID();
        let replayReasoning = '';
        const replayCalls: unknown[] = [];
        let replayOverflow = false;
        const observeCandidate = (candidate: unknown) => {
          const parts = (candidate as { content?: { parts?: Record<string, unknown>[] } })?.content?.parts;
          for (const part of parts || []) {
            if (replayOverflow) break;
            if (part.thought === true && typeof part.text === 'string') replayReasoning += part.text;
            if (part.functionCall) replayCalls.push(part);
            if (replayReasoning.length > 256 * 1024 || replayCalls.length > 128) {
              replayOverflow = true;
              replayReasoning = '';
              replayCalls.length = 0;
            }
          }
        };
        let request: http.ClientRequest | undefined;
        let accountLease: GoogleAccountLease | undefined;
        let totalTimer: ReturnType<typeof setTimeout> | undefined;
        let headerLatencyMs: number | undefined;
        const abort = () => request?.destroy(new Error('Cancelled'));
        try {
          if (signal.aborted) break;
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new UpstreamError('Request retry budget exhausted.', 504, false);
          effectiveModel = model;
          deepseekActive = isDeepseekModel(model);
          if (deepseekActive) beginDeepseekRequest(model.name, model.apiKey);
          startActivity(model);
          diagnostic.resetUsage();
          const format = resolveApiFormat(model.provider, model.apiFormat);
          const externalName = model.externalModelName || model.name.replace(/^models\//, '');
          if (cloudCode) {
            const identity = originalBody.sessionId || originalBody.conversationId;
            accountLease = await acquireGoogleAccount(
              model.name,
              model.googleAccounts || [],
              model.googlePool,
              typeof identity === 'string' ? identity : undefined,
              externalName.replace(/^models\//, ''),
              model.apiUrl,
            );
            if (signal.aborted) break;
          }
          let payload: Record<string, unknown>;
          let url: URL;
          let headers: registry.ProviderHeaders;
          try {
            // A subagent routed from a built-in parent is built for the parent's model,
            // so its output limit can exceed the one advertised for this model (#98).
            const requestedOutput = Number(originalBody.generationConfig?.maxOutputTokens) || 0;
            const outputBudget =
              model.maxOutputTokens ??
              (requestedOutput
                ? Math.min(requestedOutput, detectModelCapabilities(model).maxOutputTokens)
                : model.contextWindow
                  ? Math.min(4000, Math.max(1, Math.floor(model.contextWindow / 4)))
                  : 0);
            // The IDE can omit thought parts when replaying completed tool calls.
            // Recover only this conversation/provider's matching turn before budgeting.
            const history = format === 'openai' ? reasoningReplayCache.restore(originalBody, model) : originalBody;
            // Each attempt uses its own model's prompt, so a fallback never inherits the
            // primary's. Added before trimming so the context budget counts it.
            const prompted = appendModelSystemPrompt(history, model.systemPrompt);
            // A text-only provider fails the whole request when it receives an image,
            // so strip tool-result media the model cannot use before trimming and
            // translating. Google's native format already carried nested tool media,
            // so it keeps its bytes to stay identical to the pre-fix behaviour.
            // Replayed thought parts sit on model turns and the guard only rewrites
            // user tool results, so the order here does not affect recovery.
            const guardedBody =
              format === 'google'
                ? prompted
                : omitUnsupportedToolImages(prompted, detectModelCapabilities(model).supportsImages);
            const trimmed = trimContext(guardedBody, model.contextWindow, outputBudget);
            const body = deepseekActive && model.leanShell ? slimDeepseekTools(trimmed) : trimmed;
            const sessionEffort = deepseekActive ? getReasoningEffort(requestRole) : null;
            const effectiveModel = {
              ...model,
              ...(outputBudget ? { maxOutputTokens: outputBudget } : {}),
              ...(sessionEffort ? { reasoningEffort: sessionEffort as CustomModel['reasoningEffort'] } : {}),
            };
            payload = applyRequestOptions(
              registry.translateRequest(model.provider, body, externalName, format, stateKey) as Record<
                string,
                unknown
              >,
              effectiveModel,
              format,
              isStream,
              compactionEffort,
            );
            if (deepseekActive && format === 'openai') injectStreamOptions(payload);
            const target =
              cloudCode || model.rawUrl
                ? model.apiUrl
                : registry.getProviderUrl(
                    model.apiUrl,
                    externalName,
                    isStream,
                    registry.getTranslator(model.provider, format),
                  );
            url = new URL(target);
            if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported endpoint protocol');
            headers = registry.getProviderHeaders(model.provider, cloudCode ? '' : model.apiKey, format, model.apiUrl);
            if (accountLease) {
              url = new URL(googleAccountEndpoint(accountLease.account, model.apiUrl));
              if (accountLease.account.authMode === 'antigravity' && !accountLease.account.project)
                throw new Error('Prepare this Antigravity account in the model manager before generating a response');
              url.pathname = `/v1internal:${isStream ? 'streamGenerateContent' : 'generateContent'}`;
              url.search = isStream ? '?alt=sse' : '';
              headers.Authorization = `Bearer ${accountLease.account.accessToken}`;
              headers['User-Agent'] = GOOGLE_CLOUD_CODE_USER_AGENT;
              const project = accountLease.account.project || model.googleProject;
              payload = { model: externalName, ...(project ? { project } : {}), request: payload };
            }
            if (opencode) {
              const identity = originalBody.sessionId || originalBody.conversationId;
              // Preserve conversation affinity without putting arbitrary Unicode or control characters in a header.
              headers['x-opencode-session'] =
                typeof identity === 'string' && identity.trim()
                  ? createHash('sha256').update(identity).digest('hex')
                  : requestId;
            }
            if (model.gateway) {
              const identity = originalBody.conversationId || originalBody.sessionId;
              if (typeof identity === 'string' && identity.trim()) {
                // Stable across turns and safe as a header, even when callers use Unicode/control characters.
                headers['x-antigravity-conversation-id'] = createHash('sha256').update(identity).digest('hex');
              }
            }
            for (const [key, value] of Object.entries(model.customHeaders || {})) {
              if (/^(host|content-length|connection|transfer-encoding)$/i.test(key))
                throw new Error('Reserved HTTP header');
              if (cloudCode && /^authorization$/i.test(key))
                throw new Error('Google pool authorization comes from the selected account');
              http.validateHeaderName(key);
              http.validateHeaderValue(key, value);
              headers[key] = value;
            }
          } catch (error) {
            throw new UpstreamError(`Invalid model configuration: ${(error as Error).message}`, 400, false, 0, false);
          }
          counts.upstreamAttempts += 1;
          const upstreamStartedAt = Date.now();
          const upstream = await new Promise<http.IncomingMessage>((resolve, reject) => {
            const requestAgent = url.protocol === 'https:' ? keepAliveHttpsAgent : keepAliveHttpAgent;
            request = (url.protocol === 'https:' ? https : http).request(
              url,
              {
                method: 'POST',
                headers,
                rejectUnauthorized: !model.allowUnauthorized,
                ...(requestAgent ? { agent: requestAgent } : {}),
              },
              resolve,
            );
            request.once('error', reject);
            request.setTimeout(model.idleTimeout ?? 30_000, () =>
              request?.destroy(new UpstreamError('Upstream idle timeout.', 504)),
            );
            totalTimer = setTimeout(
              () => request?.destroy(new UpstreamError('Upstream request timeout.', 504)),
              Math.min(model.timeout ?? 120_000, remaining),
            );
            signal.addEventListener('abort', abort, { once: true });
            request.end(JSON.stringify(payload));
          });
          headerLatencyMs = Date.now() - upstreamStartedAt;
          const status = upstream.statusCode || 502;
          if (status < 200 || status >= 300) {
            const errorBody =
              status === 400 ||
              status === 422 ||
              (cloudCode && [403, 429].includes(status)) ||
              (opencode && [401, 403].includes(status))
                ? await boundedErrorBody(upstream)
                : '';
            const decision =
              cloudCode && isGoogleQuotaFailure(status, errorBody)
                ? classifyGoogleRateLimit(errorBody, upstream.headers['retry-after'])
                : undefined;
            const retryAfter = decision?.retryAfterMs ?? parseRetryAfter(upstream.headers['retry-after']);
            const hint = status === 400 || status === 422 ? toolSchemaErrorHint(errorBody) : '';
            upstream.destroy();
            throw new UpstreamError(
              `${
                cloudCode
                  ? decision && status === 403
                    ? 'Google Cloud Code reported a rate or quota limit (HTTP 403). Respect the provider retry/reset delay; signing in again does not increase quota.'
                    : describeGoogleAccessError(status).message
                  : opencode && [401, 403].includes(status)
                    ? describeOpencodeAccessError(status, errorBody)
                    : `Upstream returned HTTP ${status}.`
              }${hint}`,
              status,
              !!decision || status === 408 || status === 429 || status >= 500,
              retryAfter,
              status !== 400 && status !== 422,
              decision,
            );
          }

          if (isStream && String(upstream.headers['content-type']).includes('text/event-stream')) {
            const decoder = new StringDecoder('utf8');
            let buffer = '';
            let dataLines: string[] = [];
            let dataChars = 0;
            let emitted = false;
            let finalReason = false;
            let terminal = false;
            const event = () => {
              const data = dataLines.length <= 1 ? (dataLines[0] ?? '') : dataLines.join('\n');
              dataLines = [];
              dataChars = 0;
              if (!data) return;
              let chunk: Record<string, any>;
              if (data.trim() === '[DONE]') {
                terminal = true;
                // Some compatible endpoints omit finish_reason. Flush remaining
                // text/tools through validation, but never replay a finalized context.
                if (format !== 'openai' || !activeStreamContexts.has(stateKey)) return;
                chunk = { choices: [{ delta: {}, finish_reason: 'stop' }] };
              } else {
                try {
                  chunk = JSON.parse(data);
                } catch {
                  throw new UpstreamError('Upstream sent malformed SSE JSON.');
                }
              }
              if (chunk.error || chunk.type === 'error') throw new UpstreamError('Upstream reported a stream error.');
              if (cloudCode && chunk.response) chunk = chunk.response;
              diagnostic.observe(chunk, format);
              if (deepseekActive) observeDeepseekUsage(chunk, format);
              observeActivityChunk(chunk);
              const delta = chunk.choices?.[0]?.delta;
              if (
                delta?.content ||
                delta?.reasoning_content ||
                delta?.reasoning ||
                delta?.tool_calls?.length ||
                chunk.content_block?.type === 'tool_use' ||
                chunk.delta?.text ||
                chunk.delta?.thinking ||
                chunk.delta?.partial_json ||
                chunk.candidates?.[0]?.content?.parts?.length
              )
                upstreamOutput = true;
              if (
                chunk.type === 'message_stop' ||
                chunk.choices?.[0]?.finish_reason ||
                chunk.candidates?.[0]?.finishReason
              )
                terminal = true;
              if (
                (chunk.type === 'message_delta' && chunk.delta?.stop_reason === 'tool_use') ||
                chunk.choices?.[0]?.finish_reason
              ) {
                const pending = activeStreamContexts.get(stateKey)?.toolCalls || {};
                // Validate a copy including this event before the translator appends
                // its fragments and consumes the state. Never append to live state twice.
                const completed = new Map(Object.entries(pending).map(([index, tool]) => [index, tool.arguments]));
                if (format === 'openai' && Array.isArray(delta?.tool_calls)) {
                  for (const tool of delta.tool_calls) {
                    const index = String(tool.index ?? 0);
                    completed.set(index, (completed.get(index) || '') + (tool.function?.arguments || ''));
                  }
                }
                for (const args of completed.values()) validateToolArguments(args);
              }
              const mapped = registry.translateStreamChunk(
                model.provider,
                chunk,
                stateKey,
                format,
                stateKey,
                toolSchemas,
                artifactContext,
              ) as {
                content?: { parts?: unknown[] };
                finishReason?: string;
              } | null;
              if (mapped) {
                if (format === 'openai') observeCandidate(mapped);
                if (mapped.content?.parts?.length) emitted = true;
                if (mapped.finishReason && mapped.finishReason !== 'OTHER') finalReason = true;
                // A role-only or empty completion must not commit headers and prevent fallback.
                if (emitted) writeCandidate(mapped);
              }
            };
            const drain = () => {
              let start = 0;
              let index: number;
              while ((index = buffer.indexOf('\n', start)) >= 0) {
                let line = buffer.slice(start, index);
                if (line.endsWith('\r')) line = line.slice(0, -1);
                start = index + 1;
                if (!line) event();
                else if (line.startsWith('data:')) {
                  const raw = line.slice(5);
                  const value = raw.startsWith(' ') ? raw.slice(1) : raw;
                  dataLines.push(value);
                  dataChars += value.length;
                }
              }
              if (start > 0) buffer = start >= buffer.length ? '' : buffer.slice(start);
            };
            for await (const bytes of upstream) {
              if (signal.aborted) throw new Error('Cancelled');
              buffer += decoder.write(bytes as Buffer);
              if (buffer.length + dataChars > 2 * 1024 * 1024)
                throw new UpstreamError('Upstream SSE event is too large.', 502, false);
              drain();
              if (res.writableNeedDrain) await waitForDrain(res);
            }
            buffer += decoder.end();
            if (buffer) buffer += '\n';
            drain();
            event();
            if (!emitted) throw new UpstreamError('Upstream returned an empty stream.');
            if (!terminal) throw new UpstreamError('Upstream stream ended before completion.', 502, false);
            if (!finalReason) writeCandidate({ content: { parts: [], role: 'model' }, finishReason: 'STOP', index: 0 });
          } else {
            let size = 0;
            const chunks: Buffer[] = [];
            for await (const bytes of upstream) {
              size += bytes.length;
              if (size > 20 * 1024 * 1024) throw new UpstreamError('Upstream response exceeds 20 MB.', 502, false);
              chunks.push(bytes as Buffer);
            }
            let parsed: Record<string, any>;
            try {
              parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              throw new UpstreamError('Upstream returned invalid JSON.');
            }
            if (parsed.error) throw new UpstreamError('Upstream returned an error response.');
            if (cloudCode && parsed.response) parsed = parsed.response;
            diagnostic.observe(parsed, format);
            if (deepseekActive) observeDeepseekUsage(parsed, format);
            observeActivityChunk(parsed, true);
            if (
              (format === 'openai' && !parsed.choices?.[0]?.message) ||
              (format === 'anthropic' && !Array.isArray(parsed.content))
            )
              throw new UpstreamError('Upstream returned an invalid completion.');
            if (parsed.choices?.[0]?.message?.tool_calls?.length) {
              upstreamOutput = true;
              for (const tool of parsed.choices[0].message.tool_calls) validateToolArguments(tool.function?.arguments);
            }
            // Some compatible endpoints return a complete JSON response even when stream=true.
            const mapped = registry.translateResponse(
              model.provider,
              parsed,
              stateKey,
              format,
              toolSchemas,
              artifactContext,
            ) as {
              candidates?: unknown[];
            };
            if (!mapped?.candidates?.length) throw new UpstreamError('Upstream returned no candidates.');
            if (format === 'openai') for (const candidate of mapped.candidates) observeCandidate(candidate);
            if (
              kind === 'generation-test' &&
              !mapped.candidates.some((candidate) => {
                const content = (candidate as { content?: { parts?: { text?: unknown; thought?: boolean }[] } })
                  ?.content;
                return (
                  Array.isArray(content?.parts) &&
                  content.parts.some(
                    (part) => part?.thought !== true && typeof part?.text === 'string' && part.text.trim(),
                  )
                );
              })
            ) {
              // The short test can exhaust its output budget despite a healthy account.
              // Record the accepted upstream response before the logical test failure.
              accountLease?.release({ status, latencyMs: headerLatencyMs });
              throw new UpstreamError(
                'The provider did not return generated text. Check the model and test output budget.',
                502,
                false,
                0,
                false,
              );
            }
            if (isStream) {
              for (const candidate of mapped.candidates) writeCandidate(candidate);
            } else {
              prepared.context.modelName = effectiveModel.name;
              const routed = subagentRouting.rewriteResponse(mapped, prepared.context, resolveSubagent);
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify(envelope(routed, cloudEnvelope)));
            }
          }
          // Do not retain partial, failed, cancelled, or retried output. This cache
          // outlives the per-attempt translator state, but never the proxy service.
          if (format === 'openai' && !replayOverflow && !signal.aborted)
            reasoningReplayCache.record(originalBody, model, [
              { text: replayReasoning, thought: true },
              ...replayCalls,
            ]);
          circuits.succeed(circuitKey);
          completed = true;
          accountLease?.release({ status, latencyMs: headerLatencyMs });
          counts.succeeded += 1;
          res.end();
          return;
        } catch (error) {
          failure = asUpstreamError(error);
          accountLease?.release({
            status: failure.status,
            retryAfterMs: failure.googleRateLimit
              ? failure.googleRateLimit.retryAfterMs
              : failure.retryAfter || undefined,
            cooldownReason: failure.googleRateLimit?.reason,
            cancelled: signal.aborted,
          });
          if (signal.aborted) {
            circuits.cancel(circuitKey);
            break modelLoop;
          }
          if (res.headersSent || upstreamOutput) {
            circuits.fail(circuitKey, model.circuitBreaker);
            break modelLoop;
          }
          if (
            accountLease &&
            attempt < accountCount - 1 &&
            [401, 403, 408, 429, 500, 502, 503, 504].includes(failure.status)
          ) {
            counts.accountSwitches += 1;
            continue;
          }
          if (failure.retryable && attempt < retries && Date.now() < deadline) {
            counts.retries += 1;
            // Tear down the old attempt before waiting; timeout and error cannot each schedule a retry.
            request?.destroy();
            if (totalTimer) clearTimeout(totalTimer);
            signal.removeEventListener('abort', abort);
            await delay(Math.min(failure.retryAfter || 500 * 2 ** attempt, Math.max(1, deadline - Date.now())), signal);
          } else {
            modelFailed = true;
            break;
          }
        } finally {
          if (totalTimer) clearTimeout(totalTimer);
          signal.removeEventListener('abort', abort);
          request?.destroy();
          accountLease?.release();
          clearRequestState(stateKey);
        }
      }
      if (modelFailed) circuits.fail(circuitKey, model.circuitBreaker);
      else circuits.cancel(circuitKey);
      if (!failure.mayFallback) break;
    }
    if (!signal.aborted && !res.writableEnded && !res.destroyed) {
      if (res.headersSent)
        res.write(
          `event: error\ndata: ${JSON.stringify({ error: { message: failure.message, code: failure.status } })}\n\n`,
        );
      else {
        res.writeHead(failure.status, { 'Content-Type': 'application/json' });
        res.write(JSON.stringify({ error: { message: failure.message } }));
      }
      res.end();
    }
  } catch {
    if (!signal.aborted && !res.writableEnded && !res.destroyed) {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Model request failed.' } }));
    }
  } finally {
    res.removeListener('close', onClose);
    controllers.delete(controller);
    counts.active -= 1;
    diagnostic.finish({
      outcome: signal.aborted ? 'cancelled' : completed ? 'succeeded' : 'failed',
      status: signal.aborted ? undefined : completed ? 200 : failure.status,
      model: effectiveModel.name,
      provider: effectiveModel.provider,
    });
    endDeepseekRequest(deepseekActive && completed);
    if (activityStarted && canReportActivity()) {
      const endProviderId = isDeepseekModel(effectiveModel)
        ? 'deepseek'
        : effectiveModel.provider || 'custom';
      const endModelId = effectiveModel.externalModelName || effectiveModel.name;
      if (!completed && !signal.aborted) {
        callReportActivity({
          phase: 'error',
          id: requestId,
          providerId: endProviderId,
          modelId: endModelId,
          error: {
            status: failure.status,
            message: failure.message || 'Model request failed.',
            fatal:
              !failure.retryable &&
              failure.status !== 401 &&
              failure.status !== 402 &&
              failure.status !== 429,
          },
        });
      }
      const totals = currentActivityTotals();
      const now = Date.now();
      const elapsedMs = Math.max(1, now - activityStartedAt);
      const produced = totals.output > 0 ? totals.output : totals.total;
      if (produced > 0) {
        activityTokensPerSec = Math.round((produced / (elapsedMs / 1000)) * 10) / 10;
      }
      callReportActivity({
        phase: 'end',
        id: requestId,
        providerId: endProviderId,
        modelId: endModelId,
        outcome: signal.aborted ? 'aborted' : completed ? 'completed' : 'failed',
        ...(totals.input > 0 ? { inputTokens: totals.input } : {}),
        ...(totals.output > 0 ? { outputTokens: totals.output } : {}),
        ...(totals.cacheHit > 0 ? { cacheHitTokens: totals.cacheHit } : {}),
        ...(totals.cacheMiss > 0 ? { cacheMissTokens: totals.cacheMiss } : {}),
        ...(totals.total > 0 ? { totalTokens: totals.total } : {}),
        ...(activityTokensPerSec > 0 ? { tokensPerSec: activityTokensPerSec } : {}),
        ...(completed ? {} : { errorMessage: failure.message }),
      });
    }
    if (!completed) {
      if (signal.aborted) counts.cancelled += 1;
      else counts.failed += 1;
    }
  }
}
