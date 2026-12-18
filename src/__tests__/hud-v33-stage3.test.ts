/**
 * Contract UI v3.3 Stage 3 (§3.1–§3.4) tests:
 *  - Overview-only 2-state sliding routing tier toggle (Free First ⇄ Workhorse)
 *  - Overview cleanup (no All Providers dropdown), 2-row scrollable provider list, + Add Provider form
 *  - Provider card full-width name row, type-specific connection controls & per-provider metrics
 *  - WorkBuddy-only section removal & Quad Status Bar Free Quota %
 */
import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type {
  HubPublicSnapshot,
  ProviderStats,
  Stats,
  SubagentActivity,
  VisibleProviderSummary,
  WorkbuddyFreeQuota,
  WorkbuddyV2Snapshot,
} from '../hud/types';
import { HUD_CSS } from '../hud/styles';
import {
  activeRoutingTier,
  renderOverviewHeader,
  renderOverviewPanel,
  renderRoutingStrip,
  type ProviderCardDeps,
} from '../hud/overviewPanel';
import {
  renderCapabilityCard,
  renderDeepseekCard,
  renderHubPanel,
} from '../hud/providerCards';
import { createFloatingHub } from '../hud/floatingHub';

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
      inputTokens: 900,
      outputTokens: 500,
      cacheHitTokens: 1200,
      cacheMissTokens: 400,
      reasoningTokens: 0,
      totalTokens: 1800,
      requests: 2,
    },
    today: {
      inputTokens: 3000,
      outputTokens: 2000,
      cacheHitTokens: 5000,
      cacheMissTokens: 2500,
      reasoningTokens: 0,
      totalTokens: 7500,
      requests: 5,
    },
    recent: [],
    sessionEffort: null,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<HubPublicSnapshot> = {}): HubPublicSnapshot {
  return {
    version: 1,
    cliReady: true,
    tiers: {
      free_first: { label: 'Free First', chain: [], fallback_on: [] },
      cheap_workhorse: { label: 'Workhorse', chain: [], fallback_on: [] },
    },
    providers: [
      makeProvider({
        id: 'deepseek',
        label: 'DeepSeek',
        category: 'official',
        hasApiKey: true,
        baseUrl: 'https://api.deepseek.com',
      }),
      makeProvider({
        id: 'workbuddy',
        label: 'WorkBuddy',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        category: 'cli',
        thinkingKinds: 'none',
        hasApiKey: false,
      }),
      makeProvider({
        id: 'openrouter_free',
        label: 'OpenRouter Free',
        category: 'relay',
        hasApiKey: true,
        baseUrl: 'https://openrouter.ai/api/v1',
      }),
      makeProvider({
        id: 'ollama',
        label: 'Ollama',
        driver: 'api_agent',
        quota_driver: 'local_ledger',
        category: 'local',
        thinkingKinds: 'none',
        hasApiKey: false,
        baseUrl: 'http://localhost:11434',
      }),
      makeProvider({
        id: 'zhipu',
        label: 'Zhipu',
        category: 'official',
        hasApiKey: true,
      }),
    ],
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: false, lockedTarget: 'free_first' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 42.5 },
      workbuddy: {
        enabled: true,
        selectedModel: 'Fast',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
        maxTurns: 15,
        creditFuseLimit: 25,
        officialCredits: 80,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'local_ledger',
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

function makeDeps(overrides: Partial<ProviderCardDeps> = {}): ProviderCardDeps {
  return {
    stats: makeStats(),
    snapshot: makeSnapshot(),
    subagentConfig: null,
    now: Date.now(),
    selectedProviderId: 'overview',
    ...overrides,
  };
}

function makeWorkbuddySnapshot(freeQuota?: WorkbuddyFreeQuota): WorkbuddyV2Snapshot {
  return {
    success: true,
    cliReady: true,
    models: {
      selectedModelId: 'Fast',
      syncSource: 'cli',
      models: [{ id: 'Fast', label: 'Fast', multiplier: 0.15, source: 'cli' }],
      ...(freeQuota ? { freeQuota } : {}),
    },
    quad: {
      version: 2,
      expiringSoonWindowHours: 48,
      todayUsage: {
        date: '2026-12-14',
        inputTokens: 1000,
        cacheReadTokens: 500,
        cacheWriteTokens: 0,
        outputTokens: 200,
        estimatedCreditsSpent: 1,
      },
      checkin: { mode: 'manual_link' },
      credentialHealth: { status: 'healthy', cliInstalled: true, consecutiveFailures: 0 },
      totalRemaining: 80,
      expiringSoonCredits: null,
      billableTokens: 1000,
      cacheHitRate: 0.5,
      actionAlerts: [],
      ...(freeQuota ? { freeQuota } : {}),
    },
    ...(freeQuota ? { freeQuota } : {}),
  };
}

function makeFloatingHub(overrides: Partial<Record<string, any>> = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const win = dom.window as unknown as Window & typeof globalThis;
  if (!win.matchMedia) {
    win.matchMedia = (() => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof win.matchMedia;
  }
  const calls: Array<{ channel: string; args: unknown[] }> = [];
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      calls.push({ channel, args });
      if (overrides[channel] !== undefined) {
        return typeof overrides[channel] === 'function' ? overrides[channel](...args) : overrides[channel];
      }
      if (channel === 'deepseek:get-stats') return makeStats();
      if (channel === 'hub:get-state') return makeSnapshot();
      return { success: true };
    }),
    on: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn(),
  };
  const hub = createFloatingHub({
    ipc: ipc as never,
    document: dom.window.document,
    window: win,
  });
  hub.setStats(makeStats());
  hub.setSnapshot(makeSnapshot());
  return { dom, win, hub, ipc, calls };
}

/* ------------------------------------------------------------------ */
/* §3.1 Routing tier sliding toggle switch (Overview-only)             */
/* ------------------------------------------------------------------ */

describe('§3.1 Routing tier sliding toggle switch (Overview-only)', () => {
  it('renders a 2-state sliding toggle in the Overview header without WorkBuddy CLI', () => {
    const snap = makeSnapshot();
    const header = renderOverviewHeader(makeDeps({ snapshot: snap }));
    expect(header).toContain('agy-hub-tier-toggle');
    expect(header).toContain('agy-hub-tier-thumb');
    expect(header).toContain('data-agy-active-tier="free_first"');
    expect(header).toContain('Free First');
    expect(header).toContain('Workhorse');
    expect(header).toContain('data-agy-hub-control="tier" data-agy-hub-value="free_first"');
    expect(header).toContain('data-agy-hub-control="tier" data-agy-hub-value="cheap_workhorse"');
    expect(header).not.toContain('WorkBuddy CLI');
    expect(header).not.toContain('workbuddy_cli');
    expect(header).toContain('data-agy-hub-control="routing-mode"');
    expect(header).toContain('data-agy-hub-value="locked"');
    expect(header).toContain('data-agy-hub-value="auto"');
    expect(header).toContain('Locked');
    expect(header).toContain('Agent Auto');
    expect(header).toContain('data-agy-active-mode="locked"');

    const lockedWorkhorse = renderRoutingStrip(
      makeSnapshot({
        state: { ...snap.state, routing: { allowAgentPickEngine: false, lockedTarget: 'cheap_workhorse' } },
      }),
    );
    expect(lockedWorkhorse).toContain('data-agy-active-tier="cheap_workhorse"');
    expect(lockedWorkhorse).toContain('transform:translateX(100%)');
    expect(activeRoutingTier(snap)).toBe('free_first');
    expect(
      activeRoutingTier(
        makeSnapshot({
          state: { ...snap.state, routing: { allowAgentPickEngine: false, lockedTarget: 'workbuddy_cli' } },
        }),
      ),
    ).toBe('cheap_workhorse');
  });

  it('returns null and renders no active tier for Agent Auto or provider/model locks', () => {
    const base = makeSnapshot();
    const autoSnap = makeSnapshot({
      state: { ...base.state, routing: { allowAgentPickEngine: true, lockedTarget: 'auto' } },
    });
    expect(activeRoutingTier(autoSnap)).toBeNull();
    const autoStrip = renderRoutingStrip(autoSnap);
    expect(autoStrip).toContain('data-agy-active-tier="none"');
    expect(autoStrip).toContain('opacity:0');
    expect(autoStrip).not.toContain('agy-hub-active');
    expect(autoStrip).not.toContain('aria-pressed="true"');
    expect(autoStrip).not.toContain('data-agy-locked-target');

    const providerSnap = makeSnapshot({
      state: { ...base.state, routing: { allowAgentPickEngine: false, lockedTarget: 'deepseek' } },
    });
    expect(activeRoutingTier(providerSnap)).toBeNull();
    const providerStrip = renderRoutingStrip(providerSnap);
    expect(providerStrip).toContain('data-agy-active-tier="none"');
    expect(providerStrip).toContain('data-agy-locked-target="deepseek"');
    expect(providerStrip).toContain('Locked: deepseek');
    expect(providerStrip).toContain('opacity:0');
    expect(providerStrip).not.toContain('agy-hub-active');
    expect(providerStrip).not.toContain('aria-pressed="true"');

    // Tier-prefixed targets and legacy aliases resolve accurately.
    expect(
      activeRoutingTier(
        makeSnapshot({
          state: { ...base.state, routing: { allowAgentPickEngine: false, lockedTarget: 'tier:free_first' } },
        }),
      ),
    ).toBe('free_first');
    expect(
      activeRoutingTier(
        makeSnapshot({
          state: { ...base.state, routing: { allowAgentPickEngine: false, lockedTarget: 'tier:cheap_workhorse' } },
        }),
      ),
    ).toBe('cheap_workhorse');
    expect(
      activeRoutingTier(
        makeSnapshot({
          state: { ...base.state, routing: { allowAgentPickEngine: true, lockedTarget: 'cheap_workhorse' } },
        }),
      ),
    ).toBeNull();

    // Non-tier locked target is escaped in both attribute and visible note.
    const escapedStrip = renderRoutingStrip(
      makeSnapshot({
        state: { ...base.state, routing: { allowAgentPickEngine: false, lockedTarget: 'a"<b>' } },
      }),
    );
    expect(escapedStrip).toContain('data-agy-locked-target="a&quot;&lt;b&gt;"');
    expect(escapedStrip).toContain('Locked: a&quot;&lt;b&gt;');
  });

  it('slides the thumb with CSS transform translateX', () => {
    expect(HUD_CSS).toContain('.agy-hub-tier-toggle{');
    expect(HUD_CSS).toContain('.agy-hub-tier-thumb{');
    expect(HUD_CSS).toContain('transform:translateX(0)');
    expect(HUD_CSS).toContain('transform:translateX(100%)');
    expect(HUD_CSS).toContain('transition:transform');
    expect(HUD_CSS).toContain('.agy-hub-tier-toggle[data-agy-active-tier="none"] .agy-hub-tier-thumb{opacity:0;}');
    expect(HUD_CSS).toContain('.agy-hub-tier-locked-note{');
  });

  it('omits routing tier controls from all individual provider panels', () => {
    const snap = makeSnapshot();
    for (const id of ['deepseek', 'workbuddy', 'openrouter_free', 'ollama', 'zhipu']) {
      const html = renderHubPanel(makeDeps({ snapshot: snap, selectedProviderId: id }));
      expect(html).not.toContain('agy-hub-tier-toggle');
      expect(html).not.toContain('data-agy-hub-control="tier"');
      expect(html).not.toContain('Free First');
      expect(html).not.toContain('Workhorse');
      expect(html).not.toContain('WorkBuddy CLI');
    }
  });
});

/* ------------------------------------------------------------------ */
/* §3.2 Overview cleanup, 2-item scrollable list & Add Provider        */
/* ------------------------------------------------------------------ */

describe('§3.2 Overview cleanup, scrollable provider list & Add Provider', () => {
  it('removes the All Providers dropdown and constrains .agy-hub-prov-list to 2 scrolling rows', () => {
    const overview = renderOverviewPanel(makeDeps({ selectedProviderId: 'overview' }));
    expect(overview).not.toContain('All Providers');
    expect(overview).not.toContain('select-provider-menu');
    expect(overview).not.toContain('agy-hub-switcher-card');
    expect(overview).toContain('agy-hub-prov-list');
    expect(overview).toContain('data-agy-hub-control="select-provider" data-agy-hub-value="deepseek"');
    expect(overview).toContain('data-agy-hub-control="select-provider" data-agy-hub-value="workbuddy"');

    expect(HUD_CSS).toContain('.agy-hub-prov-list{');
    expect(HUD_CSS).toContain('overflow-y:auto;overscroll-behavior:auto');
    expect(HUD_CSS).toMatch(/\.agy-hub-prov-list\{[^}]*max-height:/);
  });

  it('renders the compact toggleable + Add Provider form with API/Local fields', () => {
    const closed = renderOverviewPanel(makeDeps({ selectedProviderId: 'overview' }));
    expect(closed).toContain('+ Add Provider');
    expect(closed).not.toContain('data-agy-hub-input="add-provider-name"');

    const openApi = renderOverviewPanel(
      makeDeps({ selectedProviderId: 'overview', addProviderOpen: true, addProviderKind: 'api' }),
    );
    expect(openApi).toContain('agy-hub-add-provider');
    expect(openApi).toContain('data-agy-hub-control="add-provider-kind"');
    expect(openApi).toContain('>API<');
    expect(openApi).toContain('>Local<');
    expect(openApi).toContain('data-agy-hub-input="add-provider-name"');
    expect(openApi).toContain('data-agy-hub-input="add-provider-base-url"');
    expect(openApi).toContain('data-agy-hub-input="add-provider-api-key"');
    expect(openApi).toContain('data-agy-hub-input="add-provider-default-model"');
    expect(openApi).toContain('data-agy-hub-control="add-provider-submit"');

    const openLocal = renderOverviewPanel(
      makeDeps({ selectedProviderId: 'overview', addProviderOpen: true, addProviderKind: 'local' }),
    );
    expect(openLocal).toContain('data-agy-hub-input="add-provider-name"');
    expect(openLocal).toContain('data-agy-hub-input="add-provider-base-url"');
    expect(openLocal).toContain('data-agy-hub-input="add-provider-default-model"');
    expect(openLocal).not.toContain('data-agy-hub-input="add-provider-api-key"');
  });

  it('wires + Add Provider through hub:add-provider IPC (API and Local)', async () => {
    const { dom, hub, calls } = makeFloatingHub();
    const popover = hub.popover!;

    popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]',
    )!.click();
    await new Promise((r) => setTimeout(r, 10));

    // Open form (defaults to API kind)
    popover.querySelector<HTMLElement>('[data-agy-hub-control="toggle-add-provider"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(popover.querySelector('[data-agy-hub-input="add-provider-api-key"]')).toBeTruthy();

    popover.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-name"]')!.value = 'My API';
    popover.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-base-url"]')!.value =
      'https://api.example.com/v1';
    popover.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-api-key"]')!.value = 'sk-test-123';
    popover.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-default-model"]')!.value =
      'example-model';
    popover.querySelector<HTMLElement>('[data-agy-hub-control="add-provider-submit"]')!.click();
    await new Promise((r) => setTimeout(r, 10));

    expect(calls).toContainEqual({
      channel: 'hub:add-provider',
      args: [
        {
          label: 'My API',
          kind: 'api',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-test-123',
          defaultModel: 'example-model',
        },
      ],
    });

    // Reopen, switch to Local, verify API Key field hides and draft fields survive
    popover.querySelector<HTMLElement>('[data-agy-hub-control="toggle-add-provider"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    const kindSelect = popover.querySelector<HTMLSelectElement>('[data-agy-hub-control="add-provider-kind"]')!;
    expect(kindSelect).toBeTruthy();
    popover.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-name"]')!.value = 'Local Llama';
    popover.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-base-url"]')!.value =
      'http://localhost:11434/v1';
    kindSelect.value = 'local';
    kindSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 10));

    expect(popover.querySelector('[data-agy-hub-input="add-provider-api-key"]')).toBeNull();
    expect(popover.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-name"]')!.value).toBe(
      'Local Llama',
    );
    expect(popover.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-base-url"]')!.value).toBe(
      'http://localhost:11434/v1',
    );
    popover.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-default-model"]')!.value = 'llama3';
    popover.querySelector<HTMLElement>('[data-agy-hub-control="add-provider-submit"]')!.click();
    await new Promise((r) => setTimeout(r, 10));

    expect(calls).toContainEqual({
      channel: 'hub:add-provider',
      args: [
        {
          label: 'Local Llama',
          kind: 'local',
          baseUrl: 'http://localhost:11434/v1',
          defaultModel: 'llama3',
        },
      ],
    });

    hub.destroy();
    dom.window.close();
  });
});

/* ------------------------------------------------------------------ */
/* §3.3 Provider card header, connection controls & per-provider metrics */
/* ------------------------------------------------------------------ */

describe('§3.3 Provider cards — header, type-specific inputs & per-provider metrics', () => {
  it('places the provider name immediately right of the icon inside the header row', () => {
    const html = renderDeepseekCard(makeDeps({ selectedProviderId: 'deepseek' }));
    expect(html).toContain('agy-hub-provider-head');
    expect(html).not.toContain('agy-hub-provider-name-row');
    expect(html).toContain('class="agy-hub-panel-title agy-hub-provider-name">DeepSeek</div>');
    expect(html).toMatch(
      /agy-hub-provider-head-row[\s\S]*agy-hub-icon-slot[\s\S]*agy-hub-provider-name">DeepSeek<[\s\S]*agy-hub-head-rate/,
    );
    expect(HUD_CSS).toContain(
      '.agy-hub-panel-title.agy-hub-provider-name{flex:0 1 auto;min-width:0;margin:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;',
    );
    expect(HUD_CSS).not.toContain('.agy-hub-provider-name-row{');
  });

  it('shows Login only for Agent CLI and type-specific connection inputs + Save otherwise', () => {
    const snap = makeSnapshot({
      providers: [
        ...makeSnapshot().providers,
        makeProvider({
          id: 'my_local',
          label: 'My Local',
          driver: 'api_agent',
          quota_driver: 'local_ledger',
          category: 'local',
          thinkingKinds: 'none',
          hasApiKey: false,
          baseUrl: 'http://127.0.0.1:1234/v1',
        }),
      ],
    });
    const depsFor = (selectedProviderId: string) => makeDeps({ snapshot: snap, selectedProviderId });

    // Agent CLI (WorkBuddy): Login ↗ only, no API key / endpoint form
    const wb = renderHubPanel(depsFor('workbuddy'));
    expect(wb).toContain('Login \u2197');
    expect(wb).toContain('data-agy-hub-control="open-login" data-agy-hub-value="workbuddy"');
    expect(wb).not.toContain('data-agy-hub-input="provider-api-key"');
    expect(wb).not.toContain('Local Endpoint URL');
    expect(wb).not.toContain('data-agy-hub-control="save-provider-config"');

    // API providers: no Login ↗, API Key (+ optional Base URL) + Save
    for (const id of ['deepseek', 'openrouter_free', 'zhipu']) {
      const html = renderHubPanel(depsFor(id));
      expect(html).not.toContain('data-agy-hub-control="open-login"');
      expect(html).not.toContain('Login \u2197');
      expect(html).toContain('API Key');
      expect(html).toContain('data-agy-hub-input="provider-api-key"');
      expect(html).toContain('Base URL');
      expect(html).toContain('data-agy-hub-input="provider-base-url"');
      expect(html).toContain(`data-agy-hub-control="save-provider-config" data-agy-hub-value="${id}"`);
    }

    // Local providers (ollama & custom local): no Login ↗, Local Endpoint URL + Save, no API Key
    for (const id of ['ollama', 'my_local']) {
      const html = renderHubPanel(depsFor(id));
      expect(html).not.toContain('data-agy-hub-control="open-login"');
      expect(html).not.toContain('Login \u2197');
      expect(html).toContain('Local Endpoint URL');
      expect(html).toContain('data-agy-hub-input="provider-base-url"');
      expect(html).toContain(`data-agy-hub-control="save-provider-config" data-agy-hub-value="${id}"`);
      expect(html).not.toContain('data-agy-hub-input="provider-api-key"');
    }
  });

  it('wires provider API Key / Base URL / Local Endpoint Save to hub:update-provider-config', async () => {
    const { hub, calls, dom } = makeFloatingHub();
    const popover = hub.popover!;

    // DeepSeek is the initial selected provider card (pinnedSlots: ['deepseek']).
    const apiKeyInput = popover.querySelector<HTMLInputElement>('[data-agy-hub-input="provider-api-key"]')!;
    const baseUrlInput = popover.querySelector<HTMLInputElement>('[data-agy-hub-input="provider-base-url"]')!;
    expect(apiKeyInput).toBeTruthy();
    expect(baseUrlInput).toBeTruthy();
    apiKeyInput.value = 'sk-deepseek-new';
    baseUrlInput.value = 'https://proxy.example.com/v1';
    popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="save-provider-config"][data-agy-hub-value="deepseek"]',
    )!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toContainEqual({
      channel: 'hub:update-provider-config',
      args: ['deepseek', { apiKey: 'sk-deepseek-new', baseUrl: 'https://proxy.example.com/v1' }],
    });

    // Saving only a new API Key sends only { apiKey } (unchanged Base URL omitted).
    const apiKeyOnly = popover.querySelector<HTMLInputElement>('[data-agy-hub-input="provider-api-key"]')!;
    apiKeyOnly.value = 'sk-deepseek-only';
    popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="save-provider-config"][data-agy-hub-value="deepseek"]',
    )!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toContainEqual({
      channel: 'hub:update-provider-config',
      args: ['deepseek', { apiKey: 'sk-deepseek-only' }],
    });

    // Switch to overview -> ollama local provider card and save endpoint URL only.
    popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]',
    )!.click();
    await new Promise((r) => setTimeout(r, 10));
    popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="select-provider"][data-agy-hub-value="ollama"]',
    )!.click();
    await new Promise((r) => setTimeout(r, 10));

    expect(popover.querySelector('[data-agy-hub-input="provider-api-key"]')).toBeNull();
    const localInput = popover.querySelector<HTMLInputElement>('[data-agy-hub-input="provider-base-url"]')!;
    expect(localInput).toBeTruthy();
    expect(localInput.value).toBe('http://localhost:11434');
    localInput.value = 'http://127.0.0.1:9999/v1';
    popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="save-provider-config"][data-agy-hub-value="ollama"]',
    )!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toContainEqual({
      channel: 'hub:update-provider-config',
      args: ['ollama', { baseUrl: 'http://127.0.0.1:9999/v1' }],
    });

    hub.destroy();
    dom.window.close();
  });

  it('renders independent per-provider This Run, Tokens and Spent metrics with top-right header tok/s rate', () => {
    const providerStats: Record<string, ProviderStats> = {
      deepseek: { runTokens: 1200, todayTokens: 5600, tokensPerSec: 22, cacheHitRate: 0.75, activeCount: 1 },
      openrouter_free: { runTokens: 64000, todayTokens: 128000, tokensPerSec: 42, activeCount: 2 },
      workbuddy: { runTokens: 300, todayTokens: 900, tokensPerSec: 7.5, activeCount: 1 },
    };
    const snap = makeSnapshot({ providerStats });

    const orHtml = renderCapabilityCard(
      makeDeps({ snapshot: snap, stats: makeStats(), selectedProviderId: 'openrouter_free' }),
    );
    expect(orHtml).toContain('data-agy-provider-metrics="openrouter_free"');
    expect(orHtml).toContain('This Run');
    expect(orHtml).toContain('Tokens');
    expect(orHtml).toContain('Spent');
    expect(orHtml).toContain('Today');
    expect(orHtml).toContain('Open Analytics \u2197');
    expect(orHtml).not.toContain('Rate (tok/s)');
    expect(orHtml).not.toContain('Usage Analytics');
    expect(orHtml).toMatch(/agy-hub-head-rate[^>]*>42 tok\/s</);
    expect(orHtml).toContain('64k');
    expect(orHtml).toContain('128k');
    expect(orHtml).toContain('42 tok/s');
    expect(orHtml).not.toContain('1.2k');
    expect(orHtml).not.toContain('5.6k');
    expect(orHtml).not.toContain('1.8k');
    expect(orHtml).not.toContain('7.5k');

    // DeepSeek uses providerStats when present (does not let legacy deps.stats override).
    const dsHtml = renderDeepseekCard(
      makeDeps({ snapshot: snap, stats: makeStats(), selectedProviderId: 'deepseek' }),
    );
    expect(dsHtml).toContain('data-agy-provider-metrics="deepseek"');
    expect(dsHtml).toContain('1.2k');
    expect(dsHtml).toContain('5.6k');
    expect(dsHtml).toMatch(/agy-hub-head-rate[^>]*>22 tok\/s</);
    expect(dsHtml).not.toContain('Rate (tok/s)');
    expect(dsHtml).not.toContain('1.8k');
    expect(dsHtml).not.toContain('7.5k');

    // Non-deepseek provider with no providerStats must show zeros, not global DeepSeek stats.
    const zhipuHtml = renderCapabilityCard(
      makeDeps({ snapshot: snap, stats: makeStats(), selectedProviderId: 'zhipu' }),
    );
    expect(zhipuHtml).toContain('data-agy-provider-metrics="zhipu"');
    expect(zhipuHtml).toMatch(/agy-hub-head-rate[^>]*>0 tok\/s</);
    expect(zhipuHtml).toContain('0 tok/s');
    expect(zhipuHtml).not.toContain('Rate (tok/s)');
    expect(zhipuHtml).not.toContain('1.8k');
    expect(zhipuHtml).not.toContain('7.5k');
  });

  it('uses DeepSeek legacy stats fallback ONLY for deepseek when providerStats is absent', () => {
    const snap = makeSnapshot({
      providerStats: undefined,
      tokensPerSec: 420,
      activeSubagents: [
        makeActivity({ providerId: 'deepseek', status: 'running', tokensPerSec: 420, totalTokens: 1800 }),
      ],
    });
    const stats = makeStats();

    const dsHtml = renderDeepseekCard(makeDeps({ snapshot: snap, stats, selectedProviderId: 'deepseek' }));
    expect(dsHtml).toContain('data-agy-provider-metrics="deepseek"');
    expect(dsHtml).toContain('1.8k');
    expect(dsHtml).toContain('7.5k');
    expect(dsHtml).toContain('420 tok/s');

    const orHtml = renderCapabilityCard(
      makeDeps({ snapshot: snap, stats, selectedProviderId: 'openrouter_free' }),
    );
    expect(orHtml).not.toContain('1.8k');
    expect(orHtml).not.toContain('7.5k');
    expect(orHtml).toContain('0 tok/s');
  });
});

/* ------------------------------------------------------------------ */
/* §3.4 WorkBuddy-only panel simplification & Free Quota %             */
/* ------------------------------------------------------------------ */

describe('§3.4 WorkBuddy panel simplification & Free Quota %', () => {
  it('omits Balance & Usage and Model & Thinking for workbuddy only', () => {
    const snap = makeSnapshot();
    const wbHtml = renderHubPanel(makeDeps({ snapshot: snap, selectedProviderId: 'workbuddy' }));
    expect(wbHtml).toContain('agy-hub-wb-quad-bar');
    expect(wbHtml).not.toContain('Balance &amp; Usage');
    expect(wbHtml).not.toContain('Model &amp; Thinking');

    const zhipuHtml = renderHubPanel(makeDeps({ snapshot: snap, selectedProviderId: 'zhipu' }));
    expect(zhipuHtml).toContain('Balance &amp; Usage');
    expect(zhipuHtml).toContain('Model &amp; Thinking');

    const dsHtml = renderDeepseekCard(makeDeps({ snapshot: snap, selectedProviderId: 'deepseek' }));
    expect(dsHtml).toContain('Balance &amp; Usage');
    expect(dsHtml).toContain('Model &amp; Thinking');
  });

  it('displays Free Quota % (XX% or —) in the WorkBuddy Quad Status Bar', () => {
    const snap = makeSnapshot();

    const pctHtml = renderCapabilityCard(
      makeDeps({
        snapshot: snap,
        selectedProviderId: 'workbuddy',
        workbuddySnapshot: makeWorkbuddySnapshot({ remainingPercent: 75, source: 'local_cache' }),
      }),
    );
    const pctSegment = pctHtml.match(/data-agy-wb-quad="free-quota"[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(pctSegment).toContain('Free Quota');
    expect(pctSegment).toContain('75%');

    // 0% is a valid percentage and must not degrade to "—".
    const zeroSnap = makeSnapshot({
      state: {
        ...snap.state,
        quotas: {
          workbuddy: {
            providerId: 'workbuddy',
            driver: 'oauth_credits',
            status: 'ok',
            source: 'local_cache',
            freeQuota: { remainingPercent: 0, source: 'local_cache' },
          },
        },
      },
    });
    const zeroHtml = renderCapabilityCard(
      makeDeps({ snapshot: zeroSnap, selectedProviderId: 'workbuddy' }),
    );
    const zeroSegment = zeroHtml.match(/data-agy-wb-quad="free-quota"[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(zeroSegment).toContain('Free Quota');
    expect(zeroSegment).toContain('0%');
    expect(zeroSegment).not.toContain('\u2014');

    // Unavailable / null percent renders em dash.
    const unavailableHtml = renderCapabilityCard(
      makeDeps({
        snapshot: snap,
        selectedProviderId: 'workbuddy',
        workbuddySnapshot: makeWorkbuddySnapshot({
          remainingPercent: null,
          source: 'unavailable',
        }),
      }),
    );
    const unavailableSegment =
      unavailableHtml.match(/data-agy-wb-quad="free-quota"[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(unavailableSegment).toContain('Free Quota');
    expect(unavailableSegment).toContain('\u2014');
  });
});
