/**
 * Contract UI v3.8 (§0–§3) unit tests:
 *  - §0: No HTTP 409 deadlock when `lockedTarget` is `'workbuddy'` or `'workbuddy_cli'`
 *  - §1: Zero-terminal silent background CLI login (`launchWorkbuddySilentLogin`)
 *  - §2: In-HUD WorkBuddy Region Picker modal (`选择 WorkBuddy 登录区域`)
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { JSDOM } from 'jsdom';
import type * as cp from 'node:child_process';

import {
  cancelActiveWorkbuddySilentLogin,
  extractWorkbuddyAuthUrl,
  launchWorkbuddySilentLogin,
  type ResolvedCliBinary,
} from '../hub/drivers/cliSubagent';
import { getWorkbuddyProfileAuthPath } from '../hub/workbuddyProfiles';
import {
  evaluateNativeSubagentPolicy,
} from '../hub/policyGuard';
import { resolveNativeSubagentToCustomModel } from '../hub/nativeSubagentRouter';
import type { HubState, ProvidersConfigFile, TiersConfigFile } from '../hub/types';
import { createFloatingHub } from '../hud/floatingHub';
import type { HubPublicSnapshot } from '../hud/types';
import type { CustomModel } from '../proxy';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeChild(pid = 4242) {
  const child = Object.assign(new EventEmitter(), {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    kill: vi.fn(),
    unref: vi.fn(),
  });
  return child;
}

function makeBaseHubState(lockedTarget: string): HubState {
  return {
    version: 1,
    routing: { allowAgentPickEngine: false, lockedTarget },
    workbuddy: {
      enabled: true,
      selectedModel: 'workbuddy-default',
      allowAutoModelSwitch: false,
      allowedAutoModels: [],
      autoSwitchScope: 'per_task',
      maxTurns: 25,
      creditFuseLimit: 0,
      edition: 'cn',
    },
    quotas: {},
    cooldowns: {},
    tasks: [],
    providerSettings: {},
    disabledProviders: [],
  };
}

function makeRoutingConfigs(): { providers: ProvidersConfigFile; tiers: TiersConfigFile } {
  return {
    providers: {
      providers: [
        {
          id: 'deepseek',
          driver: 'api_agent',
          quota_driver: 'balance_api',
          base_url: 'https://api.deepseek.com',
          models: [{ id: 'deepseek-chat', context_window: 64000 }],
        },
        {
          id: 'workbuddy',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          models: [{ id: 'workbuddy-default', context_window: 128000 }],
        },
      ],
    },
    tiers: {
      tiers: {
        cheap_workhorse: { chain: ['deepseek'] },
        free_first: { chain: ['deepseek'] },
      },
    },
  };
}

const SAMPLE_CUSTOM_MODELS: CustomModel[] = [
  {
    name: 'ds-chat',
    displayName: 'DeepSeek Chat',
    externalModelName: 'deepseek-chat',
    apiUrl: 'https://api.deepseek.com/v1/chat/completions',
    apiKey: 'sk-test',
    provider: 'deepseek',
    enabled: true,
  } as CustomModel,
];

function makeHudSnapshot(edition: 'cn' | 'intl' = 'cn'): HubPublicSnapshot {
  return {
    cliReady: true,
    errorAgentCount: 0,
    activeSubagents: [],
    providers: [
      {
        id: 'deepseek',
        label: 'DeepSeek',
        category: 'official',
        driver: 'api_agent',
        configured: true,
        models: [{ id: 'deepseek-chat' }],
      },
      {
        id: 'workbuddy',
        label: 'WorkBuddy',
        category: 'cli',
        driver: 'cli_subagent',
        configured: true,
        models: [{ id: 'workbuddy-default' }],
      },
    ],
    state: {
      version: 1,
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      workbuddy: {
        enabled: true,
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: false,
        allowedAutoModels: [],
        autoSwitchScope: 'per_task',
        maxTurns: 25,
        creditFuseLimit: 0,
        edition,
      },
      quotas: {},
      cooldowns: {},
      tasks: [],
      providerSettings: {},
      disabledProviders: [],
      ui: { pinnedSlots: ['deepseek', 'workbuddy'] },
    },
  };
}

afterEach(() => {
  cancelActiveWorkbuddySilentLogin();
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
});

describe('Contract UI v3.8 §0 — Eliminate HTTP 409 deadlock on WorkBuddy lock', () => {
  it('evaluateNativeSubagentPolicy allows lockedTarget=workbuddy_cli as cheap_workhorse without warning', () => {
    const verdict = evaluateNativeSubagentPolicy(makeBaseHubState('workbuddy_cli'), 'inherit');
    expect(verdict).toEqual({ allowed: true, resolvedTarget: 'cheap_workhorse' });
  });

  it('evaluateNativeSubagentPolicy blocks lockedTarget=workbuddy as a CLI-source lock', () => {
    const verdict = evaluateNativeSubagentPolicy(makeBaseHubState('workbuddy'), 'inherit');
    expect(verdict).toEqual({
      allowed: false,
      reason: 'Routing locked to CLI source (workbuddy); use delegate_heavy_subagent instead.',
      resolvedTarget: 'workbuddy',
    });
  });

  it('resolveNativeSubagentToCustomModel resolves lockedTarget=workbuddy_cli to workhorse model without warning', () => {
    const result = resolveNativeSubagentToCustomModel({
      state: makeBaseHubState('workbuddy_cli'),
      configs: makeRoutingConfigs(),
      customModels: SAMPLE_CUSTOM_MODELS,
      selector: 'inherit',
    });
    expect(result).toEqual({
      allowed: true,
      modelName: 'ds-chat',
      resolvedTarget: 'cheap_workhorse',
      source: 'hub_lock',
    });
  });

  it('resolveNativeSubagentToCustomModel blocks lockedTarget=workbuddy as a CLI-source lock', () => {
    const result = resolveNativeSubagentToCustomModel({
      state: makeBaseHubState('workbuddy'),
      configs: makeRoutingConfigs(),
      customModels: SAMPLE_CUSTOM_MODELS,
      selector: 'inherit',
    });
    expect(result).toEqual({
      allowed: false,
      reason: 'Routing locked to CLI source (workbuddy); use delegate_heavy_subagent instead.',
      resolvedTarget: 'workbuddy',
      source: 'policy_block',
    });
  });
});

describe('Contract UI v3.8 §1 — Zero-terminal silent background CLI login', () => {
  const sampleBin: ResolvedCliBinary = {
    available: true,
    command: 'C:\\Program Files\\nodejs\\node.exe',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    entryJs: 'C:\\Users\\Test\\AppData\\Roaming\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy.js',
    source: 'npm_global',
  };

  it('extractWorkbuddyAuthUrl ignores docs/issues URLs and captures OAuth login URL', () => {
    const noisy = [
      'Docs: https://github.com/tencent-ai/codebuddy-code/issues/12',
      'Guide: https://www.codebuddy.ai/docs/login',
      '\x1b[36mOpen: https://copilot.tencent.com/oauth/authorize?client_id=abc&state=xyz.\x1b[0m',
    ].join('\n');
    expect(extractWorkbuddyAuthUrl(noisy)).toBe(
      'https://copilot.tencent.com/oauth/authorize?client_id=abc&state=xyz',
    );
  });

  it('spawns silently with windowsHide: true, sets CN internal env vars, leaves INTL spawn env keys absent, opens captured OAuth URL once, and calls onComplete on clean exit', () => {
    const child = makeFakeChild(1001);
    const spawnImpl = vi.fn(() => child as unknown as cp.ChildProcess);
    const openExternal = vi.fn();
    const onComplete = vi.fn();

    const cnRes = launchWorkbuddySilentLogin('cn', {
      binary: sampleBin,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      openExternal,
      onComplete,
    });

    expect(cnRes.ok).toBe(true);
    expect(cnRes.mode).toBe('cli_silent');
    expect(cnRes.edition).toBe('cn');
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnImpl.mock.calls[0] as unknown as [string, string[], cp.SpawnOptions];
    expect(cmd).toBe(sampleBin.nodePath);
    expect(cmd.toLowerCase()).not.toContain('cmd.exe');
    expect(args).toEqual([sampleBin.entryJs, '--acp']);
    expect(opts.windowsHide).toBe(true);
    expect(opts.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    expect(opts.env?.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(opts.env?.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');

    // ACP initialize request was written to stdin; non-auth URL ignored; OAuth URL opened once.
    const stdinChunks: string[] = [];
    const initialStdin = String(child.stdin.read() ?? '');
    if (initialStdin) stdinChunks.push(initialStdin);
    child.stdin.on('data', (chunk) => stdinChunks.push(String(chunk)));
    expect(JSON.parse(initialStdin.trim())).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, clientCapabilities: {} },
    });
    child.stdout.write('See https://github.com/tencent-ai/codebuddy-code/issues/1\n');
    expect(openExternal).not.toHaveBeenCalled();

    child.stderr.write('Please login: https://copilot.tencent.com/oauth/login?code=123\nPress Enter to continue');
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith('https://copilot.tencent.com/oauth/login?code=123');
    expect(stdinChunks.join('')).toContain('\n');

    child.stdout.write('Backup URL: https://copilot.tencent.com/oauth/login?code=999\n');
    expect(openExternal).toHaveBeenCalledTimes(1);

    child.emit('close', 0);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        exitCode: 0,
        edition: 'cn',
        loggedIn: true,
        openedUrl: 'https://copilot.tencent.com/oauth/login?code=123',
      }),
    );

    // Intl edition must not inject either internet environment key.
    const intlChild = makeFakeChild(1002);
    spawnImpl.mockReturnValueOnce(intlChild as unknown as cp.ChildProcess);
    const intlRes = launchWorkbuddySilentLogin('intl', {
      binary: sampleBin,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      openExternal,
    });
    expect(intlRes.edition).toBe('intl');
    const [, , intlOpts] = spawnImpl.mock.calls[1] as unknown as [string, string[], cp.SpawnOptions];
    expect(intlOpts.env?.CODEBUDDY_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(intlOpts.env?.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(intlOpts.env).not.toHaveProperty('CODEBUDDY_INTERNET_ENVIRONMENT');
    expect(intlOpts.env).not.toHaveProperty('CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT');
  });

  it('deduplicates concurrent login attempts on the same slot and enforces timeout cleanup', () => {
    vi.useFakeTimers();
    const child1 = makeFakeChild(2001);
    const child2 = makeFakeChild(2002);
    const spawnImpl = vi
      .fn()
      .mockReturnValueOnce(child1 as unknown as cp.ChildProcess)
      .mockReturnValueOnce(child2 as unknown as cp.ChildProcess);
    const killTree = vi.fn(async () => undefined);

    const first = launchWorkbuddySilentLogin('cn', {
      binary: sampleBin,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      killProcessTreeImpl: killTree,
      timeoutMs: 5_000,
    });
    const duplicate = launchWorkbuddySilentLogin('intl', {
      binary: sampleBin,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      killProcessTreeImpl: killTree,
      timeoutMs: 5_000,
    });

    // A second login on the same legacy global slot is deduped: it neither
    // spawns a new child nor cancels the in-flight one.
    expect(first.deduped).not.toBe(true);
    expect(duplicate.deduped).toBe(true);
    expect(duplicate.message).toBe('WorkBuddy 登录正在进行中');
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(killTree).not.toHaveBeenCalled();

    // The in-flight child is terminated once its timeout elapses, releasing the slot.
    vi.advanceTimersByTime(5_000);
    expect(killTree).toHaveBeenCalledTimes(1);
    expect(killTree).toHaveBeenCalledWith(2001);

    // A fresh login can start again after the timed-out slot was cleaned up.
    launchWorkbuddySilentLogin('cn', {
      binary: sampleBin,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      killProcessTreeImpl: killTree,
      timeoutMs: 0,
    });
    expect(spawnImpl).toHaveBeenCalledTimes(2);
  });

  it('short-circuits when the isolated profile already has auth unless forceReauth is set', () => {
    const profileDir = makeTempDir('wb-silent-auth-');
    const authPath = getWorkbuddyProfileAuthPath(profileDir);
    fs.mkdirSync(path.dirname(authPath), { recursive: true });
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        auth: {
          accessToken: 'silent-login-test-token',
          refreshToken: 'silent-login-test-refresh',
          expiresAt: Date.now() + 60 * 60 * 1000,
        },
      }),
      'utf8',
    );

    const spawnImpl = vi.fn(() => makeFakeChild(4001) as unknown as cp.ChildProcess);

    // Valid on-disk auth short-circuits before binary resolution / spawn.
    const already = launchWorkbuddySilentLogin('cn', {
      binary: sampleBin,
      profileDir,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
    });
    expect(already.ok).toBe(true);
    expect(already.alreadyLoggedIn).toBe(true);
    expect(already.loggedIn).toBe(true);
    expect(already.message).toBe('已处于登录状态');
    expect(already.profileDir).toBe(profileDir);
    expect(spawnImpl).not.toHaveBeenCalled();

    // forceReauth bypasses the disk-auth precheck and launches a fresh login.
    const forced = launchWorkbuddySilentLogin('cn', {
      binary: sampleBin,
      profileDir,
      forceReauth: true,
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
      timeoutMs: 0,
    });
    expect(forced.alreadyLoggedIn).toBeUndefined();
    expect(forced.mode).toBe('cli_silent');
    expect(spawnImpl).toHaveBeenCalledTimes(1);
  });

  it('falls back to edition webpage when CLI is missing or spawn fails', () => {
    const openExternal = vi.fn();
    const missingCn = launchWorkbuddySilentLogin('cn', {
      binary: { available: false },
      openExternal,
    });
    expect(missingCn).toEqual({
      ok: true,
      mode: 'browser_fallback',
      edition: 'cn',
      url: 'https://www.codebuddy.cn/',
    });
    expect(openExternal).toHaveBeenLastCalledWith('https://www.codebuddy.cn/');

    const spawnThrow = vi.fn(() => {
      throw new Error('ENOENT');
    });
    const failedIntl = launchWorkbuddySilentLogin('intl', {
      binary: sampleBin,
      spawnImpl: spawnThrow as unknown as typeof cp.spawn,
      openExternal,
    });
    expect(failedIntl).toEqual({
      ok: true,
      mode: 'browser_fallback',
      edition: 'intl',
      url: 'https://www.codebuddy.ai/',
    });
    expect(openExternal).toHaveBeenLastCalledWith('https://www.codebuddy.ai/');
  });

  it('never spawns Windows .cmd shims directly: unwraps real npm shims to node <entry> --acp and routes unwrappable shims through cmd.exe', () => {
    // Unwrappable/mocked .cmd shim -> cmd.exe /d /s /c <shim> --acp (no EINVAL).
    const child = makeFakeChild(3001);
    const spawnImpl = vi.fn(() => child as unknown as cp.ChildProcess);
    const res = launchWorkbuddySilentLogin('cn', {
      binary: { available: true, command: 'C:\\path\\codebuddy.cmd', source: 'path' },
      spawnImpl: spawnImpl as unknown as typeof cp.spawn,
    });
    expect(res.ok).toBe(true);
    expect(res.mode).toBe('cli_silent');
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = spawnImpl.mock.calls[0] as unknown as [string, string[], cp.SpawnOptions];
    expect(cmd.toLowerCase()).toMatch(/cmd\.exe$/);
    expect(args).toEqual(['/d', '/s', '/c', 'C:\\path\\codebuddy.cmd', '--acp']);
    expect(opts.windowsHide).toBe(true);
    expect(opts.stdio).toEqual(['pipe', 'pipe', 'pipe']);
    cancelActiveWorkbuddySilentLogin();

    if (process.platform === 'win32') {
      // Real npm .cmd shim on disk (extensionless bin/codebuddy target + sibling node.exe).
      const tmp = makeTempDir('wb-cmd-shim-');
      const binDir = path.join(tmp, 'npm');
      const targetDir = path.join(binDir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin');
      fs.mkdirSync(targetDir, { recursive: true });
      const targetEntry = path.join(targetDir, 'codebuddy');
      fs.writeFileSync(targetEntry, '#!/usr/bin/env node\n', 'utf8');
      const fakeNode = path.join(binDir, 'node.exe');
      fs.writeFileSync(fakeNode, '', 'utf8');
      const shim = path.join(binDir, 'codebuddy.cmd');
      fs.writeFileSync(
        shim,
        '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*\r\n',
        'utf8',
      );

      const child2 = makeFakeChild(3002);
      const spawnImpl2 = vi.fn(() => child2 as unknown as cp.ChildProcess);
      const res2 = launchWorkbuddySilentLogin('cn', {
        binary: { available: true, command: shim, source: 'path' },
        spawnImpl: spawnImpl2 as unknown as typeof cp.spawn,
        env: { ...process.env, PATH: binDir },
      });
      expect(res2.ok).toBe(true);
      expect(res2.mode).toBe('cli_silent');
      expect(res2.command).toBe(fakeNode);
      expect(res2.script).toBe(targetEntry);
      const [cmd2, args2, opts2] = spawnImpl2.mock.calls[0] as unknown as [
        string,
        string[],
        cp.SpawnOptions,
      ];
      expect(cmd2).toBe(fakeNode);
      expect(args2).toEqual([targetEntry, '--acp']);
      expect(opts2.windowsHide).toBe(true);
      expect(opts2.env?.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    }
  });
});

describe('Contract UI v3.8 §2 — In-HUD WorkBuddy Region Picker Popup', () => {
  it('opens in-HUD region picker modal on WorkBuddy Login click and invokes IPC on region selection', async () => {
    const dom = new JSDOM('<!doctype html><html><body><textarea></textarea></body></html>', {
      url: 'http://localhost/',
    });
    const win = dom.window as unknown as Window & typeof globalThis;
    if (!win.matchMedia) {
      (win as any).matchMedia = () => ({ matches: false, addEventListener: () => undefined });
    }
    const invoked: Array<{ channel: string; args: unknown[] }> = [];
    const snap = makeHudSnapshot('cn');
    const ipc = {
      invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
        invoked.push({ channel, args });
        if (channel === 'hub:get-state') return snap;
        if (channel === 'deepseek:get-stats') return { success: true, configured: true };
        return { ok: true };
      }),
      on: vi.fn(),
      send: vi.fn(),
    };

    const hub = createFloatingHub({ ipc, document: dom.window.document, window: win });
    hub.setSnapshot(snap);
    hub.setStats({ success: true, configured: true } as any);
    await new Promise((r) => setTimeout(r, 10));

    const popover = hub.popover!;
    expect(popover).toBeTruthy();

    // Switch to WorkBuddy tab
    const wbTab = popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy"]',
    );
    expect(wbTab).toBeTruthy();
    wbTab!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    // Clicking Login ↗ opens the modal (does NOT invoke IPC immediately)
    const loginBtn = popover.querySelector<HTMLButtonElement>(
      '[data-agy-hub-control="open-login"][data-agy-hub-value="workbuddy"]',
    );
    expect(loginBtn).toBeTruthy();
    loginBtn!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    expect(popover.querySelector('[data-agy-wb-login-modal="open"]')).toBeTruthy();
    expect(popover.textContent).toContain('选择 WorkBuddy 登录方式');
    expect(popover.textContent).toContain('中国版 (CN)');
    expect(popover.textContent).toContain('copilot.tencent.com');
    expect(popover.textContent).toContain('国际版 (International)');
    expect(popover.textContent).toContain('codebuddy.ai');
    expect(invoked.filter((c) => c.channel === 'hub:open-provider-login')).toHaveLength(0);

    // Escape closes the modal without invoking IPC
    dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(popover.querySelector('[data-agy-wb-login-modal="open"]')).toBeNull();

    // Re-open modal and click cancel button
    popover
      .querySelector<HTMLButtonElement>('[data-agy-hub-control="open-login"][data-agy-hub-value="workbuddy"]')!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(popover.querySelector('[data-agy-wb-login-modal="open"]')).toBeTruthy();
    popover
      .querySelector<HTMLButtonElement>('.agy-hub-wb-modal-foot [data-agy-hub-control="wb-login-cancel"]')!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    expect(popover.querySelector('[data-agy-wb-login-modal="open"]')).toBeNull();

    // Re-open modal and select International (intl)
    popover
      .querySelector<HTMLButtonElement>('[data-agy-hub-control="open-login"][data-agy-hub-value="workbuddy"]')!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    const intlBtn = popover.querySelector<HTMLButtonElement>(
      '[data-agy-hub-control="wb-login-region"][data-agy-hub-value="intl"]',
    );
    expect(intlBtn).toBeTruthy();
    intlBtn!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    expect(popover.querySelector('[data-agy-wb-login-modal="open"]')).toBeNull();
    expect(popover.querySelector('[data-agy-wb-login-status="active"]')?.textContent).toContain(
      '正在跳转网页登录…',
    );
    expect(invoked).toContainEqual({
      channel: 'hub:open-provider-login',
      args: [{ providerId: 'workbuddy', edition: 'intl' }],
    });

    // Re-open modal and select CN (cn)
    popover
      .querySelector<HTMLButtonElement>('[data-agy-hub-control="open-login"][data-agy-hub-value="workbuddy"]')!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    const cnBtn = popover.querySelector<HTMLButtonElement>(
      '[data-agy-hub-control="wb-login-region"][data-agy-hub-value="cn"]',
    );
    expect(cnBtn).toBeTruthy();
    cnBtn!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    expect(invoked).toContainEqual({
      channel: 'hub:open-provider-login',
      args: [{ providerId: 'workbuddy', edition: 'cn' }],
    });

    hub.destroy();
    dom.window.close();
  });
});
