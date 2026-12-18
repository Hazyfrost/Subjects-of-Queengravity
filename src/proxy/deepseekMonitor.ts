/**
 * DeepSeek usage & balance monitor.
 *
 * Mounted with a few hooks inside the existing custom-model proxy. The DeepSeek
 * API key is held in memory only — never written to disk, logs, or returned to
 * the renderer. Persistence stores only aggregate token totals, the rolling
 * recent-request window, and balance snapshots (no prompts or response text).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as https from 'node:https';
import type * as http from 'node:http';

// ───────────────────────────── Types ─────────────────────────────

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
  balance: { currency: string; totalBalance: string } | null;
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

interface PersistedStats {
  version: 1 | 2;
  efforts?: { orchestrator?: string | null; subagent?: string | null };
  subagentModel?: string | null;
  day: string;
  today: Totals;
  session: Totals;
  recent: RecentRequest[];
}

// ───────────────────────────── Constants ─────────────────────────────

const STATS_FILENAME = 'deepseek-usage-stats.json';
const RECENT_LIMIT = 20;
const BALANCE_URL = 'https://api.deepseek.com/user/balance';
/** Minimum interval between real balance HTTP calls (throttle). */
const MIN_BALANCE_INTERVAL_MS = 5_000;
/** Debounce delay after a DeepSeek request finishes before refreshing balance. */
const REFRESH_DEBOUNCE_MS = 3_000;

// ───────────────────────────── Helpers ─────────────────────────────

const nonNegative = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function emptyUsage(): DeepseekUsage {
  return { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, reasoningTokens: 0 };
}

function emptyTotals(): Totals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    requests: 0,
  };
}

function localDay(timestamp = Date.now()): string {
  const d = new Date(timestamp);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

function addToTotals(totals: Totals, usage: DeepseekUsage): void {
  totals.inputTokens += usage.inputTokens;
  totals.outputTokens += usage.outputTokens;
  totals.cacheHitTokens += usage.cacheHitTokens;
  totals.cacheMissTokens += usage.cacheMissTokens;
  totals.reasoningTokens += usage.reasoningTokens;
  totals.totalTokens += usage.inputTokens + usage.outputTokens;
  totals.requests += 1;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

// ────────────────────── Pure parsing (unit-testable) ──────────────────────

/** Detects a DeepSeek-routed model by provider id or upstream host. */
export function isDeepseekModel(model: { provider?: unknown; apiUrl?: unknown }): boolean {
  if (!model) return false;
  const provider = typeof model.provider === 'string' ? model.provider.toLowerCase() : '';
  const apiUrl = typeof model.apiUrl === 'string' ? model.apiUrl.toLowerCase() : '';
  return provider === 'deepseek' || apiUrl.includes('api.deepseek.com');
}

/**
 * Inject `stream_options.include_usage` only for OpenAI-compatible streaming
 * bodies that do not already carry `stream_options`. Non-stream bodies are left
 * untouched (DeepSeek rejects the field with HTTP 400 otherwise).
 */
export function injectStreamOptions(payload: Record<string, unknown>): boolean {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.stream !== true) return false;
  if (payload.stream_options && typeof payload.stream_options === 'object') return false;
  payload.stream_options = { include_usage: true };
  return true;
}

/** Extract DeepSeek/OpenAI `usage` fields (stream final chunk or non-stream body). */
export function parseOpenAiUsageChunk(chunk: unknown): Partial<DeepseekUsage> {
  const usage = asObject(asObject(chunk).usage);
  const details = asObject(usage.completion_tokens_details);
  const prompt = nonNegative(usage.prompt_tokens);
  const hit = nonNegative(usage.prompt_cache_hit_tokens);
  const miss = nonNegative(usage.prompt_cache_miss_tokens);
  return {
    inputTokens: prompt > 0 ? prompt : hit + miss,
    outputTokens: nonNegative(usage.completion_tokens),
    cacheHitTokens: hit,
    cacheMissTokens: miss,
    reasoningTokens: nonNegative(details.reasoning_tokens),
  };
}

/**
 * Parse an Anthropic stream/response chunk. Returns a usage patch plus whether
 * outputTokens is additive (message_delta) rather than a total.
 */
export function parseAnthropicUsageChunk(chunk: unknown): {
  patch: Partial<DeepseekUsage>;
  additiveOutput: boolean;
} {
  const root = asObject(chunk);
  if (root.type === 'message_delta') {
    const usage = asObject(root.usage);
    return { patch: { outputTokens: nonNegative(usage.output_tokens) }, additiveOutput: true };
  }
  // message_start carries usage on `message`; non-stream responses carry it at the top.
  const usage = asObject(asObject(root.message).usage ?? root.usage);
  const input = nonNegative(usage.input_tokens);
  const cacheRead = nonNegative(usage.cache_read_input_tokens);
  const cacheCreation = nonNegative(usage.cache_creation_input_tokens);
  return {
    patch: {
      inputTokens: input,
      outputTokens: nonNegative(usage.output_tokens),
      cacheHitTokens: cacheRead + cacheCreation,
      cacheMissTokens: Math.max(0, input - cacheRead - cacheCreation),
    },
    additiveOutput: false,
  };
}

/** Parse `GET /user/balance` into `{ isAvailable, balances }`. */
export function parseBalanceResponse(json: unknown): {
  isAvailable: boolean;
  balances: BalanceInfo[];
} {
  const root = asObject(json);
  const infos = Array.isArray(root.balance_infos) ? root.balance_infos : [];
  const balances: BalanceInfo[] = [];
  for (const item of infos.slice(0, 8)) {
    const info = asObject(item);
    const currency = stringValue(info.currency);
    if (!currency) continue;
    balances.push({
      currency,
      totalBalance: stringValue(info.total_balance) ?? '0',
      grantedBalance: stringValue(info.granted_balance) ?? '0',
      toppedUpBalance: stringValue(info.topped_up_balance) ?? '0',
    });
  }
  return { isAvailable: root.is_available === true, balances };
}

/** Cache hit ratio in [0, 1]; 0 when there is nothing to divide. */
export function cacheHitRate(hit: number, miss: number): number {
  const denominator = nonNegative(hit) + nonNegative(miss);
  return denominator > 0 ? nonNegative(hit) / denominator : 0;
}

// ───────────────────────────── State ─────────────────────────────

let dataDirectory = path.join(os.homedir(), '.gemini', 'antigravity');
let apiKey: string | null = null;
let balance: BalanceSnapshot | null = null;
let balanceRefreshInFlight: Promise<BalanceSnapshot | null> | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

let today: Totals = emptyTotals();
let session: Totals = emptyTotals();
let recent: RecentRequest[] = [];
let current: { model: string; usage: DeepseekUsage } | null = null;
let orchestratorEffort: string | null = null;
let subagentEffort: string | null = null;
let subagentModel: string | null = null;
let orchestrator: OrchestratorState = { model: null, isDeepseek: false };

export interface DeepseekMonitorHooks {
  onUpdate?: () => void;
}

let monitorHooks: DeepseekMonitorHooks | undefined;

/** Register lifecycle hooks notified whenever balance or usage stats change. */
export function setDeepseekMonitorHooks(hooks: DeepseekMonitorHooks | undefined): void {
  monitorHooks = hooks;
}

function notifyMonitorUpdate(): void {
  try {
    monitorHooks?.onUpdate?.();
  } catch {
    /* monitor listeners must never break the proxy path */
  }
}

function statsFilePath(): string {
  return path.join(dataDirectory, STATS_FILENAME);
}

// ─────────────────────── Persistence (atomic, best-effort) ───────────────────────

function persisted(): PersistedStats {
  return {
    version: 2,
    day: localDay(),
    today,
    session,
    recent,
    efforts: { orchestrator: orchestratorEffort, subagent: subagentEffort },
    subagentModel,
  };
}

function persist(): void {
  try {
    const file = statsFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(persisted(), null, 2), { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    /* Statistics persistence must never fail a generation request. */
  }
}

function loadPersisted(): void {
  today = emptyTotals();
  orchestratorEffort = null;
  subagentEffort = null;
  subagentModel = null;
  orchestrator = { model: null, isDeepseek: false };
  session = emptyTotals();
  recent = [];
  try {
    const raw = fs.readFileSync(statsFilePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<PersistedStats>;
    if (!parsed || typeof parsed !== 'object') return;
    const version = parsed.version === 2 ? 2 : parsed.version === 1 ? 1 : 0;
    if (!version) return;
    if (version === 2) {
      const efforts = asObject(parsed.efforts);
      orchestratorEffort = stringValue(efforts.orchestrator);
      subagentEffort = stringValue(efforts.subagent);
      subagentModel = stringValue(parsed.subagentModel);
    }
    if (Array.isArray(parsed.recent)) {
      recent = parsed.recent
        .filter((r) => r && typeof r.model === 'string')
        .slice(0, RECENT_LIMIT)
        .map((r) => ({
          model: String(r.model),
          timestamp: nonNegative(r.timestamp),
          inputTokens: nonNegative(r.inputTokens),
          outputTokens: nonNegative(r.outputTokens),
          cacheHitTokens: nonNegative(r.cacheHitTokens),
          cacheMissTokens: nonNegative(r.cacheMissTokens),
          reasoningTokens: nonNegative(r.reasoningTokens),
          totalTokens: nonNegative(r.totalTokens),
          balance:
            r.balance && typeof r.balance === 'object'
              ? {
                  currency: stringValue((r.balance as Record<string, unknown>).currency) ?? '',
                  totalBalance: stringValue((r.balance as Record<string, unknown>).totalBalance) ?? '0',
                }
              : null,
        }));
    }
    // Daily totals roll with the local natural day.
    if (parsed.day === localDay() && parsed.today && typeof parsed.today === 'object') {
      const todayRecord = parsed.today as unknown as Record<string, unknown>;
      today = {
        ...emptyTotals(),
        inputTokens: nonNegative(todayRecord.inputTokens),
        outputTokens: nonNegative(todayRecord.outputTokens),
        cacheHitTokens: nonNegative(todayRecord.cacheHitTokens),
        cacheMissTokens: nonNegative(todayRecord.cacheMissTokens),
        reasoningTokens: nonNegative(todayRecord.reasoningTokens),
        totalTokens: nonNegative(todayRecord.totalTokens),
        requests: nonNegative(todayRecord.requests),
      };
    }
  } catch {
    /* Missing or malformed stats file: start clean. */
  }
}

// ─────────────────────── Balance client ───────────────────────

function fetchBalance(key: string): Promise<BalanceSnapshot> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      BALANCE_URL,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${key}`,
          'User-Agent': 'antigravity-deepseek-monitor',
        },
        timeout: 10_000,
      },
      (response) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          data += chunk;
          if (data.length > 64 * 1024) request.destroy();
        });
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`DeepSeek balance HTTP ${response.statusCode}`));
            return;
          }
          try {
            const parsed = parseBalanceResponse(JSON.parse(data));
            resolve({ ...parsed, fetchedAt: Date.now() });
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.on('timeout', () => request.destroy(new Error('DeepSeek balance timeout')));
    request.on('error', reject);
    request.end();
  });
}

function balanceSummary(snapshot: BalanceSnapshot | null): BalanceSummary | null {
  if (!snapshot) return null;
  const primary = snapshot.balances[0] ?? null;
  return {
    isAvailable: snapshot.isAvailable,
    currency: primary?.currency ?? null,
    totalBalance: primary?.totalBalance ?? null,
    grantedBalance: primary?.grantedBalance ?? null,
    toppedUpBalance: primary?.toppedUpBalance ?? null,
    fetchedAt: snapshot.fetchedAt,
    refreshing: balanceRefreshInFlight !== null,
  };
}

function scheduleBalanceRefresh(): void {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void refreshDeepseekBalance();
  }, REFRESH_DEBOUNCE_MS);
  refreshTimer.unref?.();
}

// ───────────────────────────── Public API ─────────────────────────────

export function configureDeepseekMonitor(
  options: { dataDirectory?: string; resolveKey?: () => string | undefined } = {},
): void {
  dataDirectory = options.dataDirectory ? path.resolve(options.dataDirectory) : path.join(os.homedir(), '.gemini', 'antigravity');
  loadPersisted();
  if (options.resolveKey) {
    try {
      const key = options.resolveKey();
      if (key && key !== 'none' && !key.startsWith('DECRYPTION_FAILED')) {
        apiKey = key;
        void refreshDeepseekBalance();
      }
    } catch {
      /* Key resolution is best-effort; the proxy re-supplies it per request. */
    }
  }
}

/** Begin (or reset) the current DeepSeek request accumulator. */
export function beginDeepseekRequest(modelName: string, key: string): void {
  if (key && key !== 'none' && !key.startsWith('DECRYPTION_FAILED')) apiKey = key;
  current = { model: String(modelName).slice(0, 160), usage: emptyUsage() };
}

/** Merge a stream/response chunk into the current DeepSeek request. */
export function observeDeepseekUsage(chunk: unknown, format: string): void {
  if (!current || !chunk || typeof chunk !== 'object') return;
  if (format === 'openai') {
    const patch = parseOpenAiUsageChunk(chunk);
    for (const key of ['inputTokens', 'outputTokens', 'cacheHitTokens', 'cacheMissTokens', 'reasoningTokens'] as const) {
      const value = patch[key];
      if (value !== undefined) current.usage[key] = Math.max(current.usage[key], value);
    }
    return;
  }
  if (format === 'anthropic') {
    const { patch, additiveOutput } = parseAnthropicUsageChunk(chunk);
    for (const key of ['inputTokens', 'cacheHitTokens', 'cacheMissTokens'] as const) {
      const value = patch[key];
      if (value !== undefined) current.usage[key] = Math.max(current.usage[key], value);
    }
    if (patch.reasoningTokens !== undefined) current.usage.reasoningTokens = Math.max(current.usage.reasoningTokens, patch.reasoningTokens);
    if (patch.outputTokens !== undefined) {
      current.usage.outputTokens = additiveOutput
        ? current.usage.outputTokens + patch.outputTokens
        : Math.max(current.usage.outputTokens, patch.outputTokens);
    }
  }
}

/** Finalize the current DeepSeek request and schedule a debounced balance refresh. */
export function endDeepseekRequest(success: boolean): void {
  const finished = current;
  current = null;
  if (!finished || !success) return;
  const totalTokens = finished.usage.inputTokens + finished.usage.outputTokens;
  const entry: RecentRequest = {
    model: finished.model,
    timestamp: Date.now(),
    ...finished.usage,
    totalTokens,
    balance: balance
      ? { currency: balance.balances[0]?.currency ?? '', totalBalance: balance.balances[0]?.totalBalance ?? '0' }
      : null,
  };
  recent.unshift(entry);
  recent.length = Math.min(recent.length, RECENT_LIMIT);
  addToTotals(today, finished.usage);
  addToTotals(session, finished.usage);
  persist();
  scheduleBalanceRefresh();
  notifyMonitorUpdate();
}

/**
 * Record a DeepSeek run that happened outside the proxy (e.g. Hub MCP). Shares
 * the exact same Session/Today/recent/lastRequest counters as proxied requests
 * and schedules the same debounced balance refresh.
 */
export function recordExternalDeepseekUsage(entry: {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens?: number;
  cacheMissTokens?: number;
  reasoningTokens?: number;
}): void {
  if (!entry || typeof entry !== 'object') return;
  const usage: DeepseekUsage = {
    inputTokens: nonNegative(entry.inputTokens),
    outputTokens: nonNegative(entry.outputTokens),
    cacheHitTokens: nonNegative(entry.cacheHitTokens),
    cacheMissTokens: nonNegative(entry.cacheMissTokens),
    reasoningTokens: nonNegative(entry.reasoningTokens),
  };
  const totalTokens = usage.inputTokens + usage.outputTokens;
  const recentEntry: RecentRequest = {
    model: String(entry.model || '').slice(0, 160),
    timestamp: Date.now(),
    ...usage,
    totalTokens,
    balance: balance
      ? { currency: balance.balances[0]?.currency ?? '', totalBalance: balance.balances[0]?.totalBalance ?? '0' }
      : null,
  };
  recent.unshift(recentEntry);
  recent.length = Math.min(recent.length, RECENT_LIMIT);
  addToTotals(today, usage);
  addToTotals(session, usage);
  persist();
  scheduleBalanceRefresh();
  notifyMonitorUpdate();
}

export interface RefreshDeepseekBalanceOptions {
  /** Contract UI v3.6 §2: bypass the 5s throttle on manual refresh / top-up. */
  force?: boolean;
}

export function refreshDeepseekBalance(
  options: RefreshDeepseekBalanceOptions = {},
): Promise<BalanceSnapshot | null> {
  if (!apiKey) return Promise.resolve(balance);
  const force = options?.force === true;
  const now = Date.now();
  if (!force && balance && now - balance.fetchedAt < MIN_BALANCE_INTERVAL_MS) return Promise.resolve(balance);
  if (balanceRefreshInFlight) return balanceRefreshInFlight;
  balanceRefreshInFlight = fetchBalance(apiKey)
    .then((snapshot) => {
      balance = snapshot;
      persist();
      notifyMonitorUpdate();
      return snapshot;
    })
    .catch(() => balance)
    .finally(() => {
      balanceRefreshInFlight = null;
    });
  return balanceRefreshInFlight;
}

export function resetDeepseekSession(): { success: boolean } {
  session = emptyTotals();
  persist();
  notifyMonitorUpdate();
  return { success: true };
}

/** Per-session reasoning effort override, applied to the next DeepSeek request. */
export function setSessionReasoningEffort(effort: string | null): void {
  setReasoningEffort('orchestrator', effort);
}

let overlayDumpRequested = false;
export function requestOverlayDump(): void {
  overlayDumpRequested = true;
}
export function consumeOverlayDumpRequest(): boolean {
  const value = overlayDumpRequested;
  overlayDumpRequested = false;
  return value;
}
export function recordOverlayDump(payload: string): void {
  try {
    const logPath = path.join(os.homedir(), '.gemini', 'antigravity', 'overlays_dump.jsonl');
    fs.appendFileSync(logPath, `${payload}\n`);
  } catch {
    // best-effort debug hook
  }
}

export function getSessionReasoningEffort(): string | null {
  return orchestratorEffort;
}

/** Reasoning effort for one request role; null = provider default. */
export function getReasoningEffort(role: DeepseekRequestRole): string | null {
  return role === 'subagent' ? subagentEffort : orchestratorEffort;
}

export function setReasoningEffort(role: DeepseekRequestRole, effort: string | null): void {
  const value = typeof effort === 'string' && effort.trim() ? effort.trim().slice(0, 32) : null;
  if (role === 'subagent') subagentEffort = value;
  else orchestratorEffort = value;
  persist();
}

/** Configured DeepSeek model that `Model: "deepseek"` selectors resolve to. */
export function getSubagentModel(): string | null {
  return subagentModel;
}

export function setSubagentModel(name: string | null): void {
  subagentModel = typeof name === 'string' && name.trim() ? name.trim().slice(0, 256) : null;
  persist();
}

/** Remember the last orchestrator (non-subagent) model for the HUD. */
export function noteOrchestrator(model: string, deepseek: boolean): void {
  const label = String(model || '').slice(0, 160);
  if (!label) return;
  orchestrator = { model: label, isDeepseek: deepseek };
}

export function getDeepseekStats(): DeepseekStats {
  return {
    success: true,
    configured: apiKey !== null,
    balance: balanceSummary(balance),
    lastRequest: recent[0] ?? null,
    session: { ...session },
    today: { ...today },
    recent: recent.map((r) => ({ ...r })),
    sessionEffort: orchestratorEffort,
    orchestrator: { ...orchestrator },
    orchestratorEffort,
    subagentEffort,
    subagentModel,
  };
}

/**
 * Loopback-only management routes. Returns true when the request was consumed.
 * Mounted at the top of the proxy request handler so both the desktop in-process
 * proxy and the owned standalone service expose the same endpoints.
 */
export function handleDeepseekRoutes(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  const pathname = (req.url || '').split('?')[0];
  if (!pathname.startsWith('/_ds_monitor')) return false;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const respond = (status: number, value: unknown) => {
    if (!res.writableEnded) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    }
  };
  if (req.method === 'GET' && pathname === '/_ds_monitor/stats') {
    respond(200, getDeepseekStats());
    return true;
  }
  if (req.method === 'POST' && pathname === '/_ds_monitor/refresh-balance') {
    void refreshDeepseekBalance({ force: true }).then((snapshot) => respond(200, { success: true, balance: balanceSummary(snapshot) }));
    return true;
  }
  if (req.method === 'POST' && pathname === '/_ds_monitor/reset-session') {
    respond(200, resetDeepseekSession());
    return true;
  }
  if (req.method === 'POST' && pathname === '/_ds_monitor/dump-overlays') {
    requestOverlayDump();
    respond(200, { success: true });
    return true;
  }
  respond(404, { error: 'Unknown DeepSeek monitor route' });
  return true;
}
