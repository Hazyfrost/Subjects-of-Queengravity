import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { runInNewContext } from 'node:vm';

const ROOT = path.resolve(__dirname, '..', '..');

interface IpcStub {
  invoke: ReturnType<typeof vi.fn>;
  on: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  removeListener: ReturnType<typeof vi.fn>;
  emit(channel: string, ...args: unknown[]): void;
  handlers: Map<string, Array<(...args: any[]) => void>>;
}

function createIpc(overrides: Partial<Record<string, any>> = {}): IpcStub {
  const handlers = new Map<string, Array<(...args: any[]) => void>>();
  const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
    const override = overrides[channel];
    if (typeof override === 'function') return override(...args);
    if (override !== undefined) return override;
    if (channel === 'deepseek:get-stats') return stats();
    if (channel === 'deepseek:get-subagent-config') return subagentConfig();
    if (channel === 'hub:get-state') return snapshot();
    return { success: true };
  });
  const on = vi.fn((channel: string, listener: (...args: any[]) => void) => {
    const list = handlers.get(channel) ?? [];
    list.push(listener);
    handlers.set(channel, list);
  });
  const send = vi.fn();
  const removeListener = vi.fn((channel: string, listener: (...args: any[]) => void) => {
    handlers.set(channel, (handlers.get(channel) ?? []).filter((l) => l !== listener));
  });
  return {
    invoke,
    on,
    send,
    removeListener,
    handlers,
    emit(channel: string, ...args: unknown[]) {
      for (const listener of handlers.get(channel) ?? []) listener(...args);
    },
  };
}

function stats(over: Partial<any> = {}): any {
  const totals = { inputTokens: 1200, outputTokens: 340, cacheHitTokens: 900, cacheMissTokens: 300, reasoningTokens: 10, totalTokens: 1540, requests: 3 };
  return {
    success: true,
    configured: true,
    balance: { isAvailable: true, currency: 'CNY', totalBalance: '42.50', grantedBalance: '10.00', toppedUpBalance: '32.50', fetchedAt: 1, refreshing: false },
    lastRequest: { model: 'deepseek-chat', timestamp: 1, inputTokens: 1, outputTokens: 1, cacheHitTokens: 0, cacheMissTokens: 1, reasoningTokens: 0, totalTokens: 2, balance: null },
    session: { ...totals },
    today: { ...totals, totalTokens: 12_400 },
    recent: [],
    sessionEffort: null,
    orchestrator: { model: 'deepseek-reasoner', isDeepseek: true },
    orchestratorEffort: 'medium',
    subagentEffort: 'low',
    subagentModel: 'ds-sub',
    ...over,
  };
}

function subagentConfig(): any {
  return { success: true, selected: 'ds-sub', models: [{ name: 'ds-sub', displayName: 'DeepSeek Sub', externalModelName: 'ds-sub-ext' }] };
}

function snapshot(over: Partial<any> = {}): any {
  return {
    version: 1,
    state: {
      version: 1,
      updatedAt: new Date().toISOString(),
      routing: { allowAgentPickEngine: false, lockedTarget: 'deepseek' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 42.5 },
      workbuddy: {
        enabled: true,
        selectedModel: 'wb-fast',
        allowAutoModelSwitch: false,
        autoSwitchScope: 'per_task',
        allowedAutoModels: ['wb-fast', 'wb-heavy'],
        maxTurns: 15,
        creditFuseLimit: 50,
        officialCredits: 120,
        activeTaskSpentCredits: 3,
        expiringSoon: [{ amount: 20, daysLeft: 3 }],
        quotaSource: 'oauth',
        lastSyncAt: null,
      },
      providerSettings: { deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium' } },
      cooldowns: {},
      quotas: { deepseek: { providerId: 'deepseek', driver: 'balance_api', status: 'ok', source: 'api', balance: 42.5, currency: 'CNY' } },
      tasks: [],
      ui: { pinnedSlots: ['deepseek'] },
    },
    providers: [
      { id: 'deepseek', label: 'DeepSeek', driver: 'api_agent', quota_driver: 'balance_api', configured: true, models: [{ id: 'deepseek-chat', context_window: 64000 }], thinkingKinds: 'model_switch' },
      { id: 'workbuddy', label: 'WorkBuddy', driver: 'cli_subagent', quota_driver: 'oauth_credits', configured: true, models: [], thinkingKinds: 'none' },
      { id: 'zhipu', label: 'Zhipu', driver: 'api_agent', quota_driver: 'rate_limit', configured: true, models: [{ id: 'glm-4', context_window: 128000, is_free: true }], thinkingKinds: 'field' },
    ],
    tiers: {
      free_first: { label: 'Free first', chain: [], fallback_on: [] },
      cheap_workhorse: { label: 'Cheap', chain: [], fallback_on: [] },
      workbuddy_cli: { label: 'WorkBuddy CLI', chain: [], fallback_on: [] },
    },
    cliReady: true,
    ...over,
  };
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                         */
/* ------------------------------------------------------------------ */

describe('hud pure helpers', () => {
  it('formats tokens, currency and countdowns like the v2 HUD', async () => {
    const t = await import('../hud/types');
    expect(t.formatTokens(999)).toBe('999');
    expect(t.formatTokens(1540)).toBe('1.5k');
    expect(t.formatTokens(12_400_000)).toBe('12M');
    expect(t.currencySymbol('CNY')).toBe('\u00a5');
    expect(t.currencySymbol('USD')).toBe('$');
    expect(t.balanceText({ isAvailable: true, currency: 'CNY', totalBalance: '42.50' } as any)).toBe('\u00a542.50');
    expect(t.balanceText(null)).toBe('--');
    expect(t.cacheRate(900, 300)).toBe('75%');
    expect(t.cacheRate(0, 0)).toBe('\u2014');
    expect(t.formatCountdown(new Date(10_000).toISOString(), 0)).toBe('10s');
    expect(t.formatCountdown(new Date(130_000).toISOString(), 0)).toBe('2m10s');
    expect(t.formatCountdown(new Date(0).toISOString(), 1000)).toBe('');
    expect(t.isCoolingDown(new Date(10_000).toISOString(), 0)).toBe(true);
    expect(t.esc('<a href="x">&')).toBe('&lt;a href=&quot;x&quot;&gt;&amp;');
  });
});

describe('capsuleView', () => {
  it('falls back to the exact legacy capsule when no hub snapshot exists', async () => {
    const { renderCapsule } = await import('../hud/capsuleView');
    const html = renderCapsule({ stats: stats(), snapshot: null, flash: null, now: 0 });
    expect(html).toContain('DS \u00a542.50');
    expect(html).toContain('0 tok/s');
    expect(html).toContain('Day 12k');
    expect(html).not.toContain('Run ');
    expect(html).toContain('agy-ds-dot');
  });

  it('renders a single dynamic provider slot, todo dot and flash', async () => {
    const { renderCapsule } = await import('../hud/capsuleView');
    const snap = snapshot();
    snap.state.ui.pinnedSlots = ['zhipu', 'workbuddy', 'deepseek'];
    snap.state.tasks = [{ taskId: 't1', tool: 'offload_fast_task', status: 'running', provider: 'zhipu', startedAt: '', updatedAt: '', logs: [] }];
    const html = renderCapsule({
      stats: stats(),
      snapshot: snap,
      flash: { kind: 'fallback', text: 'switched', model: 'glm-4', timestamp: 1000 },
      now: 1500,
      theme: 'dark',
    });
    expect(html).toContain('ag-capsule');
    expect(html).toContain('data-theme="dark"');
    expect(html).toContain('data-state="running"');
    expect(html).toContain('data-todo="true"');
    expect(html).toContain('ag-cap-todo-dot');
    expect(html).toContain('data-agy-hub-slot="zhipu"');
    // Contract UI v3.3 §2.2 — strictly one provider slot, no multi-slot pinned concatenation.
    expect((html.match(/data-agy-hub-slot=/g) ?? []).length).toBe(1);
    expect(html).not.toContain('agy-hub-pinned');
    expect(html).not.toContain('data-agy-hub-slot="workbuddy"');
    expect(html).not.toContain('\u26A1');
    expect(html).not.toContain('agy-hub-flash');
    // expired flash (no flash text in label either)
    expect(
      renderCapsule({ stats: stats(), snapshot: snap, flash: { kind: 'fallback', text: 'x', timestamp: 0 }, now: 5000 }),
    ).not.toContain('\u26A1');
  });

  it('renders all 8 capsule states with orthogonal lock/todo modifiers and SVG border', async () => {
    const { renderCapsule } = await import('../hud/capsuleView');
    const phases = ['idle', 'running', 'parallel', 'waiting', 'degraded', 'anomaly_low', 'anomaly_high', 'settled'] as const;
    for (const phase of phases) {
      const snap = snapshot({
        visualState: {
          phase,
          activeCount: phase === 'parallel' ? 3 : phase === 'idle' || phase === 'settled' ? 0 : 1,
          anomalyLevel: phase === 'anomaly_high' ? 5 : phase === 'anomaly_low' ? 2 : 0,
          anomalyCount: phase === 'anomaly_low' || phase === 'anomaly_high' ? 2 : 0,
          routingLocked: true,
          hasPendingTodo: true,
          ...(phase === 'degraded' ? { degradedReason: 'fallback' as const } : {}),
          ...(phase === 'settled' ? { settledSeq: 7 } : {}),
        },
      });
      const html = renderCapsule({ stats: stats(), snapshot: snap, flash: null, now: 10, theme: 'light' });
      expect(html).toContain('class="ag-capsule');
      expect(html).toContain(`data-state="${phase}"`);
      expect(html).toContain('data-theme="light"');
      expect(html).toContain('data-lock="true"');
      expect(html).toContain('data-todo="true"');
      expect(html).toContain('ag-cap-border');
      expect(html).toContain('cap-track');
      expect(html).toContain('cap-sweep');
      expect(html).toContain('rx="10" ry="10"');
      expect(html).toContain('pathLength="100"');
      expect(html).toContain('ag-cap-hatch');
      expect(html).toContain('ag-cap-label');
      expect(html).toContain('ag-cap-lanes');
      expect(html).toContain('ag-cap-todo-dot');
      expect(html).toContain('ag-cap-badge');
      if (phase === 'parallel') {
        expect(html).toContain('data-concurrency="3"');
        expect((html.match(/<i><\/i>/g) ?? []).length).toBe(3);
      }
      if (phase === 'settled') {
        expect(html).toContain('data-settled-seq="7"');
      }
      if (phase === 'anomaly_high') {
        expect(html).toContain('agy-hub-alert-red');
      }
    }
  });

  it('derives a safe fallback visual state when a legacy hub omits visualState', async () => {
    const { renderCapsule } = await import('../hud/capsuleView');
    const activity = {
      id: 'a1',
      source: 'native_subagent' as const,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'running' as const,
      startedAt: 0,
      lastActivityAt: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheHitTokens: 0,
      cacheMissTokens: 0,
      totalTokens: 100,
      retryCount: 0,
    };
    const snap = snapshot({ activeSubagents: [activity, { ...activity, id: 'a2' }] });
    delete snap.visualState;
    const html = renderCapsule({ stats: stats(), snapshot: snap, flash: null, now: 1000 });
    expect(html).toContain('data-state="parallel"');
    expect(html).toContain('data-concurrency="2"');
  });

  it('immediately overrides settled when a new live task is present', async () => {
    const { renderCapsule } = await import('../hud/capsuleView');
    const snap = snapshot({
      visualState: {
        phase: 'settled',
        activeCount: 0,
        anomalyLevel: 0,
        anomalyCount: 0,
        routingLocked: false,
        hasPendingTodo: false,
        settledSeq: 4,
      },
      activeSubagents: [
        {
          id: 'fresh',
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
          totalTokens: 1,
          retryCount: 0,
        },
      ],
    });
    const html = renderCapsule({ stats: stats(), snapshot: snap, flash: null, now: 5000 });
    expect(html).toContain('data-state="running"');
    expect(html).not.toContain('data-state="settled"');
  });
});

describe('providerCards / taskDrawer', () => {
  it('renders routing switch, tiers, provider LEDs and cooldown countdown', async () => {
    const cards = await import('../hud/providerCards');
    const snap = snapshot();
    snap.state.cooldowns = { zhipu: { until: new Date(Date.now() + 90_000).toISOString(), reason: '429' } };
    const deps = { stats: stats(), snapshot: snap, subagentConfig: subagentConfig(), now: Date.now(), selectedProviderId: 'deepseek' };
    const routing = cards.renderRouting(snap);
    expect(routing).toContain('agy-hub-tier-toggle');
    expect(routing).toContain('agy-hub-tier-thumb');
    expect(routing).toContain('Free First');
    expect(routing).toContain('Workhorse');
    expect(routing).toContain('data-agy-hub-value="free_first"');
    expect(routing).toContain('data-agy-hub-value="cheap_workhorse"');
    expect(routing).not.toContain('workbuddy_cli');
    expect(routing).not.toContain('WorkBuddy CLI');

    const list = cards.renderProviderList(deps);
    expect(list).toContain('agy-hub-cooldown');
    expect(list).toContain('cooldown 1m');
    expect(list).toContain('data-agy-hub-control="pin"');

    const ds = cards.renderCapabilityCard(deps);
    expect(ds).toContain('Main Agent');
    expect(ds).toContain('data-agy-ds-control="subagent-model"');
    expect(ds).toContain('data-agy-ds-control="orchestrator-effort"');
    expect(ds).toContain('Topped Up');
    expect(ds).toContain('Granted');

    const zhipu = cards.renderCapabilityCard({ ...deps, selectedProviderId: 'zhipu' });
    expect(zhipu).toContain('data-agy-hub-control="provider-model"');
    expect(zhipu).toContain('(free)');
    expect(ds).not.toContain('data-agy-hub-control="tier"');
    expect(zhipu).not.toContain('data-agy-hub-control="tier"');

    const wb = cards.renderCapabilityCard({ ...deps, selectedProviderId: 'workbuddy' });
    expect(wb).toContain('Agent CLI');
    expect(wb).toContain('data-agy-hub-control="wb-auto"');
    expect(wb).toContain('data-agy-hub-control="open-login"');
    expect(wb).toContain('data-agy-hub-control="toggle-provider-disabled"');
    expect(wb).not.toContain('data-agy-hub-control="tier"');
  });

  it('renders a favorites-only superellipse dock and marks disabled pinned providers', async () => {
    const dock = await import('../hud/sourceDock');
    const cards = await import('../hud/providerCards');
    const { HUD_BASE_CSS } = await import('../hud/stylesBase');

    const providers = [
      { id: 'deepseek', label: 'DeepSeek', driver: 'api_agent' as const, quota_driver: 'balance_api', configured: true, models: [], thinkingKinds: 'field' as const },
      { id: 'workbuddy', label: 'WorkBuddy', driver: 'cli_subagent' as const, quota_driver: 'oauth_credits', configured: false, models: [], thinkingKinds: 'none' as const },
    ];
    // Contract UI v3.3 §2.3 — favorites-only dock renders ONLY pinnedSlots.
    expect(dock.selectDockProviders(providers, ['deepseek', 'workbuddy']).map((p) => p.id)).toEqual([
      'deepseek',
      'workbuddy',
    ]);
    expect(dock.selectDockProviders(providers, ['deepseek']).map((p) => p.id)).toEqual(['deepseek']);
    expect(dock.selectDockProviders(providers, [])).toEqual([]);

    const html = dock.renderSourceDock({
      providers,
      pinnedSlots: ['deepseek', 'workbuddy'],
      activeProviderId: 'deepseek',
      disabledProviders: ['workbuddy'],
    });
    expect(html).toContain('agy-hub-dock-shape');
    expect(html).toContain('agy-hub-dock-ring');
    expect(html).toContain('agy-hub-dock-btn--disabled');
    const unpinnedHtml = dock.renderSourceDock({
      providers,
      pinnedSlots: ['deepseek'],
      activeProviderId: 'deepseek',
    });
    expect(unpinnedHtml).not.toContain('data-agy-hub-value="workbuddy"');
    expect(HUD_BASE_CSS).toContain("clip-path:path('M 22,0 C 38.7,0 44,5.3 44,22");
    expect(HUD_BASE_CSS).toContain('#agy-deepseek-hud[data-agy-theme="dark"]{background:rgba(24,24,27,.95);color:#f4f4f5;');
    expect(HUD_BASE_CSS).toContain('#agy-deepseek-hud.agy-ds-low[data-agy-theme="dark"]{background:rgba(69,10,10,.95);color:#fecaca;');

    const snap = snapshot();
    snap.state.disabledProviders = ['deepseek'];
    const dsCard = cards.renderCapabilityCard({
      stats: stats(),
      snapshot: snap,
      subagentConfig: subagentConfig(),
      now: Date.now(),
      selectedProviderId: 'deepseek',
    });
    expect(dsCard).toContain('Disabled \u2014 Agent auto-routing blocked');
    expect(dsCard).not.toContain('data-agy-hub-control="open-login"');
    expect(dsCard).toContain('data-agy-hub-input="provider-api-key"');
    expect(dsCard).toContain('data-agy-hub-control="toggle-provider-disabled" data-agy-hub-value="deepseek"');
  });

  it('renders the enlarged circular Hub keystone while keeping provider superellipses', async () => {
    const dock = await import('../hud/sourceDock');
    const { HUD_BASE_CSS } = await import('../hud/stylesBase');
    const providers = [
      { id: 'deepseek', label: 'DeepSeek', driver: 'api_agent' as const, quota_driver: 'balance_api', configured: true, models: [], thinkingKinds: 'field' as const },
    ];
    const idleHtml = dock.renderSourceDock({ providers, activeProviderId: 'deepseek', pinnedSlots: ['deepseek'] });
    const kStart = idleHtml.indexOf('data-agy-hub-value="overview"');
    const kEnd = idleHtml.indexOf('data-agy-hub-value="deepseek"', kStart);
    const idleKeystone = idleHtml.slice(kStart, kEnd);
    expect(idleKeystone).toContain('agy-hub-keystone');
    expect(idleKeystone).toContain('viewBox="0 0 52 52"');
    expect(idleKeystone).toContain('<circle class="hub-fill"');
    expect(idleKeystone).toContain('r="23"');
    expect(idleKeystone).not.toContain('hub-orbit');
    expect(idleKeystone).toContain('orb-glow-bloom');
    expect(idleKeystone).toContain('orb-glow-spotlight');
    expect(idleKeystone).toContain('orb-glow-rainbow');
    expect(idleKeystone).toContain('orb-rainbow-ring');
    expect(idleKeystone).toContain('orb-core');
    expect(idleKeystone).toContain('hub-glyph');
    expect(idleKeystone).not.toContain('hub-reticle');
    expect(HUD_BASE_CSS).not.toContain('.hub-reticle');
    expect(idleKeystone).toContain('data-running="false"');
    expect(idleKeystone).toContain('data-locked="false"');
    expect(idleKeystone).not.toContain('agy-hub-dock-ring');
    expect(idleKeystone).not.toContain('data-anomaly=');
    // Provider buttons keep the 44px superellipse shape.
    expect(idleHtml).toContain('agy-hub-dock-shape');
    expect(idleHtml).toContain('agy-hub-dock-ring');

    const activeHtml = dock.renderSourceDock({
      providers,
      pinnedSlots: ['deepseek'],
      activeProviderId: 'overview',
      visualState: {
        phase: 'parallel',
        activeCount: 3,
        anomalyLevel: 4,
        anomalyCount: 2,
        routingLocked: true,
        hasPendingTodo: true,
      },
    });
    expect(activeHtml).toContain('data-running="true"');
    expect(activeHtml).toContain('data-locked="true"');
    expect(activeHtml).toContain('data-anomaly="high"');
    expect(activeHtml).toContain('data-count="3"');
    expect((activeHtml.match(/class="hub-dot"/g) ?? []).length).toBe(3);

    const lowHtml = dock.renderSourceDock({
      providers,
      pinnedSlots: ['deepseek'],
      activeProviderId: 'overview',
      visualState: {
        phase: 'anomaly_low',
        activeCount: 0,
        anomalyLevel: 2,
        anomalyCount: 1,
        routingLocked: false,
        hasPendingTodo: false,
      },
    });
    expect(lowHtml).toContain('data-anomaly="low"');
    expect(lowHtml).toContain('data-running="false"');

    expect(HUD_BASE_CSS).toContain('width:52px;height:52px;border-radius:50%');
    expect(HUD_BASE_CSS).toContain('margin-bottom:10px');
    expect(HUD_BASE_CSS).toContain('--hub-fill:rgba(255,255,255,0.95)');
    expect(HUD_BASE_CSS).toContain('--hub-fill:rgba(68,72,86,0.96)');
    expect(HUD_BASE_CSS).toContain('background:var(--hub-fill,rgba(255,255,255,0.95))');
    expect(HUD_BASE_CSS).not.toContain('.hub-orbit');
    expect(HUD_BASE_CSS).not.toContain('agy-hub-orbit');
    expect(HUD_BASE_CSS).not.toContain('filter:blur(7px)');
    expect(HUD_BASE_CSS).not.toContain('filter:blur(');
    expect(HUD_BASE_CSS).toContain('animation:orb-spin-cw 4s linear infinite');
    expect(HUD_BASE_CSS).toContain('animation:orb-spin-ccw 4s linear infinite');
    expect(HUD_BASE_CSS).toContain('scale(1.06) rotate(45deg)');
    expect(HUD_BASE_CSS).toContain('260ms cubic-bezier(0.22, 1, 0.36, 1)');
    expect(HUD_BASE_CSS).toContain('[data-anomaly="high"] .agy-hub-keystone-shape');
    expect(HUD_BASE_CSS).toContain('animation:agy-hub-keystone-glow 2.6s ease-in-out infinite');
  });

  it('defines pure-GPU 8-state capsule styles with tabular-nums', async () => {
    const { HUD_BASE_CSS } = await import('../hud/stylesBase');
    expect(HUD_BASE_CSS).toContain('font-variant-numeric:tabular-nums');
    expect(HUD_BASE_CSS).toContain('border-radius:10px');
    expect(HUD_BASE_CSS).toContain('rx:10px;ry:10px');
    expect(HUD_BASE_CSS).toContain('font-weight:800');
    expect(HUD_BASE_CSS).toContain('--ag-cap-source:#000000');
    expect(HUD_BASE_CSS).toContain('--ag-cap-source:#ffffff');
    expect(HUD_BASE_CSS).toContain('opacity:0.78');
    expect(HUD_BASE_CSS).toContain('.ag-capsule[data-state="idle"]{opacity:0.78;border:0;box-shadow:none;}');
    expect(HUD_BASE_CSS).toContain('.ag-capsule[data-state="idle"] .cap-track{stroke:transparent;opacity:0;}');
    expect(HUD_BASE_CSS).toContain('opacity:1;filter:none');
    expect(HUD_BASE_CSS).toContain('filter:brightness(0.80) saturate(0.92)');
    expect(HUD_BASE_CSS).toContain('animation:ag-cap-rainbow-spin 3s linear infinite');
    expect(HUD_BASE_CSS).toContain('stroke-dasharray:5 4');
    expect(HUD_BASE_CSS).toContain('2.4s ease-in-out infinite');
    expect(HUD_BASE_CSS).toContain('stroke-dasharray:3.5 2.5');
    expect(HUD_BASE_CSS).toContain('6s linear infinite');
    expect(HUD_BASE_CSS).toContain('width:35%');
    expect(HUD_BASE_CSS).toContain('45deg');
    expect(HUD_BASE_CSS).toContain('stroke-width:1.4px');
    expect(HUD_BASE_CSS).toContain('animation:ag-cap-alert-pulse 2.6s ease-in-out infinite');
    expect(HUD_BASE_CSS).toContain('850ms ease-out 1 both');
    expect(HUD_BASE_CSS).not.toContain('.ag-capsule[data-lock="true"]::before');
    expect(HUD_BASE_CSS).toContain('width:3px');
    expect(HUD_BASE_CSS).toContain('.ag-capsule[data-todo="true"] .ag-cap-todo-dot');
    expect(HUD_BASE_CSS).toContain('width:3.5px');
    const keyframeBlocks = HUD_BASE_CSS.match(/@keyframes\s+[\w-]+\{(?:[^{}]|\{[^{}]*\})*\}/g) ?? [];
    expect(keyframeBlocks.length).toBeGreaterThan(0);
    for (const block of keyframeBlocks) expect(block).not.toContain('blur(');
  });

  it('renders the task drawer with an Abort button for running tasks', async () => {
    const drawer = await import('../hud/taskDrawer');
    const snap = snapshot();
    snap.state.tasks = [
      { taskId: 'run-1', tool: 'delegate_heavy_subagent', status: 'running', provider: 'deepseek', model: 'deepseek-chat', tier: 'free_first', startedAt: new Date(Date.now() - 5000).toISOString(), updatedAt: '', spent: '$0.01', tokens: { input: 1000, output: 200 }, logs: ['line one', 'line two'] },
      { taskId: 'done-1', tool: 'offload_fast_task', status: 'completed', startedAt: '', updatedAt: '', logs: [] },
    ];
    const html = drawer.renderTaskDrawer(snap, Date.now());
    expect(html).toContain('data-agy-hub-control="abort"');
    expect(html).toContain('data-agy-hub-value="run-1"');
    expect(html).toContain('line two');
    expect(html).toContain('in 1k');
    expect(drawer.renderTaskDrawer(snapshot(), Date.now())).toContain('No subagent tasks yet');
  });
});

/* ------------------------------------------------------------------ */
/* Bundled sandbox                                                      */
/* ------------------------------------------------------------------ */

let bundleSource = '';
let tmpOut = '';

beforeAll(() => {
  tmpOut = path.join(mkdtempSync(path.join(tmpdir(), 'hud-bundle-')), 'deepseekHudPreload.js');
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'bundle-hud.mjs'), '--out', tmpOut, '--quiet'], {
    cwd: ROOT,
    stdio: 'pipe',
  });
  bundleSource = readFileSync(tmpOut, 'utf8');
}, 120_000);

afterEach(() => {
  vi.restoreAllMocks();
});

function boot(overrides: Partial<Record<string, any>> = {}) {
  const { JSDOM } = require('jsdom') as typeof import('jsdom');
  const dom = new JSDOM(
    `<!doctype html><html><body>
      <div id="app" style="width:900px;height:400px">
        <textarea id="composer" style="width:800px;height:120px"></textarea>
      </div>
    </body></html>`,
    { pretendToBeVisual: true, url: 'http://localhost/' },
  );
  const ipc = createIpc(overrides);
  const requires: string[] = [];

  // jsdom window lacks matchMedia in some versions.
  const win = dom.window as any;
  if (!win.matchMedia) {
    win.matchMedia = (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} });
  }

  const sandbox: Record<string, unknown> = {
    require: (id: string) => {
      requires.push(id);
      if (id !== 'electron') throw new Error(`Unexpected require: ${id}`);
      return { ipcRenderer: ipc };
    },
    module: { exports: {} },
    exports: {},
    console,
    setTimeout: dom.window.setTimeout.bind(dom.window),
    clearTimeout: dom.window.clearTimeout.bind(dom.window),
    setInterval: dom.window.setInterval.bind(dom.window),
    clearInterval: dom.window.clearInterval.bind(dom.window),
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Promise,
    RegExp,
    Error,
    parseInt,
    parseFloat,
    isNaN,
  };
  sandbox.window = win;
  sandbox.document = dom.window.document;
  sandbox.globalThis = sandbox;

  runInNewContext(bundleSource, sandbox);
  return { dom, ipc, requires, win, document: dom.window.document };
}

describe('bundled HUD preload', () => {
  it('is a single self-contained IIFE whose only external require is electron', () => {
    expect(bundleSource.startsWith('/* eslint-disable */')).toBe(true);
    expect(bundleSource).toContain("require('electron')");
    const externals = [...bundleSource.matchAll(/require\(\s*(['"])([^'"]+)\1\s*\)/g)].map((m) => m[2]);
    expect(new Set(externals)).toEqual(new Set(['electron']));
    expect(bundleSource).not.toMatch(/require\(\s*['"]\./);
    expect(bundleSource).toContain('__agyRequire');
  });

  it('boots inside a vm sandbox and renders the capsule + popover', async () => {
    const { document, ipc, requires } = boot();
    expect(new Set(requires)).toEqual(new Set(['electron']));
    await new Promise((r) => setTimeout(r, 30));

    const badge = document.getElementById('agy-deepseek-hud');
    expect(badge).toBeTruthy();
    expect(document.getElementById('agy-deepseek-hud-style')).toBeTruthy();
    expect(ipc.on).toHaveBeenCalledWith('hub:state', expect.any(Function));
    expect(ipc.on).toHaveBeenCalledWith('hub:flash', expect.any(Function));
    expect(ipc.on).toHaveBeenCalledWith('deepseek:dump-overlays', expect.any(Function));
    expect(ipc.invoke).toHaveBeenCalledWith('deepseek:get-stats');
    expect(ipc.invoke).toHaveBeenCalledWith('hub:get-state');
  });

  it('reacts to hub:state and hub:flash pushes without polling', async () => {
    const { document, ipc } = boot({ 'hub:get-state': () => Promise.reject(new Error('offline')) });
    await new Promise((r) => setTimeout(r, 20));

    const snap = snapshot();
    snap.state.ui.pinnedSlots = ['zhipu'];
    snap.providerStats = {
      zhipu: { runTokens: 120, todayTokens: 120, tokensPerSec: 25, activeCount: 1 },
    };
    ipc.emit('hub:state', snap);
    const badge = document.getElementById('agy-deepseek-hud')!;
    expect(badge.innerHTML).toContain('data-agy-hub-slot="zhipu"');
    expect((badge.innerHTML.match(/data-agy-hub-slot=/g) ?? []).length).toBe(1);

    ipc.emit('hub:flash', { kind: 'auto_model', text: 'auto', model: 'glm-4', timestamp: Date.now() });
    expect(badge.classList.contains('agy-hub-flashing')).toBe(true);
    expect(badge.querySelector('.ag-cap-label')!.innerHTML).not.toContain('\u26A1');

    // 1.5s flash expires
    await new Promise((r) => setTimeout(r, 1700));
    expect(document.getElementById('agy-deepseek-hud')!.classList.contains('agy-hub-flashing')).toBe(false);
    expect(document.getElementById('agy-deepseek-hud')!.querySelector('.ag-cap-label')!.innerHTML).not.toContain('\u26A1');
  });

  it('drives hub controls over IPC (routing, tier, pin, abort)', async () => {
    const { document, ipc } = boot();
    await new Promise((r) => setTimeout(r, 20));
    const popover = document.getElementById('agy-deepseek-popover')!;

    popover.querySelector<HTMLElement>('[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]')!.click();
    await new Promise((r) => setTimeout(r, 10));

    popover.querySelector<HTMLElement>('[data-agy-hub-control="tier"][data-agy-hub-value="free_first"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-routing', expect.objectContaining({ lockedTarget: 'free_first' }));

    popover.querySelector<HTMLElement>('[data-agy-hub-control="tier"][data-agy-hub-value="cheap_workhorse"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-routing', expect.objectContaining({ lockedTarget: 'cheap_workhorse' }));

    popover.querySelector<HTMLElement>('[data-agy-hub-control="pin"][data-agy-hub-value="zhipu"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-pinned-slots', ['deepseek', 'zhipu']);

    const snap = snapshot();
    snap.state.tasks = [{ taskId: 'run-9', tool: 'offload_fast_task', status: 'running', provider: 'deepseek', startedAt: '', updatedAt: '', logs: [] }];
    ipc.emit('hub:state', snap);
    popover.querySelector<HTMLElement>('[data-agy-hub-control="select-provider"][data-agy-hub-value="deepseek"]')!.click();
    await new Promise((r) => setTimeout(r, 10));

    popover.querySelector<HTMLElement>('[data-agy-hub-control="abort"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ipc.invoke).toHaveBeenCalledWith('hub:abort-task', 'run-9');

    popover.querySelector<HTMLElement>('[data-agy-hub-control="toggle-provider-disabled"][data-agy-hub-value="deepseek"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-provider-disabled', 'deepseek', true);

    popover.querySelector<HTMLElement>('[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    popover.querySelector<HTMLElement>('[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy"]')!.click();
    await new Promise((r) => setTimeout(r, 10));

    popover.querySelector<HTMLElement>('[data-agy-hub-control="open-login"][data-agy-hub-value="workbuddy"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    popover.querySelector<HTMLElement>('[data-agy-hub-control="wb-login-region"][data-agy-hub-value="cn"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(ipc.invoke).toHaveBeenCalledWith('hub:open-provider-login', { providerId: 'workbuddy', edition: 'cn' });
  });

  it('keeps legacy DeepSeek controls and the dump-overlays channel', async () => {
    const { document, ipc } = boot();
    await new Promise((r) => setTimeout(r, 20));
    const popover = document.getElementById('agy-deepseek-popover')!;

    const modelSelect = popover.querySelector<HTMLSelectElement>('[data-agy-ds-control="subagent-model"]')!;
    modelSelect.value = 'ds-sub';
    modelSelect.dispatchEvent(new (document.defaultView as any).Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));
    expect(ipc.invoke).toHaveBeenCalledWith('deepseek:set-subagent-model', 'ds-sub');

    ipc.emit('deepseek:dump-overlays');
    expect(ipc.send).toHaveBeenCalledWith('deepseek:overlays-result', expect.any(String));
    const payload = JSON.parse((ipc.send.mock.calls.at(-1) as any[])[1]);
    expect(payload).toHaveProperty('viewport');
    expect(payload).toHaveProperty('overlays');
  });

  it('gracefully degrades when every hub channel rejects', async () => {
    const { document } = boot({
      'hub:get-state': () => Promise.reject(new Error('no hub')),
      'hub:set-routing': () => Promise.reject(new Error('no hub')),
    });
    await new Promise((r) => setTimeout(r, 30));
    const badge = document.getElementById('agy-deepseek-hud');
    expect(badge).toBeTruthy();
    expect(badge!.innerHTML).toContain('DS');
  });

  it('switches providers via the Overview provider list and hydrates icons', async () => {
    const { document, ipc } = boot({
      'hub:get-icon': () => ({ success: true, providerId: 'overview', dataUrl: 'data:image/png;base64,AAAA' }),
    });
    await new Promise((r) => setTimeout(r, 20));
    const popover = document.getElementById('agy-deepseek-popover')!;

    popover.querySelector<HTMLElement>('[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]')!.click();
    await new Promise((r) => setTimeout(r, 20));

    const row = popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="select-provider"][data-agy-hub-value="zhipu"]',
    )!;
    expect(row).toBeTruthy();
    row.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(popover.innerHTML).toContain('zhipu');

    const slot = popover.querySelector<HTMLElement>('[data-agy-icon-id]');
    expect(slot).toBeTruthy();
    await new Promise((r) => setTimeout(r, 10));
    expect(ipc.invoke).toHaveBeenCalledWith('hub:get-icon', expect.anything(), undefined, expect.stringMatching(/^(light|dark)$/));
    expect(slot!.querySelector('img')).toBeTruthy();
  });

  it('opens the companion analytics popover with zero foreignObject and closes it', async () => {
    const { document } = boot();
    document.getElementById('composer')!.getBoundingClientRect = () =>
      ({
        left: 100,
        top: 200,
        right: 900,
        bottom: 320,
        width: 800,
        height: 120,
        x: 100,
        y: 200,
        toJSON: () => ({}),
      }) as DOMRect;
    await new Promise((r) => setTimeout(r, 20));

    const badge = document.getElementById('agy-deepseek-hud')!;
    badge.click();
    await new Promise((r) => setTimeout(r, 10));

    const popover = document.getElementById('agy-deepseek-popover')!;
    const toggle = popover.querySelector<HTMLElement>('[data-agy-hub-control="toggle-stats"]')!;
    expect(toggle).toBeTruthy();
    toggle.click();
    await new Promise((r) => setTimeout(r, 10));

    const analytics = document.getElementById('agy-hub-analytics-popover');
    expect(analytics).toBeTruthy();
    expect(analytics!.classList.contains('agy-ds-pop-open')).toBe(true);
    expect(analytics!.querySelectorAll('foreignObject').length).toBe(0);

    const close = analytics!.querySelector<HTMLElement>('[data-agy-hub-control="close-analytics"]')!;
    expect(close).toBeTruthy();
    close.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(analytics!.classList.contains('agy-ds-pop-open')).toBe(false);
  });

  it('drives capsule + keystone visuals from pushed visualState without red-flash timers', async () => {
    const { document, ipc } = boot();
    await new Promise((r) => setTimeout(r, 20));
    const badge = document.getElementById('agy-deepseek-hud')!;
    const popover = document.getElementById('agy-deepseek-popover')!;
    expect(badge.classList.contains('agy-ds-v32')).toBe(true);
    expect(badge.querySelector('.ag-capsule')).toBeTruthy();

    ipc.emit(
      'hub:state',
      snapshot({
        visualState: {
          phase: 'parallel',
          activeCount: 3,
          anomalyLevel: 0,
          anomalyCount: 0,
          routingLocked: true,
          hasPendingTodo: true,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    const capsule = badge.querySelector('.ag-capsule')!;
    expect(capsule.getAttribute('data-state')).toBe('parallel');
    expect(capsule.getAttribute('data-concurrency')).toBe('3');
    expect(capsule.getAttribute('data-lock')).toBe('true');
    expect(capsule.getAttribute('data-todo')).toBe('true');
    expect(capsule.querySelectorAll('.ag-cap-lanes i').length).toBe(3);
    expect(badge.classList.contains('agy-hub-alert-red')).toBe(false);
    expect(badge.getAttribute('data-visual-state')).toBe('parallel');

    const keystone = popover.querySelector('.agy-hub-keystone')!;
    expect(keystone).toBeTruthy();
    expect(keystone.getAttribute('data-running')).toBe('true');
    expect(keystone.getAttribute('data-locked')).toBe('true');
    expect(keystone.getAttribute('data-anomaly')).toBeNull();
    expect(keystone.querySelectorAll('.hub-dots .hub-dot').length).toBe(3);
    expect(keystone.querySelector('svg')?.getAttribute('viewBox')).toBe('0 0 52 52');

    ipc.emit(
      'hub:state',
      snapshot({
        visualState: {
          phase: 'anomaly_high',
          activeCount: 0,
          anomalyLevel: 5,
          anomalyCount: 3,
          routingLocked: false,
          hasPendingTodo: false,
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(badge.querySelector('.ag-capsule')!.getAttribute('data-state')).toBe('anomaly_high');
    expect(badge.classList.contains('agy-hub-alert-red')).toBe(false);
    expect(badge.getAttribute('data-visual-state')).toBe('anomaly_high');
    const anomalyKeystone = popover.querySelector('.agy-hub-keystone')!;
    expect(anomalyKeystone.getAttribute('data-anomaly')).toBe('high');
    expect(anomalyKeystone.getAttribute('data-running')).toBe('false');
  });

  it('preserves keystone and superellipse button bodies on first-load async icon hydration', async () => {
    const { document } = boot({
      'hub:get-state': () => {
        const snap = snapshot();
        snap.state.ui.pinnedSlots = ['deepseek', 'workbuddy'];
        return snap;
      },
      'hub:get-icon': (providerId: string) => ({
        success: true,
        providerId,
        dataUrl: `data:image/png;base64,ICON_${providerId}`,
      }),
    });
    await new Promise((r) => setTimeout(r, 30));
    const popover = document.getElementById('agy-deepseek-popover')!;

    // No outer dock button should carry data-agy-icon-id (only inner .agy-hub-icon-slot spans).
    const buttons = Array.from(popover.querySelectorAll<HTMLButtonElement>('button.agy-hub-dock-btn'));
    expect(buttons.length).toBeGreaterThanOrEqual(2);
    for (const btn of buttons) {
      expect(btn.hasAttribute('data-agy-icon-id')).toBe(false);
    }

    // Hub Keystone preserves its circular shape, SVG, glyph wrapper, and hydrated img inside slot.
    const keystone = popover.querySelector<HTMLElement>('button.agy-hub-keystone')!;
    expect(keystone).toBeTruthy();
    expect(keystone.querySelector('.agy-hub-keystone-shape')).toBeTruthy();
    expect(keystone.querySelector('svg.agy-hub-keystone-svg')).toBeTruthy();
    expect(keystone.querySelector('.hub-glyph .agy-hub-icon-slot img.agy-hub-icon-img')).toBeTruthy();

    // Provider superellipse buttons preserve their shape, ring SVG, and hydrated img inside slot.
    const dsBtn = popover.querySelector<HTMLElement>('button.agy-hub-dock-btn[data-agy-hub-value="deepseek"]')!;
    expect(dsBtn).toBeTruthy();
    expect(dsBtn.querySelector('.agy-hub-dock-shape')).toBeTruthy();
    expect(dsBtn.querySelector('svg.agy-hub-dock-ring')).toBeTruthy();
    expect(dsBtn.querySelector('.agy-hub-dock-shape .agy-hub-icon-slot img.agy-hub-icon-img')).toBeTruthy();

    const wbBtn = popover.querySelector<HTMLElement>('button.agy-hub-dock-btn[data-agy-hub-value="workbuddy"]')!;
    expect(wbBtn).toBeTruthy();
    expect(wbBtn.querySelector('.agy-hub-dock-shape')).toBeTruthy();
    expect(wbBtn.querySelector('svg.agy-hub-dock-ring')).toBeTruthy();
    expect(wbBtn.querySelector('.agy-hub-dock-shape .agy-hub-icon-slot img.agy-hub-icon-img')).toBeTruthy();
  });

  it('handles Electron 2-arg (event, payload) hub:state pushes, syncs RUN stats, and renders header rate + metrics card', async () => {
    const initialSnap = snapshot();
    let currentSnap = initialSnap;
    const { document, ipc } = boot({ 'hub:get-state': () => currentSnap });
    await new Promise((r) => setTimeout(r, 20));

    const snap = {
      ...snapshot(),
      deepseekStats: {
        active: 1,
        activeSince: Date.now() - 2000,
        session: {
          inputTokens: 1200,
          outputTokens: 600,
          cacheHitTokens: 800,
          cacheMissTokens: 400,
          reasoningTokens: 0,
          totalTokens: 1800,
          requests: 2,
        },
        today: {
          inputTokens: 5000,
          outputTokens: 2500,
          cacheHitTokens: 4000,
          cacheMissTokens: 1000,
          reasoningTokens: 0,
          totalTokens: 7500,
          requests: 5,
        },
        balance: null,
        sessionEffort: null,
        orchestrator: null,
        subagent: null,
        subagentModel: null,
        lastRequest: null,
      },
      activeSubagents: [
        {
          id: 'live-1',
          source: 'native_subagent',
          providerId: 'deepseek',
          modelId: 'deepseek-chat',
          status: 'running',
          startedAt: Date.now() - 2000,
          lastActivityAt: Date.now(),
          inputTokens: 1200,
          outputTokens: 600,
          cacheHitTokens: 800,
          cacheMissTokens: 400,
          totalTokens: 1800,
          tokensPerSec: 420,
          retryCount: 0,
        },
      ],
      tokensPerSec: 420,
      visualState: {
        phase: 'running',
        activeCount: 1,
        anomalyCount: 0,
        anomalyLevel: 0,
        locked: false,
        todo: false,
      },
    };

    // Simulate real Electron ipcRenderer.on(channel, (event, payload) => ...)
    currentSnap = snap;
    ipc.emit('hub:state', { sender: {} }, snap);
    await new Promise((r) => setTimeout(r, 10));

    const badge = document.getElementById('agy-deepseek-hud')!;
    const capsule = badge.querySelector<HTMLElement>('.ag-capsule')!;
    expect(capsule.getAttribute('data-state')).toBe('running');
    expect(badge.textContent).toContain('420 tok/s');
    expect(badge.textContent).not.toContain('Run ');

    // Open popover to inspect Keystone running state, DeepSeek This Run tile, and Overview Token Speed KPI.
    badge.click();
    await new Promise((r) => setTimeout(r, 10));
    const popover = document.getElementById('agy-deepseek-popover')!;
    const keystone = popover.querySelector<HTMLElement>('button.agy-hub-keystone')!;
    expect(keystone.getAttribute('data-running')).toBe('true');
    expect(popover.textContent).toContain('This Run');
    expect(popover.textContent).toContain('1.8k');

    // Switch to Overview panel to verify top-right header rate + unified range-slider metrics card.
    keystone.click();
    await new Promise((r) => setTimeout(r, 10));
    const overviewHeader = popover.querySelector('.agy-hub-panel-head')!;
    expect(overviewHeader.textContent).toContain('420 tok/s');
    expect(popover.textContent).toContain('Tokens');
    expect(popover.textContent).toContain('Spent');
    expect(popover.textContent).toContain('Open Analytics \u2197');
    expect(popover.textContent).not.toContain('Rate (tok/s)');
    expect(popover.textContent).not.toContain('Today Tokens');
  });
});

describe('themeSampler deep DOM sampling', () => {
  it('walks a 10-level transparent tree to a light body despite dark OS matchMedia', async () => {
    const { JSDOM } = require('jsdom') as typeof import('jsdom');
    const dom = new JSDOM(
      `<!doctype html><html><body style="background:#ffffff">
        <div id="l1"><div id="l2"><div id="l3"><div id="l4"><div id="l5">
        <div id="l6"><div id="l7"><div id="l8"><div id="l9">
        <textarea id="composer"></textarea>
        </div></div></div></div></div></div></div></div></div>
      </body></html>`,
      { pretendToBeVisual: true, url: 'http://localhost/' },
    );
    const win = dom.window as any;
    win.matchMedia = (q: string) => ({ matches: true, media: q, addEventListener: () => {}, removeEventListener: () => {} });

    const { sampleAntigravityTheme } = await import('../hud/themeSampler');
    const composer = dom.window.document.getElementById('composer');
    const sampled = sampleAntigravityTheme(
      dom.window.document,
      win,
      composer,
      (el: Element) => dom.window.getComputedStyle(el),
    );
    expect(sampled.mode).toBe('light');
  });
});

