import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { renderOverviewPanel } from '../hud/overviewPanel';
import { createFloatingHub } from '../hud/floatingHub';
import type { HubPublicSnapshot, SubagentConfig } from '../hud/types';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      fn();
    } catch {
      /* ignore cleanup failures */
    }
  }
});

function makeSnapshot(stateOverrides: Record<string, unknown> = {}): HubPublicSnapshot {
  return {
    version: 1,
    cliReady: true,
    tiers: {},
    providers: [],
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 0 },
      workbuddy: {
        enabled: false,
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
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
      ...stateOverrides,
    },
    activeSubagents: [],
    errorAgentCount: 0,
    ...(stateOverrides as Record<string, never>),
  } as unknown as HubPublicSnapshot;
}

function makeSubagentConfig(): SubagentConfig {
  return {
    models: [
      { name: 'explore', displayName: 'Explore' },
      { name: 'research', displayName: 'Research' },
      { name: 'offload_fast_task', displayName: 'Offload Fast' },
      { name: 'delegate_heavy_subagent', displayName: 'Delegate Heavy' },
    ],
    selected: { orchestrator: 'deepseek-chat', subagent: 'deepseek-chat' },
  } as unknown as SubagentConfig;
}

function renderOverridesHtml(
  overrides: Record<string, unknown>,
  defaults: Record<string, unknown>,
): string {
  const snapshot = makeSnapshot({ subagentOverrides: overrides, subagentDefaults: defaults });
  return renderOverviewPanel({
    stats: null,
    snapshot,
    subagentConfig: makeSubagentConfig(),
    now: 1_700_000_000_000,
    selectedProviderId: 'overview',
    priorityModalOpen: false,
  });
}

function selectedOption(html: string, modelName: string): string {
  const marker = `data-agy-hub-control="subagent-override" data-agy-hub-value="${modelName}"`;
  const start = html.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const end = html.indexOf('</select>', start);
  const block = html.slice(start, end);
  const match = block.match(/<option value="([^"]+)" selected>/);
  return match ? match[1] : '';
}

function makeHub(snapshot: HubPublicSnapshot) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const win = dom.window as unknown as Window & typeof globalThis;
  if (!win.matchMedia) {
    win.matchMedia = (() => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof win.matchMedia;
  }
  const invoked: Array<{ channel: string; args: unknown[] }> = [];
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      invoked.push({ channel, args });
      if (channel === 'hub:get-state') return snapshot;
      if (channel === 'deepseek:get-stats') return { success: false, configured: false };
      return { success: true };
    }),
    on: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn(),
  };
  const hub = createFloatingHub({ ipc, document: dom.window.document, window: win });
  hub.setSnapshot(snapshot);
  cleanups.push(() => {
    hub.destroy();
    dom.window.close();
  });
  const dispatchSubagentOverride = async (modelKey: string, value: string): Promise<void> => {
    const select = dom.window.document.createElement('select');
    select.dataset.agyHubControl = 'subagent-override';
    select.dataset.agyHubValue = modelKey;
    hub.popover!.appendChild(select);
    const option = dom.window.document.createElement('option');
    option.value = value;
    select.appendChild(option);
    select.value = value;
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  return { dom, hub, invoked, dispatchSubagentOverride };
}

describe('Step 3b-3 HUD subagent overrides', () => {
  it('renderOverrides shows migrated default free_then_cheap and lock overrides with readable options', () => {
    const html = renderOverridesHtml(
      {
        research: { mode: 'lock', target: 'zhipu:glm-4.5' },
        offload_fast_task: { mode: 'fixed', target: 'cheap:cheap-model' },
      },
      {
        explore: { strategy: 'free_then_cheap' },
      },
    );

    expect(selectedOption(html, 'explore')).toBe('free_then_cheap');
    expect(selectedOption(html, 'research')).toBe('lock');
    expect(selectedOption(html, 'offload_fast_task')).toBe('lock');
    expect(selectedOption(html, 'delegate_heavy_subagent')).toBe('inherit');

    expect(html).toContain('data-agy-hub-control="apply-free-cheap-fast"');
    expect(html).toContain('<option value="inherit"');
    expect(html).toContain('<option value="free_then_cheap"');
    expect(html).toContain('<option value="lock"');
    expect(html).not.toContain('<option value="fixed"');
    expect(html).toContain('>Inherit</option>');
    expect(html).toContain('>Lock</option>');
    expect(html).toContain('>Free \u2192 Cheap \u2192 Fast</option>');
  });

  it('subagent-override handler maps inherit/free_then_cheap/lock/fixed and preserves targets', async () => {
    const snapshot = makeSnapshot({
      subagentOverrides: {
        research: { mode: 'lock', target: 'zhipu:glm-4.5' },
        explore: { mode: 'lock', target: 'openrouter:free-model' },
      },
    });
    const { invoked, dispatchSubagentOverride } = makeHub(snapshot);

    await dispatchSubagentOverride('delegate_heavy_subagent', 'inherit');
    await dispatchSubagentOverride('delegate_heavy_subagent', 'free_then_cheap');
    await dispatchSubagentOverride('research', 'lock');
    await dispatchSubagentOverride('explore', 'fixed');
    await dispatchSubagentOverride('research', 'lock:deepseek:deepseek-chat');
    await dispatchSubagentOverride('explore', 'fixed:cheap:cheap-model');

    const overrideCalls = invoked.filter((c) => c.channel === 'hub:set-subagent-override');
    expect(overrideCalls).toEqual([
      {
        channel: 'hub:set-subagent-override',
        args: ['delegate_heavy_subagent', null],
      },
      {
        channel: 'hub:set-subagent-override',
        args: ['delegate_heavy_subagent', { mode: 'free_then_cheap' }],
      },
      {
        channel: 'hub:set-subagent-override',
        args: ['research', { mode: 'lock', target: 'zhipu:glm-4.5' }],
      },
      {
        channel: 'hub:set-subagent-override',
        args: ['explore', { mode: 'lock', target: 'openrouter:free-model' }],
      },
      {
        channel: 'hub:set-subagent-override',
        args: ['research', { mode: 'lock', target: 'deepseek:deepseek-chat' }],
      },
      {
        channel: 'hub:set-subagent-override',
        args: ['explore', { mode: 'lock', target: 'cheap:cheap-model' }],
      },
    ]);
  });

  it('apply-free-cheap-fast keeps its existing two-call shape', async () => {
    const snapshot = makeSnapshot();
    const { dom, hub, invoked } = makeHub(snapshot);
    const button = dom.window.document.createElement('button');
    button.dataset.agyHubControl = 'apply-free-cheap-fast';
    hub.popover!.appendChild(button);
    button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    for (let i = 0; i < 10; i++) await Promise.resolve();

    const overrideCalls = invoked.filter((c) => c.channel === 'hub:set-subagent-override');
    expect(overrideCalls).toEqual([
      {
        channel: 'hub:set-subagent-override',
        args: ['offload_fast_task', { mode: 'free_then_cheap' }],
      },
      {
        channel: 'hub:set-subagent-override',
        args: ['research', { mode: 'free_then_cheap' }],
      },
    ]);
  });
});
