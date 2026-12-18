import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import { HubAnalyticsStore } from '../hub/analytics';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { SnapshotFingerprint, SubagentTelemetry, TimeValueRingBuffer } from '../hub/telemetry';
import type { HubLiveDelta, HubPublicSnapshot } from '../hub/types';

vi.mock('electron-log', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(prefix = 'agy-zero-alloc-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startRuntime(callbacks: {
  onStateBroadcast?: (snapshot: HubPublicSnapshot) => void;
  onLiveDeltaBroadcast?: (delta: HubLiveDelta) => void;
} = {}): Promise<HubRuntime> {
  const runtime = await createHubRuntime({
    dataDir: makeTempDir(),
    port: 0,
    host: '127.0.0.1',
    cliReady: false,
    watch: false,
    env: {} as NodeJS.ProcessEnv,
    loadCustomModels: () => [],
    ...(callbacks.onStateBroadcast ? { onStateBroadcast: callbacks.onStateBroadcast } : {}),
    ...(callbacks.onLiveDeltaBroadcast
      ? { onLiveDeltaBroadcast: callbacks.onLiveDeltaBroadcast }
      : {}),
  });
  runtimes.push(runtime);
  return runtime;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (runtimes.length) {
    const runtime = runtimes.pop()!;
    try {
      await runtime.stop();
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
});

describe('zero-allocation telemetry rings and fingerprint', () => {
  it('bounds ring buffer capacity, preserves FIFO ordering, and prunes by cutoff', () => {
    const ring = new TimeValueRingBuffer(4);
    for (let i = 0; i < 3; i += 1) ring.push(1000 + i * 100, i + 1);
    expect(ring.count).toBe(3);
    ring.prune(1100);
    expect(ring.count).toBe(1);
    expect(ring.timeAt(0)).toBe(1200);
    expect(ring.valueAt(0)).toBe(3);
    ring.push(1300, 4);
    ring.push(1400, 5);
    ring.push(1500, 6);
    expect(ring.count).toBe(4);
    ring.push(1600, 7);
    expect(ring.count).toBe(4);
    for (let i = 0; i < 5000; i += 1) ring.push(2000 + i, 1);
    expect(ring.count).toBe(4);
    expect(ring.capacity).toBe(4);
    let sum = 0;
    let previous = -Infinity;
    for (let i = 0; i < ring.count; i += 1) {
      expect(ring.timeAt(i)).toBeGreaterThan(previous);
      previous = ring.timeAt(i);
      sum += ring.valueAt(i);
    }
    expect(ring.timeAt(0)).toBe(6996);
    expect(ring.timeAt(3)).toBe(6999);
    expect(sum).toBe(4);
    expect(ring.sumValues()).toBe(4);
    ring.prune(6998);
    expect(ring.count).toBe(1);
    expect(ring.timeAt(0)).toBe(6999);
    ring.clear();
    expect(ring.count).toBe(0);
    expect(ring.sumValues()).toBe(0);
  });

  it('keeps telemetry speed windows bounded and decays to zero after the window', () => {
    let now = 1_000_000;
    const telemetry = new SubagentTelemetry({ now: () => now });
    telemetry.beginActivity({
      id: 'a',
      source: 'native_subagent',
      providerId: 'deepseek',
      modelId: 'm',
    });
    for (let i = 0; i < 2000; i += 1) {
      now += 10;
      telemetry.updateActivity('a', { outputTokens: 2, totalTokens: 2, tokensPerSec: 0 });
    }
    const activeSnap = telemetry.getSnapshot(now);
    expect(activeSnap.activeSubagents).toHaveLength(1);
    expect(activeSnap.tokensPerSec).toBeGreaterThan(0);
    expect(Number.isFinite(activeSnap.tokensPerSec)).toBe(true);
    now += 60_000;
    const decayed = telemetry.getSnapshot(now);
    expect(decayed.tokensPerSec).toBe(0);
  });

  it('streams equal content to equal fingerprints without JSON.stringify and detects changes', () => {
    const hasher = new SnapshotFingerprint();
    const left = { version: 1, state: { x: 1, y: 'z' }, list: [1, 2, { a: true }] };
    const right = { version: 1, state: { x: 1, y: 'z', ignored: undefined }, list: [1, 2, { a: true }] };
    const leftDigest = hasher.digest(left);
    expect(hasher.digest(right)).toBe(leftDigest);
    expect(hasher.digest({ ...right, state: { ...right.state, x: 2 } })).not.toBe(leftDigest);
    const excludedA = new SnapshotFingerprint();
    const excludedB = new SnapshotFingerprint();
    expect(excludedA.digest({ revision: 1, value: 'same' }, 'revision')).toBe(
      excludedB.digest({ revision: 99, value: 'same' }, 'revision'),
    );
    const first = new SnapshotFingerprint();
    first.writeObjectExcludingKey(left, 'revision');
    const firstPair = [first.first, first.second];
    first.writeObjectExcludingKey(left, 'revision');
    expect([first.first, first.second]).toEqual(firstPair);
  });

  it('caches analytics window/daily stats until record changes or the day rolls', () => {
    const store = new HubAnalyticsStore(makeTempDir());
    const now = Date.UTC(2026, 11, 15, 4, 0);
    const options = { currencyByProvider: { deepseek: 'CNY' }, providerIds: ['deepseek'] };
    const statsA = store.getWindowStats(now, options);
    const statsB = store.getWindowStats(now, options);
    expect(statsB).toBe(statsA);
    const dailyA = store.getProviderDailyStats(now);
    expect(store.getProviderDailyStats(now)).toBe(dailyA);
    store.record({
      providerId: 'deepseek',
      timestamp: now - 1000,
      inputTokens: 100,
      outputTokens: 50,
      cacheHitTokens: 40,
      cacheMissTokens: 60,
      requests: 1,
    });
    const dailyB = store.getProviderDailyStats(now);
    expect(dailyB).not.toBe(dailyA);
    expect(dailyB.deepseek?.todayTokens).toBe(150);
    const statsC = store.getWindowStats(now, options);
    expect(statsC).not.toBe(statsA);
    expect(store.getWindowStats(now, options)).toBe(statsC);
    const nextDay = now + 24 * 60 * 60 * 1000;
    expect(store.getWindowStats(nextDay, options)).not.toBe(statsC);
  });
});

describe('hub snapshot fingerprint and live delta channel', () => {
  it('builds snapshots without JSON.stringify and bumps revision only on change', async () => {
    const runtime = await startRuntime();
    const first = runtime.getPublicSnapshot();
    const spy = vi.spyOn(JSON, 'stringify');
    const second = runtime.getPublicSnapshot();
    expect(spy).not.toHaveBeenCalled();
    expect(second.revision).toBe(first.revision);
    expect(second.version).toBe(1);
    runtime.store.setRouting({ allowAgentPickEngine: false });
    spy.mockClear();
    const changed = runtime.getPublicSnapshot();
    expect(changed.revision).toBeGreaterThan(second.revision);
    expect(spy).not.toHaveBeenCalled();
    const again = runtime.getPublicSnapshot();
    expect(again.revision).toBe(changed.revision);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('emits changed-only deltas with monotonic revisions and keeps full snapshot fallback', async () => {
    const snapshots: HubPublicSnapshot[] = [];
    const deltas: HubLiveDelta[] = [];
    const runtime = await startRuntime({
      onStateBroadcast: (snapshot) => snapshots.push(snapshot),
      onLiveDeltaBroadcast: (delta) => deltas.push(delta),
    });
    runtime.broadcastState(true);
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    const initialSnapshot = snapshots[snapshots.length - 1]!;
    const initialDelta = deltas[deltas.length - 1]!;
    const baseDeltaRevision = initialDelta.revision;
    const baseDeltaCount = deltas.length;
    expect(initialSnapshot.version).toBe(1);
    expect(initialSnapshot.state).toBeDefined();
    expect(Array.isArray(initialSnapshot.providers)).toBe(true);
    expect(initialSnapshot.tiers).toBeDefined();
    expect(typeof initialSnapshot.cliReady).toBe('boolean');
    expect(initialSnapshot.providerStats).toBeDefined();
    expect(initialSnapshot.windowStats).toBeDefined();
    expect(initialSnapshot.visualState).toBeDefined();
    expect(initialDelta.version).toBe(1);
    expect(initialDelta.revision).toBeGreaterThanOrEqual(1);
    expect(initialDelta.snapshotRevision).toBe(initialSnapshot.revision);
    expect(initialDelta.phase).toBe(initialSnapshot.visualState?.phase);
    expect(initialDelta.activeCount).toBe(0);
    expect(initialDelta.visualState?.phase).toBe(initialSnapshot.visualState?.phase);

    const snapshotsBeforeUnchanged = snapshots.length;
    runtime.broadcastState(true);
    expect(snapshots.length).toBe(snapshotsBeforeUnchanged + 1);
    expect(snapshots[snapshots.length - 1]!.revision).toBe(initialSnapshot.revision);
    expect(deltas.length).toBe(baseDeltaCount);

    runtime.store.setRouting({ allowAgentPickEngine: false });
    runtime.broadcastState(true);
    expect(deltas.length).toBe(baseDeltaCount + 1);
    const routingSnapshot = snapshots[snapshots.length - 1]!;
    const routingDelta = deltas[deltas.length - 1]!;
    expect(routingDelta.revision).toBe(baseDeltaRevision + 1);
    expect(routingDelta.snapshotRevision).toBe(routingSnapshot.revision);
    expect(routingDelta.routingLocked).toBe(true);
    expect(routingDelta.visualState?.routingLocked).toBe(true);
    expect(routingDelta.phase).toBeUndefined();
    expect(routingDelta.activeCount).toBeUndefined();
    expect(routingDelta.providerStats).toBeUndefined();
    expect(routingDelta.activeSubagents).toBeUndefined();
    expect(routingDelta.tasks).toBeUndefined();
    expect(routingDelta.tokensPerSec).toBeUndefined();
    expect(routingSnapshot.revision).toBeGreaterThan(initialSnapshot.revision);

    runtime.handleProxyActivity({
      phase: 'start',
      id: 'job-live-1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      source: 'native_subagent',
    });
    expect(deltas.length).toBe(baseDeltaCount + 2);
    const activitySnapshot = snapshots[snapshots.length - 1]!;
    const activityDelta = deltas[deltas.length - 1]!;
    expect(activityDelta.revision).toBe(routingDelta.revision + 1);
    expect(activityDelta.snapshotRevision).toBe(activitySnapshot.revision);
    expect(activityDelta.phase).toBe('running');
    expect(activityDelta.activeCount).toBe(1);
    expect(activityDelta.visualState?.phase).toBe('running');
    expect(activityDelta.activeSubagents).toHaveLength(1);
    expect(activityDelta.activeSubagents?.[0]?.id).toBe('job-live-1');
    expect(activityDelta.providerStats?.deepseek).toBeDefined();
    expect(activityDelta.providerStats?.deepseek?.activeCount).toBe(1);
    expect(Object.keys(activityDelta.providerStats ?? {})).toEqual(['deepseek']);
    expect(activitySnapshot.visualState?.phase).toBe('running');
    expect(activitySnapshot.activeSubagents).toHaveLength(1);
    expect(activitySnapshot.providerStats).toBeDefined();
    expect(activitySnapshot.windowStats).toBeDefined();
    expect(activitySnapshot.state.tasks).toBeDefined();
  });

  it('supports a live-delta-only sink without onStateBroadcast', async () => {
    const deltas: HubLiveDelta[] = [];
    const runtime = await startRuntime({
      onLiveDeltaBroadcast: (delta) => deltas.push(delta),
    });
    runtime.broadcastState(true);
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    expect(deltas[0]!.version).toBe(1);
    expect(deltas[0]!.revision).toBeGreaterThanOrEqual(1);
  });
});

describe('desktop live-delta IPC and preload additive API', () => {
  it('broadcasts hub:live-delta only to active windows and flushes full hub:state on focus', async () => {
    const desktopSource = fs.readFileSync(path.resolve('src/desktop.ts'), 'utf8');
    const compiled = ts.transpileModule(desktopSource, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const makeWindow = (focused: boolean, visible: boolean) => {
      const sent: Array<[string, unknown]> = [];
      const focusListeners: Array<() => void> = [];
      let focusedNow = focused;
      let visibleNow = visible;
      return {
        sent,
        focusListeners,
        setFocused(value: boolean) {
          focusedNow = value;
        },
        setVisible(value: boolean) {
          visibleNow = value;
        },
        isDestroyed: () => false,
        isVisible: () => visibleNow,
        isFocused: () => focusedNow,
        webContents: {
          isDestroyed: () => false,
          send: (channel: string, payload: unknown) => {
            sent.push([channel, payload]);
          },
        },
        on: (event: 'focus', listener: () => void) => {
          if (event === 'focus') focusListeners.push(listener);
        },
      };
    };
    const activeWindow = makeWindow(true, true);
    const backgroundWindow = makeWindow(false, true);
    const hiddenWindow = makeWindow(true, false);
    const windows = [activeWindow, backgroundWindow, hiddenWindow];
    let hubOptions: Record<string, unknown> = {};
    const fakeHub = {
      store: { getState: vi.fn(() => ({})), getConfigs: vi.fn(() => ({})) },
      handleHttpRequest: vi.fn(),
      bindRuntimePort: vi.fn(),
      reportProxyActivity: vi.fn(),
      broadcastState: vi.fn(),
    };
    const initHubRuntime = vi.fn((options: Record<string, unknown>) => {
      hubOptions = options;
      return Promise.resolve(fakeHub);
    });
    const getHubRuntime = vi.fn(() => fakeHub);
    const stopHubRuntime = vi.fn().mockResolvedValue(undefined);
    const dependencies: Record<string, unknown> = {
      electron: {
        app: {
          whenReady: () => Promise.resolve(),
          on: vi.fn(),
          getPath: () => '/tmp/home',
        },
        BrowserWindow: { getAllWindows: () => windows },
        session: { defaultSession: { webRequest: { onBeforeRequest: vi.fn() } } },
        dialog: { showErrorBox: vi.fn() },
      },
      'node:path': path,
      './customIpc': { registerCustomModelHandlers: vi.fn() },
      './proxy': {
        getProxyPort: () => 0,
        stopProxy: vi.fn().mockResolvedValue(undefined),
        setLanguageServerPortResolver: vi.fn(),
        loadCustomModels: vi.fn(() => []),
        setHubHooks: vi.fn(),
      },
      './proxy/deepseekMonitor': {
        getDeepseekStats: vi.fn(),
        recordExternalDeepseekUsage: vi.fn(),
        setDeepseekMonitorHooks: vi.fn(),
      },
      './hub/index': { initHubRuntime, getHubRuntime, stopHubRuntime },
      './hub/nativeSubagentRouter': { resolveNativeSubagentToCustomModel: vi.fn() },
      './hub/policyGuard': { evaluateNativeSubagentPolicy: vi.fn() },
    };
    const exported: { install?: (getPort: () => number) => void } = {};
    runInNewContext(compiled, {
      exports: exported,
      require: (name: string) => dependencies[name],
      URL,
      console,
    });
    exported.install!(() => 54321);
    await Promise.resolve();
    expect(initHubRuntime).toHaveBeenCalledTimes(1);

    const onStateBroadcast = hubOptions.onStateBroadcast as (snapshot: unknown) => void;
    const onLiveDeltaBroadcast = hubOptions.onLiveDeltaBroadcast as (delta: unknown) => void;
    expect(typeof onStateBroadcast).toBe('function');
    expect(typeof onLiveDeltaBroadcast).toBe('function');
    const snapshot = { version: 1, revision: 7, state: {}, providers: [] };
    onStateBroadcast(snapshot);
    expect(activeWindow.sent).toEqual([['hub:state', snapshot]]);
    expect(backgroundWindow.sent).toEqual([]);
    expect(hiddenWindow.sent).toEqual([]);

    const delta = { version: 1, revision: 3, snapshotRevision: 7, phase: 'running' };
    onLiveDeltaBroadcast(delta);
    expect(activeWindow.sent[activeWindow.sent.length - 1]).toEqual(['hub:live-delta', delta]);
    expect(backgroundWindow.sent).toEqual([]);
    expect(hiddenWindow.sent).toEqual([]);

    backgroundWindow.setFocused(true);
    for (const listener of backgroundWindow.focusListeners) listener();
    expect(backgroundWindow.sent).toEqual([['hub:state', snapshot]]);
    hiddenWindow.setVisible(true);
    hiddenWindow.setFocused(true);
    for (const listener of hiddenWindow.focusListeners) listener();
    expect(hiddenWindow.sent).toEqual([['hub:state', snapshot]]);
  });

  it('exposes additive window.__agyHubPreload.onHubLiveDelta and cleans up listeners', () => {
    const preloadSource = fs.readFileSync(path.resolve('src/customPreload.ts'), 'utf8');
    const compiled = ts.transpileModule(preloadSource, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const loadPreload = (ipc: Record<string, unknown>) => {
      const windowObj: Record<string, unknown> = {
        location: { href: 'http://localhost:54321/', pathname: '/', hash: '' },
        fetch: vi.fn(),
        addEventListener: (name: string, _callback: () => void) => {
          void name;
        },
      };
      runInNewContext(compiled, {
        exports: {},
        require: (id: string) => {
          if (id !== 'electron') throw new Error(`Unexpected preload dependency: ${id}`);
          return {
            contextBridge: { exposeInMainWorld: vi.fn() },
            ipcRenderer: ipc,
            webFrame: {},
          };
        },
        window: windowObj,
        document: { querySelectorAll: () => [], getElementById: () => null },
        location: windowObj.location,
        setInterval: vi.fn(),
        XMLHttpRequest: class {},
        URL,
        Request,
        Response,
        console,
      });
      return windowObj;
    };

    const handlers = new Map<string, (...args: unknown[]) => void>();
    const on = vi.fn((channel: string, handler: (...args: unknown[]) => void) => {
      handlers.set(channel, handler);
    });
    const removeListener = vi.fn((channel: string, handler: (...args: unknown[]) => void) => {
      if (handlers.get(channel) === handler) handlers.delete(channel);
    });
    const windowObj = loadPreload({ invoke: vi.fn(), on, removeListener });
    const api = windowObj.__agyHubPreload as {
      onHubLiveDelta: (listener: (delta: unknown) => void) => () => void;
    };
    expect(typeof api.onHubLiveDelta).toBe('function');
    const seen1: unknown[] = [];
    const seen2: unknown[] = [];
    const off1 = api.onHubLiveDelta((delta) => seen1.push(delta));
    const off2 = api.onHubLiveDelta((delta) => {
      seen2.push(delta);
    });
    expect(on).toHaveBeenCalledTimes(1);
    expect(on.mock.calls[0]![0]).toBe('hub:live-delta');
    const handler = handlers.get('hub:live-delta')!;
    expect(typeof handler).toBe('function');
    const first = { version: 1, revision: 1, phase: 'running' };
    const second = { version: 1, revision: 2, phase: 'idle' };
    const third = { version: 1, revision: 3, phase: 'idle' };
    handler({ sender: {} }, first);
    handler(second);
    expect(seen1).toEqual([first, second]);
    expect(seen2).toEqual([first, second]);
    off1();
    handler({}, third);
    expect(seen1).toEqual([first, second]);
    expect(seen2).toEqual([first, second, third]);
    expect(removeListener).not.toHaveBeenCalled();
    off2();
    expect(removeListener).toHaveBeenCalledWith('hub:live-delta', handler);
    off2();
    expect(removeListener).toHaveBeenCalledTimes(1);

    const throwing: unknown[] = [];
    const offThrow = api.onHubLiveDelta(() => {
      throw new Error('boom');
    });
    const off3 = api.onHubLiveDelta((delta) => throwing.push(delta));
    expect(on).toHaveBeenCalledTimes(2);
    handlers.get('hub:live-delta')!({}, { version: 1, revision: 4 });
    expect(throwing).toEqual([{ version: 1, revision: 4 }]);
    offThrow();
    off3();

    const legacyWindow = loadPreload({ invoke: vi.fn() });
    const legacyApi = legacyWindow.__agyHubPreload as {
      onHubLiveDelta: (listener: (delta: unknown) => void) => () => void;
    };
    const offLegacy = legacyApi.onHubLiveDelta(() => undefined);
    expect(() => offLegacy()).not.toThrow();
  });
});
