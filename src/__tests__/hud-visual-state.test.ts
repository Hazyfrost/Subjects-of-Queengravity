import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as http from 'node:http';

import {
  createHudVisualStateTracker,
  createHudVisualTracker,
  deriveHudVisualTelemetry,
  HudVisualStateTracker,
  SETTLED_DURATION_MS,
  SETTLED_MIN_RUN_MS,
  WAITING_THRESHOLD_MS,
  type HudVisualSnapshot,
} from '../hub/hudVisualState';
import {
  createIconResolver,
  OVERVIEW_ICON_SLUG,
  resolvePresetIconUrls,
  WORKBUDDY_ICON_SLUGS,
} from '../hub/iconResolver';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import type {
  HubFlashEvent,
  HubPublicSnapshot,
  ProviderConfig,
  SubagentActivity,
  TaskSnapshot,
} from '../hub/types';
import { REQUIRED_BUILD_FILES } from '../../scripts/deploy.mjs';

const tempDirs: string[] = [];
const activeRuntimes: HubRuntime[] = [];

function makeTempDir(prefix = 'agy-hud-visual-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeRuntimes.length) {
    const rt = activeRuntimes.pop()!;
    try {
      await rt.stop();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function makeSnapshot(overrides: Partial<HudVisualSnapshot> = {}): HudVisualSnapshot {
  const base: HudVisualSnapshot = {
    version: 1,
    cliReady: false,
    providers: [],
    tiers: {},
    state: {
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
      workbuddy: {
        enabled: false,
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: ['workbuddy-default'],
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
    },
  };
  const stateOverrides = (overrides.state ?? {}) as Partial<HudVisualSnapshot['state']>;
  return {
    ...base,
    ...overrides,
    state: {
      ...base.state,
      ...stateOverrides,
      routing: {
        ...base.state.routing,
        ...(stateOverrides.routing ?? {}),
      },
      workbuddy: {
        ...base.state.workbuddy,
        ...(stateOverrides.workbuddy ?? {}),
      },
      cooldowns: stateOverrides.cooldowns ?? base.state.cooldowns,
      quotas: stateOverrides.quotas ?? base.state.quotas,
      tasks: stateOverrides.tasks ?? base.state.tasks,
    },
  };
}

function makeActivity(overrides: Partial<SubagentActivity> = {}): SubagentActivity {
  return {
    id: 'act-1',
    source: 'hub_mcp',
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    status: 'running',
    startedAt: 1000,
    lastActivityAt: 1000,
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    totalTokens: 0,
    retryCount: 0,
    ...overrides,
  };
}

function completedActivity(
  startedAt: number,
  endedAt: number,
  overrides: Partial<SubagentActivity> = {},
): SubagentActivity {
  return makeActivity({
    status: 'completed',
    startedAt,
    lastActivityAt: endedAt,
    endedAt,
    totalTokens: 42,
    ...overrides,
  });
}

function makeTask(overrides: Partial<TaskSnapshot> = {}): TaskSnapshot {
  return {
    taskId: 'task-1',
    tool: 'offload_fast_task',
    status: 'running',
    startedAt: new Date(1000).toISOString(),
    updatedAt: new Date(1000).toISOString(),
    logs: [],
    ...overrides,
  };
}

function seedHubConfigs(dataDir: string, providers: ProviderConfig[] = []): void {
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify({ version: 1, tiers: {} }),
    'utf8',
  );
}

function httpGetJson(port: number, urlPath: string, token: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let body: any = text;
          try {
            body = JSON.parse(text);
          } catch {
            /* keep raw */
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function openStateStream(port: number, token: string) {
  const states: HubPublicSnapshot[] = [];
  let readyResolve!: () => void;
  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });
  const req = http.request(
    {
      hostname: '127.0.0.1',
      port,
      path: '/_hub/events',
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    },
    (res) => {
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buffer += chunk;
        let idx: number;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          let event = '';
          let data = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7).trim();
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (event === 'ready') readyResolve();
          if (event === 'state' && data) {
            try {
              states.push(JSON.parse(data) as HubPublicSnapshot);
            } catch {
              /* ignore malformed */
            }
          }
        }
      });
    },
  );
  req.on('error', () => undefined);
  req.end();
  return { req, states, ready };
}

async function waitForState(
  states: HubPublicSnapshot[],
  predicate: (snapshot: HubPublicSnapshot) => boolean,
  timeoutMs = 4000,
): Promise<HubPublicSnapshot> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = states.find(predicate);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error('Timed out waiting for matching SSE state event');
}

/* ------------------------------------------------------------------ *
 * §3 — Pure derivation (8-state priority + orthogonal modifiers)
 * ------------------------------------------------------------------ */

describe('deriveHudVisualTelemetry — states & priority', () => {
  it('returns idle defaults for null/empty snapshots', () => {
    expect(deriveHudVisualTelemetry(null, 10_000)).toEqual({
      phase: 'idle',
      activeCount: 0,
      anomalyLevel: 0,
      anomalyCount: 0,
      routingLocked: false,
      hasPendingTodo: false,
    });

    const empty = deriveHudVisualTelemetry(makeSnapshot(), 10_000);
    expect(empty.phase).toBe('idle');
    expect(empty.activeCount).toBe(0);
    expect(empty.anomalyLevel).toBe(0);
    expect(empty.anomalyCount).toBe(0);
    expect(empty.routingLocked).toBe(false);
    expect(empty.hasPendingTodo).toBe(false);
  });

  it('maps activeCount 1 -> running and >=2 -> parallel', () => {
    const running = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1500, totalTokens: 10 })],
      }),
      1500,
    );
    expect(running.phase).toBe('running');
    expect(running.activeCount).toBe(1);
    expect(running.waitingSinceMs).toBe(0);

    const parallel = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [
          makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1500, totalTokens: 10 }),
          makeActivity({ id: 'a2', startedAt: 1100, lastActivityAt: 1500, totalTokens: 12 }),
        ],
      }),
      1500,
    );
    expect(parallel.phase).toBe('parallel');
    expect(parallel.activeCount).toBe(2);
  });

  it('deduplicates activeSubagents and state.tasks sharing the same id', () => {
    const snapshot = makeSnapshot({
      activeSubagents: [makeActivity({ id: 'task-1', startedAt: 1000, lastActivityAt: 1500, totalTokens: 4 })],
      state: {
        ...makeSnapshot().state,
        tasks: [makeTask({ taskId: 'task-1', status: 'running' })],
      },
    });
    const result = deriveHudVisualTelemetry(snapshot, 1500);
    expect(result.activeCount).toBe(1);
    expect(result.phase).toBe('running');
  });

  it('enters waiting after 12000ms without progress, not at 11999ms', () => {
    const snapshot = makeSnapshot({
      activeSubagents: [makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1000, totalTokens: 0 })],
    });
    const before = deriveHudVisualTelemetry(snapshot, 1000 + WAITING_THRESHOLD_MS - 1);
    expect(before.phase).toBe('running');
    expect(before.waitingSinceMs).toBe(11_999);

    const atThreshold = deriveHudVisualTelemetry(snapshot, 1000 + WAITING_THRESHOLD_MS);
    expect(atThreshold.phase).toBe('waiting');
    expect(atThreshold.waitingSinceMs).toBe(12_000);
  });

  it('keeps streaming tasks running and promotes waiting above parallel', () => {
    const streaming = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 31_000, totalTokens: 500 })],
      }),
      32_000,
    );
    expect(streaming.phase).toBe('running');
    expect(streaming.waitingSinceMs).toBe(1000);

    const waitingWithParallel = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [
          makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1000, totalTokens: 10 }),
          makeActivity({ id: 'a2', startedAt: 1000, lastActivityAt: 1000, totalTokens: 0 }),
        ],
      }),
      1000 + WAITING_THRESHOLD_MS,
    );
    expect(waitingWithParallel.activeCount).toBe(2);
    expect(waitingWithParallel.phase).toBe('waiting');
  });

  it('treats CLI cold-start zero-token tasks as waiting immediately', () => {
    const workbuddyColdStart = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [makeActivity({ providerId: 'workbuddy', startedAt: 1000, lastActivityAt: 1000, totalTokens: 0 })],
      }),
      1500,
    );
    expect(workbuddyColdStart.phase).toBe('waiting');
    expect(workbuddyColdStart.waitingSinceMs).toBe(500);

    const customCli = deriveHudVisualTelemetry(
      makeSnapshot({
        providers: [
          {
            id: 'custom_cli',
            label: 'Custom CLI',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            configured: true,
            models: [],
            thinkingKinds: 'none',
          },
        ],
        activeSubagents: [makeActivity({ providerId: 'custom_cli', startedAt: 1000, lastActivityAt: 1000, totalTokens: 0 })],
      }),
      1500,
    );
    expect(customCli.phase).toBe('waiting');

    const cliWithOutput = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [makeActivity({ providerId: 'workbuddy', startedAt: 1000, lastActivityAt: 1400, totalTokens: 30 })],
      }),
      1500,
    );
    expect(cliWithOutput.phase).toBe('running');
  });

  it('classifies anomaly_low (1-3) and anomaly_high (4-6) with strict priority', () => {
    // Single retry -> anomaly_low level 1
    const singleRetry = deriveHudVisualTelemetry(
      makeSnapshot({ activeSubagents: [makeActivity({ retryCount: 1, totalTokens: 5 })] }),
      2000,
    );
    expect(singleRetry.phase).toBe('anomaly_low');
    expect(singleRetry.anomalyLevel).toBe(1);
    expect(singleRetry.anomalyCount).toBe(1);

    // Retry storm -> anomaly_high level 6
    const storm = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [
          makeActivity({
            anomaly: { kind: 'retry_storm', severity: 'urgent_loop', message: 'storm', detectedAt: 1500 },
          }),
        ],
      }),
      2000,
    );
    expect(storm.phase).toBe('anomaly_high');
    expect(storm.anomalyLevel).toBe(6);

    // Circuit breaker -> anomaly_high
    const circuit = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [
          makeActivity({
            anomaly: { kind: 'circuit_broken', severity: 'fatal_transient', message: 'open', detectedAt: 1500 },
          }),
        ],
      }),
      2000,
    );
    expect(circuit.phase).toBe('anomaly_high');
    expect(circuit.anomalyLevel).toBeGreaterThanOrEqual(4);

    // Auth paused signal -> anomaly_high level 5
    const authPaused = deriveHudVisualTelemetry(
      makeSnapshot({ hudSignals: { credentialPaused: true } }),
      2000,
    );
    expect(authPaused.phase).toBe('anomaly_high');
    expect(authPaused.anomalyLevel).toBe(5);
    expect(authPaused.anomalyCount).toBe(1);

    // Provider 401 -> anomaly_high
    const auth401 = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [
          makeActivity({
            anomaly: { kind: 'provider_auth_401', severity: 'blocking', message: '401', detectedAt: 1500 },
          }),
        ],
      }),
      2000,
    );
    expect(auth401.phase).toBe('anomaly_high');
  });

  it('ignores expired anomalies and respects hanging flash windows', () => {
    const expiredDisplay = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [
          makeActivity({
            status: 'failed',
            startedAt: 1800,
            endedAt: 1900,
            anomaly: {
              kind: 'fatal',
              severity: 'fatal_transient',
              message: 'transient',
              detectedAt: 1500,
              displayUntil: 2000,
            },
          }),
        ],
      }),
      2000,
    );
    expect(expiredDisplay.phase).toBe('idle');
    expect(expiredDisplay.anomalyLevel).toBe(0);

    const liveHanging = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [
          makeActivity({
            anomaly: {
              kind: 'hanging',
              severity: 'hanging',
              message: 'stalled',
              detectedAt: 1500,
              flashUntil: 2500,
            },
          }),
        ],
      }),
      2000,
    );
    expect(liveHanging.phase).toBe('anomaly_low');
    expect(liveHanging.anomalyLevel).toBe(3);

    const expiredHanging = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [
          makeActivity({
            anomaly: {
              kind: 'hanging',
              severity: 'hanging',
              message: 'stalled',
              detectedAt: 1500,
              flashUntil: 2500,
            },
          }),
        ],
      }),
      2600,
    );
    expect(expiredHanging.phase).toBe('running');
    expect(expiredHanging.anomalyLevel).toBe(0);
  });

  it('uses errorAgentCount as anomaly fallback when detailed activities are unavailable', () => {
    const one = deriveHudVisualTelemetry(makeSnapshot({ errorAgentCount: 1 }), 2000);
    expect(one.phase).toBe('anomaly_low');
    expect(one.anomalyCount).toBe(1);

    const three = deriveHudVisualTelemetry(makeSnapshot({ errorAgentCount: 3 }), 2000);
    expect(three.phase).toBe('anomaly_high');
    expect(three.anomalyCount).toBe(3);
    expect(three.anomalyLevel).toBeGreaterThanOrEqual(4);
  });

  it('derives degraded reasons (fallback, model_cooldown, multiplier_drift) when running', () => {
    const running = makeActivity({ startedAt: 1000, lastActivityAt: 1900, totalTokens: 20 });

    const cooldownSnap = makeSnapshot({
      activeSubagents: [running],
      state: {
        ...makeSnapshot().state,
        cooldowns: {
          'deepseek:deepseek-chat': {
            until: new Date(5000).toISOString(),
            reason: '429',
          },
        },
      },
    });
    const cooldown = deriveHudVisualTelemetry(cooldownSnap, 2000);
    expect(cooldown.phase).toBe('degraded');
    expect(cooldown.degradedReason).toBe('model_cooldown');

    // Idle + cooldown is not degraded (requires running).
    const idleCooldown = deriveHudVisualTelemetry({ ...cooldownSnap, activeSubagents: [] }, 2000);
    expect(idleCooldown.phase).toBe('idle');

    // Fallback via task log takes precedence over model_cooldown.
    const fallbackSnap = makeSnapshot({
      activeSubagents: [running],
      state: {
        ...makeSnapshot().state,
        cooldowns: {
          'deepseek:deepseek-chat': { until: new Date(5000).toISOString(), reason: '429' },
        },
        tasks: [
          makeTask({
            taskId: 'task-fb',
            status: 'running',
            updatedAt: new Date(1900).toISOString(),
            logs: ['attempt: alpha:model', 'fallback: alpha:model -> beta:model (429)'],
          }),
        ],
      },
    });
    const fallback = deriveHudVisualTelemetry(fallbackSnap, 2000);
    expect(fallback.phase).toBe('degraded');
    expect(fallback.degradedReason).toBe('fallback');

    // Fallback via explicit runtime signal.
    const signalFallback = deriveHudVisualTelemetry(
      makeSnapshot({ activeSubagents: [running], hudSignals: { fallbackActive: true } }),
      2000,
    );
    expect(signalFallback.phase).toBe('degraded');
    expect(signalFallback.degradedReason).toBe('fallback');

    // Multiplier drift is a low anomaly and degraded reason.
    const drift = deriveHudVisualTelemetry(
      makeSnapshot({ activeSubagents: [running], hudSignals: { multiplierDrift: true } }),
      2000,
    );
    expect(drift.phase).toBe('anomaly_low');
    expect(drift.degradedReason).toBe('multiplier_drift');
    expect(drift.anomalyLevel).toBe(2);
  });

  it('fires the pure settled one-shot only for >=400ms runs within 850ms of end', () => {
    const qualifying = deriveHudVisualTelemetry(
      makeSnapshot({ activeSubagents: [completedActivity(1000, 1500)] }),
      1500 + SETTLED_DURATION_MS - 1,
    );
    expect(qualifying.phase).toBe('settled');
    expect(qualifying.settledSeq).toBe(1);

    const expired = deriveHudVisualTelemetry(
      makeSnapshot({ activeSubagents: [completedActivity(1000, 1500)] }),
      1500 + SETTLED_DURATION_MS,
    );
    expect(expired.phase).toBe('idle');

    const antiFlicker = deriveHudVisualTelemetry(
      makeSnapshot({ activeSubagents: [completedActivity(1000, 1000 + SETTLED_MIN_RUN_MS - 1)] }),
      1300,
    );
    expect(antiFlicker.phase).toBe('idle');
  });

  it('keeps routingLocked and hasPendingTodo orthogonal across phases', () => {
    const lockedTodo = makeSnapshot({
      activeSubagents: [makeActivity({ startedAt: 1000, lastActivityAt: 1900, totalTokens: 20 })],
      state: {
        ...makeSnapshot().state,
        routing: { allowAgentPickEngine: false, lockedTarget: 'deepseek:deepseek-chat' },
        workbuddy: {
          ...makeSnapshot().state.workbuddy,
          enabled: true,
          expiringSoon: [{ amount: 12, daysLeft: 3 }],
        },
      },
    });
    const running = deriveHudVisualTelemetry(lockedTodo, 2000);
    expect(running.phase).toBe('running');
    expect(running.routingLocked).toBe(true);
    expect(running.hasPendingTodo).toBe(true);

    const idle = deriveHudVisualTelemetry({ ...lockedTodo, activeSubagents: [] }, 2000);
    expect(idle.phase).toBe('idle');
    expect(idle.routingLocked).toBe(true);
    expect(idle.hasPendingTodo).toBe(true);

    const anomaly = deriveHudVisualTelemetry(
      {
        ...lockedTodo,
        activeSubagents: [makeActivity({ retryCount: 1 })],
      },
      2000,
    );
    expect(anomaly.phase).toBe('anomaly_low');
    expect(anomaly.routingLocked).toBe(true);
    expect(anomaly.hasPendingTodo).toBe(true);

    const checkinTodo = deriveHudVisualTelemetry(
      makeSnapshot({ hudSignals: { checkinPending: true } }),
      2000,
    );
    expect(checkinTodo.hasPendingTodo).toBe(true);
  });

  it('enforces strict priority: anomaly_high > anomaly_low > degraded > waiting > parallel > running > settled > idle', () => {
    const baseRunning = makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1000, totalTokens: 10 });
    const secondRunning = makeActivity({ id: 'a2', startedAt: 1000, lastActivityAt: 1000, totalTokens: 10 });

    const highOverAll = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [
          makeActivity({
            id: 'a1',
            startedAt: 1000,
            lastActivityAt: 1000,
            anomaly: { kind: 'circuit_broken', severity: 'fatal_transient', message: 'x', detectedAt: 1500 },
          }),
        ],
        hudSignals: { fallbackActive: true, credentialPaused: true, modelCooldown: true },
        state: {
          ...makeSnapshot().state,
          routing: { allowAgentPickEngine: false, lockedTarget: 'deepseek' },
        },
      }),
      1000 + WAITING_THRESHOLD_MS,
    );
    expect(highOverAll.phase).toBe('anomaly_high');
    expect(highOverAll.routingLocked).toBe(true);

    const lowOverDegraded = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [
          makeActivity({
            id: 'a1',
            startedAt: 1000,
            lastActivityAt: 1900,
            totalTokens: 10,
            retryCount: 1,
          }),
        ],
        hudSignals: { fallbackActive: true },
      }),
      2000,
    );
    expect(lowOverDegraded.phase).toBe('anomaly_low');

    const degradedOverWaiting = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [baseRunning],
        hudSignals: { fallbackActive: true },
      }),
      1000 + WAITING_THRESHOLD_MS,
    );
    expect(degradedOverWaiting.phase).toBe('degraded');

    const waitingOverParallel = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [baseRunning, secondRunning],
      }),
      1000 + WAITING_THRESHOLD_MS,
    );
    expect(waitingOverParallel.phase).toBe('waiting');

    // Running/settled priority over settled history.
    const runningOverSettled = deriveHudVisualTelemetry(
      makeSnapshot({
        activeSubagents: [baseRunning, completedActivity(900, 1400)],
      }),
      1500,
    );
    expect(runningOverSettled.phase).toBe('running');
  });
});

/* ------------------------------------------------------------------ *
 * §3 — Stateful tracker (400ms anti-flicker, 850ms one-shot, settledSeq)
 * ------------------------------------------------------------------ */

describe('HudVisualStateTracker — settledSeq & anti-flicker', () => {
  it('increments settledSeq on >=400ms run end and expires settled after 850ms', () => {
    const tracker: HudVisualStateTracker = createHudVisualStateTracker();

    const idleStart = tracker.update(makeSnapshot(), 1000);
    expect(idleStart.phase).toBe('idle');
    expect(idleStart.settledSeq).toBe(0);

    const runSnap = makeSnapshot({
      activeSubagents: [makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1000, totalTokens: 0 })],
    });
    expect(tracker.update(runSnap, 1000).phase).toBe('running');

    const endSnap = makeSnapshot({
      activeSubagents: [completedActivity(1000, 1500)],
    });
    const settled = tracker.update(endSnap, 1500);
    expect(settled.phase).toBe('settled');
    expect(settled.settledSeq).toBe(1);
    expect(settled.activeCount).toBe(0);

    // Still settled just before 850ms.
    const almost = tracker.update(endSnap, 1500 + SETTLED_DURATION_MS - 1);
    expect(almost.phase).toBe('settled');
    expect(almost.settledSeq).toBe(1);

    // Expires at 850ms.
    const expired = tracker.update(endSnap, 1500 + SETTLED_DURATION_MS);
    expect(expired.phase).toBe('idle');
    expect(expired.settledSeq).toBe(1);

    // Subsequent repeated reads do not bump settledSeq.
    const repeated = tracker.update(endSnap, 1500 + SETTLED_DURATION_MS + 100);
    expect(repeated.phase).toBe('idle');
    expect(repeated.settledSeq).toBe(1);
  });

  it('does not settle for sub-400ms short runs (anti-flicker)', () => {
    const tracker = createHudVisualTracker();
    tracker.update(makeSnapshot(), 1000);
    tracker.update(
      makeSnapshot({
        activeSubagents: [makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1000, totalTokens: 1 })],
      }),
      1000,
    );
    const shortEnd = tracker.update(
      makeSnapshot({ activeSubagents: [completedActivity(1000, 1350)] }),
      1350,
    );
    expect(shortEnd.phase).toBe('idle');
    expect(shortEnd.settledSeq).toBe(0);
  });

  it('increments settledSeq on consecutive qualifying runs', () => {
    const tracker = new HudVisualStateTracker();
    const runA = makeSnapshot({
      activeSubagents: [makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1000, totalTokens: 2 })],
    });
    tracker.update(runA, 1000);
    expect(tracker.update(makeSnapshot(), 1600).settledSeq).toBe(1);

    const runB = makeSnapshot({
      activeSubagents: [makeActivity({ id: 'b1', startedAt: 2000, lastActivityAt: 2000, totalTokens: 2 })],
    });
    tracker.update(runB, 2000);
    const settledB = tracker.update(makeSnapshot(), 2600);
    expect(settledB.phase).toBe('settled');
    expect(settledB.settledSeq).toBe(2);
  });

  it('cancels settled immediately when a new task or anomaly arrives', () => {
    const tracker = createHudVisualStateTracker();
    tracker.update(
      makeSnapshot({
        activeSubagents: [makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1000, totalTokens: 1 })],
      }),
      1000,
    );
    const settled = tracker.update(makeSnapshot(), 1500);
    expect(settled.phase).toBe('settled');
    expect(settled.settledSeq).toBe(1);

    // New task arrives within 850ms window -> running immediately, no extra seq bump.
    const newRun = tracker.update(
      makeSnapshot({
        activeSubagents: [makeActivity({ id: 'a2', startedAt: 1600, lastActivityAt: 1600, totalTokens: 1 })],
      }),
      1600,
    );
    expect(newRun.phase).toBe('running');
    expect(newRun.settledSeq).toBe(1);

    // Short run ends -> no settled because anti-flicker (100ms) and settled was cancelled.
    const shortEnd = tracker.update(makeSnapshot(), 1700);
    expect(shortEnd.phase).toBe('idle');
    expect(shortEnd.settledSeq).toBe(1);

    // Another run settles, then anomaly arrives and cancels.
    tracker.update(
      makeSnapshot({
        activeSubagents: [makeActivity({ id: 'a3', startedAt: 2000, lastActivityAt: 2000, totalTokens: 1 })],
      }),
      2000,
    );
    expect(tracker.update(makeSnapshot(), 2500).settledSeq).toBe(2);

    const anomalySnap = makeSnapshot({
      activeSubagents: [
        makeActivity({
          id: 'a4',
          status: 'running',
          startedAt: 2600,
          lastActivityAt: 2600,
          anomaly: { kind: 'provider_auth_401', severity: 'blocking', message: '401', detectedAt: 2600 },
        }),
      ],
    });
    const anomaly = tracker.update(anomalySnap, 2600);
    expect(anomaly.phase).toBe('anomaly_high');
    expect(anomaly.settledSeq).toBe(2);
  });

  it('increments settledSeq and enters settled when anomalies clear to zero', () => {
    const tracker = createHudVisualStateTracker();
    const anomalySnap = makeSnapshot({
      activeSubagents: [
        makeActivity({
          anomaly: { kind: 'provider_rate_limit_429', severity: 'blocking', message: '429', detectedAt: 1000 },
        }),
      ],
    });
    const anomaly = tracker.update(anomalySnap, 1000);
    expect(anomaly.phase).toBe('anomaly_low');
    expect(anomaly.settledSeq).toBe(0);

    const cleared = tracker.update(makeSnapshot(), 1200);
    expect(cleared.phase).toBe('settled');
    expect(cleared.settledSeq).toBe(1);

    const expired = tracker.update(makeSnapshot(), 1200 + SETTLED_DURATION_MS);
    expect(expired.phase).toBe('idle');
    expect(expired.settledSeq).toBe(1);
  });

  it('increments settledSeq when anomaly clears while task remains running, keeping running priority', () => {
    const tracker = createHudVisualStateTracker();
    const retrySnap = makeSnapshot({
      activeSubagents: [makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1000, totalTokens: 5, retryCount: 1 })],
    });
    expect(tracker.update(retrySnap, 1100).phase).toBe('anomaly_low');

    const okSnap = makeSnapshot({
      activeSubagents: [makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1100, totalTokens: 5, retryCount: 0 })],
    });
    const running = tracker.update(okSnap, 1200);
    expect(running.phase).toBe('running');
    expect(running.settledSeq).toBe(1);
  });

  it('handles waiting threshold via tracker and supports reset()', () => {
    const tracker = createHudVisualStateTracker();
    const staleSnap = makeSnapshot({
      activeSubagents: [makeActivity({ id: 'a1', startedAt: 1000, lastActivityAt: 1000, totalTokens: 0 })],
    });
    expect(tracker.update(staleSnap, 1000 + WAITING_THRESHOLD_MS - 1).phase).toBe('running');
    expect(tracker.update(staleSnap, 1000 + WAITING_THRESHOLD_MS).phase).toBe('waiting');
    expect(tracker.getState()?.phase).toBe('waiting');

    tracker.reset();
    expect(tracker.getSettledSeq()).toBe(0);
    expect(tracker.getTelemetry()).toBeUndefined();
    expect(tracker.update(makeSnapshot(), 20_000).phase).toBe('idle');
  });
});

describe('deriveHudVisualTelemetry — v3.6 <10 CNY low-balance alert', () => {
  it('alerts strictly below 10 CNY and falls back to snapshot.deepseekStats.balance', () => {
    const withQuota = (balance: number) =>
      deriveHudVisualTelemetry(
        makeSnapshot({
          providers: [
            {
              id: 'deepseek',
              label: 'DeepSeek',
              driver: 'api_agent',
              quota_driver: 'balance_api',
              configured: true,
              models: [],
              thinkingKinds: 'field',
            },
          ],
          state: {
            ...makeSnapshot().state,
            deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
            quotas: {
              deepseek: {
                providerId: 'deepseek',
                driver: 'balance_api',
                status: 'ok',
                source: 'deepseek_monitor',
                balance,
                currency: 'CNY',
              },
            },
          },
        }),
        2000,
      );
    const below = withQuota(9.99);
    expect(below.phase).toBe('anomaly_low');
    expect(below.anomalyLevel).toBe(2);
    expect(below.anomalyCount).toBe(1);

    const atTen = withQuota(10);
    expect(atTen.phase).toBe('idle');
    expect(atTen.anomalyCount).toBe(0);

    const statsOnly = deriveHudVisualTelemetry(
      makeSnapshot({
        deepseekStats: {
          balance: { isAvailable: true, currency: 'CNY', totalBalance: '8.50', fetchedAt: 1000 },
        },
        state: {
          ...makeSnapshot().state,
          deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
          quotas: {},
        },
      }),
      2000,
    );
    expect(statsOnly.phase).toBe('anomaly_low');
    expect(statsOnly.anomalyCount).toBe(1);
  });
});

/* ------------------------------------------------------------------ *
 * §2 — LobeHub colored icons for WorkBuddy & Overview/Antigravity
 * ------------------------------------------------------------------ */

type FetchArgs = [string, { signal?: AbortSignal }?];

function svgResponse(body: string) {
  return {
    ok: true,
    headers: new Map([['content-type', 'image/svg+xml']]) as unknown as Headers,
    arrayBuffer: async () => new TextEncoder().encode(body).buffer,
  } as unknown as Response;
}

function pngResponse(bytes = new Uint8Array([1, 2, 3])) {
  return {
    ok: true,
    headers: new Map([['content-type', 'image/png']]) as unknown as Headers,
    arrayBuffer: async () => bytes.buffer,
  } as unknown as Response;
}

function notFoundResponse() {
  return { ok: false, headers: new Map() as unknown as Headers } as unknown as Response;
}

describe('iconResolver — LobeHub colored icons (Contract §2)', () => {
  it('resolves WorkBuddy via workbuddy-color -> work-buddy-color -> tencentcloud-color', async () => {
    expect(WORKBUDDY_ICON_SLUGS).toEqual([
      'workbuddy-color',
      'work-buddy-color',
      'tencentcloud-color',
    ]);

    const calls: string[] = [];
    const fetchFn = vi.fn(async (url: string) => {
      calls.push(url);
      return url.includes('work-buddy-color') ? svgResponse('<svg><rect/></svg>') : notFoundResponse();
    }) as unknown as typeof fetch;

    const resolver = createIconResolver({ fetchFn });
    const dataUrl = await resolver.resolve('workbuddy');
    expect(dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(calls[0]).toBe(resolvePresetIconUrls('workbuddy-color')[0]);
    expect(calls).toContain(resolvePresetIconUrls('work-buddy-color')[0]);
    expect(calls.some((url) => url.includes('tencentcloud-color'))).toBe(false);

    // Fallback to tencentcloud-color when both WorkBuddy slugs fail.
    const fallbackCalls: string[] = [];
    const fallbackFetch = vi.fn(async (url: string) => {
      fallbackCalls.push(url);
      return url.includes('tencentcloud-color') ? svgResponse('<svg><rect fill="blue"/></svg>') : notFoundResponse();
    }) as unknown as typeof fetch;
    const fallbackResolver = createIconResolver({ fetchFn: fallbackFetch });
    const fallbackUrl = await fallbackResolver.resolve('workbuddy');
    expect(fallbackUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(fallbackCalls).toContain(resolvePresetIconUrls('workbuddy-color')[0]);
    expect(fallbackCalls).toContain(resolvePresetIconUrls('work-buddy-color')[0]);
    expect(fallbackCalls).toContain(resolvePresetIconUrls('tencentcloud-color')[0]);
  });

  it('prioritizes LobeHub antigravity-color for overview/antigravity before local app icon', async () => {
    expect(OVERVIEW_ICON_SLUG).toBe('antigravity-color');
    const calls: string[] = [];
    const getAppIcon = vi.fn(async () => 'data:image/png;base64,APP');
    const fetchFn = vi.fn(async (url: string) => {
      calls.push(url);
      return svgResponse('<svg><circle/></svg>');
    }) as unknown as typeof fetch;

    const resolver = createIconResolver({ fetchFn, getAppIcon });
    const result = await resolver.resolve('overview');
    expect(result).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(calls[0]).toBe(resolvePresetIconUrls('antigravity-color')[0]);
    expect(getAppIcon).not.toHaveBeenCalled();

    const antigravity = await createIconResolver({
      fetchFn: makeAntigravityFailFetch(),
      getAppIcon,
    }).resolve('antigravity');
    // LobeHub fails for antigravity -> falls back to local app icon.
    expect(antigravity).toBe('data:image/png;base64,APP');
  });

  it('falls back to favicon when LobeHub antigravity-color and local app icon are unavailable', async () => {
    const calls: string[] = [];
    const fetchFn = vi.fn(async (url: string) => {
      calls.push(url);
      return url.includes('antigravity.google') ? pngResponse() : notFoundResponse();
    }) as unknown as typeof fetch;
    const getAppIcon = vi.fn(async () => null);

    const result = await createIconResolver({ fetchFn, getAppIcon }).resolve('overview');
    expect(result).toMatch(/^data:image\/png;base64,/);
    expect(calls[0]).toBe(resolvePresetIconUrls('antigravity-color')[0]);
    expect(calls.indexOf('https://antigravity.google/favicon.ico')).toBeGreaterThan(
      calls.indexOf(resolvePresetIconUrls('antigravity-color')[3]),
    );
    expect(getAppIcon).toHaveBeenCalledTimes(1);
  });

  function makeAntigravityFailFetch() {
    return vi.fn(async (url: string) =>
      url.includes('antigravity-color') || url.includes('google-color') || url.includes('antigravity.google')
        ? notFoundResponse()
        : notFoundResponse(),
    ) as unknown as typeof fetch;
  }
});

/* ------------------------------------------------------------------ *
 * §3 — Runtime snapshot, HTTP /state, SSE state, broadcast wiring
 * ------------------------------------------------------------------ */

describe('Hub runtime/HTTP/SSE visualState wiring', () => {
  it('populates visualState in runtime snapshot, broadcasts, GET /_hub/state, and SSE state events', async () => {
    const dataDir = makeTempDir();
    seedHubConfigs(dataDir, []);
    const broadcasts: HubPublicSnapshot[] = [];
    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
      onStateBroadcast: (snapshot) => broadcasts.push(snapshot),
    });
    activeRuntimes.push(runtime);

    const initial = runtime.getPublicSnapshot();
    expect(initial.visualState).toBeDefined();
    expect(initial.visualState?.phase).toBe('idle');
    expect(initial.visualState?.activeCount).toBe(0);
    expect(initial.visualState?.routingLocked).toBe(false);
    expect(initial.visualState?.settledSeq).toBe(0);

    // GET /_hub/state includes visualState.
    const stateRes = await httpGetJson(runtime.port, '/_hub/state', runtime.token);
    expect(stateRes.status).toBe(200);
    expect(stateRes.body.visualState).toBeDefined();
    expect(stateRes.body.visualState.phase).toBe('idle');

    // SSE state events include visualState after a store change.
    const sse = openStateStream(runtime.port, runtime.token);
    await sse.ready;

    runtime.store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'deepseek:deepseek-chat' });
    const sseState = await waitForState(sse.states, (s) => s?.visualState?.routingLocked === true);
    expect(sseState.visualState?.phase).toBe('idle');
    expect(sseState.visualState?.routingLocked).toBe(true);
    sse.req.destroy();

    // Store-driven broadcast carries visualState too (not raw store snapshot).
    expect(broadcasts.some((b) => b?.visualState?.routingLocked === true)).toBe(true);
  });

  it('tracks live activity through running -> settled -> idle via runtime snapshot', async () => {
    const dataDir = makeTempDir();
    seedHubConfigs(dataDir, []);
    let fakeNow = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const runtime = await createHubRuntime({
        dataDir,
        port: 0,
        host: '127.0.0.1',
        cliReady: false,
        watch: false,
        env: {} as NodeJS.ProcessEnv,
      });
      activeRuntimes.push(runtime);

      runtime.handleProxyActivity({
        phase: 'start',
        id: 'activity-1',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      });
      const running = runtime.getPublicSnapshot();
      expect(running.visualState?.phase).toBe('running');
      expect(running.visualState?.activeCount).toBe(1);

      // Orthogonal routing lock while running.
      runtime.store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'deepseek' });
      const lockedRunning = runtime.getPublicSnapshot();
      expect(lockedRunning.visualState?.phase).toBe('running');
      expect(lockedRunning.visualState?.routingLocked).toBe(true);

      // End after 500ms -> settled one-shot with settledSeq increment.
      fakeNow += 500;
      runtime.handleProxyActivity({
        phase: 'end',
        id: 'activity-1',
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
        outcome: 'completed',
      });
      const settled = runtime.getPublicSnapshot();
      expect(settled.visualState?.phase).toBe('settled');
      expect(settled.visualState?.activeCount).toBe(0);
      expect(settled.visualState?.settledSeq).toBe(1);

      // After 850ms -> idle.
      fakeNow += SETTLED_DURATION_MS;
      const idle = runtime.getPublicSnapshot();
      expect(idle.visualState?.phase).toBe('idle');
      expect(idle.visualState?.settledSeq).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('includes hub/contextCompactor.js and hub/hudVisualState.js in REQUIRED_BUILD_FILES (76 entries)', () => {
    expect(REQUIRED_BUILD_FILES).toContain('hub/contextCompactor.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/hudVisualState.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/workbuddyFreeQuota.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/timezone.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/workbuddyProfiles.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/workbuddyAuthService.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/quota/workbuddyJsonlLedger.js');
    expect(REQUIRED_BUILD_FILES).toContain('hub/routingPlan.js');
    expect(REQUIRED_BUILD_FILES.length).toBe(76);
  });
});
