import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as ts from 'typescript';
import { runInNewContext } from 'node:vm';
import {
  FREE_QUOTA_SAMPLE_RING_SIZE,
  WorkbuddyFreeQuotaEngine,
  buildSanitizedFieldTree,
  collectServerFreeQuotaExtractions,
  collectSanitizedFieldEntries,
  computeLearnedCap,
  computeQuotaUsageRatio,
  effectiveCapForQuota,
  extractServerFreeQuota,
  extractServerFreeQuotaFromText,
  nextShanghaiMidnightIso,
  selectPrimaryUnit,
  type FreeQuotaAlert,
  type FreeModelCapSample,
  type FreeModelDailyQuota,
} from '../hub/workbuddyFreeQuota';
import { OAuthCreditsQuota } from '../hub/quota/oauthCredits';
import { QuotaManager } from '../hub/quota';
import { HubStateStore } from '../hub/stateStore';
import { WorkbuddyModelsManager } from '../hub/workbuddyModels';
import { isWorkbuddyAuthLoggedIn, reconcileWorkbuddyAuthForProfile } from '../hub/workbuddyProfiles';
import {
  isWorkbuddyFreeQuotaExhausted,
  rankFreeThenCheapCandidates,
  resolveWorkbuddySentinelModels,
} from '../hub/costRouter';
import { selectCandidates } from '../hub/fallbackRouter';
import { evaluatePolicy } from '../hub/policyGuard';
import { TaskManager } from '../hub/taskManager';
import {
  CliSubagentError,
  createStreamJsonAccumulator,
} from '../hub/drivers/cliSubagent';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import type {
  HubState,
  ProviderConfig,
  ProvidersConfigFile,
  TiersConfigFile,
  WorkbuddyRoutingModel,
} from '../hub/types';

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(prefix = 'agy-wb-free-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    try {
      await rt.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function baseState(overrides: Partial<HubState> = {}): HubState {
  return {
    version: 1,
    updatedAt: new Date(0).toISOString(),
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
    workbuddy: {
      enabled: true,
      selectedModel: 'Hy4 flash',
      allowAutoModelSwitch: true,
      autoSwitchScope: 'per_task',
      allowedAutoModels: ['Hy4 flash', 'Deepseek-V4.1-Flash'],
      maxTurns: 15,
      creditFuseLimit: 0,
      officialCredits: null,
      activeTaskSpentCredits: 0,
      expiringSoon: [],
      quotaSource: 'unconfigured',
      lastSyncAt: null,
    },
    providerSettings: {},
    cooldowns: {},
    quotas: {},
    tasks: [],
    ui: { pinnedSlots: [] },
    subagentOverrides: {},
    disabledProviders: [],
    ...overrides,
  };
}

function provider(
  id: string,
  models: ProviderConfig['models'],
  extra: Partial<ProviderConfig> = {},
): ProviderConfig {
  return {
    id,
    driver: 'api_agent',
    quota_driver: 'rate_limit',
    models,
    ...extra,
  };
}

function configs(
  providers: ProviderConfig[],
  tiers: TiersConfigFile['tiers'] = {},
): { providers: ProvidersConfigFile; tiers: TiersConfigFile } {
  return {
    providers: { version: 1, providers },
    tiers: { version: 1, tiers },
  };
}

function workbuddyProvider(): ProviderConfig {
  return provider(
    'workbuddy',
    [{ id: 'workbuddy-default', context_window: 200000 }],
    { driver: 'cli_subagent', quota_driver: 'oauth_credits' },
  );
}

function writeCustomHubConfigs(
  dataDir: string,
  providers: ProviderConfig[],
  tiers: TiersConfigFile['tiers'],
): void {
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({ version: 1, tiers }, null, 2),
    'utf8',
  );
}

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
}

function httpRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    token?: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const payload =
      options.body !== undefined
        ? typeof options.body === 'string'
          ? options.body
          : JSON.stringify(options.body)
        : undefined;
    const headers: Record<string, string> = {
      ...(options.headers || {}),
    };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    if (payload !== undefined) {
      headers['Content-Type'] = headers['Content-Type'] || 'application/json';
      headers['Content-Length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: options.path,
        method: options.method || 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function makeSample(overrides: Partial<FreeModelCapSample> & { date: string }): FreeModelCapSample {
  const inputTokens = overrides.inputTokens ?? 0;
  const cacheReadTokens = overrides.cacheReadTokens ?? 0;
  const outputTokens = overrides.outputTokens ?? 0;
  return {
    date: overrides.date,
    capturedAt: overrides.capturedAt ?? `${overrides.date}T04:00:00.000Z`,
    unit: overrides.unit ?? 'billable_tokens',
    value: overrides.value ?? inputTokens + outputTokens,
    billableTokens: overrides.billableTokens ?? inputTokens + outputTokens,
    totalTokens: overrides.totalTokens ?? inputTokens + cacheReadTokens + outputTokens,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    requests: overrides.requests ?? 1,
    ...(overrides.reason ? { reason: overrides.reason } : {}),
  };
}

// ───────────────────────────── Group 1: Mode A server extraction ─────────────────────────────

describe('§1.1 Mode A — passive server free-quota extraction & sanitized field tree', () => {
  it('extracts server quota from a model catalog snapshot with recursive field paths', () => {
    const snapshot = {
      models: [
        {
          id: 'Hy4 flash',
          freeQuota: {
            remaining: 128000,
            limit: 300000,
            unit: 'tokens',
            resetAt: '2026-12-15T00:00:00+08:00',
          },
        },
        {
          id: 'Deepseek-V4.1-Flash',
          free_quota_remaining: 50000,
          free_quota_limit: 100000,
          free_quota_unit: 'tokens',
        },
      ],
    };
    const all = collectServerFreeQuotaExtractions(snapshot, {
      source: 'catalog',
      nowMs: Date.parse('2026-12-14T12:00:00Z'),
    });
    expect(all).toHaveLength(2);
    const hy4 = extractServerFreeQuota(snapshot, { source: 'catalog', modelId: 'Hy4 flash' });
    expect(hy4).toBeTruthy();
    expect(hy4?.modelId).toBe('Hy4 flash');
    expect(hy4?.remaining).toBe(128000);
    expect(hy4?.limit).toBe(300000);
    expect(hy4?.unit).toBe('billable_tokens');
    expect(hy4?.resetAt).toBe('2026-12-14T16:00:00.000Z');
    expect(hy4?.fieldPath).toContain('models[0].freeQuota');

    const ds = extractServerFreeQuota(snapshot, {
      source: 'catalog',
      modelId: 'Deepseek-V4.1-Flash',
    });
    expect(ds?.remaining).toBe(50000);
    expect(ds?.limit).toBe(100000);
  });

  it('extracts stream-json frames and hard-limit error text (resetAt + limit)', () => {
    const frame = extractServerFreeQuota(
      {
        type: 'result',
        model: 'Hy4 flash',
        usage: { input_tokens: 100 },
        freeQuota: { remainingPercent: 64, used: 36, limit: 100 },
      },
      { source: 'stream_json', nowMs: Date.parse('2026-12-14T12:00:00Z') },
    );
    expect(frame).toMatchObject({
      modelId: 'Hy4 flash',
      remaining: 64,
      limit: 100,
      used: 36,
    });
    expect(frame?.fieldPath).toContain('freeQuota');

    const frame2 = extractServerFreeQuota(
      {
        type: 'result',
        model: 'Hy4 flash',
        free_quota_remaining: 20000,
        free_quota_limit: 100000,
        free_quota_reset_at: '2026-12-15T00:00:00+08:00',
      },
      { source: 'stream_json', nowMs: Date.parse('2026-12-14T12:00:00Z') },
    );
    expect(frame2).toMatchObject({
      modelId: 'Hy4 flash',
      remaining: 20000,
      limit: 100000,
      resetAt: '2026-12-14T16:00:00.000Z',
    });

    const nowMs = Date.parse('2026-12-14T12:00:00Z');
    const errText =
      'WorkBuddy free quota exhausted: daily free limit 300k tokens reached, reset at 2026-12-15T00:00:00+08:00 (remaining 0 tokens)';
    const fromError = extractServerFreeQuotaFromText(errText, { nowMs });
    expect(fromError).toMatchObject({
      hardLimit: true,
      limit: 300000,
      remaining: 0,
      resetAt: '2026-12-14T16:00:00.000Z',
      unit: 'billable_tokens',
      source: 'error_text',
    });

    const relative = extractServerFreeQuotaFromText(
      'free model daily limit 500 requests exhausted, resets in 2h',
      { nowMs },
    );
    expect(relative).toMatchObject({
      hardLimit: true,
      limit: 500,
      unit: 'requests',
    });
    expect(Date.parse(relative?.resetAt || '')).toBe(nowMs + 2 * 3600_000);

    // Non-free rate-limit errors are not misclassified as free-quota hard limits.
    expect(
      extractServerFreeQuotaFromText('HTTP 429 rate limit exceeded, reset at 2026-12-15T00:00:00Z', {
        nowMs,
      }),
    ).toBeUndefined();
  });

  it('maintains a sanitized field-name tree with no values, tokens, or cookies', () => {
    const engine = new WorkbuddyFreeQuotaEngine({
      now: () => Date.parse('2026-12-14T12:00:00Z'),
    });
    engine.recordServerFrame(
      {
        type: 'result',
        model: 'Hy4 flash',
        freeQuota: { remaining: 123456, limit: 300000 },
        access_token: 'REDACT_ME_VALUE_ABC123',
        cookie: 'REDACT_ME_COOKIE_XYZ789',
        apiKey: 'REDACT_ME_API_KEY_000',
      },
      { nowMs: Date.parse('2026-12-14T12:00:00Z') },
    );
    const inspection = engine.getFieldInspection();
    expect(inspection.sanitized).toBe(true);
    expect(inspection.sources).toContain('stream_json');
    expect(inspection.fieldPaths).toContain('freeQuota.remaining');
    expect(inspection.fieldPaths).toContain('freeQuota.limit');
    expect(inspection.fieldPaths).toContain('[redacted]');

    const serialized = JSON.stringify(inspection);
    expect(serialized).not.toContain('REDACT_ME_VALUE_ABC123');
    expect(serialized).not.toContain('REDACT_ME_COOKIE_XYZ789');
    expect(serialized).not.toContain('REDACT_ME_API_KEY_000');
    expect(serialized).not.toContain('123456');
    expect(serialized).not.toContain('300000');
    expect(serialized).not.toContain('access_token');
    expect(serialized).not.toContain('apiKey');

    const tree = buildSanitizedFieldTree(
      collectSanitizedFieldEntries(
        { freeQuota: { remaining: 123456 }, cookie: 'REDACT_ME_COOKIE_XYZ789' },
        'catalog',
      ),
    );
    const freeNode = tree.find((node) => node.name === 'freeQuota');
    expect(freeNode?.type).toBe('object');
    expect(freeNode?.children?.find((child) => child.name === 'remaining')?.type).toBe('number');
    expect(tree.find((node) => node.name === '[redacted]')).toBeTruthy();
  });

  it('falls back smoothly from Mode A to Mode B when server fields vanish', () => {
    const day1 = Date.parse('2026-12-14T04:00:00Z'); // 12:00 Shanghai
    let clock = day1;
    const engine = new WorkbuddyFreeQuotaEngine({ now: () => clock });

    // Learn a Mode B cap from an exhaustion sample.
    engine.recordHardLimitError('Hy4 flash', 'WorkBuddy free quota exhausted', {
      nowMs: day1,
      usage: { requests: 1, inputTokens: 60000, outputTokens: 10000 },
    });
    // Next Shanghai day: exhausted clears, learnedCap stays.
    clock = Date.parse('2026-12-15T04:00:00Z');
    const beforeServer = engine.get('Hy4 flash', clock)!;
    expect(beforeServer.mode).toBe('learned_estimate');
    expect(beforeServer.learnedCap?.value).toBe(70000);
    expect(beforeServer.learnedCap?.unit).toBe('billable_tokens');

    // Server fields appear (Mode A).
    const withServer = {
      models: [
        {
          id: 'Hy4 flash',
          freeQuota: { remaining: 128000, limit: 300000, unit: 'tokens' },
        },
      ],
    };
    const exts = engine.scanSnapshotForServerQuota(withServer, { source: 'catalog', nowMs: clock });
    expect(exts).toHaveLength(1);
    let quota = engine.get('Hy4 flash', clock)!;
    expect(quota.mode).toBe('server_exact');
    expect(quota.serverRemaining).toBe(128000);
    expect(quota.serverLimit).toBe(300000);
    expect(quota.serverFieldPath).toContain('freeQuota');
    expect(quota.serverUpdatedAt).toBeTruthy();
    expect(quota.learnedCap?.value).toBe(70000);

    // Partial stream frames without quota fields do not wipe server fields.
    engine.recordServerFrame({ type: 'progress', usage: { input_tokens: 10 } }, { nowMs: clock });
    expect(engine.get('Hy4 flash', clock)!.mode).toBe('server_exact');

    // Same catalog source next time keeps model but loses freeQuota fields -> Mode B fallback.
    engine.scanSnapshotForServerQuota(
      { models: [{ id: 'Hy4 flash', label: 'Hy4 flash', multiplier: 0 }] },
      { source: 'catalog', nowMs: clock },
    );
    quota = engine.get('Hy4 flash', clock)!;
    expect(quota.mode).toBe('learned_estimate');
    expect(quota.serverRemaining).toBeUndefined();
    expect(quota.serverLimit).toBeUndefined();
    expect(quota.serverFieldPath).toBeUndefined();
    expect(quota.serverUpdatedAt).toBeUndefined();
    expect(quota.learnedCap?.value).toBe(70000);

    // With no learned cap/override, vanishing server fields fall back to uncalibrated.
    const fresh = new WorkbuddyFreeQuotaEngine({ now: () => clock });
    fresh.scanSnapshotForServerQuota(withServer, { source: 'catalog', nowMs: clock });
    expect(fresh.get('Hy4 flash', clock)!.mode).toBe('server_exact');
    fresh.scanSnapshotForServerQuota(
      { models: [{ id: 'Hy4 flash', label: 'Hy4 flash' }] },
      { source: 'catalog', nowMs: clock },
    );
    expect(fresh.get('Hy4 flash', clock)!.mode).toBe('uncalibrated');
    expect(fresh.get('Hy4 flash', clock)!.serverRemaining).toBeUndefined();
  });
});

// ───────────────────────────── Group 2: Mode B learned estimate ─────────────────────────────

describe('§1.2 Mode B — Shanghai rollover, 14-sample ring, CV unit, median cap, override priority & 85% warn', () => {
  it('rolls daily counters/exhausted on Asia/Shanghai boundary keeping samples, cap & manual override', () => {
    let clock = Date.parse('2026-12-14T15:50:00Z'); // 23:50 Shanghai
    const engine = new WorkbuddyFreeQuotaEngine({ now: () => clock });

    engine.setManualOverride('Hy4 flash', 'billable_tokens', 400000, clock);
    engine.recordRun('Hy4 flash', { creditsUsed: 0, inputTokens: 1000, outputTokens: 500 }, clock);
    engine.recordHardLimitError('Hy4 flash', 'WorkBuddy free quota exhausted', {
      nowMs: clock,
      usage: { requests: 1, inputTokens: 50000, outputTokens: 10000 },
    });
    const day1 = engine.get('Hy4 flash', clock)!;
    expect(day1.dayKey).toBe('2026-12-14');
    expect(day1.zeroCostRunsToday).toBe(1);
    expect(day1.exhaustedToday).toBe(true);
    expect(day1.recentSamples).toHaveLength(1);
    expect(day1.recentSamples[0].date).toBe('2026-12-14');
    expect(day1.learnedCap).toBeTruthy();
    expect(day1.manualCapOverride).toMatchObject({ unit: 'billable_tokens', value: 400000 });

    // 00:05 Shanghai next day
    clock = Date.parse('2026-12-14T16:05:00Z');
    const day2 = engine.get('Hy4 flash', clock)!;
    expect(day2.dayKey).toBe('2026-12-15');
    expect(day2.usedRequests).toBe(0);
    expect(day2.usedInputTokens).toBe(0);
    expect(day2.usedCacheReadTokens).toBe(0);
    expect(day2.usedOutputTokens).toBe(0);
    expect(day2.usedBillableTokens).toBe(0);
    expect(day2.usedTotalTokens).toBe(0);
    expect(day2.zeroCostRunsToday).toBe(0);
    expect(day2.exhaustedToday).toBe(false);
    expect(day2.exhaustedReason).toBeUndefined();
    expect(day2.nearLimitWarned).toBe(false);
    expect(day2.recentSamples).toHaveLength(1);
    expect(day2.recentSamples[0].date).toBe('2026-12-14');
    expect(day2.learnedCap).toEqual(day1.learnedCap);
    expect(day2.manualCapOverride).toEqual(day1.manualCapOverride);
    expect(day2.resetAt).toBe('2026-12-15T16:00:00.000Z');
  });

  it('keeps a 14-day ring buffer with at most one sample per first exhaustion per day', () => {
    const base = Date.parse('2026-11-01T04:00:00Z'); // 12:00 Shanghai
    let clock = base;
    const engine = new WorkbuddyFreeQuotaEngine({ now: () => clock });
    const dayMs = 24 * 3600_000;

    for (let day = 0; day < 16; day += 1) {
      clock = base + day * dayMs;
      engine.recordHardLimitError('Hy4 flash', 'WorkBuddy free quota exhausted', {
        nowMs: clock,
        usage: {
          requests: 1,
          inputTokens: 1000 + day * 100,
          outputTokens: 500,
        },
      });
      if (day === 4) {
        // Second exhaustion on the same day must not append a duplicate sample.
        engine.recordHardLimitError('Hy4 flash', 'WorkBuddy free quota exhausted', {
          nowMs: clock,
          usage: { requests: 1, inputTokens: 50, outputTokens: 10 },
        });
      }
    }
    const quota = engine.get('Hy4 flash', clock)!;
    expect(quota.recentSamples).toHaveLength(FREE_QUOTA_SAMPLE_RING_SIZE);
    expect(quota.recentSamples).toHaveLength(14);
    expect(quota.recentSamples[0].date).toBe('2026-11-03');
    expect(quota.recentSamples[13].date).toBe('2026-11-16');
    const dates = quota.recentSamples.map((sample) => sample.date);
    expect(new Set(dates).size).toBe(14);
  });

  it('chooses primary unit by lowest CV across >=3 samples (else billable_tokens) and uses median for learnedCap', () => {
    // Direct helper checks.
    const twoSamples = [
      makeSample({ date: '2026-12-01', inputTokens: 100, outputTokens: 50, requests: 1 }),
      makeSample({ date: '2026-12-02', inputTokens: 200, outputTokens: 100, requests: 1 }),
    ];
    expect(selectPrimaryUnit(twoSamples)).toBe('billable_tokens');

    const constantRequests = [
      makeSample({ date: '2026-12-01', inputTokens: 100, outputTokens: 50, requests: 1 }),
      makeSample({ date: '2026-12-02', inputTokens: 300, outputTokens: 10, requests: 1 }),
      makeSample({ date: '2026-12-03', inputTokens: 50, outputTokens: 200, requests: 1 }),
    ];
    expect(selectPrimaryUnit(constantRequests)).toBe('requests');

    const constantBillable = [
      makeSample({ date: '2026-12-01', inputTokens: 100, outputTokens: 50, requests: 1 }),
      makeSample({ date: '2026-12-02', inputTokens: 100, outputTokens: 50, requests: 3 }),
      makeSample({ date: '2026-12-03', inputTokens: 100, outputTokens: 50, requests: 7 }),
    ];
    expect(selectPrimaryUnit(constantBillable)).toBe('billable_tokens');

    expect(
      computeLearnedCap(constantBillable, 'billable_tokens', '2026-12-14T00:00:00.000Z')?.value,
    ).toBe(150);
    const four = [
      makeSample({ date: '2026-12-01', inputTokens: 100000 }),
      makeSample({ date: '2026-12-02', inputTokens: 200000 }),
      makeSample({ date: '2026-12-03', inputTokens: 300000 }),
      makeSample({ date: '2026-12-04', inputTokens: 400000 }),
    ];
    expect(
      computeLearnedCap(four, 'billable_tokens', '2026-12-14T00:00:00.000Z')?.value,
    ).toBe(250000);

    // Engine integration: 2 days -> billable_tokens; 3rd day (constant requests=1) -> requests.
    const base = Date.parse('2026-12-01T04:00:00Z');
    let clock = base;
    const engine = new WorkbuddyFreeQuotaEngine({ now: () => clock });
    const dayMs = 24 * 3600_000;
    const tokenUsage = [
      { inputTokens: 100000, outputTokens: 10000 },
      { inputTokens: 130000, outputTokens: 15000 },
      { inputTokens: 90000, outputTokens: 20000 },
    ];
    for (let i = 0; i < 3; i += 1) {
      clock = base + i * dayMs;
      engine.recordHardLimitError('Hy4 flash', 'WorkBuddy free quota exhausted', {
        nowMs: clock,
        usage: { requests: 1, ...tokenUsage[i] },
      });
      const quota = engine.get('Hy4 flash', clock)!;
      if (i < 2) {
        expect(quota.mode).toBe('learned_estimate');
        expect(quota.learnedCap?.unit).toBe('billable_tokens');
        expect(quota.unit).toBe('billable_tokens');
      } else {
        expect(quota.recentSamples).toHaveLength(3);
        expect(quota.learnedCap).toMatchObject({
          unit: 'requests',
          value: 1,
          sampleCount: 3,
        });
        expect(quota.unit).toBe('requests');
        expect(quota.mode).toBe('learned_estimate');
      }
    }
  });

  it('gives manualCapOverride priority over learnedCap and clears back to learned/uncalibrated', () => {
    const base = Date.parse('2026-12-01T04:00:00Z');
    let clock = base;
    const engine = new WorkbuddyFreeQuotaEngine({ now: () => clock });
    for (let i = 0; i < 3; i += 1) {
      clock = base + i * 24 * 3600_000;
      engine.recordHardLimitError('Hy4 flash', 'WorkBuddy free quota exhausted', {
        nowMs: clock,
        usage: { requests: 1, inputTokens: 100000 + i * 1000, outputTokens: 10000 + i * 1000 },
      });
    }
    let quota = engine.get('Hy4 flash', clock)!;
    expect(quota.learnedCap?.unit).toBe('requests');
    expect(effectiveCapForQuota(quota)?.source).toBe('learned');

    quota = engine.setManualOverride('Hy4 flash', 'billable_tokens', 500000, clock);
    expect(quota.manualCapOverride).toMatchObject({ unit: 'billable_tokens', value: 500000 });
    expect(effectiveCapForQuota(quota)).toMatchObject({
      source: 'manual',
      unit: 'billable_tokens',
      value: 500000,
    });
    expect(quota.mode).toBe('learned_estimate');
    expect(quota.unit).toBe('billable_tokens');
    expect(quota.learnedCap?.unit).toBe('requests');

    quota = engine.clearManualOverride('Hy4 flash', clock)!;
    expect(quota.manualCapOverride).toBeUndefined();
    expect(effectiveCapForQuota(quota)).toMatchObject({ source: 'learned', unit: 'requests', value: 1 });
    expect(quota.unit).toBe('requests');
    expect(quota.mode).toBe('learned_estimate');

    // Override alone makes an otherwise uncalibrated model learned_estimate.
    const fresh = new WorkbuddyFreeQuotaEngine({ now: () => clock });
    expect(fresh.get('Hy4 flash', clock)).toBeUndefined();
    const withOverride = fresh.setManualOverride('Hy4 flash', 'billable_tokens', 200000, clock);
    expect(withOverride.mode).toBe('learned_estimate');
    expect(fresh.clearManualOverride('Hy4 flash', clock)!.mode).toBe('uncalibrated');
  });

  it('sets nearLimitWarned and emits amber-only free_quota_near_limit todo alert at >=85%', () => {
    const clock = Date.parse('2026-12-14T12:00:00Z');
    const alerts: FreeQuotaAlert[] = [];
    const engine = new WorkbuddyFreeQuotaEngine({
      now: () => clock,
      onAlert: (alert) => alerts.push(alert),
    });
    engine.setManualOverride('Hy4 flash', 'billable_tokens', 100000, clock);

    const at84 = engine.recordRun(
      'Hy4 flash',
      { creditsUsed: 0, inputTokens: 70000, outputTokens: 14000 },
      clock,
    )!;
    expect(at84.quota.usedBillableTokens).toBe(84000);
    expect(computeQuotaUsageRatio(at84.quota)).toBeCloseTo(0.84, 6);
    expect(at84.nearLimitWarned).toBe(false);
    expect(alerts).toHaveLength(0);

    const at85 = engine.recordRun(
      'Hy4 flash',
      { creditsUsed: 0, inputTokens: 0, outputTokens: 1000 },
      clock,
    )!;
    expect(at85.quota.usedBillableTokens).toBe(85000);
    expect(computeQuotaUsageRatio(at85.quota)).toBeCloseTo(0.85, 6);
    expect(at85.nearLimitWarned).toBe(true);
    expect(at85.quota.softWarnRatio).toBe(0.85);
    expect(at85.quota.nearLimitWarned).toBe(true);
    expect(at85.emittedAlerts.map((alert) => alert.code)).toContain('free_quota_near_limit');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      code: 'free_quota_near_limit',
      severity: 'warn',
      amberOnly: true,
      modelId: 'Hy4 flash',
      action: 'free_quota_inspect',
    });
    expect(engine.getActiveAlerts(clock).map((a) => a.code)).toContain('free_quota_near_limit');

    // No duplicate alert while already warned.
    engine.recordRun('Hy4 flash', { creditsUsed: 0, outputTokens: 5000 }, clock);
    expect(alerts.filter((a) => a.code === 'free_quota_near_limit')).toHaveLength(1);
  });
});

// ───────────────────────────── Group 3: Dual-signal decoupling ─────────────────────────────

describe('§1.3 Dual-signal decoupling — zero cost vs hard limit vs fallback vs multiplier drift', () => {
  it('treats credits === 0 as zero-cost run and heals temporary credit-fallback exhaustion', () => {
    const clock = Date.parse('2026-12-14T12:00:00Z');
    const alerts: FreeQuotaAlert[] = [];
    const driftCalls: Array<{ modelId: string; credits: number }> = [];
    const engine = new WorkbuddyFreeQuotaEngine({
      now: () => clock,
      onAlert: (alert) => alerts.push(alert),
      onMultiplierDrift: (modelId, creditsUsed) => driftCalls.push({ modelId, credits: creditsUsed }),
    });

    const run1 = engine.recordRun(
      'Hy4 flash',
      { creditsUsed: 0, inputTokens: 1000, outputTokens: 500 },
      clock,
    )!;
    expect(run1.signal).toBe('zero_cost_run');
    expect(run1.quota.zeroCostRunsToday).toBe(1);
    expect(run1.quota.usedBillableTokens).toBe(1500);
    expect(run1.quota.usedTotalTokens).toBe(1500);
    expect(run1.quota.driftDetected).toBeUndefined();
    expect(driftCalls).toHaveLength(0);

    // credits > 0 with zeroCostRunsToday > 0 -> temporary credit fallback.
    const run2 = engine.recordRun(
      'Hy4 flash',
      { creditsUsed: 2, inputTokens: 2000, outputTokens: 500 },
      clock,
    )!;
    expect(run2.signal).toBe('credit_fallback_detected');
    expect(run2.quota.exhaustedToday).toBe(true);
    expect(run2.quota.exhaustedReason).toBe('credit_fallback_detected');
    expect(run2.quota.zeroCostRunsToday).toBe(1);
    expect(run2.quota.recentSamples).toHaveLength(1);
    expect(run2.quota.recentSamples[0].reason).toBe('credit_fallback_detected');
    expect(run2.quota.driftDetected).toBeUndefined();
    expect(driftCalls).toHaveLength(0);
    expect(alerts.map((a) => a.code)).toContain('free_quota_exhausted_fallback');
    expect(engine.getActiveAlerts(clock).map((a) => a.code)).toContain('free_quota_exhausted_fallback');

    // credits === 0 again heals temporary exhaustion.
    const run3 = engine.recordRun(
      'Hy4 flash',
      { creditsUsed: 0, inputTokens: 500, outputTokens: 200 },
      clock,
    )!;
    expect(run3.signal).toBe('zero_cost_run');
    expect(run3.quota.zeroCostRunsToday).toBe(2);
    expect(run3.quota.exhaustedToday).toBe(false);
    expect(run3.quota.exhaustedReason).toBeUndefined();
  });

  it('records hard_limit_error with resetAt/limit and sample without permanent driftDetected', () => {
    const clock = Date.parse('2026-12-14T12:00:00Z');
    const engine = new WorkbuddyFreeQuotaEngine({ now: () => clock });
    const result = engine.recordHardLimitError(
      'Hy4 flash',
      'WorkBuddy free quota exhausted: daily free limit 300k tokens reached, reset at 2026-12-15T00:00:00+08:00',
      { nowMs: clock, usage: { requests: 1, inputTokens: 120000, outputTokens: 30000 } },
    )!;
    expect(result.signal).toBe('hard_limit_error');
    expect(result.quota.exhaustedToday).toBe(true);
    expect(result.quota.exhaustedReason).toBe('hard_limit_error');
    expect(result.quota.resetAt).toBe('2026-12-14T16:00:00.000Z');
    expect(result.quota.serverLimit).toBe(300000);
    expect(result.quota.serverFieldPath).toBe('error_text');
    expect(result.quota.driftDetected).toBeUndefined();
    expect(result.quota.recentSamples).toHaveLength(1);
    expect(result.quota.recentSamples[0]).toMatchObject({
      date: '2026-12-14',
      reason: 'hard_limit_error',
      billableTokens: 150000,
    });
    expect(result.quota.learnedCap?.value).toBe(150000);

    // Duplicate hard-limit error same day does not duplicate the sample.
    engine.recordHardLimitError('Hy4 flash', 'free quota exhausted', { nowMs: clock });
    expect(engine.get('Hy4 flash', clock)!.recentSamples).toHaveLength(1);
    expect(engine.get('Hy4 flash', clock)!.driftDetected).toBeUndefined();
  });

  it('marks credits > 0 with zeroCostRunsToday === 0 as permanent multiplier_drift', () => {
    const clock = Date.parse('2026-12-14T12:00:00Z');
    const driftCalls: Array<{ modelId: string; credits: number }> = [];
    const engine = new WorkbuddyFreeQuotaEngine({
      now: () => clock,
      onMultiplierDrift: (modelId, creditsUsed) => driftCalls.push({ modelId, credits: creditsUsed }),
    });
    const result = engine.recordRun(
      'Hy4 flash',
      { creditsUsed: 3.5, inputTokens: 1000, outputTokens: 500 },
      clock,
    )!;
    expect(result.signal).toBe('multiplier_drift');
    expect(result.quota.zeroCostRunsToday).toBe(0);
    expect(result.quota.driftDetected).toBe(true);
    expect(result.quota.exhaustedToday).toBe(false);
    expect(result.quota.recentSamples).toHaveLength(0);
    expect(driftCalls).toEqual([{ modelId: 'Hy4 flash', credits: 3.5 }]);

    // Permanent drift stays set even after a subsequent zero-cost run.
    const later = engine.recordRun('Hy4 flash', { creditsUsed: 0 }, clock)!;
    expect(later.signal).toBe('zero_cost_run');
    expect(later.quota.zeroCostRunsToday).toBe(1);
    expect(later.quota.driftDetected).toBe(true);
    expect(driftCalls).toHaveLength(1);
  });

  it('wires TaskManager dual-signal flow: fallback keeps free_now; permanent drift strips it', async () => {
    const dataDir = makeTempDir('agy-wb-tm-');
    writeCustomHubConfigs(
      dataDir,
      [workbuddyProvider()],
      {
        free_first: {
          label: 'Free First',
          chain: ['workbuddy:free'],
          fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
        },
        cheap_workhorse: {
          label: 'Workhorse',
          chain: ['workbuddy:lowcost'],
          fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
        },
      },
    );
    const now = Date.parse('2026-12-14T12:00:00Z');
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
    });
    runtimes.push(runtime);
    runtime.store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'workbuddy:Hy4 flash' });
    runtime.store.setWorkbuddyConfig({ enabled: true, selectedModel: 'Hy4 flash', auth: { state: 'unverified_local', verifiedAt: null } });
    const flashes: any[] = [];
    runtime.store.onFlash((event) => flashes.push(event));

    let runCount = 0;
    const tm = new TaskManager({
      store: runtime.store,
      quota: runtime.quota,
      workbuddyModels: runtime.workbuddyModels,
      cliReady: true,
      now: () => now,
      runCliTask: async () => {
        runCount += 1;
        return {
          text: `done-${runCount}`,
          model: 'Hy4 flash',
          sessionId: `sess-${runCount}`,
          usage: {
            input: 10000,
            output: 2000,
            cached: 0,
            reasoning: 0,
            creditsUsed: runCount === 1 ? 0 : 3,
            costUsd: 0,
          },
        };
      },
    });

    // First run: zero credits -> heals/creates free_now baseline.
    await tm.runDelegate({ prompt: 'free run', workbuddy_model: 'Hy4 flash' });
    let quota = runtime.quota.oauthCredits.getFreeQuotaForModel('Hy4 flash', now)!;
    expect(quota.zeroCostRunsToday).toBe(1);
    expect(quota.exhaustedToday).toBe(false);

    // Second run: credits > 0 with zeroCostRunsToday > 0 -> temporary credit fallback.
    await tm.runDelegate({ prompt: 'fallback run', workbuddy_model: 'Hy4 flash' });
    quota = runtime.quota.oauthCredits.getFreeQuotaForModel('Hy4 flash', now)!;
    expect(quota.exhaustedToday).toBe(true);
    expect(quota.exhaustedReason).toBe('credit_fallback_detected');
    expect(quota.driftDetected).toBeUndefined();
    expect(quota.recentSamples).toHaveLength(1);
    expect(quota.recentSamples[0].reason).toBe('credit_fallback_detected');

    const snap = runtime.workbuddyModels.getSnapshot(now);
    const hy4 = snap.models.find((m) => m.id === 'Hy4 flash')!;
    expect(hy4.badge).toBe('free_now');
    expect(hy4.driftDetected).toBeUndefined();
    expect(hy4.exhaustedToday).toBe(true);
    expect(Date.parse(hy4.resetAt || '')).toBeGreaterThan(now);
    expect(
      runtime.quota.oauthCredits.getFreeQuotaAlerts(now).map((a) => a.code),
    ).toContain('free_quota_exhausted_fallback');
    expect(flashes.some((f) => String(f.text).includes('free_quota_exhausted_fallback'))).toBe(true);

    // Fresh model with zeroCostRunsToday === 0 and credits > 0 -> permanent drift strip.
    runtime.store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'workbuddy:Deepseek-V4.1-Flash' });
    runtime.store.setWorkbuddyConfig({ selectedModel: 'Deepseek-V4.1-Flash', auth: { state: 'unverified_local', verifiedAt: null } });
    const tmDrift = new TaskManager({
      store: runtime.store,
      quota: runtime.quota,
      workbuddyModels: runtime.workbuddyModels,
      cliReady: true,
      now: () => now,
      runCliTask: async () => ({
        text: 'paid',
        model: 'Deepseek-V4.1-Flash',
        sessionId: 'sess-drift',
        usage: { input: 1000, output: 200, cached: 0, reasoning: 0, creditsUsed: 1.5, costUsd: 0 },
      }),
    });
    await tmDrift.runDelegate({ prompt: 'drift run', workbuddy_model: 'Deepseek-V4.1-Flash' });
    const driftQuota = runtime.quota.oauthCredits.getFreeQuotaForModel(
      'Deepseek-V4.1-Flash',
      now,
    )!;
    expect(driftQuota.driftDetected).toBe(true);
    expect(driftQuota.exhaustedToday).toBe(false);
    const driftModel = runtime.workbuddyModels
      .getSnapshot(now)
      .models.find((m) => m.id === 'Deepseek-V4.1-Flash')!;
    expect(driftModel.driftDetected).toBe(true);
    expect(driftModel.badge).toBeNull();

    // Hard-limit CLI error -> hard_limit_error, no permanent drift.
    runtime.store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'workbuddy:Hy4 flash' });
    runtime.store.setWorkbuddyConfig({ selectedModel: 'Hy4 flash', auth: { state: 'unverified_local', verifiedAt: null } });
    // Clear previous day-14 state for a clean hard-limit check.
    runtime.quota.oauthCredits.resetFreeQuotaDay('Hy4 flash', now);
    const tmHard = new TaskManager({
      store: runtime.store,
      quota: runtime.quota,
      workbuddyModels: runtime.workbuddyModels,
      cliReady: true,
      now: () => now,
      runCliTask: async () => {
        throw new CliSubagentError(
          'QUOTA_EXHAUSTED',
          'WorkBuddy free quota exhausted: daily free limit 300k tokens reached, reset at 2026-12-15T00:00:00+08:00',
          {
            usage: {
              input: 150000,
              output: 30000,
              cached: 0,
              reasoning: 0,
              creditsUsed: 0,
              costUsd: 0,
            },
          },
        );
      },
    });
    await expect(
      tmHard.runDelegate({ prompt: 'hard limit', workbuddy_model: 'Hy4 flash' }),
    ).rejects.toThrow();
    const hardQuota = runtime.quota.oauthCredits.getFreeQuotaForModel('Hy4 flash', now)!;
    expect(hardQuota.exhaustedToday).toBe(true);
    expect(hardQuota.exhaustedReason).toBe('hard_limit_error');
    expect(hardQuota.resetAt).toBe('2026-12-14T16:00:00.000Z');
    expect(hardQuota.driftDetected).toBeUndefined();
  });

  it('preserves logical Hub model IDs for result/task/free-quota when CLI returns a slug model', async () => {
    const dataDir = makeTempDir('agy-wb-logical-');
    writeCustomHubConfigs(dataDir, [workbuddyProvider()], {
      free_first: {
        label: 'Free First',
        chain: ['workbuddy:free'],
        fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
      },
    });
    const now = Date.parse('2026-12-14T12:00:00Z');
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
    });
    runtimes.push(runtime);
    runtime.store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'workbuddy:Hy4 flash' });
    runtime.store.setWorkbuddyConfig({ enabled: true, selectedModel: 'Hy4 flash', auth: { state: 'unverified_local', verifiedAt: null } });

    let capturedModel: string | undefined;
    const tm = new TaskManager({
      store: runtime.store,
      quota: runtime.quota,
      workbuddyModels: runtime.workbuddyModels,
      cliReady: true,
      now: () => now,
      runCliTask: async (opts) => {
        capturedModel = opts.model;
        return {
          text: 'logical-model-ok',
          model: 'hy4flash-free',
          sessionId: 'sess-logical',
          usage: { input: 1000, output: 200, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
        };
      },
    });
    const res = await tm.runDelegate({ prompt: 'logical model run', workbuddy_model: 'Hy4 flash' });
    expect(capturedModel).toBe('Hy4 flash');
    expect(res.model).toBe('Hy4 flash');
    const task = runtime.store.getState().tasks.find((t) => t.taskId === res.taskId);
    expect(task?.model).toBe('Hy4 flash');
    const logicalQuota = runtime.quota.oauthCredits.getFreeQuotaForModel('Hy4 flash', now);
    expect(logicalQuota?.zeroCostRunsToday).toBe(1);
    expect(runtime.quota.oauthCredits.getFreeQuotaForModel('hy4flash-free', now)).toBeUndefined();
  });
});

// ───────────────────────────── Group 4: Persistence, routing stoploss & hygiene ─────────────────────────────

describe('§1.4 Persistence + routing stoploss + explicit lock warning', () => {
  it('persists freeQuotas in workbuddy-state.json atomically and recovers from .bak', () => {
    const dir = makeTempDir('agy-wb-state-');
    const clock = Date.parse('2026-12-14T12:00:00Z');
    const quota = new OAuthCreditsQuota(dir, () => clock);
    quota.setFreeQuotaOverride('Hy4 flash', 'billable_tokens', 150000, clock);
    quota.recordFreeQuotaRun(
      'Hy4 flash',
      { creditsUsed: 0, inputTokens: 40000, outputTokens: 10000 },
      clock,
    );
    quota.recordFreeQuotaRun(
      'Hy4 flash',
      { creditsUsed: 0, inputTokens: 80000, outputTokens: 20000 },
      clock,
    );

    const statePath = path.join(dir, 'workbuddy-state.json');
    expect(fs.existsSync(statePath)).toBe(true);
    expect(fs.existsSync(`${statePath}.bak`)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(parsed.freeQuotas['Hy4 flash']).toMatchObject({
      modelId: 'Hy4 flash',
      manualCapOverride: { unit: 'billable_tokens', value: 150000 },
      usedInputTokens: 120000,
      usedOutputTokens: 30000,
      usedBillableTokens: 150000,
      zeroCostRunsToday: 2,
    });

    // Corrupt the primary file -> constructor recovers from .bak.
    fs.writeFileSync(statePath, '{corrupt json', 'utf8');
    const recovered = new OAuthCreditsQuota(dir, () => clock);
    const recoveredQuota = recovered.getFreeQuotaForModel('Hy4 flash', clock)!;
    expect(recoveredQuota).toBeTruthy();
    expect(recoveredQuota.manualCapOverride).toMatchObject({
      unit: 'billable_tokens',
      value: 150000,
    });

    // 0-byte primary also recovers.
    fs.writeFileSync(statePath, '', 'utf8');
    const recoveredEmpty = new OAuthCreditsQuota(dir, () => clock);
    expect(recoveredEmpty.getFreeQuotaForModel('Hy4 flash', clock)?.manualCapOverride?.value).toBe(
      150000,
    );
  });

  it('free_first skips exhausted free WorkBuddy models until resetAt and falls over', () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const future = new Date(now + 3600_000).toISOString();
    const wbModels: WorkbuddyRoutingModel[] = [
      {
        id: 'Hy4 flash',
        multiplier: 0,
        badge: 'free_now',
        exhaustedToday: true,
        resetAt: future,
      },
      { id: 'Deepseek-V4.1-Flash', multiplier: 0, badge: 'free_now' },
      { id: 'Fast', multiplier: 0.15, badge: null },
      { id: 'Hy4', multiplier: 0.29, badge: null },
      { id: 'MiniMax-M4', multiplier: 0.35, badge: null },
    ];
    expect(isWorkbuddyFreeQuotaExhausted(wbModels[0], now)).toBe(true);
    expect(
      resolveWorkbuddySentinelModels('workbuddy:free', wbModels, now).map((m) => m.id),
    ).toEqual(['Deepseek-V4.1-Flash']);

    const wb = workbuddyProvider();
    const openrouter = provider(
      'openrouter_free',
      [{ id: 'llama-free', context_window: 128000, is_free: true }],
    );
    const cfg = configs([wb, openrouter], {
      free_first: {
        label: 'Free First',
        chain: ['workbuddy:free', 'openrouter_free'],
        fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
      },
    });

    // One exhausted, one free remaining -> picks the other WorkBuddy free model.
    const candidates = selectCandidates({
      target: 'free_first',
      tier: 'free_first',
      state: baseState(),
      configs: cfg,
      visibleProviderIds: new Set(['workbuddy', 'openrouter_free']),
      estimatedTokens: 1000,
      now,
      workbuddyModels: wbModels,
    });
    expect(candidates[0].nodeKey).toBe('workbuddy:Deepseek-V4.1-Flash');
    expect(candidates.map((c) => c.nodeKey)).not.toContain('workbuddy:Hy4 flash');
    expect(candidates.map((c) => c.nodeKey)).toContain('openrouter_free:llama-free');

    // Ranking also skips the exhausted free model.
    const ranked = rankFreeThenCheapCandidates({
      state: baseState(),
      configs: cfg,
      visibleProviderIds: new Set(['workbuddy', 'openrouter_free']),
      estimatedTokens: 1000,
      now,
      workbuddyModels: wbModels,
    });
    expect(ranked.filter((c) => c.costTier === 'free').map((c) => c.nodeKey)).toContain(
      'workbuddy:Deepseek-V4.1-Flash',
    );
    expect(ranked.filter((c) => c.costTier === 'free').map((c) => c.nodeKey)).not.toContain(
      'workbuddy:Hy4 flash',
    );

    // Policy guard resolves free_first to the non-exhausted free WorkBuddy model.
    const decision = evaluatePolicy(baseState(), cfg, {
      tool: 'offload_fast_task',
      tier: 'free_first',
      workbuddyModels: wbModels,
      now,
    });
    expect(decision.allowed).toBe(true);
    expect(decision.providerId).toBe('workbuddy');
    expect(decision.modelId).toBe('Deepseek-V4.1-Flash');

    // Both free WorkBuddy models exhausted -> global fallback (openrouter_free).
    const allExhausted: WorkbuddyRoutingModel[] = wbModels.map((model) =>
      model.multiplier === 0 ? { ...model, exhaustedToday: true, resetAt: future } : model,
    );
    const fallbackCandidates = selectCandidates({
      target: 'free_first',
      tier: 'free_first',
      state: baseState(),
      configs: cfg,
      visibleProviderIds: new Set(['workbuddy', 'openrouter_free']),
      estimatedTokens: 1000,
      now,
      workbuddyModels: allExhausted,
    });
    expect(fallbackCandidates.map((c) => c.nodeKey)).toEqual(['openrouter_free:llama-free']);

    const fallbackDecision = evaluatePolicy(baseState(), cfg, {
      tool: 'offload_fast_task',
      tier: 'free_first',
      workbuddyModels: allExhausted,
      now,
    });
    expect(fallbackDecision.providerId).toBe('openrouter_free');
    expect(fallbackDecision.modelId).toBe('llama-free');

    // At/after resetAt the stoploss no longer applies.
    const afterReset = Date.parse(future);
    expect(isWorkbuddyFreeQuotaExhausted(wbModels[0], afterReset)).toBe(false);
    expect(
      resolveWorkbuddySentinelModels('workbuddy:free', wbModels, afterReset).map((m) => m.id),
    ).toEqual(expect.arrayContaining(['Hy4 flash', 'Deepseek-V4.1-Flash']));
  });

  it('keeps an explicit HUD lock allowed with a warning flag and warning flash', async () => {
    const now = Date.parse('2026-12-14T12:00:00Z');
    const future = new Date(now + 3600_000).toISOString();
    const wbModels: WorkbuddyRoutingModel[] = [
      {
        id: 'Hy4 flash',
        multiplier: 0,
        badge: 'free_now',
        exhaustedToday: true,
        resetAt: future,
      },
    ];
    const cfg = configs([workbuddyProvider()]);
    const lockedState = baseState({
      routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy:Hy4 flash' },
    });

    const policy = evaluatePolicy(lockedState, cfg, {
      tool: 'offload_fast_task',
      workbuddyModels: wbModels,
      now,
    });
    expect(policy.allowed).toBe(true);
    expect(policy.providerId).toBe('workbuddy');
    expect(policy.modelId).toBe('Hy4 flash');
    expect(policy.warning).toBe('free_quota_exhausted_override');

    const candidates = selectCandidates({
      target: 'workbuddy:Hy4 flash',
      state: lockedState,
      configs: cfg,
      visibleProviderIds: new Set(['workbuddy']),
      estimatedTokens: 1000,
      now,
      workbuddyModels: wbModels,
    });
    expect(candidates).toHaveLength(1);
    expect(candidates[0].nodeKey).toBe('workbuddy:Hy4 flash');
    expect(candidates[0].warning).toBe('free_quota_exhausted_override');

    // TaskManager end-to-end explicit lock override.
    const dataDir = makeTempDir('agy-wb-lock-');
    writeCustomHubConfigs(
      dataDir,
      [workbuddyProvider()],
      {
        free_first: {
          label: 'Free First',
          chain: ['workbuddy:free'],
          fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
        },
      },
    );
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
    });
    runtimes.push(runtime);
    runtime.store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'workbuddy:Hy4 flash' });
    runtime.store.setWorkbuddyConfig({ enabled: true, selectedModel: 'Hy4 flash', auth: { state: 'unverified_local', verifiedAt: null } });
    runtime.quota.oauthCredits.recordFreeQuotaHardLimit(
      'Hy4 flash',
      'WorkBuddy free quota exhausted: reset at 2026-12-15T00:00:00+08:00',
      { nowMs: now },
    );
    const flashes: any[] = [];
    runtime.store.onFlash((event) => flashes.push(event));

    const tm = new TaskManager({
      store: runtime.store,
      quota: runtime.quota,
      workbuddyModels: runtime.workbuddyModels,
      cliReady: true,
      now: () => now,
      runCliTask: async () => ({
        text: 'locked-ok',
        model: 'Hy4 flash',
        sessionId: 'sess-locked',
        usage: { input: 500, output: 100, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
      }),
    });
    const result = await tm.runDelegate({ prompt: 'locked run', workbuddy_model: 'Hy4 flash' });
    expect(result.text).toBe('locked-ok');
    expect(result.warning).toBe('free_quota_exhausted_override');
    expect(flashes.some((f) => String(f.text).includes('free_quota_exhausted_override'))).toBe(true);
    const task = runtime.store.getState().tasks.find((t) => t.taskId === result.taskId);
    expect(task?.logs.some((line) => line.includes('free_quota_exhausted_override'))).toBe(true);
  });

  it('passes free_first through TaskManager to the next non-exhausted WorkBuddy free model', async () => {
    const dataDir = makeTempDir('agy-wb-first-');
    writeCustomHubConfigs(
      dataDir,
      [workbuddyProvider()],
      {
        free_first: {
          label: 'Free First',
          chain: ['workbuddy:free'],
          fallback_on: ['rate_limit', 'quota', 'error', 'timeout', 'context'],
        },
      },
    );
    const now = Date.parse('2026-12-14T12:00:00Z');
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
    });
    runtimes.push(runtime);
    runtime.store.setWorkbuddyConfig({ enabled: true, selectedModel: 'Hy4 flash', auth: { state: 'unverified_local', verifiedAt: null } });
    runtime.quota.oauthCredits.recordFreeQuotaHardLimit(
      'Hy4 flash',
      'WorkBuddy free quota exhausted: reset at 2026-12-15T00:00:00+08:00',
      { nowMs: now },
    );

    const requestedModels: Array<string | undefined> = [];
    const tm = new TaskManager({
      store: runtime.store,
      quota: runtime.quota,
      workbuddyModels: runtime.workbuddyModels,
      cliReady: true,
      now: () => now,
      runCliTask: async (opts) => {
        requestedModels.push(opts.model);
        return {
          text: 'fallback-free',
          model: opts.model,
          sessionId: 'sess-free',
          usage: { input: 1000, output: 200, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
        };
      },
    });
    const res = await tm.runDelegate({ prompt: 'free first', tier: 'free_first' });
    expect(requestedModels).toEqual(['Deepseek-V4.1-Flash']);
    expect(res.model).toBe('Deepseek-V4.1-Flash');
  });

  it('uses zero timers, zero network probes, and never touches OAuth refresh tokens in the engine', () => {
    const source = fs.readFileSync(path.resolve('src', 'hub', 'workbuddyFreeQuota.ts'), 'utf8');
    expect(source).not.toMatch(/\bsetInterval\s*\(/);
    expect(source).not.toMatch(/\bsetTimeout\s*\(/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\bhttps?\.request\s*\(/);
    expect(source).not.toMatch(/refresh_token|refreshFromEndpoint|XMLHttpRequest/i);

    const engine = new WorkbuddyFreeQuotaEngine({
      now: () => Date.parse('2026-12-14T12:00:00Z'),
    });
    expect(typeof engine.recordRun).toBe('function');
  });
});

// ───────────────────────────── Group 5: HTTP, IPC & local UI ─────────────────────────────

describe('§1.5 HTTP routes, IPC hub:workbuddy-action & lightweight local UI', () => {
  it('serves free-quota HTTP routes and the sanitized field-name diagnostics', async () => {
    const dataDir = makeTempDir('agy-wb-http-');
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
    });
    runtimes.push(runtime);
    const now = Date.now();

    // GET /_hub/workbuddy/snapshot includes freeQuotas.
    const snap0 = await httpRequest(runtime.port, {
      path: '/_hub/workbuddy/snapshot',
      token: runtime.token,
    });
    expect(snap0.status).toBe(200);
    expect(snap0.json.ok).toBe(true);
    expect(snap0.json.freeQuotas).toBeTruthy();
    expect(typeof snap0.json.freeQuotas).toBe('object');
    expect(Array.isArray(snap0.json.freeQuotaAlerts)).toBe(true);

    // PUT override (with browser-style same-origin Origin from /_hub/ui).
    const origin = `http://127.0.0.1:${runtime.port}`;
    const put = await httpRequest(runtime.port, {
      method: 'PUT',
      path: '/_hub/workbuddy/free-quota/override',
      token: runtime.token,
      headers: { Origin: origin },
      body: { modelId: 'Hy4 flash', unit: 'billable_tokens', value: 120000 },
    });
    expect(put.status).toBe(200);
    expect(put.json.ok).toBe(true);
    expect(put.json.freeQuota).toMatchObject({
      modelId: 'Hy4 flash',
      mode: 'learned_estimate',
      unit: 'billable_tokens',
      manualCapOverride: { unit: 'billable_tokens', value: 120000 },
    });
    expect(put.json.freeQuotas['Hy4 flash'].manualCapOverride.value).toBe(120000);

    // Invalid override payloads.
    const badUnit = await httpRequest(runtime.port, {
      method: 'PUT',
      path: '/_hub/workbuddy/free-quota/override',
      token: runtime.token,
      body: { modelId: 'Hy4 flash', unit: 'bogus', value: 100 },
    });
    expect(badUnit.status).toBe(400);
    expect(badUnit.json.error).toBe('invalid_unit');
    const badValue = await httpRequest(runtime.port, {
      method: 'PUT',
      path: '/_hub/workbuddy/free-quota/override',
      token: runtime.token,
      body: { modelId: 'Hy4 flash', unit: 'billable_tokens', value: 0 },
    });
    expect(badValue.status).toBe(400);
    expect(badValue.json.error).toBe('invalid_value');
    const badModel = await httpRequest(runtime.port, {
      method: 'PUT',
      path: '/_hub/workbuddy/free-quota/override',
      token: runtime.token,
      body: { unit: 'billable_tokens', value: 100 },
    });
    expect(badModel.status).toBe(400);
    expect(badModel.json.error).toBe('model_id_required');

    // Foreign Origin remains rejected.
    const foreign = await httpRequest(runtime.port, {
      method: 'PUT',
      path: '/_hub/workbuddy/free-quota/override',
      token: runtime.token,
      headers: { Origin: 'https://evil.example' },
      body: { modelId: 'Hy4 flash', unit: 'billable_tokens', value: 100 },
    });
    expect(foreign.status).toBe(403);
    expect(foreign.json.error).toBe('origin_not_allowed');

    // DELETE override.
    const del = await httpRequest(runtime.port, {
      method: 'DELETE',
      path: '/_hub/workbuddy/free-quota/override?modelId=Hy4%20flash',
      token: runtime.token,
    });
    expect(del.status).toBe(200);
    expect(del.json.ok).toBe(true);
    expect(del.json.freeQuota.manualCapOverride).toBeUndefined();

    // Record usage + hard limit, then POST reset-day.
    runtime.quota.oauthCredits.recordFreeQuotaHardLimit(
      'Hy4 flash',
      'WorkBuddy free quota exhausted: reset at 2026-12-15T00:00:00+08:00',
      { nowMs: now, usage: { requests: 1, inputTokens: 50000, outputTokens: 10000 } },
    );
    const resetRes = await httpRequest(runtime.port, {
      method: 'POST',
      path: '/_hub/workbuddy/free-quota/reset-day',
      token: runtime.token,
      body: { modelId: 'Hy4 flash' },
    });
    expect(resetRes.status).toBe(200);
    expect(resetRes.json.ok).toBe(true);
    expect(resetRes.json.modelId).toBe('Hy4 flash');
    expect(resetRes.json.freeQuotas['Hy4 flash'].exhaustedToday).toBe(false);
    expect(resetRes.json.freeQuotas['Hy4 flash'].usedBillableTokens).toBe(0);
    // Samples/learnedCap survive manual day reset.
    expect(resetRes.json.freeQuotas['Hy4 flash'].recentSamples.length).toBe(1);
    expect(resetRes.json.freeQuotas['Hy4 flash'].learnedCap).toBeTruthy();

    // Feed a stream frame containing a redacted field then inspect fields.
    runtime.quota.oauthCredits.recordFreeQuotaServerFrame(
      {
        type: 'result',
        model: 'Hy4 flash',
        freeQuota: { remaining: 64000, limit: 300000 },
        access_token: 'REDACT_ME_VALUE_ABC123',
        cookie: 'REDACT_ME_COOKIE_XYZ789',
      },
      { nowMs: now },
    );
    const unauthInspect = await httpRequest(runtime.port, {
      path: '/_hub/workbuddy/free-quota/inspect-fields',
    });
    expect(unauthInspect.status).toBe(401);
    const inspect = await httpRequest(runtime.port, {
      path: '/_hub/workbuddy/free-quota/inspect-fields',
      token: runtime.token,
    });
    expect(inspect.status).toBe(200);
    expect(inspect.json.ok).toBe(true);
    expect(inspect.json.sanitized).toBe(true);
    expect(inspect.json.fieldPaths).toContain('freeQuota.remaining');
    expect(inspect.text).not.toContain('REDACT_ME_VALUE_ABC123');
    expect(inspect.text).not.toContain('REDACT_ME_COOKIE_XYZ789');
    expect(inspect.text).not.toContain('64000');
    expect(inspect.text).not.toContain('300000');

    // Snapshot now reflects freeQuotas entries + server_exact fields.
    const snap1 = await httpRequest(runtime.port, {
      path: '/_hub/workbuddy/snapshot',
      token: runtime.token,
    });
    expect(snap1.status).toBe(200);
    expect(snap1.json.freeQuotas['Hy4 flash'].serverRemaining).toBe(64000);
    expect(snap1.json.freeQuotas['Hy4 flash'].mode).toBe('server_exact');
  });

  it('serves GET /_hub/ui with #workbuddy override form, 14-day sample table and diagnostics', async () => {
    const dataDir = makeTempDir('agy-wb-ui-');
    const runtime = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
    });
    runtimes.push(runtime);

    const page = await httpRequest(runtime.port, { path: '/_hub/ui' });
    expect(page.status).toBe(200);
    expect(String(page.headers['content-type'])).toContain('text/html');
    expect(page.text).toContain('<!DOCTYPE html>');
    expect(page.text).toContain('id="workbuddy"');
    expect(page.text).toContain('Manual Cap Override');
    expect(page.text).toContain('14-Day Cap Samples');
    expect(page.text).toContain('Sanitized Field-Name Diagnostics');
    expect(page.text).toContain('/_hub/workbuddy/free-quota/override');
    expect(page.text).toContain('/_hub/workbuddy/free-quota/reset-day');
    expect(page.text).toContain('/_hub/workbuddy/free-quota/inspect-fields');
    expect(page.text).toContain('id="wb-samples"');
    expect(page.text).toContain('id="wb-override-form"');
    expect(page.text).not.toMatch(/<script[^>]+src=/i);
    expect(page.text).not.toMatch(/<link[^>]+href=["']https?:/i);

    const foreign = await httpRequest(runtime.port, {
      path: '/_hub/ui',
      headers: { Origin: 'https://evil.example' },
    });
    expect(foreign.status).toBe(403);
  });

  it('supports IPC hub:workbuddy-action free-quota-reset-day / free-quota-override / free-quota-inspect', async () => {
    const homeDir = makeTempDir('agy-wb-ipc-');
    const hubDir = path.join(homeDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    const clock = Date.parse('2026-12-14T12:00:00Z');
    const oauth = new OAuthCreditsQuota(hubDir, () => clock);
    oauth.setFreeQuotaOverride('Hy4 flash', 'billable_tokens', 90000, clock);
    oauth.recordFreeQuotaHardLimit('Hy4 flash', 'WorkBuddy free quota exhausted', {
      nowMs: clock,
      usage: { requests: 1, inputTokens: 40000, outputTokens: 5000 },
    });
    oauth.recordFreeQuotaServerFrame(
      {
        type: 'result',
        model: 'Hy4 flash',
        freeQuota: { remaining: 1000, limit: 5000 },
        access_token: 'REDACT_ME_VALUE_ABC123',
      },
      { nowMs: clock },
    );

    const fakeHub = {
      store: { getPublicSnapshot: () => ({ cliReady: true }) },
      quota: { oauthCredits: oauth },
      workbuddyModels: null,
    };

    const handlers = new Map<string, (...args: any[]) => any>();
    const fakeElectron = {
      app: { getPath: () => homeDir, getFileIcon: undefined },
      ipcMain: {
        handle: (channel: string, handler: (...args: any[]) => any) => handlers.set(channel, handler),
        on: () => undefined,
      },
      shell: { openExternal: async () => undefined },
    };
    const deps: Record<string, unknown> = {
      electron: fakeElectron,
      path,
      'node:path': path,
      'node:child_process': { spawn: () => ({ unref: () => undefined }) },
      './hub/drivers/cliSubagent': {
        resolveCliBinary: () => ({ available: false }),
        resolveCodebuddyBinary: () => ({ available: false }),
      },
      './hub/workbuddyProfiles': {
        isWorkbuddyAuthLoggedIn,
        reconcileWorkbuddyAuthForProfile,
      },
      './cryptoStore': { encryptString: (v: string) => v, decryptString: (v: string) => v },
      './modelManagement': {
        createModelManager: () => ({ store: { list: () => [] }, get: () => [] }),
      },
      './modelActions': { createModelActions: () => ({}) },
      './hub/iconResolver': {
        createIconResolver: () => ({ resolve: async () => null, clearCache: () => undefined }),
        getProviderLoginUrl: () => undefined,
      },
      './proxy/deepseekMonitor': {
        getDeepseekStats: () => ({}),
        getReasoningEffort: () => ({}),
        getSubagentModel: () => null,
        isDeepseekModel: () => false,
        refreshDeepseekBalance: async () => undefined,
        resetDeepseekSession: () => undefined,
        setReasoningEffort: () => undefined,
        setSessionReasoningEffort: () => undefined,
        setSubagentModel: () => undefined,
        consumeOverlayDumpRequest: () => false,
        recordOverlayDump: () => undefined,
      },
    };
    const transpiled = ts.transpileModule(
      fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8'),
      {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2020,
          esModuleInterop: true,
        },
      },
    ).outputText;
    const moduleObj = { exports: {} as Record<string, any> };
    runInNewContext(transpiled, {
      module: moduleObj,
      exports: moduleObj.exports,
      require: (id: string) => {
        if (!Object.prototype.hasOwnProperty.call(deps, id)) {
          throw new Error(`Unexpected dependency: ${id}`);
        }
        return deps[id];
      },
      process,
      console,
      URL,
    });
    moduleObj.exports.registerCustomModelHandlers(() => fakeHub);
    const invoke = async (channel: string, ...args: unknown[]) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`No handler for ${channel}`);
      return handler({}, ...args);
    };

    const inspect = await invoke('hub:workbuddy-action', 'free-quota-inspect', {});
    expect(inspect.success).toBe(true);
    expect(inspect.inspection.sanitized).toBe(true);
    expect(inspect.inspection.fieldPaths).toContain('freeQuota.remaining');
    expect(JSON.stringify(inspect.inspection)).not.toContain('REDACT_ME_VALUE_ABC123');

    const override = await invoke('hub:workbuddy-action', 'free-quota-override', {
      modelId: 'Hy4 flash',
      unit: 'requests',
      value: 75,
    });
    expect(override.success).toBe(true);
    expect(override.freeQuota.manualCapOverride).toMatchObject({ unit: 'requests', value: 75 });
    expect(override.freeQuotas['Hy4 flash'].manualCapOverride.value).toBe(75);

    const reset = await invoke('hub:workbuddy-action', 'free-quota-reset-day', {
      modelId: 'Hy4 flash',
    });
    expect(reset.success).toBe(true);
    expect(reset.modelId).toBe('Hy4 flash');
    expect(reset.freeQuotas['Hy4 flash'].exhaustedToday).toBe(false);
    expect(reset.freeQuotas['Hy4 flash'].usedBillableTokens).toBe(0);
    expect(reset.freeQuotas['Hy4 flash'].manualCapOverride.value).toBe(75);

    const cleared = await invoke('hub:workbuddy-action', 'free-quota-override', {
      modelId: 'Hy4 flash',
      value: null,
    });
    expect(cleared.success).toBe(true);
    expect(cleared.cleared).toBe(true);
    expect(cleared.freeQuota.manualCapOverride).toBeUndefined();

    const snapshot = await invoke('hub:workbuddy-snapshot');
    expect(snapshot.success).toBe(true);
    expect(snapshot.freeQuotas['Hy4 flash']).toBeTruthy();
  });
});
