/**
 * Contract UI v3.6 Stage 2 (§2.1–§2.4) tests:
 *  - WorkBuddy Desktop bundled CLI auto-detection + interactive node login
 *  - DeepSeek forced balance refresh, state sync & strictly < 10 CNY red alert
 *  - Capsule slotHtml fresh balance priority
 *  - Provider name immediately right of icon & compression history badge
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import ts from 'typescript';
import type * as cp from 'node:child_process';

import {
  launchWorkbuddySilentLogin,
  resolveCliBinary,
  resolveCodebuddyBinary,
  runCliSubagentTask,
  type ResolvedCliBinary,
} from '../hub/drivers/cliSubagent';
import { createHubRuntime, type HubRuntime } from '../hub/index';
import { isWorkbuddyAuthLoggedIn, reconcileWorkbuddyAuthForProfile } from '../hub/workbuddyProfiles';
import { deriveHudVisualTelemetry, type HudVisualSnapshot } from '../hub/hudVisualState';
import type { HubPublicSnapshot as HubPublicSnapshotForRuntime } from '../hub/types';
import { fallbackVisualState } from '../hud/types';
import type {
  HubPublicSnapshot,
  Stats,
  TaskSnapshot,
  VisibleProviderSummary,
} from '../hud/types';
import { renderCapsule } from '../hud/capsuleView';
import { HUD_CSS } from '../hud/styles';
import {
  renderCapabilityCard,
  renderDeepseekCard,
  renderProviderList,
} from '../hud/providerCards';
import { renderOverviewPanel } from '../hud/overviewPanel';
import { renderTaskDrawer } from '../hud/taskDrawer';

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

afterEach(async () => {
  while (runtimes.length) {
    const rt = runtimes.pop()!;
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

/* ------------------------------------------------------------------ */
/* §2.1 WorkBuddy bundled desktop CLI detection & login                */
/* ------------------------------------------------------------------ */

function makeWinFs(files: string[], dirs: Record<string, string[]>) {
  const normalizedFiles = new Set(files.map((f) => path.win32.normalize(f)));
  const dirMap = new Map(
    Object.entries(dirs).map(([k, v]) => [path.win32.normalize(k), v]),
  );
  const existsSync = ((p: fs.PathLike) =>
    normalizedFiles.has(path.win32.normalize(String(p)))) as typeof fs.existsSync;
  const readdirSync = ((p: fs.PathLike) => {
    const entries = dirMap.get(path.win32.normalize(String(p)));
    if (!entries) {
      const err = new Error(`ENOENT: ${String(p)}`) as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }
    return entries;
  }) as typeof fs.readdirSync;
  const readFileSync = (() => '#!/usr/bin/env node\n') as unknown as typeof fs.readFileSync;
  return { existsSync, readdirSync, readFileSync };
}

interface FakeChildProcess extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
}

function createFakeChild(pid = 9001): FakeChildProcess {
  const child = new EventEmitter() as FakeChildProcess;
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

describe('§2.1 WorkBuddy bundled desktop CLI resolution & login', () => {
  it('detects the highest semver WorkBuddy Desktop bundled CLI and resolves node.exe from PATH', () => {
    const cliLatest =
      'C:\\Program Files\\WorkBuddyAI\\versions\\3.10.0\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy';
    const cliLatestDist =
      'C:\\Program Files\\WorkBuddyAI\\versions\\3.10.0\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy';
    const cliOlder =
      'C:\\Program Files\\WorkBuddyAI\\versions\\3.9.0\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy';
    const cliOlderDist =
      'C:\\Program Files\\WorkBuddyAI\\versions\\3.9.0\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy';
    const versionsDir = 'C:\\Program Files\\WorkBuddyAI\\versions';
    const nodeOnPath = 'C:\\Tools\\node\\node.exe';
    const fsMock = makeWinFs(
      [cliLatest, cliLatestDist, cliOlder, cliOlderDist, nodeOnPath],
      { [versionsDir]: ['3.9.0', '3.10.0', '3.2.0', 'not-semver'] },
    );

    const resolved = resolveCliBinary({
      env: { PATH: 'C:\\Tools\\node;C:\\Windows', ProgramFiles: 'C:\\Program Files' },
      platform: 'win32',
      existsSync: fsMock.existsSync,
      readdirSync: fsMock.readdirSync,
      readFileSync: fsMock.readFileSync,
    });

    expect(resolved.available).toBe(true);
    expect(resolved.source).toBe('workbuddy_desktop');
    expect(resolved.version).toBe('3.10.0');
    expect(resolved.entryJs).toBe(cliLatest);
    expect(resolved.command).toBe(nodeOnPath);
    expect(resolved.nodePath).toBe(nodeOnPath);
    expect(resolved.spawnEnv).toBeUndefined();

    // Backward-compatible alias resolves identically.
    const alias = resolveCodebuddyBinary({
      env: { PATH: 'C:\\Tools\\node', ProgramFiles: 'C:\\Program Files' },
      platform: 'win32',
      existsSync: fsMock.existsSync,
      readdirSync: fsMock.readdirSync,
      readFileSync: fsMock.readFileSync,
    });
    expect(alias).toEqual(resolved);
  });

  it('checks ProgramFiles(x86) and LOCALAPPDATA\\Programs fallbacks and C:\\Program Files\\nodejs\\node.exe', () => {
    const cli86 =
      'D:\\PF86\\WorkBuddyAI\\versions\\2.4.0\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy';
    const cli86Dist =
      'D:\\PF86\\WorkBuddyAI\\versions\\2.4.0\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy';
    const nodePf = 'C:\\Program Files\\nodejs\\node.exe';
    const fs86 = makeWinFs(
      [cli86, cli86Dist, nodePf],
      { 'D:\\PF86\\WorkBuddyAI\\versions': ['2.4.0', '2.3.9'] },
    );

    const fromPf86 = resolveCliBinary({
      env: { PATH: 'C:\\empty', ProgramFiles: 'C:\\PFEmpty', 'ProgramFiles(x86)': 'D:\\PF86' },
      platform: 'win32',
      existsSync: fs86.existsSync,
      readdirSync: fs86.readdirSync,
      readFileSync: fs86.readFileSync,
    });
    expect(fromPf86.available).toBe(true);
    expect(fromPf86.entryJs).toBe(cli86);
    expect(fromPf86.command).toBe(nodePf);
    expect(fromPf86.nodePath).toBe(nodePf);

    const cliLocal =
      'C:\\Users\\Test\\AppData\\Local\\Programs\\WorkBuddyAI\\versions\\4.0.0\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy';
    const cliLocalDist =
      'C:\\Users\\Test\\AppData\\Local\\Programs\\WorkBuddyAI\\versions\\4.0.0\\resources\\app.asar.unpacked\\cli\\dist\\codebuddy';
    const fsLocal = makeWinFs(
      [cliLocal, cliLocalDist],
      { 'C:\\Users\\Test\\AppData\\Local\\Programs\\WorkBuddyAI\\versions': ['4.0.0'] },
    );

    const fromLocal = resolveCliBinary({
      env: {
        PATH: 'C:\\empty',
        ProgramFiles: 'C:\\PFEmpty',
        'ProgramFiles(x86)': 'D:\\PF86Empty',
        LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
      },
      platform: 'win32',
      existsSync: fsLocal.existsSync,
      readdirSync: fsLocal.readdirSync,
      readFileSync: fsLocal.readFileSync,
      execPath: 'C:\\Apps\\Antigravity.exe',
      isElectron: true,
    });
    expect(fromLocal.available).toBe(true);
    expect(fromLocal.entryJs).toBe(cliLocal);
    expect(fromLocal.command).toBe('C:\\Apps\\Antigravity.exe');
    expect(fromLocal.nodePath).toBe('C:\\Apps\\Antigravity.exe');
    expect(fromLocal.spawnEnv).toEqual({ ELECTRON_RUN_AS_NODE: '1' });
  });

  it('spawns the bundled codebuddy script through the resolved Node runtime with Electron env', async () => {
    const child = createFakeChild();
    let capturedCmd = '';
    let capturedArgs: string[] = [];
    let capturedOpts: cp.SpawnOptions | undefined;

    const spawnImpl = ((cmd: string, args: string[], opts: cp.SpawnOptions) => {
      capturedCmd = cmd;
      capturedArgs = args;
      capturedOpts = opts;
      queueMicrotask(() => {
        child.stdout.write(
          JSON.stringify({ type: 'result', session_id: 's-bundled', result: 'Bundled CLI ok' }) + '\n',
        );
        child.stdout.end();
        child.emit('close', 0);
      });
      return child as unknown as cp.ChildProcess;
    }) as unknown as typeof cp.spawn;

    const script =
      'C:\\Program Files\\WorkBuddyAI\\versions\\3.10.0\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy';
    const binary: ResolvedCliBinary = {
      available: true,
      command: 'C:\\Apps\\Antigravity.exe',
      nodePath: 'C:\\Apps\\Antigravity.exe',
      entryJs: script,
      source: 'workbuddy_desktop',
      version: '3.10.0',
      spawnEnv: { ELECTRON_RUN_AS_NODE: '1' },
    };

    const result = await runCliSubagentTask({
      prompt: 'Run bundled CLI task',
      binary,
      spawnImpl,
    });

    expect(capturedCmd).toBe('C:\\Apps\\Antigravity.exe');
    expect(capturedArgs[0]).toBe(script);
    expect(capturedArgs).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--max-turns', '12']));
    expect(capturedOpts?.windowsHide).toBe(true);
    expect(capturedOpts?.env?.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(result.text).toBe('Bundled CLI ok');
  });

  const customIpcSource = fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8');
  const customIpcCompiled = ts.transpileModule(customIpcSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;

  function loadCustomIpc(opts: {
    cliBin?: ResolvedCliBinary;
    hub?: any;
    getDeepseekStats?: () => unknown;
    refreshDeepseekBalance?: (...args: unknown[]) => Promise<unknown>;
  }) {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const openExternal = vi.fn(async () => undefined);
    const spawnedChildren: Array<EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; kill: ReturnType<typeof vi.fn>; unref: ReturnType<typeof vi.fn> }> = [];
    const spawn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        stdin: new PassThrough(),
        kill: vi.fn(),
        unref: vi.fn(),
      });
      spawnedChildren.push(child);
      return child;
    });
    const refreshSpy = vi.fn(
      opts.refreshDeepseekBalance ??
        (async () => ({
          isAvailable: true,
          balances: [{ currency: 'CNY', totalBalance: '8.50' }],
          fetchedAt: 1000,
        })),
    );
    const getStatsSpy = vi.fn(opts.getDeepseekStats ?? (() => ({ balance: null })));
    const resolveCli = vi.fn(() => opts.cliBin ?? { available: false });
    const deps: Record<string, unknown> = {
      electron: {
        app: { getPath: () => os.tmpdir(), getFileIcon: undefined },
        ipcMain: {
          handle: (channel: string, handler: (...args: unknown[]) => unknown) => handlers.set(channel, handler),
          on: () => undefined,
        },
        shell: { openExternal },
      },
      path,
      'node:path': path,
      'node:child_process': { spawn },
      './cryptoStore': { encryptString: (v: string) => v, decryptString: (v: string) => v },
      './modelManagement': {
        createModelManager: () => ({ store: { list: () => [] }, get: () => [] }),
      },
      './modelActions': { createModelActions: () => ({}) },
      './hub/iconResolver': {
        createIconResolver: () => ({ resolve: async () => null, clearCache: () => undefined }),
        getProviderLoginUrl: (id: string, edition?: unknown) =>
          id === 'workbuddy'
            ? edition === 'intl'
              ? 'https://www.codebuddy.ai/'
              : 'https://www.codebuddy.cn/'
            : id === 'deepseek'
              ? 'https://platform.deepseek.com/'
              : undefined,
      },
      './hub/drivers/cliSubagent': {
        launchWorkbuddySilentLogin,
        resolveCliBinary: resolveCli,
        resolveCodebuddyBinary: resolveCli,
      },
      './hub/workbuddyProfiles': {
        isWorkbuddyAuthLoggedIn,
        reconcileWorkbuddyAuthForProfile,
      },
      './proxy/deepseekMonitor': {
        getDeepseekStats: getStatsSpy,
        getReasoningEffort: () => ({}),
        getSubagentModel: () => null,
        isDeepseekModel: () => false,
        refreshDeepseekBalance: refreshSpy,
        resetDeepseekSession: () => undefined,
        setReasoningEffort: () => undefined,
        setSessionReasoningEffort: () => undefined,
        setSubagentModel: () => undefined,
        consumeOverlayDumpRequest: () => false,
        recordOverlayDump: () => undefined,
      },
    };
    const moduleObj = { exports: {} as Record<string, any> };
    runInNewContext(customIpcCompiled, {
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
    const hub = opts.hub ?? {};
    moduleObj.exports.registerCustomModelHandlers(() => hub);
    const invoke = async (channel: string, ...args: unknown[]) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`No handler for ${channel}`);
      return handler({}, ...args);
    };
    return { invoke, hub, spawn, spawnedChildren, openExternal, refreshSpy, getStatsSpy, resolveCli };
  }

  it('open-provider-login launches a silent background CLI login (no terminal) and re-probes CLI/health on exit', async () => {
    const cliScript =
      'C:\\Program Files\\WorkBuddyAI\\versions\\3.10.0\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy';
    const hub = {
      reprobeCli: vi.fn(() => ({ available: true, source: 'workbuddy_desktop' })),
      broadcastState: vi.fn(),
      quota: {
        oauthCredits: {
          resetCredentialHealth: vi.fn(),
          healCredentialHealth: vi.fn(),
        },
      },
    };
    const fixture = loadCustomIpc({
      cliBin: {
        available: true,
        command: 'C:\\Program Files\\nodejs\\node.exe',
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryJs: cliScript,
        source: 'workbuddy_desktop',
        version: '3.10.0',
      },
      hub,
    });

    const result = await fixture.invoke('hub:open-provider-login', 'workbuddy');
    expect(result).toMatchObject({
      ok: true,
      mode: 'cli_silent',
      edition: 'cn',
      command: 'C:\\Program Files\\nodejs\\node.exe',
      script: cliScript,
    });
    expect(fixture.openExternal).not.toHaveBeenCalled();
    expect(fixture.spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, spawnOpts] = fixture.spawn.mock.calls[0] as [string, string[], Record<string, any>];
    expect(cmd).toBe('C:\\Program Files\\nodejs\\node.exe');
    expect(args).toEqual([cliScript, '--acp']);
    expect(spawnOpts).toMatchObject({
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(spawnOpts.env?.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(spawnOpts.env?.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');

    fixture.spawnedChildren[0].stdout.write('Login successful\n');
    fixture.spawnedChildren[0].emit('close', 0);
    expect(hub.reprobeCli).toHaveBeenCalledTimes(1);
    expect(hub.broadcastState).toHaveBeenCalledWith(true);
  });

  it('open-provider-login falls back to the official webpage only when CLI is unavailable', async () => {
    const hub = {
      broadcastState: vi.fn(),
      quota: { oauthCredits: { resetCredentialHealth: vi.fn(), healCredentialHealth: vi.fn() } },
    };
    const fixture = loadCustomIpc({ cliBin: { available: false }, hub });
    const result = await fixture.invoke('hub:open-provider-login', 'workbuddy');
    expect(result).toEqual({
      ok: true,
      mode: 'browser_fallback',
      edition: 'cn',
      url: 'https://www.codebuddy.cn/',
    });
    expect(fixture.openExternal).toHaveBeenCalledWith('https://www.codebuddy.cn/');
    expect(fixture.spawn).not.toHaveBeenCalled();

    const dsFixture = loadCustomIpc({ cliBin: { available: false }, hub: {} });
    const dsResult = await dsFixture.invoke('hub:open-provider-login', 'deepseek');
    expect(dsResult).toEqual({ ok: true, url: 'https://platform.deepseek.com/' });
    expect(dsFixture.openExternal).toHaveBeenCalledWith('https://platform.deepseek.com/');
  });

  it('open-provider-login re-probes credential health on hub without reprobeCli after silent login exits', async () => {
    const cliScript =
      'C:\\Program Files\\WorkBuddyAI\\versions\\3.10.0\\resources\\app.asar.unpacked\\cli\\bin\\codebuddy';
    const hub = {
      broadcastState: vi.fn(),
      quota: {
        oauthCredits: {
          resetCredentialHealth: vi.fn(),
          healCredentialHealth: vi.fn(),
        },
      },
    };
    const fixture = loadCustomIpc({
      cliBin: {
        available: true,
        command: 'C:\\Program Files\\nodejs\\node.exe',
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        entryJs: cliScript,
        source: 'workbuddy_desktop',
        version: '3.10.0',
      },
      hub,
    });
    await fixture.invoke('hub:open-provider-login', 'workbuddy');
    fixture.spawnedChildren[0].stdout.write('Login successful\n');
    fixture.spawnedChildren[0].emit('close', 0);
    expect(hub.quota.oauthCredits.resetCredentialHealth).toHaveBeenCalledWith(true, '3.10.0');
    expect(hub.quota.oauthCredits.healCredentialHealth).not.toHaveBeenCalled();
    expect(hub.broadcastState).toHaveBeenCalledWith(true);
  });

  it('deepseek:refresh-balance and hub:refresh-quota force refresh, sync state and broadcast immediately', async () => {
    const hub = {
      syncDeepseekBalance: vi.fn(() => 8.5),
      broadcastState: vi.fn(),
      store: { updateQuota: vi.fn() },
      quota: { refreshAll: vi.fn(async () => []) },
    };
    const fixture = loadCustomIpc({
      hub,
      getDeepseekStats: () => ({
        balance: { isAvailable: true, currency: 'CNY', totalBalance: '8.50', fetchedAt: 1000 },
      }),
    });

    await fixture.invoke('deepseek:refresh-balance');
    expect(fixture.refreshSpy).toHaveBeenCalledWith({ force: true });
    expect(hub.syncDeepseekBalance).toHaveBeenCalledTimes(1);
    expect(hub.broadcastState).toHaveBeenCalledWith(true);

    await fixture.invoke('hub:refresh-quota');
    expect(fixture.refreshSpy).toHaveBeenCalledTimes(2);
    expect(fixture.refreshSpy).toHaveBeenLastCalledWith({ force: true });
    expect(hub.quota.refreshAll).toHaveBeenCalledTimes(1);
    expect(hub.syncDeepseekBalance).toHaveBeenCalledTimes(2);
    expect(hub.broadcastState).toHaveBeenCalledTimes(2);
  });
});

/* ------------------------------------------------------------------ */
/* §2.2 DeepSeek live balance sync & strictly < 10 CNY red alert       */
/* ------------------------------------------------------------------ */

function makeProvider(overrides: Partial<VisibleProviderSummary> = {}): VisibleProviderSummary {
  return {
    id: 'deepseek',
    label: 'DeepSeek',
    driver: 'api_agent',
    quota_driver: 'balance_api',
    configured: true,
    models: [],
    thinkingKinds: 'field',
    category: 'official',
    hasApiKey: true,
    ...overrides,
  };
}

function makeStats(overrides: Partial<Stats> = {}): Stats {
  return {
    success: true,
    configured: true,
    balance: {
      isAvailable: true,
      currency: 'CNY',
      totalBalance: '42.50',
      grantedBalance: '10.00',
      toppedUpBalance: '32.50',
      fetchedAt: 1,
      refreshing: false,
    },
    lastRequest: null,
    session: {
      inputTokens: 1000,
      outputTokens: 500,
      cacheHitTokens: 200,
      cacheMissTokens: 100,
      reasoningTokens: 0,
      totalTokens: 1500,
      requests: 1,
    },
    today: {
      inputTokens: 2000,
      outputTokens: 1000,
      cacheHitTokens: 400,
      cacheMissTokens: 200,
      reasoningTokens: 0,
      totalTokens: 3000,
      requests: 2,
    },
    recent: [],
    sessionEffort: null,
    subagentModel: null,
    orchestrator: null,
    orchestratorEffort: null,
    subagentEffort: null,
    ...overrides,
  } as Stats;
}

function makeHudSnapshot(overrides: Partial<HubPublicSnapshot> = {}): HubPublicSnapshot {
  const baseState: HubPublicSnapshot['state'] = {
    version: 1,
    updatedAt: new Date(0).toISOString(),
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 42.5 },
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
    ui: { pinnedSlots: ['deepseek'] },
    subagentOverrides: {},
    disabledProviders: [],
  };
  const stateOverrides = (overrides.state ?? {}) as Partial<HubPublicSnapshot['state']>;
  return {
    version: 1,
    cliReady: true,
    providers: [
      makeProvider(),
      makeProvider({
        id: 'openrouter_free',
        label: 'OpenRouter Free',
        category: 'relay',
        hasApiKey: true,
      }),
    ],
    tiers: {},
    ...overrides,
    state: {
      ...baseState,
      ...stateOverrides,
      routing: { ...baseState.routing, ...(stateOverrides.routing ?? {}) },
      deepseek: { ...baseState.deepseek, ...(stateOverrides.deepseek ?? {}) },
      workbuddy: { ...baseState.workbuddy, ...(stateOverrides.workbuddy ?? {}) },
      cooldowns: stateOverrides.cooldowns ?? baseState.cooldowns,
      quotas: stateOverrides.quotas ?? baseState.quotas,
      tasks: stateOverrides.tasks ?? baseState.tasks,
      ui: stateOverrides.ui ?? baseState.ui,
    },
  };
}

function makeVisualSnapshot(overrides: Partial<HudVisualSnapshot> = {}): HudVisualSnapshot {
  return makeHudSnapshot(overrides) as unknown as HudVisualSnapshot;
}

describe('§2.2 DeepSeek live balance sync & < 10 CNY red alert', () => {
  it('triggers low-balance anomaly for < 10 CNY strictly (9.99 vs 10)', () => {
    const nine99 = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        state: {
          ...makeHudSnapshot().state,
          quotas: {
            deepseek: {
              providerId: 'deepseek',
              driver: 'balance_api',
              status: 'ok',
              source: 'deepseek_monitor',
              balance: 9.99,
              currency: 'CNY',
            },
          },
        },
      }),
      2000,
    );
    expect(nine99.anomalyCount).toBe(1);
    expect(nine99.anomalyLevel).toBe(2);
    expect(nine99.phase).toBe('anomaly_low');

    const ten = deriveHudVisualTelemetry(
      makeVisualSnapshot({
        state: {
          ...makeHudSnapshot().state,
          quotas: {
            deepseek: {
              providerId: 'deepseek',
              driver: 'balance_api',
              status: 'ok',
              source: 'deepseek_monitor',
              balance: 10,
              currency: 'CNY',
            },
          },
        },
      }),
      2000,
    );
    expect(ten.anomalyCount).toBe(0);
    expect(ten.anomalyLevel).toBe(0);
    expect(ten.phase).toBe('idle');
  });

  it('reads snapshot.deepseekStats.balance.totalBalance when quota/state balanceCny are absent', () => {
    const snap = makeVisualSnapshot({
      deepseekStats: {
        balance: {
          isAvailable: true,
          currency: 'CNY',
          totalBalance: '6.80',
          grantedBalance: '0.00',
          toppedUpBalance: '6.80',
          fetchedAt: 1000,
          refreshing: false,
        },
      },
      state: {
        ...makeHudSnapshot().state,
        deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
        quotas: {},
      },
    });
    const visual = deriveHudVisualTelemetry(snap, 2000);
    expect(visual.phase).toBe('anomaly_low');
    expect(visual.anomalyLevel).toBe(2);
    expect(visual.anomalyCount).toBe(1);

    // Legacy fallback path mirrors the same derivation.
    const fallback = fallbackVisualState(snap as unknown as HubPublicSnapshot, 2000);
    expect(fallback.phase).toBe('anomaly_low');
    expect(fallback.anomalyCount).toBe(1);

    // Exactly 10.00 in deepseekStats does not alert.
    const atThreshold = makeVisualSnapshot({
      deepseekStats: {
        balance: { isAvailable: true, currency: 'CNY', totalBalance: '10.00', fetchedAt: 1000 },
      },
      state: {
        ...makeHudSnapshot().state,
        deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
        quotas: {},
      },
    });
    expect(deriveHudVisualTelemetry(atThreshold, 2000).anomalyCount).toBe(0);
    expect(fallbackVisualState(atThreshold as unknown as HubPublicSnapshot, 2000).anomalyCount).toBe(0);
  });

  it('renders red border and count badge on capsule for < 10 CNY DeepSeek balance', () => {
    const snap = makeVisualSnapshot({
      deepseekStats: {
        balance: { isAvailable: true, currency: 'CNY', totalBalance: '3.20', fetchedAt: 1000 },
      },
      state: {
        ...makeHudSnapshot().state,
        deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
        quotas: {},
      },
    });
    const visual = deriveHudVisualTelemetry(snap, 2000);
    const html = renderCapsule({
      stats: makeStats({ balance: { isAvailable: true, currency: 'CNY', totalBalance: '42.50', fetchedAt: 1, grantedBalance: null, toppedUpBalance: null, refreshing: false } }),
      snapshot: { ...(snap as unknown as HubPublicSnapshot), visualState: visual },
      flash: null,
      now: 2000,
    });
    expect(html).toContain('agy-hub-alert-red');
    expect(html).toMatch(/class="ag-cap-badge"[^>]*>1<\/span>/);
    // Capsule slotHtml prefers fresh deepseekStats / quotas over stale stats.balance.
    expect(html).toContain('\u00a53.20');
    expect(html).not.toContain('\u00a542.50');
  });

  it('capsule slotHtml prefers fresh deepseekStats.balance or quotas[id].balance over stale stats', () => {
    const statsWithOldBalance = makeStats({
      balance: {
        isAvailable: true,
        currency: 'CNY',
        totalBalance: '42.50',
        grantedBalance: null,
        toppedUpBalance: null,
        fetchedAt: 1,
        refreshing: false,
      },
    });

    // 1) deepseekStats newer than stale quotas/state/stats.
    const withStats = makeHudSnapshot({
      deepseekStats: {
        balance: { isAvailable: true, currency: 'CNY', totalBalance: '7.25', fetchedAt: 5000 },
      },
      state: {
        ...makeHudSnapshot().state,
        quotas: {
          deepseek: {
            providerId: 'deepseek',
            driver: 'balance_api',
            status: 'ok',
            source: 'deepseek_monitor',
            balance: 42.5,
            currency: 'CNY',
            updatedAt: new Date(1000).toISOString(),
          },
        },
      },
    });
    const htmlStats = renderCapsule({
      stats: statsWithOldBalance,
      snapshot: withStats,
      flash: null,
      now: 6000,
    });
    expect(htmlStats).toContain('\u00a57.25');
    expect(htmlStats).not.toContain('\u00a542.50');
    expect(htmlStats).toMatch(/<span class="agy-hub-name">DS<\/span>\s*<span class="agy-hub-quota">\u00a57\.25<\/span>/);

    // 2) quotas[id].balance present without deepseekStats -> shown over stale stats.
    const withQuota = makeHudSnapshot({
      state: {
        ...makeHudSnapshot().state,
        quotas: {
          deepseek: {
            providerId: 'deepseek',
            driver: 'balance_api',
            status: 'ok',
            source: 'deepseek_monitor',
            balance: 6.5,
            currency: 'CNY',
            updatedAt: new Date(3000).toISOString(),
          },
        },
      },
    });
    const htmlQuota = renderCapsule({
      stats: statsWithOldBalance,
      snapshot: withQuota,
      flash: null,
      now: 6000,
    });
    expect(htmlQuota).toContain('\u00a56.50');
    expect(htmlQuota).not.toContain('\u00a542.50');
  });

  it('runtime syncs DeepSeek balance into state.deepseek.balanceCny & state.quotas.deepseek and broadcasts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hud-v36-runtime-'));
    tempDirs.push(dir);
    const broadcasts: HubPublicSnapshotForRuntime[] = [];
    let liveStats: unknown = {
      balance: { isAvailable: true, currency: 'CNY', totalBalance: '42.50', fetchedAt: 1000 },
    };
    const runtime = await createHubRuntime({
      dataDir: dir,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
      getDeepseekStats: () => liveStats,
      onStateBroadcast: (snapshot) => broadcasts.push(snapshot),
    });
    runtimes.push(runtime);

    // Snapshot enrichment reflects fresh stats even before a manual sync.
    liveStats = {
      balance: { isAvailable: true, currency: 'CNY', totalBalance: '8.25', fetchedAt: 2000 },
    };
    const snap = runtime.getPublicSnapshot();
    expect(snap.state.deepseek.balanceCny).toBe(8.25);
    expect(snap.state.quotas.deepseek?.balance).toBe(8.25);
    expect(snap.state.quotas.deepseek?.currency).toBe('CNY');
    expect(snap.visualState?.phase).toBe('anomaly_low');
    expect(snap.visualState?.anomalyCount).toBe(1);

    // Explicit sync persists both fields and broadcasts immediately.
    const before = broadcasts.length;
    const synced = runtime.syncDeepseekBalance?.();
    expect(synced).toBe(8.25);
    expect(runtime.store.getState().deepseek.balanceCny).toBe(8.25);
    expect(runtime.store.getState().quotas.deepseek?.balance).toBe(8.25);
    expect(broadcasts.length).toBeGreaterThan(before);
    const last = broadcasts[broadcasts.length - 1];
    expect(last.state.deepseek.balanceCny).toBe(8.25);
    expect(last.state.quotas.deepseek?.balance).toBe(8.25);
    expect(last.visualState?.phase).toBe('anomaly_low');
  });
});

/* ------------------------------------------------------------------ */
/* §2.3 Provider name right of icon & compaction history badge         */
/* ------------------------------------------------------------------ */

describe('§2.3 Provider name right of icon & compaction history badge', () => {
  it('renders .agy-hub-provider-name immediately right of the icon inside head-row', () => {
    const deps = {
      stats: makeStats(),
      snapshot: makeHudSnapshot(),
      subagentConfig: null,
      now: 1000,
      selectedProviderId: 'deepseek',
    };
    const dsHtml = renderDeepseekCard(deps);
    const bodyIdx = dsHtml.indexOf('<div class="agy-hub-panel-body">');
    const header = dsHtml.slice(0, bodyIdx);
    expect(header).not.toContain('agy-hub-provider-name-row');
    const typeIdx = header.indexOf('agy-hub-provider-type-row');
    const headRow = header.slice(0, typeIdx);
    const iconIdx = headRow.indexOf('agy-hub-icon-slot');
    const nameIdx = headRow.indexOf('agy-hub-provider-name');
    const spacerIdx = headRow.indexOf('agy-hub-head-spacer');
    const rateIdx = headRow.indexOf('agy-hub-head-rate');
    expect(iconIdx).toBeGreaterThan(-1);
    expect(nameIdx).toBeGreaterThan(iconIdx);
    expect(spacerIdx).toBeGreaterThan(nameIdx);
    expect(rateIdx).toBeGreaterThan(spacerIdx);
    expect(headRow).toContain('>DeepSeek<');

    // Also applies to non-preset/capability providers with a back button.
    const capHtml = renderCapabilityCard({ ...deps, selectedProviderId: 'openrouter_free' });
    const capHeader = capHtml.slice(0, capHtml.indexOf('<div class="agy-hub-panel-body">'));
    const capHeadRow = capHeader.slice(0, capHeader.indexOf('agy-hub-provider-type-row'));
    expect(capHeadRow).toContain('agy-hub-icon-slot');
    expect(capHeadRow.indexOf('agy-hub-provider-name')).toBeGreaterThan(
      capHeadRow.indexOf('agy-hub-icon-slot'),
    );
    expect(capHeadRow).toContain('>OpenRouter Free<');

    expect(HUD_CSS).not.toContain('.agy-hub-provider-name-row{');
    expect(HUD_CSS).toContain(
      '.agy-hub-panel-title.agy-hub-provider-name{flex:0 1 auto;min-width:0;margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;',
    );
    expect(HUD_CSS).toContain('.agy-hub-compaction-badge{');
  });

  it('renders subtle gray Compressed ×N · 省 ~Xk pill in Overview & provider history rows (not capsule)', () => {
    const now = Date.parse('2026-12-14T12:00:00+08:00');
    const tasks: TaskSnapshot[] = [
      {
        taskId: 'done-1',
        tool: 'delegate_heavy_subagent',
        status: 'completed',
        provider: 'deepseek',
        model: 'deepseek-chat',
        startedAt: new Date(now - 20_000).toISOString(),
        updatedAt: new Date(now - 10_000).toISOString(),
        endedAt: new Date(now - 10_000).toISOString(),
        compactionCount: 2,
        savedTokensEst: 4500,
        logs: [],
      },
      {
        taskId: 'done-2',
        tool: 'offload_fast_task',
        status: 'completed',
        provider: 'deepseek',
        model: 'deepseek-chat',
        startedAt: new Date(now - 30_000).toISOString(),
        updatedAt: new Date(now - 25_000).toISOString(),
        endedAt: new Date(now - 25_000).toISOString(),
        compactionCount: 0,
        logs: [],
      },
    ];
    const snap = makeHudSnapshot({
      state: { ...makeHudSnapshot().state, tasks },
    });
    const deps = {
      stats: makeStats(),
      snapshot: snap,
      subagentConfig: null,
      now,
      selectedProviderId: 'overview',
    };

    const drawer = renderTaskDrawer(snap, now);
    expect((drawer.match(/Compressed ×2 · 省 ~4\.5k/g) ?? []).length).toBe(1);
    expect(drawer).toContain('agy-hub-compaction-badge');

    // Overview panel without explicit taskDrawerHtml still renders task history rows.
    const overview = renderOverviewPanel(deps);
    expect(overview).toContain('Compressed ×2 · 省 ~4.5k');

    // Provider panels (deepseek & generic capability) show the task history row badge.
    const dsCard = renderDeepseekCard({ ...deps, selectedProviderId: 'deepseek' });
    expect(dsCard).toContain('Compressed ×2 · 省 ~4.5k');
    // Contract I.2: capability cards filter the task drawer to their own provider.
    const capSnap = makeHudSnapshot({
      state: {
        ...snap.state,
        tasks: tasks.map((t) => ({ ...t, provider: 'openrouter_free' })),
      },
    });
    const capCard = renderCapabilityCard({
      ...deps,
      snapshot: capSnap,
      selectedProviderId: 'openrouter_free',
    });
    expect(capCard).toContain('Compressed ×2 · 省 ~4.5k');

    // Provider list rows aggregate history compaction for that provider.
    expect(renderProviderList(deps)).toContain('Compressed ×2 · 省 ~4.5k');

    // Zero extra noise on capsule.
    const visual = deriveHudVisualTelemetry(snap as unknown as HudVisualSnapshot, now);
    const capsule = renderCapsule({
      stats: makeStats(),
      snapshot: { ...snap, visualState: visual },
      flash: null,
      now,
    });
    expect(capsule).not.toContain('Compressed');

    // Runs without compaction get no pill.
    const noComp = makeHudSnapshot({
      state: {
        ...makeHudSnapshot().state,
        tasks: tasks.map((t) => ({ ...t, compactionCount: 0, savedTokensEst: 0 })),
      },
    });
    expect(renderTaskDrawer(noComp, now)).not.toContain('Compressed');
  });
});
