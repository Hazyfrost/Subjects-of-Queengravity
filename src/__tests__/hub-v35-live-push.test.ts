import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

import type { CustomModel } from '../proxy';
import { runCustomModelRequest, stopCustomRequests } from '../proxy/customRequest';
import { stopCleanupInterval } from '../proxy/shared';
import { createHubRuntime, type HubRuntime, type ProxyActivityEvent } from '../hub/index';
import type { HubPublicSnapshot } from '../hub/types';

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const tempDirs: string[] = [];
const servers: http.Server[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(prefix = 'agy-hub-v35-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startServer(handler: http.RequestListener): Promise<{ url: string }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForBroadcast(
  broadcasts: HubPublicSnapshot[],
  predicate: (snapshot: HubPublicSnapshot) => boolean,
  timeoutMs = 2500,
): Promise<HubPublicSnapshot> {
  const existing = broadcasts.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const hit = broadcasts.find(predicate);
      if (hit) {
        clearInterval(timer);
        resolve(hit);
      } else if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        const phases = broadcasts.map((snapshot) => snapshot.visualState?.phase ?? 'none').join(',');
        reject(new Error(`Timed out waiting for hub:state broadcast; phases=[${phases}]`));
      }
    }, 20);
  });
}

function deepseekModel(apiUrl: string): CustomModel {
  return {
    name: `models/${randomUUID()}`,
    displayName: 'deepseek-v35-live',
    description: '',
    provider: 'deepseek',
    apiKey: 'test-key',
    externalModelName: 'deepseek-chat',
    apiUrl,
    apiFormat: 'openai',
    maxRetries: 0,
    fallbackModels: [],
  };
}

afterEach(async () => {
  stopCustomRequests();
  vi.restoreAllMocks();
  while (runtimes.length) {
    const runtime = runtimes.pop()!;
    try {
      await runtime.stop();
    } catch {
      /* ignore */
    }
  }
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

afterAll(stopCleanupInterval);

describe('Contract UI v3.5 Stage 1 — live proxy-to-hub state broadcast', () => {
  it('pushes running -> live tokensPerSec -> settled -> idle broadcasts during a streaming DeepSeek request', async () => {
    const dataDir = makeTempDir();
    const broadcasts: HubPublicSnapshot[] = [];
    const runtime = await createHubRuntime({
      dataDir,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
      onStateBroadcast: (snapshot) => broadcasts.push(snapshot),
    });
    runtimes.push(runtime);

    const upstream = await startServer(async (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const send = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
      send({
        choices: [
          { delta: { content: 'alpha beta gamma delta epsilon zeta eta theta iota kappa ' } },
        ],
      });
      await sleep(300);
      send({
        choices: [
          {
            delta: {
              content: 'lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega ',
            },
          },
        ],
      });
      await sleep(220);
      send({
        choices: [{ delta: { content: 'final' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 48, total_tokens: 168 },
      });
      await sleep(160);
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const model = deepseekModel(upstream.url);
    const proxyServer = await startServer((_req, res) => {
      void runCustomModelRequest(
        res,
        model,
        { contents: [{ role: 'user', parts: [{ text: 'stream live tokens' }] }] },
        true,
        [model],
        false,
        'request',
        (ev) => runtime.reportProxyActivity(ev as unknown as ProxyActivityEvent),
      );
    });

    const responsePromise = fetch(`${proxyServer.url}/v1/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'stream live tokens' }] }],
      }),
    });

    const running = await waitForBroadcast(
      broadcasts,
      (snapshot) =>
        snapshot.visualState?.phase === 'running' &&
        (snapshot.activeSubagents ?? []).some((activity) => activity.status === 'running'),
    );
    const startedActivity = (running.activeSubagents ?? []).find(
      (activity) => activity.status === 'running',
    );
    expect(startedActivity?.providerId).toBe('deepseek');
    expect(startedActivity?.modelId).toBe('deepseek-chat');

    // Throttled streaming flush arrives with live tokensPerSec while the stream is still open.
    const live = await waitForBroadcast(
      broadcasts,
      (snapshot) =>
        snapshot.visualState?.phase === 'running' &&
        (snapshot.tokensPerSec ?? 0) > 0 &&
        (snapshot.activeSubagents ?? []).some(
          (activity) =>
            activity.status === 'running' &&
            (activity.tokensPerSec ?? 0) > 0 &&
            (activity.outputTokens ?? 0) > 0,
        ),
    );
    const liveActivity = (live.activeSubagents ?? []).find(
      (activity) => activity.status === 'running',
    )!;
    expect(live.tokensPerSec).toBeGreaterThan(0);
    expect(liveActivity.outputTokens).toBeGreaterThan(0);
    expect(liveActivity.tokensPerSec).toBeGreaterThan(0);
    expect((live.activeSubagents ?? []).some((activity) => activity.status === 'completed')).toBe(
      false,
    );

    const response = await responsePromise;
    expect(response.status).toBe(200);
    const bodyText = await response.text();
    expect(bodyText).toContain('final');

    // Immediate settled broadcast after a >=400ms run, carrying final token totals.
    const settled = await waitForBroadcast(
      broadcasts,
      (snapshot) => snapshot.visualState?.phase === 'settled',
    );
    expect(settled.visualState?.activeCount).toBe(0);
    const finished = (settled.activeSubagents ?? []).find(
      (activity) => activity.status === 'completed',
    );
    expect(finished).toBeDefined();
    expect(finished?.inputTokens).toBe(120);
    expect(finished?.outputTokens).toBe(48);
    expect(finished?.totalTokens).toBe(168);
    expect(finished?.tokensPerSec ?? 0).toBeGreaterThan(0);

    // Settled is followed automatically by an idle broadcast with no polling/clicking.
    const idle = await waitForBroadcast(
      broadcasts,
      (snapshot) => snapshot.visualState?.phase === 'idle' && snapshot.visualState?.settledSeq === 1,
    );
    expect(idle.visualState?.phase).toBe('idle');
    expect(idle.visualState?.settledSeq).toBe(1);

    const phases = broadcasts.map((snapshot) => snapshot.visualState?.phase);
    const runningIndex = phases.indexOf('running');
    const settledIndex = phases.indexOf('settled');
    const idleIndex = phases.indexOf('idle');
    expect(runningIndex).toBeGreaterThanOrEqual(0);
    expect(settledIndex).toBeGreaterThan(runningIndex);
    expect(idleIndex).toBeGreaterThan(settledIndex);
  });

  it('reports start -> error -> failed end when the upstream fails', async () => {
    const events: Record<string, unknown>[] = [];
    const upstream = await startServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'boom' } }));
    });
    const model = deepseekModel(upstream.url);
    const proxyServer = await startServer((_req, res) => {
      void runCustomModelRequest(
        res,
        model,
        { contents: [{ role: 'user', parts: [{ text: 'fail please' }] }] },
        false,
        [model],
        false,
        'request',
        (ev) => events.push(ev),
      );
    });

    const response = await fetch(`${proxyServer.url}/v1/fail`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'fail please' }] }] }),
    });
    expect(response.status).toBe(500);

    const phases = events.map((event) => event.phase);
    expect(phases[0]).toBe('start');
    expect(phases).toContain('error');
    expect(phases[phases.length - 1]).toBe('end');
    const errorEvent = events.find((event) => event.phase === 'error');
    expect(errorEvent?.error).toMatchObject({ status: 500 });
    const endEvent = events[events.length - 1];
    expect(endEvent.outcome).toBe('failed');
  });
});
