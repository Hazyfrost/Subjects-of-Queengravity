import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as path from 'node:path';
import ts from 'typescript';

const compiled = ts.transpileModule(readFileSync('src/desktop.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;

async function fixture(proxyPort = 50999, lsPort = 54321) {
  const events = new Map<string, (...args: unknown[]) => void>();
  let intercept: (details: { url: string }, callback: ReturnType<typeof vi.fn>) => void;
  const register = vi.fn();
  const stop = vi.fn().mockResolvedValue(undefined);
  const setLanguageServerPortResolver = vi.fn();
  const showErrorBox = vi.fn();
  const loadCustomModels = vi.fn(() => []);
  const setHubHooks = vi.fn();
  const getDeepseekStats = vi.fn();
  const recordExternalDeepseekUsage = vi.fn();
  const setDeepseekMonitorHooks = vi.fn();
  const fakeHub = {
    store: {
      getState: vi.fn(() => ({})),
      getConfigs: vi.fn(() => ({ providers: { version: 1, providers: [] }, tiers: { version: 1, tiers: {} } })),
    },
    handleHttpRequest: vi.fn(),
    bindRuntimePort: vi.fn(),
    reportProxyActivity: vi.fn(),
    broadcastState: vi.fn(),
  };
  const initHubRuntime = vi.fn().mockResolvedValue(fakeHub);
  const getHubRuntime = vi.fn(() => fakeHub);
  const stopHubRuntime = vi.fn().mockResolvedValue(undefined);
  const evaluateNativeSubagentPolicy = vi.fn(() => ({ allowed: true }));
  const resolveNativeSubagentToCustomModel = vi.fn(() => ({ allowed: true, source: 'passthrough' }));
  const exported: { install?: (getPort: () => number) => void } = {};
  const dependencies = {
    electron: {
      app: {
        whenReady: () => Promise.resolve(),
        on: (name, fn) => events.set(name, fn),
        getPath: () => '/tmp/home',
      },
      BrowserWindow: { getAllWindows: () => [] },
      session: { defaultSession: { webRequest: { onBeforeRequest: (fn) => (intercept = fn) } } },
      dialog: { showErrorBox },
    },
    'node:path': path,
    './customIpc': { registerCustomModelHandlers: register },
    './proxy': {
      getProxyPort: () => proxyPort,
      stopProxy: stop,
      setLanguageServerPortResolver,
      loadCustomModels,
      setHubHooks,
    },
    './proxy/deepseekMonitor': { getDeepseekStats, recordExternalDeepseekUsage, setDeepseekMonitorHooks },
    './hub/index': { initHubRuntime, getHubRuntime, stopHubRuntime },
    './hub/nativeSubagentRouter': { resolveNativeSubagentToCustomModel },
    './hub/policyGuard': { evaluateNativeSubagentPolicy },
  };
  runInNewContext(compiled, { exports: exported, require: (name) => dependencies[name], URL, console });
  exported.install!(() => lsPort);
  exported.install!(() => lsPort);
  await Promise.resolve();
  return {
    events,
    register,
    stop,
    setLanguageServerPortResolver,
    showErrorBox,
    loadCustomModels,
    setHubHooks,
    getDeepseekStats,
    recordExternalDeepseekUsage,
    setDeepseekMonitorHooks,
    fakeHub,
    initHubRuntime,
    getHubRuntime,
    stopHubRuntime,
    evaluateNativeSubagentPolicy,
    resolveNativeSubagentToCustomModel,
    request(url: string) {
      const callback = vi.fn();
      intercept!({ url }, callback);
      expect(callback).toHaveBeenCalledTimes(1);
      return callback.mock.calls[0][0];
    },
  };
}

describe('additive desktop integration', () => {
  const route = '/exa.language_server_pb.LanguageServerService/';

  it('registers only once, redirects local model lists and leaves generation to the LS', async () => {
    const f = await fixture();
    expect(f.register).toHaveBeenCalledTimes(1);
    expect(f.setLanguageServerPortResolver).toHaveBeenCalledTimes(1);
    expect(f.setLanguageServerPortResolver.mock.calls[0][0]()).toBe(54321);
    const url = `https://127.0.0.1:54321${route}GetAvailableModels`;
    expect(f.request(url)).toEqual({
      redirectURL: `http://127.0.0.1:50999/GetAvailableModels?ls=${encodeURIComponent(url)}`,
    });
    expect(f.request(`https://127.0.0.1:54321${route}SetCloudCodeURL`)).toEqual({ cancel: true });
    expect(f.request(`https://127.0.0.1:54321${route}GenerateContent`)).toEqual({});
  });

  it('initializes the hub runtime and hooks exactly once on install', async () => {
    const f = await fixture();
    expect(f.initHubRuntime).toHaveBeenCalledTimes(1);
    expect(f.initHubRuntime.mock.calls[0][0]).toMatchObject({
      dataDir: path.join('/tmp/home', '.gemini', 'antigravity'),
      loadCustomModels: f.loadCustomModels,
      getDeepseekStats: f.getDeepseekStats,
      onStateBroadcast: expect.any(Function),
      onFlashBroadcast: expect.any(Function),
    });
    expect(f.setHubHooks).toHaveBeenCalledTimes(1);
    expect(f.setHubHooks.mock.calls[0][0]).toMatchObject({
      handleHttpRequest: expect.any(Function),
      onPortBound: expect.any(Function),
      onProxyStop: expect.any(Function),
      evaluateNativeSubagent: expect.any(Function),
      reportProxyActivity: expect.any(Function),
    });
    const hooks = f.setHubHooks.mock.calls[0][0] as {
      reportProxyActivity: (ev: Record<string, unknown>) => void;
    };
    hooks.reportProxyActivity({
      phase: 'start',
      id: 'req-1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    expect(f.fakeHub.reportProxyActivity).toHaveBeenCalledWith({
      phase: 'start',
      id: 'req-1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    expect(f.setDeepseekMonitorHooks).toHaveBeenCalledWith({ onUpdate: expect.any(Function) });
    const monitorHooks = f.setDeepseekMonitorHooks.mock.calls[0][0] as { onUpdate: () => void };
    monitorHooks.onUpdate();
    expect(f.fakeHub.broadcastState).toHaveBeenCalledTimes(1);
  });

  it('resolves native subagent selectors through the Hub when custom models are supplied', async () => {
    const f = await fixture();
    const hooks = f.setHubHooks.mock.calls[0][0] as {
      evaluateNativeSubagent: (selector: string, meta?: Record<string, unknown>) => unknown;
    };
    const customModels = [{ name: 'custom-a' }];
    expect(hooks.evaluateNativeSubagent('flash', { typeName: 'research', role: 'Researcher', customModels })).toEqual({
      allowed: true,
      source: 'passthrough',
    });
    expect(f.resolveNativeSubagentToCustomModel).toHaveBeenCalledWith({
      state: {},
      configs: { providers: { version: 1, providers: [] }, tiers: { version: 1, tiers: {} } },
      customModels,
      selector: 'flash',
      typeName: 'research',
      role: 'Researcher',
      preferredDeepseek: undefined,
    });
    // Without custom models the hook stays on the light policy-guard path.
    expect(hooks.evaluateNativeSubagent('inherit', { typeName: 'self' })).toEqual({ allowed: true });
    expect(f.evaluateNativeSubagentPolicy).toHaveBeenCalledWith({}, 'self');
  });

  it.each([
    'https://example.com:54321',
    'https://127.0.0.1:11111',
    'http://127.0.0.1:50999',
    'https://localhost.evil.example:54321',
  ])('does not intercept other origins: %s', async (origin) => {
    const f = await fixture();
    expect(f.request(`${origin}${route}GetAvailableModels`)).toEqual({});
    expect(f.request(`${origin}${route}SetCloudCodeURL`)).toEqual({});
  });

  it.each([
    [0, 54321],
    [50999, 0],
  ])('passes through without both local services (proxy %s, LS %s)', async (proxy, ls) => {
    const f = await fixture(proxy, ls);
    expect(f.request(`https://127.0.0.1:54321${route}SetCloudCodeURL`)).toEqual({});
  });

  it('closes its proxy and hub runtime on exit', async () => {
    const f = await fixture();
    f.events.get('will-quit')!();
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.stopHubRuntime).toHaveBeenCalledTimes(1);
  });

  it('reports document load failures while ignoring subframes and canceled navigation', async () => {
    const f = await fixture();
    const events = new Map<string, (...args: unknown[]) => void>();
    f.events.get('browser-window-created')!(
      {},
      {
        isDestroyed: () => false,
        webContents: { on: (name, callback) => events.set(name, callback) },
      },
    );
    const onFailed = events.get('did-fail-load')!;
    onFailed({}, -3, 'ERR_ABORTED', '', true);
    onFailed({}, -202, 'ERR_CERT_AUTHORITY_INVALID', '', false);
    expect(f.showErrorBox).not.toHaveBeenCalled();
    onFailed({}, -202, 'ERR_CERT_AUTHORITY_INVALID', '', true);
    expect(f.showErrorBox).toHaveBeenCalledWith(
      'Antigravity could not load',
      expect.stringContaining('ERR_CERT_AUTHORITY_INVALID'),
    );
  });
});
