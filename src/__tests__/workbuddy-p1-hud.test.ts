import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { renderCapabilityCard } from '../hud/providerCards';
import { createFloatingHub, type FloatingHub } from '../hud/floatingHub';
import type { HubPublicSnapshot, WorkbuddyQuadState, WorkbuddyV2Snapshot } from '../hud/types';

const NOW = Date.parse('2026-12-17T08:00:00.000Z');
const RESET_AT = '2026-12-18T00:00:00+08:00';
const CN = 'workbuddy-cn';
const INTL = 'workbuddy-intl';

const cleanups: Array<() => void> = [];
const flush = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
};

afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    try {
      fn?.();
    } catch {
      /* ignore */
    }
  }
});

function parseHtml(html: string): Document {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`);
  cleanups.push(() => dom.window.close());
  return dom.window.document;
}

function renderWb(
  opts: { wb?: Record<string, unknown>; quad?: Record<string, unknown> } = {},
): string {
  const snapshot = {
    version: 1,
    cliReady: true,
    tiers: {},
    providers: [
      {
        id: 'workbuddy',
        label: 'WorkBuddy',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        configured: true,
        thinkingKinds: 'none',
        models: [{ id: 'Fast', context_window: 128000 }],
      },
    ],
    state: {
      version: 1,
      updatedAt: new Date(NOW).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'workbuddy' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'off', balanceCny: null },
      workbuddy: {
        enabled: true,
        selectedModel: 'Fast',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
        maxTurns: 20,
        creditFuseLimit: 10,
        officialCredits: null,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'local_ledger',
        lastSyncAt: null,
        ...(opts.wb ?? {}),
      },
      providerSettings: {},
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: [] },
    },
  } as unknown as HubPublicSnapshot;

  const workbuddySnapshot = {
    success: true,
    cliReady: true,
    models: {
      selectedModelId: 'Fast',
      syncSource: 'cli',
      models: [
        { id: 'Fast', label: 'Fast', multiplier: 0.15, iconKey: 'tencent', source: 'cli' },
      ],
    },
    quad: {
      version: 2,
      expiringSoonWindowHours: 48,
      todayUsage: {
        date: '2026-12-17',
        inputTokens: 4000,
        cacheReadTokens: 6000,
        cacheWriteTokens: 500,
        outputTokens: 1500,
        estimatedCreditsSpent: 1.5,
      },
      checkin: { mode: 'client_link_only' },
      credentialHealth: { status: 'healthy', cliInstalled: true, consecutiveFailures: 0 },
      totalRemaining: 88,
      expiringSoonCredits: 0,
      billableTokens: 6000,
      cacheHitRate: 0.6,
      actionAlerts: [],
      ...(opts.quad ?? {}),
    },
  } as unknown as WorkbuddyV2Snapshot;

  return renderCapabilityCard({
    stats: null,
    snapshot,
    subagentConfig: null,
    now: NOW,
    selectedProviderId: 'workbuddy',
    workbuddySnapshot,
  });
}

function makeV2(source: 'cn' | 'intl'): WorkbuddyV2Snapshot {
  const isCn = source === 'cn';
  const quad = {
    version: 2,
    expiringSoonWindowHours: 48,
    todayUsage: {
      date: '2026-12-17',
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 500,
      estimatedCreditsSpent: 1.5,
    },
    checkin: { mode: 'manual_api' },
    credentialHealth: { status: 'healthy', cliInstalled: true, consecutiveFailures: 0 },
    totalRemaining: isCn ? 111 : 222,
    expiringSoonCredits: 0,
    billableTokens: 1500,
    cacheHitRate: 0.5,
    actionAlerts: [],
    todayActualCredits: 1.25,
    todayFreeSavedCredits: 0.5,
    reconciledAt: '2026-12-17T00:00:00.000Z',
    freeQuotas: {},
  } as unknown as WorkbuddyQuadState;
  return {
    success: true,
    cliReady: true,
    models: {
      selectedModelId: `${source}-model`,
      syncSource: 'cli',
      models: [
        {
          id: `${source}-model`,
          label: `${source} Model`,
          multiplier: 1,
          iconKey: 'tencent',
          source: 'cli',
        },
      ],
    },
    quad,
    freeQuota: { remainingPercent: 80, used: 20, limit: 100, source: 'manual' },
  } as unknown as WorkbuddyV2Snapshot;
}

function makeSourceState(isCn: boolean): Record<string, unknown> {
  return {
    enabled: true,
    edition: isCn ? 'cn' : 'intl',
    loggedIn: true,
    selectedModel: `${isCn ? 'cn' : 'intl'}-model`,
    allowAutoModelSwitch: true,
    autoSwitchScope: 'per_task',
    allowedAutoModels: [],
    maxTurns: 20,
    creditFuseLimit: isCn ? 0 : 5,
    officialCredits: isCn ? 111 : 222,
    activeTaskSpentCredits: 0,
    expiringSoon: [],
    quotaSource: 'oauth',
    lastSyncAt: null,
    credentialHealth: { status: 'healthy', cliInstalled: true, consecutiveFailures: 0 },
    resetTimezone: isCn ? 'Asia/Shanghai' : 'UTC',
  };
}

function makeDualSnapshot(): HubPublicSnapshot {
  const cnState = makeSourceState(true);
  const intlState = makeSourceState(false);
  const provider = (id: string, label: string) => ({
    id,
    label,
    driver: 'cli_subagent',
    quota_driver: 'oauth_credits',
    configured: true,
    hasApiKey: false,
    thinkingKinds: 'none',
    models: [],
  });
  const sourcePublic = (id: string, isCn: boolean) => ({
    providerId: id,
    label: isCn ? 'WorkBuddy CN' : 'WorkBuddy INTL',
    edition: isCn ? 'cn' : 'intl',
    loggedIn: true,
    profileDir: isCn ? 'C:\\profiles\\workbuddy-cn' : 'C:\\profiles\\workbuddy-intl',
    profileIsolated: true,
    resetTimezone: isCn ? 'Asia/Shanghai' : 'UTC',
    selectedModel: `${isCn ? 'cn' : 'intl'}-model`,
    config: { maxTurns: 20, creditFuseLimit: isCn ? 0 : 5, allowAutoModelSwitch: true },
    credentialHealth: { status: 'healthy', cliInstalled: true, consecutiveFailures: 0 },
  });
  return {
    version: 1,
    revision: 1,
    cliReady: true,
    tiers: {},
    providers: [
      {
        id: 'deepseek',
        label: 'DeepSeek',
        driver: 'deepseek',
        quota_driver: 'deepseek',
        configured: true,
        hasApiKey: false,
        thinkingKinds: 'none',
        models: [],
      },
      provider(CN, 'WorkBuddy CN'),
      provider(INTL, 'WorkBuddy INTL'),
    ],
    providerStats: {},
    activeSubagents: [],
    errorAgentCount: 0,
    visualState: {
      phase: 'idle',
      activeCount: 0,
      anomalyLevel: 0,
      anomalyCount: 0,
      routingLocked: false,
      hasPendingTodo: false,
    },
    workbuddyActiveSource: CN,
    workbuddySources: {
      [CN]: sourcePublic(CN, true),
      [INTL]: sourcePublic(INTL, false),
    },
    state: {
      version: 1,
      updatedAt: new Date(NOW).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
      workbuddy: cnState,
      workbuddySources: { [CN]: cnState, [INTL]: intlState },
      workbuddyActiveSource: CN,
      providerSettings: {
        [CN]: { selectedModel: 'cn-model' },
        [INTL]: { selectedModel: 'intl-model' },
      },
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: ['deepseek', CN, INTL] },
      disabledProviders: [],
    },
  } as unknown as HubPublicSnapshot;
}

interface HubHarness {
  dom: JSDOM;
  hub: FloatingHub;
  invoked: Array<{ channel: string; args: unknown[] }>;
}

async function setupHub(
  actionHandler?: (action: string, payload: Record<string, unknown>) => unknown,
): Promise<HubHarness> {
  const dom = new JSDOM('<!doctype html><html><body><textarea></textarea></body></html>', {
    url: 'http://localhost/',
  });
  const win = dom.window as unknown as Window & typeof globalThis & Record<string, any>;
  if (!win.matchMedia) {
    win.matchMedia = () =>
      ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }) as any;
  }
  const snapshot = makeDualSnapshot();
  const invoked: Array<{ channel: string; args: unknown[] }> = [];
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      invoked.push({ channel, args });
      switch (channel) {
        case 'hub:get-state':
          return snapshot;
        case 'deepseek:get-stats':
          return { success: true, configured: true };
        case 'deepseek:get-subagent-config':
          return { success: false };
        case 'hub:workbuddy-snapshot': {
          const payload = args[0] as { sourceId?: string } | undefined;
          return payload?.sourceId === INTL ? makeV2('intl') : makeV2('cn');
        }
        case 'hub:set-workbuddy':
          return { ok: true };
        case 'hub:workbuddy-action': {
          const action = String(args[0] ?? '');
          const payload = (args[1] ?? {}) as Record<string, unknown>;
          if (actionHandler) return actionHandler(action, payload);
          const isIntl = payload.sourceId === INTL;
          return { success: true, ok: true, ...makeV2(isIntl ? 'intl' : 'cn') };
        }
        case 'hub:open-provider-login':
          return { ok: true };
        case 'hub:reconcile-workbuddy-credits':
          return { ok: true };
        default:
          return { ok: true };
      }
    }),
    on: vi.fn(),
    send: vi.fn(),
    removeListener: vi.fn(),
  };

  const hub = createFloatingHub({
    ipc: ipc as any,
    document: dom.window.document,
    window: win,
  });
  cleanups.push(() => {
    try {
      hub.destroy();
    } catch {
      /* ignore */
    }
    try {
      dom.window.close();
    } catch {
      /* ignore */
    }
  });
  hub.setSnapshot(snapshot);
  await flush();
  return { dom, hub, invoked };
}

function clickDom(dom: JSDOM, el: Element | null): void {
  if (!el) throw new Error('Missing element to click');
  el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
}

describe('WorkBuddy P1 HUD controls and credits display (contract §6)', () => {
  it('renders wb-verify/wb-logout/wb-switch-account with source-id attrs and preserves existing controls', () => {
    const html = renderWb();
    const doc = parseHtml(html);
    const quadBar = doc.querySelector('.agy-hub-wb-quad-bar');
    const sourceId = quadBar?.getAttribute('data-agy-hub-source-id');
    expect(sourceId).toBe(CN);
    for (const [control, label] of [
      ['wb-verify', '测试连接'],
      ['wb-logout', '断开登录'],
      ['wb-switch-account', '切换账号'],
    ] as const) {
      const el = doc.querySelector(`[data-agy-hub-control="${control}"]`);
      expect(el).toBeTruthy();
      expect(el?.textContent).toBe(label);
      expect(el?.getAttribute('type')).toBe('button');
      expect(el?.getAttribute('data-agy-hub-source-id')).toBe(sourceId);
    }
    expect(doc.querySelector('[data-agy-hub-control="wb-health-reset"]')).toBeTruthy();
    expect(doc.querySelector('[data-agy-hub-control="wb-checkin-claim"]')).toBeTruthy();
    expect(doc.querySelector('[data-agy-hub-control="wb-checkin-dismiss"]')).toBeTruthy();
  });

  it('renders finite credits, today actual/free saved amounts, and ISO MM-DD calibration', () => {
    const html = renderWb({
      quad: {
        totalRemaining: 42,
        todayActualCredits: 3.25,
        todayFreeSavedCredits: 1.75,
        reconciledAt: '2026-12-17T08:30:00.000Z',
        todayUsage: {
          date: '2026-12-17',
          inputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 5,
          estimatedCreditsSpent: 99,
        },
      },
    });
    expect(html).toMatch(/class="agy-hub-wb-quad-val[^"]*"[^>]*>42<\/span>/);
    expect(html).toContain('今日实扣 3.25 pts');
    expect(html).toContain('免费抵扣省 1.75 pts');
    expect(html).toContain('基于 12-17 校准');
    expect(html).not.toContain('—（未校准）');
  });

  it('falls back to estimatedCreditsSpent and 0.00 free saved; null credits stay uncalibrated', () => {
    const fallbackHtml = renderWb({
      quad: {
        totalRemaining: 42,
        todayUsage: {
          date: '2026-12-17',
          inputTokens: 10,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          outputTokens: 5,
          estimatedCreditsSpent: 2.5,
        },
      },
    });
    expect(fallbackHtml).toContain('今日实扣 2.50 pts');
    expect(fallbackHtml).toContain('免费抵扣省 0.00 pts');

    const nullHtml = renderWb({
      quad: {
        totalRemaining: null,
        todayActualCredits: 0,
        todayFreeSavedCredits: 0,
        reconciledAt: null,
      },
    });
    expect(nullHtml).toMatch(/class="agy-hub-wb-quad-val[^"]*"[^>]*>—（未校准）<\/span>/);
    expect(nullHtml).toContain('未校准');
    expect(nullHtml).not.toMatch(/class="agy-hub-wb-quad-val[^"]*"[^>]*>0<\/span>/);
  });

  it('shows quad freeQuotas remaining percent and reset time, preserving legacy freeQuota fallback', () => {
    const baseQuota = {
      modelId: 'glm-5',
      dayKey: '2026-12-17',
      mode: 'server_exact',
      unit: 'percent',
      zeroCostRunsToday: 0,
      usedRequests: 37,
      usedInputTokens: 0,
      usedCacheReadTokens: 0,
      usedOutputTokens: 0,
      usedBillableTokens: 0,
      usedTotalTokens: 0,
      serverRemaining: 63,
      serverLimit: 100,
      serverUnit: 'percent',
      exhaustedToday: false,
      resetAt: RESET_AT,
      softWarnRatio: 0.85,
      nearLimitWarned: false,
      recentSamples: [],
    };
    const html = renderWb({ quad: { freeQuotas: { 'glm-5': baseQuota } } });
    const item = parseHtml(html).querySelector('[data-agy-wb-quad="free-quota"]');
    expect(item?.textContent).toContain('63%');
    expect(item?.textContent).toContain('重置 00:00');
    expect(item?.getAttribute('data-agy-wb-free-quota-pct')).toBe('63');
    expect(item?.getAttribute('data-agy-wb-free-quota-reset')).toBe('00:00');

    const consumedHtml = renderWb({
      quad: { freeQuotas: { m2: { ...baseQuota, modelId: 'm2', serverRemaining: 25 } } },
    });
    expect(
      parseHtml(consumedHtml).querySelector('[data-agy-wb-quad="free-quota"]')?.textContent,
    ).toContain('25%');

    const pctOnlyHtml = renderWb({
      quad: { freeQuotas: { m3: { ...baseQuota, modelId: 'm3', remainingPercent: 41 } as any } },
    });
    expect(
      parseHtml(pctOnlyHtml).querySelector('[data-agy-wb-quad="free-quota"]')?.textContent,
    ).toContain('41%');

    const legacyFreeQuota = { remainingPercent: 72, used: 28, limit: 100, source: 'manual' };
    const legacyHtml = renderWb({
      wb: { freeQuota: legacyFreeQuota },
      quad: { freeQuotas: {}, freeQuota: legacyFreeQuota },
    });
    const legacyItem = parseHtml(legacyHtml).querySelector('[data-agy-wb-quad="free-quota"]');
    expect(legacyItem?.textContent).toContain('72%');
    expect(legacyItem?.textContent).toContain('28/100');
  });

  it('dispatches verify/logout/switch-account via hub:workbuddy-action with explicit sourceId', async () => {
    const h = await setupHub();
    const popover = h.hub.popover!;
    h.hub.badge!.click();
    await flush();
    clickDom(
      h.dom,
      popover.querySelector('[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy-cn"]'),
    );
    await flush();
    h.invoked.length = 0;

    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-verify"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: ['verify', { sourceId: CN }],
    });

    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-logout"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: ['logout', { sourceId: CN }],
    });

    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-switch-account"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: ['login', { sourceId: CN, forceReauth: true }],
    });

    clickDom(h.dom, popover.querySelector('[data-agy-hub-wb-switch="intl"]'));
    await flush();
    await flush();
    h.invoked.length = 0;
    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-verify"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: ['verify', { sourceId: INTL }],
    });
  });

  it('surfaces action errors through the existing status surface without throwing', async () => {
    const h = await setupHub((action) => {
      if (action === 'logout') {
        return { success: false, ok: false, error: 'account_restricted' };
      }
      if (action === 'verify') {
        throw new Error('probe crashed');
      }
      return { success: true, ok: true };
    });
    const popover = h.hub.popover!;
    h.hub.badge!.click();
    await flush();
    clickDom(
      h.dom,
      popover.querySelector('[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy-cn"]'),
    );
    await flush();

    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-logout"]'));
    await flush();
    await flush();
    expect(popover.textContent).toContain('account_restricted');

    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-verify"]'));
    await flush();
    await flush();
    expect(popover.textContent).toContain('probe crashed');
  });
});
