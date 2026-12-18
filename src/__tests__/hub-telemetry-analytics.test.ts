import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { HubAnalyticsStore } from '../hub/analytics';
import { SubagentTelemetry } from '../hub/telemetry';
import type {
  AnalyticsSeries,
  HubPublicSnapshot,
  SubagentActivity,
  SubagentAnomaly,
  VisibleProviderSummary,
} from '../hub/types';
import {
  selectCapsuleFocus,
  shouldFlashRed,
  renderCapsule,
} from '../hud/capsuleView';
import { renderAnalyticsChart } from '../hud/charts';
import {
  renderSourceRail,
  renderHubPanel,
  renderDeepseekCard,
  renderOverviewPanel,
  renderCapabilityCard,
} from '../hud/providerCards';
import type { ProviderCardDeps } from '../hud/providerCards';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function tmpHubDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hub-analytics-'));
}

function cleanup(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function makeActivity(overrides: Partial<SubagentActivity> = {}): SubagentActivity {
  return {
    id: 'a1',
    source: 'native_subagent',
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    status: 'running',
    startedAt: 0,
    lastActivityAt: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    totalTokens: 0,
    retryCount: 0,
    ...overrides,
  };
}

function makeAnomaly(overrides: Partial<SubagentAnomaly> = {}): SubagentAnomaly {
  return {
    kind: 'tool_loop',
    severity: 'urgent_loop',
    message: 'loop',
    detectedAt: 0,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<HubPublicSnapshot> = {}): HubPublicSnapshot {
  const base: HubPublicSnapshot = {
    state: {
      routing: { allowAgentPickEngine: false, lockedTarget: 'deepseek:deepseek-chat' },
      providerSettings: {},
      quotas: {},
      cooldowns: {},
      workbuddy: {
        enabled: false,
        officialCredits: 0,
        activeTaskSpentCredits: '0',
        creditFuseLimit: '0',
        maxTurns: '0',
        quotaSource: 'none',
        selectedModel: '',
        allowedAutoModels: [],
        allowAutoModelSwitch: false,
        autoSwitchScope: 'per_task',
        expiringSoon: [],
      },
      ui: { pinnedSlots: [] },
      tasks: [],
    },
    providers: [],
    tiers: {},
    cliReady: false,
    activeSubagents: [],
    errorAgentCount: 0,
    ...overrides,
  } as HubPublicSnapshot;
  return base;
}

function makeProvider(overrides: Partial<VisibleProviderSummary> = {}): VisibleProviderSummary {
  return {
    id: 'deepseek',
    label: 'DeepSeek',
    driver: 'api',
    quota_driver: 'balance',
    configured: true,
    category: 'official',
    models: [],
    ...overrides,
  } as VisibleProviderSummary;
}

// ---------------------------------------------------------------------------
// 1. HubAnalyticsStore
// ---------------------------------------------------------------------------

describe('HubAnalyticsStore', () => {
  let dir: string;
  beforeEach(() => {
    dir = tmpHubDir();
  });
  afterEach(() => cleanup(dir));

  it('aggregates hourly buckets over the last 24h', () => {
    const store = new HubAnalyticsStore(dir);
    const now = Date.UTC(2024, 5, 15, 12, 30);
    store.record({ providerId: 'deepseek', timestamp: now - 2 * HOUR, inputTokens: 100, outputTokens: 50, requests: 1 });
    store.record({ providerId: 'deepseek', timestamp: now - 1 * HOUR, inputTokens: 200, outputTokens: 100, requests: 2 });
    const series = store.query('deepseek', 'hour', now);
    expect(series.range).toBe('hour');
    expect(series.buckets).toHaveLength(24);
    expect(series.totalTokens).toBe(450);
    expect(series.totalRequests).toBe(3);
  });

  it('aggregates week buckets over the last 7 days', () => {
    const store = new HubAnalyticsStore(dir);
    const now = Date.UTC(2024, 5, 15, 12);
    store.record({ providerId: 'deepseek', timestamp: now - 1 * DAY, inputTokens: 10, outputTokens: 5, requests: 1 });
    store.record({ providerId: 'deepseek', timestamp: now - 3 * DAY, inputTokens: 20, outputTokens: 10, requests: 1 });
    const series = store.query('deepseek', 'week', now);
    expect(series.buckets).toHaveLength(7);
    expect(series.totalTokens).toBe(45);
  });

  it('aggregates month buckets over the last 30 days', () => {
    const store = new HubAnalyticsStore(dir);
    const now = Date.UTC(2024, 5, 15, 12);
    store.record({ providerId: 'deepseek', timestamp: now - 5 * DAY, inputTokens: 100, outputTokens: 0, requests: 1 });
    const series = store.query('deepseek', 'month', now);
    expect(series.buckets).toHaveLength(30);
    expect(series.totalTokens).toBe(100);
  });

  it('aggregates year buckets over the last 12 months', () => {
    const store = new HubAnalyticsStore(dir);
    const now = Date.UTC(2024, 5, 15, 12);
    store.record({ providerId: 'deepseek', timestamp: Date.UTC(2024, 0, 10), inputTokens: 500, outputTokens: 0, requests: 1 });
    const series = store.query('deepseek', 'year', now);
    expect(series.buckets).toHaveLength(12);
    expect(series.totalTokens).toBe(500);
  });

  it("rolls up all providers when providerId is 'all'", () => {
    const store = new HubAnalyticsStore(dir);
    const now = Date.UTC(2024, 5, 15, 12);
    store.record({ providerId: 'deepseek', timestamp: now - HOUR, inputTokens: 100, outputTokens: 0, requests: 1 });
    store.record({ providerId: 'openrouter_free', timestamp: now - HOUR, inputTokens: 300, outputTokens: 0, requests: 1 });
    const series = store.query('all', 'hour', now);
    expect(series.totalTokens).toBe(400);
    expect(series.totalRequests).toBe(2);
  });

  it('hasCacheData is false when only inputTokens are recorded', () => {
    const store = new HubAnalyticsStore(dir);
    const now = Date.UTC(2024, 5, 15, 12);
    store.record({ providerId: 'deepseek', timestamp: now - HOUR, inputTokens: 100, outputTokens: 10, requests: 1 });
    const series = store.query('deepseek', 'hour', now);
    expect(series.hasCacheData).toBe(false);
  });

  it('hasCacheData is true when cache fields are recorded', () => {
    const store = new HubAnalyticsStore(dir);
    const now = Date.UTC(2024, 5, 15, 12);
    store.record({
      providerId: 'deepseek',
      timestamp: now - HOUR,
      inputCacheHit: 40,
      inputCacheMiss: 60,
      outputTokens: 10,
      requests: 1,
    });
    const series = store.query('deepseek', 'hour', now);
    expect(series.hasCacheData).toBe(true);
    const bucket = series.buckets.find((b) => b.inputCacheHit > 0);
    expect(bucket?.inputCacheHit).toBe(40);
    expect(bucket?.inputCacheMiss).toBe(60);
  });

  it('hasSpeedData is false without speed and true with speed', () => {
    const store = new HubAnalyticsStore(dir);
    const now = Date.UTC(2024, 5, 15, 12);
    store.record({ providerId: 'deepseek', timestamp: now - HOUR, inputTokens: 100, outputTokens: 10, requests: 1 });
    expect(store.query('deepseek', 'hour', now).hasSpeedData).toBe(false);
    store.record({ providerId: 'deepseek', timestamp: now - HOUR, tokensPerSec: 42, requests: 1 });
    const series = store.query('deepseek', 'hour', now);
    expect(series.hasSpeedData).toBe(true);
    expect(series.avgSpeed).toBeCloseTo(42, 5);
  });

  it('persists to analytics.json atomically and reloads', () => {
    const store = new HubAnalyticsStore(dir);
    const now = Date.UTC(2024, 5, 15, 12);
    store.record({ providerId: 'deepseek', timestamp: now - HOUR, inputTokens: 100, outputTokens: 0, requests: 1 });
    const file = path.join(dir, 'analytics.json');
    expect(fs.existsSync(file)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed.version).toBe(1);
    expect(parsed.providers.deepseek).toBeTruthy();

    const reloaded = new HubAnalyticsStore(dir);
    const series = reloaded.query('deepseek', 'hour', now);
    expect(series.totalTokens).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// 2. SubagentTelemetry
// ---------------------------------------------------------------------------

describe('SubagentTelemetry', () => {
  it('flags retry_storm when >= 20 requests in 30s window', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    let last: SubagentActivity | undefined;
    for (let i = 0; i < 20; i += 1) {
      last = telemetry.beginActivity({
        id: `a${i}`,
        source: 'native_subagent',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      });
      if (i < 19) expect(last.anomaly?.kind).not.toBe('retry_storm');
      t += 1000;
    }
    expect(last?.anomaly?.kind).toBe('retry_storm');
    expect(last?.anomaly?.severity).toBe('urgent_loop');
  });

  it('does not false-alarm on 6 requests in 30s (normal agent traffic)', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    let last: SubagentActivity | undefined;
    for (let i = 0; i < 6; i += 1) {
      last = telemetry.beginActivity({
        id: `a${i}`,
        source: 'native_subagent',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      });
      t += 1000;
    }
    expect(last?.anomaly).toBeUndefined();
    expect(telemetry.getSnapshot().errorAgentCount).toBe(0);
  });

  it('flags tool_loop when retryCount >= 2', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    t += 100;
    telemetry.updateActivity('a1', { retryIncrement: 1 });
    t += 100;
    const activity = telemetry.updateActivity('a1', { retryIncrement: 1 });
    expect(activity?.anomaly?.kind).toBe('tool_loop');
    expect(activity?.anomaly?.severity).toBe('urgent_loop');
  });

  it('flags tool_loop on 2 consecutive tool failures', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    t += 100;
    telemetry.updateActivity('a1', { toolFailure: true });
    t += 100;
    const activity = telemetry.updateActivity('a1', { toolFailure: true });
    expect(activity?.anomaly?.kind).toBe('tool_loop');
  });

  it('flags hanging after 30s idle with 10s flashUntil', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    t = 30_000;
    expect(telemetry.checkHanging()).toBe(true);
    const snap = telemetry.getSnapshot();
    const activity = snap.activeSubagents.find((a) => a.id === 'a1');
    expect(activity?.anomaly?.kind).toBe('hanging');
    expect(activity?.anomaly?.severity).toBe('hanging');
    expect(activity?.anomaly?.flashUntil).toBe(30_000 + 10_000);
  });

  it('maps 401/402/429 to blocking anomalies', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    const a401 = telemetry.recordProviderError('a1', { status: 401, message: 'auth' });
    expect(a401?.anomaly?.kind).toBe('provider_auth_401');
    expect(a401?.anomaly?.severity).toBe('blocking');

    telemetry.beginActivity({ id: 'a2', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    const a402 = telemetry.recordProviderError('a2', { status: 402, message: 'billing' });
    expect(a402?.anomaly?.kind).toBe('provider_billing_402');
    expect(a402?.anomaly?.severity).toBe('blocking');

    telemetry.beginActivity({ id: 'a3', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    const a429 = telemetry.recordProviderError('a3', { status: 429, message: 'rate' });
    expect(a429?.anomaly?.kind).toBe('provider_rate_limit_429');
    expect(a429?.anomaly?.severity).toBe('blocking');
  });

  it('flags context_high when contextUsagePct >= 0.8', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    t += 100;
    const activity = telemetry.updateActivity('a1', { contextUsagePct: 0.85 });
    expect(activity?.anomaly?.kind).toBe('context_high');
    expect(activity?.anomaly?.severity).toBe('context');
  });

  it('maps fatal/circuit_broken to fatal_transient with 10s displayUntil', () => {
    let t = 1000;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    const fatal = telemetry.recordProviderError('a1', { message: 'boom', fatal: true });
    expect(fatal?.anomaly?.kind).toBe('fatal');
    expect(fatal?.anomaly?.severity).toBe('fatal_transient');
    expect(fatal?.anomaly?.displayUntil).toBe(1000 + 10_000);

    telemetry.beginActivity({ id: 'a2', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    const circuit = telemetry.recordProviderError('a2', { message: 'circuit', circuitBroken: true });
    expect(circuit?.anomaly?.kind).toBe('circuit_broken');
    expect(circuit?.anomaly?.severity).toBe('fatal_transient');
    expect(circuit?.anomaly?.displayUntil).toBe(1000 + 10_000);
  });

  it('computes errorAgentCount from active anomalies', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    telemetry.beginActivity({ id: 'a2', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    telemetry.recordProviderError('a1', { status: 401, message: 'auth' });
    telemetry.recordProviderError('a2', { status: 429, message: 'rate' });
    expect(telemetry.getSnapshot().errorAgentCount).toBe(2);
  });

  it('tracks lastSessionTopBurn on endActivity', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm1' });
    telemetry.endActivity('a1', { status: 'completed', totalTokens: 500 });
    telemetry.beginActivity({ id: 'a2', source: 'native_subagent', providerId: 'openrouter_free', modelId: 'm2' });
    telemetry.endActivity('a2', { status: 'completed', totalTokens: 900 });
    const snap = telemetry.getSnapshot();
    expect(snap.lastSessionTopBurn?.providerId).toBe('openrouter_free');
    expect(snap.lastSessionTopBurn?.totalTokens).toBe(900);
  });

  it('abortActivity marks aborted and clears anomaly', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    telemetry.recordProviderError('a1', { status: 401, message: 'auth' });
    const result = telemetry.abortActivity('a1');
    expect(result.ok).toBe(true);
    expect(result.status).toBe('aborted');
    const activity = telemetry.getSnapshot().activeSubagents.find((a) => a.id === 'a1');
    expect(activity?.anomaly).toBeUndefined();
  });

  it('recoverActivity restores checkpoint and clears anomaly', () => {
    let t = 0;
    const recovered: SubagentActivity[] = [];
    const telemetry = new SubagentTelemetry({
      now: () => t,
      onRecover: (a) => recovered.push(a),
    });
    telemetry.beginActivity({
      id: 'a1',
      source: 'native_subagent',
      providerId: 'deepseek',
      modelId: 'm',
      checkpoint: { providerId: 'deepseek', modelId: 'm', thinkingLevel: 'high', savedAt: 0 },
    });
    telemetry.recordProviderError('a1', { status: 401, message: 'auth' });
    const result = telemetry.recoverActivity('a1');
    expect(result.ok).toBe(true);
    expect(result.status).toBe('recovered');
    expect(result.checkpoint?.thinkingLevel).toBe('high');
    expect(recovered).toHaveLength(1);
    const activity = telemetry.getSnapshot().activeSubagents.find((a) => a.id === 'a1');
    expect(activity?.anomaly).toBeUndefined();
    expect(activity?.retryCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2b. Self-resolved anomalies (no stuck red flash)
// ---------------------------------------------------------------------------

describe('SubagentTelemetry self-resolved anomalies', () => {
  it('clears the anomaly when a task completes', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    telemetry.recordProviderError('a1', { status: 401, message: 'auth' });
    expect(telemetry.getSnapshot().errorAgentCount).toBe(1);
    t = 1000;
    const ended = telemetry.endActivity('a1', { status: 'completed', totalTokens: 42 });
    expect(ended?.anomaly).toBeUndefined();
    const snap = telemetry.getSnapshot();
    expect(snap.activeSubagents.find((a) => a.id === 'a1')?.anomaly).toBeUndefined();
    expect(snap.errorAgentCount).toBe(0);
  });

  it('clears the anomaly when a task ends aborted', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    telemetry.recordProviderError('a1', { status: 429, message: 'rate' });
    t = 2000;
    const ended = telemetry.endActivity('a1', { status: 'aborted' });
    expect(ended?.anomaly).toBeUndefined();
    expect(telemetry.getSnapshot().errorAgentCount).toBe(0);
  });

  it('keeps the anomaly when a task fails', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    telemetry.recordProviderError('a1', { status: 401, message: 'auth' });
    t = 2000;
    const ended = telemetry.endActivity('a1', { status: 'failed', errorMessage: 'boom' });
    expect(ended?.anomaly?.kind).toBe('provider_auth_401');
  });

  it('clears tool_loop and resets retryCount on a successful tool call', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    t += 100;
    telemetry.updateActivity('a1', { retryIncrement: 1 });
    t += 100;
    const looped = telemetry.updateActivity('a1', { retryIncrement: 1 });
    expect(looped?.anomaly?.kind).toBe('tool_loop');
    t += 100;
    const resumed = telemetry.updateActivity('a1', { toolFailure: false });
    expect(resumed?.anomaly).toBeUndefined();
    expect(resumed?.retryCount).toBe(0);
  });

  it('clears tool_loop after consecutive tool failures recover', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    t += 100;
    telemetry.updateActivity('a1', { toolFailure: true });
    t += 100;
    expect(telemetry.updateActivity('a1', { toolFailure: true })?.anomaly?.kind).toBe('tool_loop');
    t += 100;
    expect(telemetry.updateActivity('a1', { toolFailure: false })?.anomaly).toBeUndefined();
  });

  it('clears hanging on the next updateActivity call', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    t = 30_000;
    expect(telemetry.checkHanging()).toBe(true);
    expect(telemetry.getSnapshot().activeSubagents.find((a) => a.id === 'a1')?.anomaly?.kind).toBe(
      'hanging',
    );
    const resumed = telemetry.updateActivity('a1', { outputTokens: 12 });
    expect(resumed?.anomaly).toBeUndefined();
  });

  it('clears provider_rate_limit_429 only once output tokens arrive', () => {
    let t = 0;
    const telemetry = new SubagentTelemetry({ now: () => t });
    telemetry.beginActivity({ id: 'a1', source: 'native_subagent', providerId: 'deepseek', modelId: 'm' });
    telemetry.recordProviderError('a1', { status: 429, message: 'rate' });
    t += 100;
    const stillLimited = telemetry.updateActivity('a1', { inputTokens: 100 });
    expect(stillLimited?.anomaly?.kind).toBe('provider_rate_limit_429');
    t += 100;
    const resumed = telemetry.updateActivity('a1', { outputTokens: 25 });
    expect(resumed?.anomaly).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3. Smart Focus & Capsule
// ---------------------------------------------------------------------------

describe('selectCapsuleFocus', () => {
  it('prioritizes the running provider with the highest tokensPerSec (Single-Source Capsule v3.3)', () => {
    const snapshot = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'ds', providerId: 'deepseek', status: 'running', tokensPerSec: 5 }),
        makeActivity({ id: 'or', providerId: 'openrouter_free', status: 'running', tokensPerSec: 50 }),
      ],
    });
    const focus = selectCapsuleFocus(snapshot, 0);
    expect(focus.reason).toBe('running');
    expect(focus.providerId).toBe('openrouter_free');
    expect(focus.activity?.id).toBe('or');

    const deepseekFast = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'ds', providerId: 'deepseek', status: 'running', tokensPerSec: 50 }),
        makeActivity({ id: 'or', providerId: 'openrouter_free', status: 'running', tokensPerSec: 5 }),
      ],
    });
    const dsFocus = selectCapsuleFocus(deepseekFast, 0);
    expect(dsFocus.reason).toBe('deepseek_running');
    expect(dsFocus.providerId).toBe('deepseek');
    expect(dsFocus.activity?.id).toBe('ds');
  });

  it('picks urgent_loop anomaly over blocking when no DeepSeek running', () => {
    const snapshot = makeSnapshot({
      activeSubagents: [
        makeActivity({
          id: 'block',
          providerId: 'openrouter_free',
          status: 'waiting',
          anomaly: makeAnomaly({ kind: 'awaiting_approval', severity: 'blocking' }),
        }),
        makeActivity({
          id: 'loop',
          providerId: 'workbuddy',
          status: 'running',
          anomaly: makeAnomaly({ kind: 'tool_loop', severity: 'urgent_loop' }),
        }),
      ],
    });
    const focus = selectCapsuleFocus(snapshot, 0);
    expect(focus.reason).toBe('anomaly');
    expect(focus.activity?.id).toBe('loop');
  });

  it('picks context anomaly over fatal_transient', () => {
    const snapshot = makeSnapshot({
      activeSubagents: [
        makeActivity({
          id: 'ctx',
          providerId: 'openrouter_free',
          status: 'running',
          anomaly: makeAnomaly({ kind: 'context_high', severity: 'context' }),
        }),
        makeActivity({
          id: 'fatal',
          providerId: 'workbuddy',
          status: 'failed',
          anomaly: makeAnomaly({ kind: 'fatal', severity: 'fatal_transient', displayUntil: 5000 }),
        }),
      ],
    });
    const focus = selectCapsuleFocus(snapshot, 1000);
    expect(focus.activity?.id).toBe('ctx');
  });

  it('ignores fatal_transient after displayUntil expires', () => {
    const snapshot = makeSnapshot({
      activeSubagents: [
        makeActivity({
          id: 'fatal',
          providerId: 'workbuddy',
          status: 'failed',
          anomaly: makeAnomaly({ kind: 'fatal', severity: 'fatal_transient', displayUntil: 5000 }),
        }),
        makeActivity({ id: 'fast', providerId: 'openrouter_free', status: 'running', tokensPerSec: 20 }),
      ],
    });
    const focus = selectCapsuleFocus(snapshot, 6000);
    expect(focus.reason).toBe('running');
    expect(focus.activity?.id).toBe('fast');
  });

  it('falls back to fastest non-DeepSeek activity', () => {
    const snapshot = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'slow', providerId: 'openrouter_free', status: 'running', tokensPerSec: 5 }),
        makeActivity({ id: 'fast', providerId: 'workbuddy', status: 'running', tokensPerSec: 40 }),
      ],
    });
    const focus = selectCapsuleFocus(snapshot, 0);
    expect(focus.reason).toBe('running');
    expect(focus.activity?.id).toBe('fast');
  });

  it('falls back to lastSessionTopBurn then default', () => {
    const withBurn = makeSnapshot({
      lastSessionTopBurn: { providerId: 'openrouter_free', modelId: 'm', totalTokens: 1000, endedAt: 0 },
    });
    expect(selectCapsuleFocus(withBurn, 0).reason).toBe('last_session_burn');
    const empty = makeSnapshot();
    expect(selectCapsuleFocus(empty, 0).reason).toBe('default');
  });

  it('ignores anomalies on completed/aborted activities', () => {
    const snapshot = makeSnapshot({
      activeSubagents: [
        makeActivity({
          id: 'done',
          status: 'completed',
          endedAt: 0,
          anomaly: makeAnomaly({ kind: 'tool_loop', severity: 'urgent_loop' }),
        }),
        makeActivity({ id: 'fast', providerId: 'openrouter_free', status: 'running', tokensPerSec: 10 }),
      ],
    });
    const focus = selectCapsuleFocus(snapshot, 1000);
    expect(focus.reason).toBe('running');
    expect(focus.activity?.id).toBe('fast');
  });
});

describe('shouldFlashRed', () => {
  it('flashes continuously for urgent_loop and blocking', () => {
    const urgent = makeSnapshot({
      activeSubagents: [
        makeActivity({ anomaly: makeAnomaly({ kind: 'tool_loop', severity: 'urgent_loop' }) }),
      ],
    });
    expect(shouldFlashRed(urgent, 999_999)).toBe(true);
    const blocking = makeSnapshot({
      activeSubagents: [
        makeActivity({ anomaly: makeAnomaly({ kind: 'provider_auth_401', severity: 'blocking' }) }),
      ],
    });
    expect(shouldFlashRed(blocking, 999_999)).toBe(true);
  });

  it('flashes for hanging only within 10s flashUntil window', () => {
    const snapshot = makeSnapshot({
      activeSubagents: [
        makeActivity({
          anomaly: makeAnomaly({ kind: 'hanging', severity: 'hanging', flashUntil: 10_000 }),
        }),
      ],
    });
    expect(shouldFlashRed(snapshot, 5_000)).toBe(true);
    expect(shouldFlashRed(snapshot, 10_000)).toBe(false);
  });

  it('ignores anomalies on completed and aborted activities', () => {
    const completed = makeSnapshot({
      errorAgentCount: 1,
      activeSubagents: [
        makeActivity({
          id: 'done',
          status: 'completed',
          endedAt: 0,
          anomaly: makeAnomaly({ kind: 'tool_loop', severity: 'urgent_loop' }),
        }),
      ],
    });
    expect(shouldFlashRed(completed, 1000)).toBe(false);

    const aborted = makeSnapshot({
      errorAgentCount: 1,
      activeSubagents: [
        makeActivity({
          id: 'killed',
          status: 'aborted',
          endedAt: 0,
          anomaly: makeAnomaly({ kind: 'provider_auth_401', severity: 'blocking' }),
        }),
      ],
    });
    expect(shouldFlashRed(aborted, 1000)).toBe(false);

    const mixed = makeSnapshot({
      activeSubagents: [
        ...(completed.activeSubagents ?? []),
        makeActivity({
          id: 'live',
          status: 'running',
          anomaly: makeAnomaly({ kind: 'awaiting_approval', severity: 'blocking' }),
        }),
      ],
    });
    expect(shouldFlashRed(mixed, 1000)).toBe(true);
  });

  it('skips ended activities older than 60s', () => {
    const snapshot = makeSnapshot({
      activeSubagents: [
        makeActivity({
          id: 'failed',
          status: 'failed',
          endedAt: 0,
          anomaly: makeAnomaly({ kind: 'provider_auth_401', severity: 'blocking' }),
        }),
      ],
    });
    expect(shouldFlashRed(snapshot, 60_000)).toBe(true);
    expect(shouldFlashRed(snapshot, 60_001)).toBe(false);
  });

  it('keeps flashing for live activities with no endedAt', () => {
    const snapshot = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'live', status: 'running', anomaly: makeAnomaly({ kind: 'tool_loop' }) }),
      ],
    });
    expect(shouldFlashRed(snapshot, 10 * 60_000)).toBe(true);
  });
});

describe('renderCapsule', () => {
  it('renders top-right error badge with exact count', () => {
    const snapshot = makeSnapshot({
      errorAgentCount: 3,
      activeSubagents: [
        makeActivity({ id: 'a1', providerId: 'deepseek', status: 'running' }),
      ],
    });
    const html = renderCapsule({ stats: null, snapshot, flash: null, now: 0 });
    expect(html).toContain('agy-hub-err-badge');
    expect(html).toContain('>3<');
  });

  it('applies red alert class when urgent anomaly present', () => {
    const snapshot = makeSnapshot({
      errorAgentCount: 1,
      activeSubagents: [
        makeActivity({ anomaly: makeAnomaly({ kind: 'tool_loop', severity: 'urgent_loop' }) }),
      ],
    });
    const html = renderCapsule({ stats: null, snapshot, flash: null, now: 0 });
    expect(html).toContain('agy-hub-alert-red');
  });
});

// ---------------------------------------------------------------------------
// 4. Charts & Left-Rail Layout
// ---------------------------------------------------------------------------

function makeSeries(overrides: Partial<AnalyticsSeries> = {}): AnalyticsSeries {
  return {
    providerId: 'deepseek',
    range: 'week',
    totalTokens: 300,
    totalRequests: 3,
    hasCacheData: true,
    hasSpeedData: true,
    buckets: [
      {
        key: '2024-06-10',
        label: '06-10',
        inputCacheHit: 100,
        inputCacheMiss: 50,
        output: 50,
        totalTokens: 200,
        requests: 2,
        avgSpeed: 30,
      },
      {
        key: '2024-06-11',
        label: '06-11',
        inputCacheHit: 0,
        inputCacheMiss: 50,
        output: 50,
        totalTokens: 100,
        requests: 1,
        avgSpeed: 20,
      },
    ],
    ...overrides,
  };
}

describe('renderAnalyticsChart', () => {
  it('renders 3-color stacked SVG bars', () => {
    const html = renderAnalyticsChart(makeSeries(), { range: 'week', metric: 'tokens' });
    expect(html).toContain('<svg');
    expect(html).toContain('#93D5FF');
    expect(html).toContain('#54A8FF');
    expect(html).toContain('#0066FF');
    expect(html).toContain('Input Cache Hit');
    expect(html).toContain('Input Cache Miss');
    expect(html).toContain('Output');
  });

  it('hides Speed tab when hasSpeedData is false', () => {
    const html = renderAnalyticsChart(makeSeries({ hasSpeedData: false }), { range: 'week', metric: 'tokens' });
    expect(html).not.toContain('data-agy-hub-value="speed"');
  });

  it('hides cache legend when hasCacheData is false', () => {
    const html = renderAnalyticsChart(makeSeries({ hasCacheData: false }), { range: 'week', metric: 'tokens' });
    expect(html).not.toContain('Input Cache Hit');
  });

  it('renders empty state when no data', () => {
    const html = renderAnalyticsChart(
      makeSeries({ totalTokens: 0, totalRequests: 0, buckets: [] }),
      { range: 'week', metric: 'tokens' },
    );
    expect(html).toContain('No usage data yet');
  });
});

describe('Left-Rail layout', () => {
  function deps(overrides: Partial<ProviderCardDeps> = {}): ProviderCardDeps {
    const snap = makeSnapshot({
      providers: [
        makeProvider({ id: 'deepseek', label: 'DeepSeek', category: 'official' }),
        makeProvider({ id: 'workbuddy', label: 'WorkBuddy', category: 'cli' }),
        makeProvider({ id: 'openrouter_free', label: 'OpenRouter', category: 'relay' }),
        makeProvider({ id: 'ollama', label: 'Ollama', category: 'local' }),
        makeProvider({ id: 'custom_relay', label: 'Custom Relay', category: 'relay' }),
      ],
    });
    snap.state.ui.pinnedSlots = ['deepseek', 'workbuddy'];
    return {
      stats: null,
      snapshot: snap,
      subagentConfig: null,
      now: 0,
      selectedProviderId: 'overview',
      ...overrides,
    };
  }

  it('renders Overview + favorite provider buttons (favorites-only dock)', () => {
    const html = renderSourceRail(deps());
    expect(html).toContain('agy-hub-rail-overview');
    // Contract UI v3.3 §2.3 — only pinnedSlots get dock buttons; unpinned presets and custom relays are hidden.
    expect(html).toContain('data-agy-hub-control="select-provider" data-agy-hub-value="deepseek"');
    expect(html).toContain('data-agy-hub-control="select-provider" data-agy-hub-value="workbuddy"');
    expect(html).not.toContain('data-agy-hub-control="select-provider" data-agy-hub-value="openrouter_free"');
    expect(html).not.toContain('data-agy-hub-control="select-provider" data-agy-hub-value="ollama"');
    expect(html).not.toContain('data-agy-hub-control="select-provider" data-agy-hub-value="custom_relay"');
    const overview = renderOverviewPanel(deps());
    expect(overview).not.toContain('All Providers');
    expect(overview).not.toContain('select-provider-menu');
    expect(overview).toContain('agy-hub-prov-list');
    expect(overview).toContain('data-agy-hub-control="select-provider" data-agy-hub-value="deepseek"');
    expect(overview).toContain('data-agy-hub-control="select-provider" data-agy-hub-value="workbuddy"');
    expect(overview).toContain('+ Add Provider');
  });

  it('Scheme B: non-preset provider opens in-panel with a back button and dock parent', () => {
    const panel = renderHubPanel(deps({ selectedProviderId: 'custom_relay' }));
    expect(panel).toContain('agy-hub-back-btn');
    const rail = renderSourceRail(deps({ selectedProviderId: 'custom_relay' }));
    expect(rail).toContain('agy-hub-dock-parent');
    expect(rail).not.toContain('data-agy-hub-control="select-provider" data-agy-hub-value="custom_relay"');
  });

  it('shows error pill on Overview when errorAgentCount > 0', () => {
    const html = renderSourceRail(
      deps({ snapshot: makeSnapshot({ providers: [], errorAgentCount: 2 }) }),
    );
    expect(html).toContain('agy-hub-err-pill');
    expect(html).toContain('>2<');
  });

  it('renders Model/Thinking strictly before Balance in DeepSeek card', () => {
    const stats = {
      balance: { isAvailable: true, currency: 'CNY', totalBalance: '100', toppedUpBalance: '100', grantedBalance: '0' },
      session: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, requests: 0 },
      today: { inputTokens: 0, outputTokens: 0, cacheHitTokens: 0, cacheMissTokens: 0, requests: 0 },
      subagentModel: 'deepseek-chat',
      subagentEffort: 'high',
      orchestrator: { model: 'deepseek-chat', isDeepseek: true },
      orchestratorEffort: 'medium',
    } as any;
    const html = renderDeepseekCard(deps({ stats, selectedProviderId: 'deepseek' }));
    const modelIdx = html.indexOf('data-agy-ds-control="subagent-model"');
    const thinkingIdx = html.indexOf('data-agy-ds-control="subagent-effort"');
    const balanceIdx = html.indexOf('Balance &amp; Usage');
    expect(modelIdx).toBeGreaterThan(-1);
    expect(thinkingIdx).toBeGreaterThan(-1);
    expect(balanceIdx).toBeGreaterThan(-1);
    expect(modelIdx).toBeLessThan(balanceIdx);
    expect(thinkingIdx).toBeLessThan(balanceIdx);
  });

  it('renders Abort & Recover controls in Overview anomalies', () => {
    const snapshot = makeSnapshot({
      errorAgentCount: 1,
      activeSubagents: [
        makeActivity({
          id: 'a1',
          providerId: 'deepseek',
          status: 'failed',
          anomaly: makeAnomaly({ kind: 'provider_auth_401', severity: 'blocking' }),
        }),
      ],
    });
    const html = renderOverviewPanel(deps({ snapshot }));
    expect(html).toContain('data-agy-hub-control="abort-activity"');
    expect(html).toContain('data-agy-hub-control="recover-activity"');
    expect(html).toContain('Anomalies &amp; Alerts');
  });

  it('renderCapabilityCard routes overview to overview panel', () => {
    const html = renderCapabilityCard(deps({ selectedProviderId: 'overview' }));
    expect(html).toContain('data-agy-hub-card="overview"');
  });
});
