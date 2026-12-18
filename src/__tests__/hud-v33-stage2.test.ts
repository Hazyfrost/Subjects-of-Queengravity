import { describe, expect, it } from 'vitest';
import type { HubPublicSnapshot, SubagentActivity, VisibleProviderSummary } from '../hud/types';
import { HUD_CSS } from '../hud/styles';
import { HUD_BASE_CSS } from '../hud/stylesBase';
import { renderCapsule, selectCapsuleFocus, selectCapsuleProvider } from '../hud/capsuleView';
import { MAX_DOCK_PRESETS, renderSourceDock, selectDockProviders } from '../hud/sourceDock';
import { renderSourceRail } from '../hud/providerCards';

function makeProvider(overrides: Partial<VisibleProviderSummary> = {}): VisibleProviderSummary {
  return {
    id: 'deepseek',
    label: 'DeepSeek',
    driver: 'api_agent',
    quota_driver: 'balance_api',
    configured: true,
    models: [],
    thinkingKinds: 'field',
    hasApiKey: true,
    ...overrides,
  };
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

function makeSnapshot(overrides: Partial<HubPublicSnapshot> = {}): HubPublicSnapshot {
  return {
    version: 1,
    cliReady: true,
    tiers: {},
    providers: [
      makeProvider({ id: 'deepseek', label: 'DeepSeek', category: 'official' }),
      makeProvider({
        id: 'workbuddy',
        label: 'WorkBuddy',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        category: 'cli',
        thinkingKinds: 'none',
      }),
      makeProvider({ id: 'openrouter_free', label: 'OpenRouter Free', category: 'relay' }),
      makeProvider({ id: 'zhipu', label: 'Zhipu', category: 'official' }),
    ],
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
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
      ui: { pinnedSlots: ['deepseek'] },
    },
    activeSubagents: [],
    errorAgentCount: 0,
    ...overrides,
  };
}

function withPinned(snap: HubPublicSnapshot, pinnedSlots: string[]): HubPublicSnapshot {
  return { ...snap, state: { ...snap.state, ui: { pinnedSlots } } };
}

/* ------------------------------------------------------------------ */
/* §2.1 Google-style flowing rainbow ring on Hub keystone button       */
/* ------------------------------------------------------------------ */

describe('§2.1 Google-style flowing rainbow ring on Hub keystone', () => {
  it('renders a rainbow ring element on the 52x52 circular keystone button', () => {
    const html = renderSourceDock({
      providers: [makeProvider({ id: 'deepseek', label: 'DeepSeek' })],
      activeProviderId: 'overview',
      pinnedSlots: ['deepseek'],
    });
    const kStart = html.indexOf('data-agy-hub-value="overview"');
    const kEnd = html.indexOf('data-agy-hub-value="deepseek"', kStart);
    const keystone = html.slice(kStart, kEnd);
    expect(keystone).toContain('agy-hub-keystone');
    expect(keystone).toContain('viewBox="0 0 52 52"');
    expect(keystone).toContain('agy-hub-keystone-shape');
    expect(keystone).toContain('class="orb-rainbow-ring"');
  });

  it('uses GPU-composited rotate(360deg) conic gradient with Google 4 colors and no blur()', () => {
    for (const css of [HUD_BASE_CSS, HUD_CSS]) {
      expect(css).toContain('#4285F4');
      expect(css).toContain('#EA4335');
      expect(css).toContain('#FBBC05');
      expect(css).toContain('#34A853');
      expect(css).toContain('conic-gradient(');
      expect(css).toContain(
        '@keyframes orb-spin-cw{from{transform:rotate(0deg);}to{transform:rotate(360deg);}}',
      );
      expect(css).toContain('animation:orb-spin-cw');
      expect(css).toContain('will-change:transform');
    }
    const keyframeBlocks = HUD_BASE_CSS.match(/@keyframes\s+[\w-]+\{(?:[^{}]|\{[^{}]*\})*\}/g) ?? [];
    expect(keyframeBlocks.length).toBeGreaterThan(0);
    for (const block of keyframeBlocks) expect(block).not.toContain('blur(');
    // Rainbow spin keyframe is pure GPU transform rotation.
    expect(HUD_BASE_CSS).toContain(
      '@keyframes orb-spin-cw{from{transform:rotate(0deg);}to{transform:rotate(360deg);}}',
    );
  });

  it('keeps anomaly red glow priority when data-anomaly="high"', () => {
    const html = renderSourceDock({
      providers: [makeProvider({ id: 'deepseek', label: 'DeepSeek' })],
      activeProviderId: 'overview',
      pinnedSlots: ['deepseek'],
      visualState: {
        phase: 'anomaly_high',
        activeCount: 0,
        anomalyLevel: 5,
        anomalyCount: 2,
        routingLocked: false,
        hasPendingTodo: false,
      },
    });
    expect(html).toContain('data-anomaly="high"');
    expect(HUD_BASE_CSS).toContain('.agy-hub-keystone[data-anomaly="high"] .agy-hub-keystone-shape{');
    expect(HUD_BASE_CSS).toContain('animation:agy-hub-keystone-glow 2.6s ease-in-out infinite');
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-anomaly="high"] .orb-rainbow-ring{opacity:0;animation:none;}',
    );
  });
});

/* ------------------------------------------------------------------ */
/* §2.2 Single-source capsule                                          */
/* ------------------------------------------------------------------ */

describe('§2.2 Single-source capsule', () => {
  it('renders strictly one provider slot and removes multi-slot pinned concatenation', () => {
    const snap = withPinned(makeSnapshot(), ['zhipu', 'workbuddy', 'deepseek']);
    snap.state.tasks = [
      {
        taskId: 't1',
        tool: 'offload_fast_task',
        status: 'running',
        provider: 'zhipu',
        startedAt: '',
        updatedAt: '',
        logs: [],
      },
    ];
    const html = renderCapsule({ stats: null, snapshot: snap, flash: null, now: 1000 });
    expect(html).toContain('ag-capsule');
    expect(html).toContain('data-agy-hub-slot="zhipu"');
    expect((html.match(/data-agy-hub-slot=/g) ?? []).length).toBe(1);
    expect(html).not.toContain('agy-hub-pinned');
    expect(html).not.toContain('data-agy-hub-slot="workbuddy"');
    expect(html).not.toContain('data-agy-hub-slot="deepseek"');
  });

  it('picks the active provider with the highest tokensPerSec from providerStats', () => {
    const snap = makeSnapshot({
      providerStats: {
        deepseek: { runTokens: 1200, todayTokens: 1200, tokensPerSec: 18, activeCount: 1 },
        openrouter_free: { runTokens: 500, todayTokens: 500, tokensPerSec: 64, activeCount: 1 },
        workbuddy: { runTokens: 9000, todayTokens: 9000, tokensPerSec: 22, activeCount: 2 },
      },
    });
    expect(selectCapsuleProvider(snap)).toBe('openrouter_free');
    const html = renderCapsule({ stats: null, snapshot: snap, flash: null, now: 1000 });
    expect(html).toContain('data-agy-hub-slot="openrouter_free"');
    expect((html.match(/data-agy-hub-slot=/g) ?? []).length).toBe(1);
  });

  it('tie-breaks equal tokensPerSec by activeCount then runTokens', () => {
    const byActiveCount = makeSnapshot({
      providerStats: {
        deepseek: { runTokens: 9999, todayTokens: 9999, tokensPerSec: 40, activeCount: 1 },
        workbuddy: { runTokens: 100, todayTokens: 100, tokensPerSec: 40, activeCount: 2 },
      },
    });
    expect(selectCapsuleProvider(byActiveCount)).toBe('workbuddy');

    const byRunTokens = makeSnapshot({
      providerStats: {
        deepseek: { runTokens: 800, todayTokens: 800, tokensPerSec: 25, activeCount: 2 },
        zhipu: { runTokens: 1500, todayTokens: 1500, tokensPerSec: 25, activeCount: 2 },
      },
    });
    expect(selectCapsuleProvider(byRunTokens)).toBe('zhipu');
  });

  it('falls back to activeSubagents telemetry when providerStats is absent', () => {
    const snap = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'ds', providerId: 'deepseek', status: 'running', tokensPerSec: 12, totalTokens: 300 }),
        makeActivity({ id: 'wb', providerId: 'workbuddy', status: 'running', tokensPerSec: 55, totalTokens: 900 }),
      ],
    });
    expect(selectCapsuleProvider(snap)).toBe('workbuddy');
    const focus = selectCapsuleFocus(snap, 1000);
    expect(focus.providerId).toBe('workbuddy');
    expect(focus.activity?.id).toBe('wb');
    const html = renderCapsule({ stats: null, snapshot: snap, flash: null, now: 1000 });
    expect(html).toContain('data-agy-hub-slot="workbuddy"');
    expect((html.match(/data-agy-hub-slot=/g) ?? []).length).toBe(1);
  });

  it('defaults to deepseek when idle, ignoring pinned slots and stale/idle stats', () => {
    const snap = withPinned(
      makeSnapshot({
        lastSessionTopBurn: { providerId: 'openrouter_free', modelId: 'm', totalTokens: 1000, endedAt: 0 },
        providerStats: {
          openrouter_free: { runTokens: 500, todayTokens: 500, tokensPerSec: 80, activeCount: 0 },
        },
      }),
      ['openrouter_free', 'workbuddy'],
    );
    expect(selectCapsuleProvider(snap)).toBe('deepseek');
    const html = renderCapsule({ stats: null, snapshot: snap, flash: null, now: 1000 });
    expect(html).toContain('data-agy-hub-slot="deepseek"');
    expect((html.match(/data-agy-hub-slot=/g) ?? []).length).toBe(1);
  });

  it('falls back to the first visible provider when idle and deepseek is absent', () => {
    const snap = makeSnapshot({
      providers: [
        makeProvider({
          id: 'workbuddy',
          label: 'WorkBuddy',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          thinkingKinds: 'none',
        }),
        makeProvider({ id: 'zhipu', label: 'Zhipu' }),
      ],
    });
    expect(selectCapsuleProvider(snap)).toBe('workbuddy');
    const html = renderCapsule({ stats: null, snapshot: snap, flash: null, now: 1000 });
    expect(html).toContain('data-agy-hub-slot="workbuddy"');
  });

  it('still prefers an active provider when deepseek is absent', () => {
    const snap = makeSnapshot({
      providers: [
        makeProvider({
          id: 'workbuddy',
          label: 'WorkBuddy',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          thinkingKinds: 'none',
        }),
        makeProvider({ id: 'zhipu', label: 'Zhipu' }),
      ],
      providerStats: {
        zhipu: { runTokens: 300, todayTokens: 300, tokensPerSec: 15, activeCount: 1 },
      },
    });
    expect(selectCapsuleProvider(snap)).toBe('zhipu');
  });
});

/* ------------------------------------------------------------------ */
/* §2.3 Favorites-only dock                                            */
/* ------------------------------------------------------------------ */

describe('§2.3 Favorites-only dock', () => {
  const providers = [
    makeProvider({ id: 'deepseek', label: 'DeepSeek' }),
    makeProvider({
      id: 'workbuddy',
      label: 'WorkBuddy',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      configured: false,
      thinkingKinds: 'none',
    }),
    makeProvider({ id: 'openrouter_free', label: 'OpenRouter Free' }),
    makeProvider({ id: 'zhipu', label: 'Zhipu' }),
  ];

  it('selectDockProviders returns ONLY providers present in pinnedSlots in pinned order', () => {
    expect(selectDockProviders(providers, ['zhipu', 'workbuddy']).map((p) => p.id)).toEqual([
      'zhipu',
      'workbuddy',
    ]);
    // Unpinned configured presets are excluded; omitted/empty pinnedSlots renders none.
    expect(selectDockProviders(providers).map((p) => p.id)).toEqual([]);
    expect(selectDockProviders(providers, []).map((p) => p.id)).toEqual([]);
    // Duplicate / unknown pinned ids are ignored.
    expect(
      selectDockProviders(providers, ['deepseek', 'deepseek', 'missing', 'zhipu']).map((p) => p.id),
    ).toEqual(['deepseek', 'zhipu']);
    // Cap at MAX_DOCK_PRESETS.
    const many = Array.from({ length: MAX_DOCK_PRESETS + 3 }, (_, i) =>
      makeProvider({ id: `p${i}`, label: `P${i}` }),
    );
    expect(selectDockProviders(many, many.map((p) => p.id))).toHaveLength(MAX_DOCK_PRESETS);
  });

  it('renderSourceDock always keeps Hub Keystone at top and renders only pinned favorites', () => {
    const html = renderSourceDock({
      providers,
      activeProviderId: 'workbuddy',
      pinnedSlots: ['workbuddy'],
    });
    const overviewIdx = html.indexOf('data-agy-hub-value="overview"');
    const wbIdx = html.indexOf('data-agy-hub-value="workbuddy"');
    expect(overviewIdx).toBeGreaterThan(-1);
    expect(wbIdx).toBeGreaterThan(overviewIdx);
    // Hub Keystone + exactly 1 pinned provider.
    expect((html.match(/data-agy-hub-control="select-provider"/g) ?? []).length).toBe(2);
    expect(html).not.toContain('data-agy-hub-value="deepseek"');
    expect(html).not.toContain('data-agy-hub-value="openrouter_free"');
    expect(html).not.toContain('data-agy-hub-value="zhipu"');
    expect(html).not.toContain('agy-hub-dock-parent');

    const unpinnedActiveHtml = renderSourceDock({
      providers,
      activeProviderId: 'zhipu',
      pinnedSlots: ['workbuddy'],
    });
    // Active provider not in favorites dock marks keystone as dock parent.
    expect(unpinnedActiveHtml).toContain('agy-hub-dock-parent');

    const emptyHtml = renderSourceDock({ providers, activeProviderId: 'overview', pinnedSlots: [] });
    expect(emptyHtml).toContain('agy-hub-keystone');
    expect(emptyHtml).not.toContain('agy-hub-dock-shape');
  });

  it('renderSourceRail wires snapshot.state.ui.pinnedSlots into the favorites-only dock', () => {
    const snap = withPinned(makeSnapshot({ providers }), ['deepseek', 'workbuddy']);
    const rail = renderSourceRail({
      stats: null,
      snapshot: snap,
      subagentConfig: null,
      now: 0,
      selectedProviderId: 'overview',
    });
    expect(rail).toContain('data-agy-hub-value="deepseek"');
    expect(rail).toContain('data-agy-hub-value="workbuddy"');
    expect(rail).not.toContain('data-agy-hub-value="openrouter_free"');
    expect(rail).not.toContain('data-agy-hub-value="zhipu"');

    const unpinnedRail = renderSourceRail({
      stats: null,
      snapshot: withPinned(makeSnapshot({ providers }), []),
      subagentConfig: null,
      now: 0,
      selectedProviderId: 'overview',
    });
    expect(unpinnedRail).toContain('agy-hub-keystone');
    expect(unpinnedRail).not.toContain('agy-hub-dock-shape');
  });
});
