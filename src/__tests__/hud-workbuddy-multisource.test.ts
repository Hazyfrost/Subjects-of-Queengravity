/**
 * Contract v1 §F — HUD WorkBuddy multiprofile (CN/INTL) unit & integration tests.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { createFloatingHub, type FloatingHub } from '../hud/floatingHub';
import {
  renderCapabilityCard,
  renderProviderList,
  renderSourceRail,
  renderWorkbuddySourceSwitch,
  type WorkbuddyCardDeps,
} from '../hud/providerCards';
import { renderOverviewPanel } from '../hud/overviewPanel';
import { renderSourceDock } from '../hud/sourceDock';
import { HUD_CSS } from '../hud/styles';
import { activeTasks, recentTasks, renderTaskDrawer } from '../hud/taskDrawer';
import { buildCapsuleModel, renderCapsule, selectCapsuleProvider } from '../hud/capsuleView';
import {
  hudProviderIdsMatch,
  hudWorkbuddyGroupMatch,
  isHudWorkbuddyAlias,
  resolveHudActiveWorkbuddySource,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  type FreeModelDailyQuota,
  type HubPublicSnapshot,
  type SubagentActivity,
  type TaskSnapshot,
  type VisibleProviderSummary,
  type WorkbuddyCredentialHealth,
  type WorkbuddyFreeQuota,
  type WorkbuddyModelsSnapshot,
  type WorkbuddyQuadState,
  type WorkbuddySourcePublicSnapshot,
  type WorkbuddySourceState,
  type WorkbuddyV2Snapshot,
} from '../hud/types';

const NOW = Date.parse('2026-12-15T12:00:00.000Z');
const RESET_AT = '2026-01-02T16:00:00.000Z';

const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      fn();
    } catch {
      /* ignore cleanup errors */
    }
  }
});

function makeCnHealth(): WorkbuddyCredentialHealth {
  return {
    status: 'healthy',
    cliInstalled: true,
    cliVersion: '2.0.0',
    consecutiveFailures: 0,
  };
}

function makeIntlHealth(): WorkbuddyCredentialHealth {
  return {
    status: 'paused',
    cliInstalled: true,
    cliVersion: '2.0.0',
    consecutiveFailures: 2,
    warning: 'Windows Credential Manager conflict detected',
    credentialManagerConflict: { risk: true, targets: 2 },
  };
}

function makeFreeQuota(source: 'cn' | 'intl'): WorkbuddyFreeQuota {
  return {
    remainingPercent: source === 'cn' ? 75 : 25,
    used: source === 'cn' ? 25 : 75,
    limit: 100,
    source: 'cli',
  };
}

function makeDailyQuota(modelId: string): FreeModelDailyQuota {
  return {
    modelId,
    dayKey: '2026-12-15',
    mode: 'server_exact',
    unit: 'requests',
    zeroCostRunsToday: 1,
    usedRequests: 1,
    usedInputTokens: 0,
    usedCacheReadTokens: 0,
    usedOutputTokens: 0,
    usedBillableTokens: 0,
    usedTotalTokens: 0,
    exhaustedToday: true,
    resetAt: RESET_AT,
    softWarnRatio: 0.85,
    nearLimitWarned: false,
    recentSamples: [],
  };
}

function makeQuad(source: 'cn' | 'intl'): WorkbuddyQuadState {
  const isCn = source === 'cn';
  return {
    version: 2,
    expiringSoonWindowHours: 48,
    todayUsage: {
      date: '2026-12-15',
      inputTokens: isCn ? 4000 : 2000,
      cacheReadTokens: isCn ? 6000 : 3000,
      cacheWriteTokens: 500,
      outputTokens: isCn ? 1500 : 800,
      estimatedCreditsSpent: 1.5,
    },
    checkin: { mode: isCn ? 'manual_api' : 'manual_link' },
    credentialHealth: isCn ? makeCnHealth() : makeIntlHealth(),
    totalRemaining: isCn ? 111 : 222,
    expiringSoonCredits: isCn ? 12 : 0,
    billableTokens: isCn ? 6000 : 3000,
    cacheHitRate: isCn ? 0.6 : 0.4,
    actionAlerts: isCn
      ? []
      : [
          {
            code: 'credential_conflict',
            severity: 'warn',
            message: 'Credential manager conflict risk',
            action: 'health-reset',
          },
        ],
  };
}

function makeModelsSnap(
  source: 'cn' | 'intl',
  selectedModelIdOverride?: string,
): WorkbuddyModelsSnapshot {
  const isCn = source === 'cn';
  const freeId = isCn ? 'cn-free' : 'intl-free';
  const defaultSelected = isCn ? 'cn-model' : 'intl-model';
  return {
    selectedModelId: selectedModelIdOverride ?? defaultSelected,
    syncSource: 'cli',
    models: isCn
      ? [
          { id: 'cn-model', label: 'CN Model', multiplier: 1, iconKey: 'tencent', source: 'cli' },
          {
            id: 'cn-model-2',
            label: 'CN Model 2',
            multiplier: 0.5,
            iconKey: 'tencent',
            source: 'cli',
          },
          {
            id: 'cn-free',
            label: 'CN Free',
            multiplier: 0,
            badge: 'free_now',
            iconKey: 'hunyuan',
            source: 'cli',
            resetAt: RESET_AT,
          },
        ]
      : [
          {
            id: 'intl-model',
            label: 'INTL Model',
            multiplier: 1,
            iconKey: 'tencent',
            source: 'cli',
          },
          {
            id: 'intl-model-2',
            label: 'INTL Model 2',
            multiplier: 0.5,
            iconKey: 'tencent',
            source: 'cli',
          },
          {
            id: 'intl-free',
            label: 'INTL Free',
            multiplier: 0,
            badge: 'free_now',
            iconKey: 'hunyuan',
            source: 'cli',
            resetAt: RESET_AT,
          },
        ],
    freeQuota: makeFreeQuota(source),
    freeQuotas: { [freeId]: makeDailyQuota(freeId) },
  };
}

function makeCnV2(options: { selectedModelId?: string } = {}): WorkbuddyV2Snapshot {
  return {
    success: true,
    cliReady: true,
    models: makeModelsSnap('cn', options.selectedModelId),
    quad: makeQuad('cn'),
    freeQuota: makeFreeQuota('cn'),
    freeQuotas: { 'cn-free': makeDailyQuota('cn-free') },
  };
}

function makeIntlV2(options: { selectedModelId?: string } = {}): WorkbuddyV2Snapshot {
  return {
    success: true,
    cliReady: true,
    models: makeModelsSnap('intl', options.selectedModelId),
    quad: makeQuad('intl'),
    freeQuota: makeFreeQuota('intl'),
    freeQuotas: { 'intl-free': makeDailyQuota('intl-free') },
  };
}

function makeSourceState(source: 'cn' | 'intl'): WorkbuddySourceState {
  const isCn = source === 'cn';
  return {
    enabled: true,
    edition: isCn ? 'cn' : 'intl',
    loggedIn: isCn,
    selectedModel: isCn ? 'cn-model' : 'intl-model',
    allowAutoModelSwitch: !isCn,
    autoSwitchScope: 'per_task',
    allowedAutoModels: [],
    maxTurns: isCn ? 15 : 20,
    creditFuseLimit: isCn ? 0 : 5,
    officialCredits: isCn ? 111 : 222,
    activeTaskSpentCredits: 0,
    expiringSoon: isCn ? [{ amount: 12, daysLeft: 1 }] : [],
    quotaSource: 'oauth',
    lastSyncAt: null,
    freeQuota: makeFreeQuota(source),
    credentialHealth: isCn ? makeCnHealth() : makeIntlHealth(),
    resetTimezone: isCn ? 'Asia/Shanghai' : 'UTC',
  };
}

function makeSourcePublic(source: 'cn' | 'intl'): WorkbuddySourcePublicSnapshot {
  const isCn = source === 'cn';
  return {
    providerId: isCn ? WORKBUDDY_SOURCE_CN : WORKBUDDY_SOURCE_INTL,
    label: isCn ? 'WorkBuddy CN' : 'WorkBuddy INTL',
    edition: isCn ? 'cn' : 'intl',
    loggedIn: isCn,
    profileDir: isCn ? 'C:\\profiles\\workbuddy-cn' : 'C:\\profiles\\workbuddy-intl',
    profileIsolated: true,
    resetTimezone: isCn ? 'Asia/Shanghai' : 'UTC',
    selectedModel: isCn ? 'cn-model' : 'intl-model',
    config: {
      maxTurns: isCn ? 15 : 20,
      creditFuseLimit: isCn ? 0 : 5,
      allowAutoModelSwitch: !isCn,
    },
    quad: makeQuad(source),
    models: makeModelsSnap(source),
    freeQuota: makeFreeQuota(source),
    credentialHealth: isCn ? makeCnHealth() : makeIntlHealth(),
  };
}

function makeProvider(source: 'cn' | 'intl'): VisibleProviderSummary {
  const isCn = source === 'cn';
  return {
    id: isCn ? WORKBUDDY_SOURCE_CN : WORKBUDDY_SOURCE_INTL,
    label: isCn ? 'WorkBuddy CN' : 'WorkBuddy INTL',
    driver: 'cli_subagent',
    quota_driver: 'oauth_credits',
    configured: true,
    hasApiKey: false,
    thinkingKinds: 'none',
    category: 'cli',
    workbuddySource: source,
    resetTimezone: isCn ? 'Asia/Shanghai' : 'UTC',
    models: isCn
      ? [
          { id: 'cn-model', context_window: 200000 },
          { id: 'cn-model-2', context_window: 200000 },
          { id: 'cn-free', context_window: 128000, is_free: true },
        ]
      : [
          { id: 'intl-model', context_window: 200000 },
          { id: 'intl-model-2', context_window: 200000 },
          { id: 'intl-free', context_window: 128000, is_free: true },
        ],
  };
}

function makeDeepseekProvider(): VisibleProviderSummary {
  return {
    id: 'deepseek',
    label: 'DeepSeek',
    driver: 'api_agent',
    quota_driver: 'balance_api',
    configured: true,
    hasApiKey: true,
    thinkingKinds: 'field',
    category: 'official',
    models: [{ id: 'deepseek-chat', context_window: 64000 }],
  };
}

function makeTask(
  taskId: string,
  provider: string,
  status: TaskSnapshot['status'],
): TaskSnapshot {
  return {
    taskId,
    tool: 'delegate_heavy_subagent',
    status,
    provider,
    model: provider === 'workbuddy-intl' ? 'intl-model' : 'cn-model',
    startedAt: new Date(NOW - 60_000).toISOString(),
    updatedAt: new Date(NOW - 30_000).toISOString(),
    endedAt: status === 'completed' ? new Date(NOW - 20_000).toISOString() : undefined,
    tokens: { input: 100, output: 20 },
    logs: [],
  };
}

function makeActivity(
  id: string,
  providerId: string,
  overrides: Partial<SubagentActivity> = {},
): SubagentActivity {
  return {
    id,
    source: 'hub_mcp',
    providerId,
    modelId: providerId === 'workbuddy-intl' ? 'intl-model' : 'cn-model',
    status: 'running',
    startedAt: NOW - 15_000,
    lastActivityAt: NOW - 2_000,
    inputTokens: 800,
    outputTokens: 200,
    cacheHitTokens: 0,
    cacheMissTokens: 800,
    totalTokens: 1000,
    tokensPerSec: 10,
    retryCount: 0,
    ...overrides,
  };
}

function makeDualSnapshot(): HubPublicSnapshot {
  const cnState = makeSourceState('cn');
  const intlState = makeSourceState('intl');
  const dual = {
    version: 1,
    revision: 1,
    cliReady: true,
    tiers: {},
    providers: [makeDeepseekProvider(), makeProvider('cn'), makeProvider('intl')],
    providerStats: {
      deepseek: { runTokens: 0, todayTokens: 0, tokensPerSec: 0, cacheHitRate: 0.5, activeCount: 0 },
    },
    activeSubagents: [
      makeActivity('act-cn', 'workbuddy'),
      makeActivity('act-intl', 'workbuddy-intl'),
    ],
    errorAgentCount: 0,
    visualState: {
      phase: 'idle',
      activeCount: 0,
      anomalyLevel: 0,
      anomalyCount: 0,
      routingLocked: false,
      hasPendingTodo: false,
    },
    workbuddyActiveSource: WORKBUDDY_SOURCE_CN,
    workbuddySources: {
      [WORKBUDDY_SOURCE_CN]: makeSourcePublic('cn'),
      [WORKBUDDY_SOURCE_INTL]: makeSourcePublic('intl'),
    },
    state: {
      version: 1,
      updatedAt: new Date(NOW).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
      workbuddy: cnState,
      workbuddySources: {
        [WORKBUDDY_SOURCE_CN]: cnState,
        [WORKBUDDY_SOURCE_INTL]: intlState,
      },
      workbuddyActiveSource: WORKBUDDY_SOURCE_CN,
      providerSettings: {
        [WORKBUDDY_SOURCE_CN]: { selectedModel: 'cn-model' },
        [WORKBUDDY_SOURCE_INTL]: { selectedModel: 'intl-model' },
      },
      cooldowns: {},
      quotas: {
        [WORKBUDDY_SOURCE_CN]: {
          providerId: WORKBUDDY_SOURCE_CN,
          driver: 'oauth_credits',
          status: 'ok',
          source: 'oauth',
          balance: 111,
          currency: 'credits',
          freeQuota: makeFreeQuota('cn'),
        },
        [WORKBUDDY_SOURCE_INTL]: {
          providerId: WORKBUDDY_SOURCE_INTL,
          driver: 'oauth_credits',
          status: 'warn',
          source: 'oauth',
          balance: 222,
          currency: 'credits',
          freeQuota: makeFreeQuota('intl'),
        },
      },
      tasks: [
        makeTask('t-cn-legacy', 'workbuddy', 'queued'),
        makeTask('t-cn', 'workbuddy-cn', 'queued'),
        makeTask('t-intl', 'workbuddy-intl', 'queued'),
        makeTask('t-cn-done', 'workbuddy-cn', 'completed'),
        makeTask('t-intl-done', 'workbuddy-intl', 'completed'),
      ],
      ui: { pinnedSlots: ['deepseek', WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL] },
      disabledProviders: [],
    },
  };
  return dual as unknown as HubPublicSnapshot;
}

function makeLegacySnapshot(): HubPublicSnapshot {
  return {
    version: 1,
    cliReady: true,
    tiers: {},
    providers: [
      makeDeepseekProvider(),
      {
        id: 'workbuddy',
        label: 'WorkBuddy',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        configured: true,
        hasApiKey: false,
        thinkingKinds: 'none',
        category: 'cli',
        models: [{ id: 'legacy-model', context_window: 128000 }],
      },
    ],
    state: {
      version: 1,
      updatedAt: new Date(NOW).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
      workbuddy: {
        enabled: true,
        edition: 'cn',
        loggedIn: true,
        selectedModel: 'legacy-model',
        allowAutoModelSwitch: false,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
        maxTurns: 12,
        creditFuseLimit: 2,
        officialCredits: 88,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'local_ledger',
        lastSyncAt: null,
      },
      providerSettings: {},
      cooldowns: {},
      quotas: {
        workbuddy: {
          providerId: 'workbuddy',
          driver: 'oauth_credits',
          status: 'ok',
          source: 'local_ledger',
          balance: 88,
          currency: 'credits',
        },
      },
      tasks: [],
      ui: { pinnedSlots: ['deepseek', 'workbuddy'] },
      disabledProviders: [],
    },
  };
}

function makeLegacyV2(): WorkbuddyV2Snapshot {
  return {
    success: true,
    cliReady: true,
    models: {
      selectedModelId: 'legacy-model',
      syncSource: 'cli',
      models: [{ id: 'legacy-model', label: 'Legacy Model', multiplier: 0.2, source: 'cli' }],
    },
    quad: {
      version: 2,
      expiringSoonWindowHours: 48,
      todayUsage: {
        date: '2026-12-15',
        inputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 50,
        estimatedCreditsSpent: 0.5,
      },
      checkin: { mode: 'manual_link' },
      credentialHealth: makeCnHealth(),
      totalRemaining: 88,
      expiringSoonCredits: 0,
      billableTokens: 1000,
      cacheHitRate: 0.5,
      actionAlerts: [],
    },
  };
}

function bumpSourceCredits(
  snap: HubPublicSnapshot,
  sourceId: typeof WORKBUDDY_SOURCE_CN | typeof WORKBUDDY_SOURCE_INTL,
  credits: number,
): HubPublicSnapshot {
  const pub = snap.workbuddySources![sourceId]!;
  const pubQuad = pub.quad as WorkbuddyQuadState;
  const stateSources = snap.state.workbuddySources!;
  const nextStateSource = { ...stateSources[sourceId]!, officialCredits: credits };
  return {
    ...snap,
    revision: 2,
    workbuddySources: {
      ...snap.workbuddySources!,
      [sourceId]: { ...pub, quad: { ...pubQuad, totalRemaining: credits } },
    },
    state: {
      ...snap.state,
      workbuddy:
        sourceId === WORKBUDDY_SOURCE_CN
          ? { ...snap.state.workbuddy, officialCredits: credits }
          : snap.state.workbuddy,
      workbuddySources: { ...stateSources, [sourceId]: nextStateSource },
      quotas: {
        ...snap.state.quotas,
        [sourceId]: { ...snap.state.quotas[sourceId]!, balance: credits },
      },
    },
  } as unknown as HubPublicSnapshot;
}

function parseHtml(html: string): Document {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: 'http://localhost/',
  });
  cleanups.push(() => dom.window.close());
  return dom.window.document;
}

async function flush(ticks = 16): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

function cardDeps(
  snapshot: HubPublicSnapshot,
  selectedProviderId: string,
  extra: Partial<WorkbuddyCardDeps> = {},
): WorkbuddyCardDeps {
  return {
    stats: null,
    snapshot,
    subagentConfig: null,
    now: NOW,
    selectedProviderId,
    workbuddySnapshots: {
      [WORKBUDDY_SOURCE_CN]: makeCnV2(),
      [WORKBUDDY_SOURCE_INTL]: makeIntlV2(),
    },
    workbuddySnapshot: makeCnV2(),
    activeWorkbuddySourceId: WORKBUDDY_SOURCE_CN,
    ...extra,
  };
}

function findInHtml(root: Document, selector: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(selector);
}

describe('Contract v1 §F — providerCards CN/INTL per-source card', () => {
  it('renders top CN/INTL switch controls above header/quad and binds CN fields to workbuddy-cn', () => {
    const html = renderCapabilityCard(
      cardDeps(makeDualSnapshot(), WORKBUDDY_SOURCE_CN, {
        selectedProviderId: WORKBUDDY_SOURCE_CN,
        wbModelDropdownOpen: true,
        wbEditingModelId: 'cn-model-2',
      }),
    );

    const cnSwitchPos = html.indexOf('data-agy-hub-wb-switch="cn"');
    const intlSwitchPos = html.indexOf('data-agy-hub-wb-switch="intl"');
    const headerPos = html.indexOf('agy-hub-panel-head');
    const quadPos = html.indexOf('agy-hub-wb-quad-bar');
    expect(cnSwitchPos).toBeGreaterThanOrEqual(0);
    expect(intlSwitchPos).toBeGreaterThan(cnSwitchPos);
    expect(cnSwitchPos).toBeLessThan(headerPos);
    expect(cnSwitchPos).toBeLessThan(quadPos);

    const doc = parseHtml(html);
    const switchRoot = findInHtml(doc, '[data-agy-hub-wb-switch-active="cn"]');
    expect(switchRoot).toBeTruthy();
    expect(switchRoot?.classList.contains('agy-hub-wb-switch')).toBe(true);
    expect(switchRoot?.getAttribute('role')).toBe('group');
    expect(switchRoot?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    const thumbPos = html.indexOf('agy-hub-wb-switch-thumb');
    expect(thumbPos).toBeGreaterThanOrEqual(0);
    expect(thumbPos).toBeLessThan(headerPos);
    expect(thumbPos).toBeLessThan(quadPos);
    const thumb = doc.querySelector('.agy-hub-wb-switch-thumb');
    expect(thumb).toBeTruthy();
    expect(thumb?.getAttribute('aria-hidden')).toBe('true');
    expect(doc.querySelector('.agy-hub-panel-body .agy-hub-wb-switch')).toBeNull();
    expect(findInHtml(doc, '[data-agy-hub-wb-switch="cn"]')?.textContent).toBe('国内版');
    expect(findInHtml(doc, '[data-agy-hub-wb-switch="intl"]')?.textContent).toBe('国际版');

    expect(doc.querySelector('.agy-hub-panel-title')?.textContent).toBe('WorkBuddy');

    const quadBar = findInHtml(doc, '.agy-hub-wb-quad-bar');
    expect(quadBar?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(quadBar?.getAttribute('data-agy-hub-edition')).toBe('cn');
    expect(quadBar?.textContent).toContain('111');
    expect(quadBar?.textContent).toContain('exp <48h (12)');
    expect(quadBar?.textContent).toContain('75%');
    expect(quadBar?.textContent).toContain('25/100');
    expect(quadBar?.textContent).toContain('Cache 60%');
    expect(quadBar?.textContent).toContain('healthy');
    expect(findInHtml(doc, '[data-agy-hub-control="wb-checkin-claim"]')?.getAttribute('data-agy-hub-source-id')).toBe(
      WORKBUDDY_SOURCE_CN,
    );
    expect(findInHtml(doc, '[data-agy-hub-control="wb-checkin-dismiss"]')?.getAttribute('data-agy-hub-source-id')).toBe(
      WORKBUDDY_SOURCE_CN,
    );
    expect(findInHtml(doc, '[data-agy-hub-control="wb-health-reset"]')?.getAttribute('data-agy-hub-source-id')).toBe(
      WORKBUDDY_SOURCE_CN,
    );
    expect(doc.querySelector('[data-agy-wb-credential-warning="true"]')).toBeNull();
    expect(doc.body.textContent).not.toContain('Windows Credential Manager conflict detected');

    expect(findInHtml(doc, '[data-agy-wb-logged-in="true"]')).toBeTruthy();
    const loginBtn = findInHtml(doc, '.agy-hub-panel-head [data-agy-hub-control="open-login"]');
    expect(loginBtn?.getAttribute('data-agy-hub-value')).toBe(WORKBUDDY_SOURCE_CN);
    expect(loginBtn?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(loginBtn?.getAttribute('data-agy-hub-edition')).toBe('cn');
    expect(loginBtn?.textContent).toContain('Switch Account');
    const connLoginBtn = findInHtml(
      doc,
      '.agy-hub-connection-card [data-agy-hub-control="open-login"]',
    );
    expect(connLoginBtn?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(connLoginBtn?.textContent).toContain('Switch Account');

    expect(doc.querySelector('.agy-hub-wb-picker-trigger .agy-hub-wb-model-label')?.textContent).toBe(
      'CN Model',
    );
    expect(findInHtml(doc, '[data-agy-wb-model-id="cn-model"]')).toBeTruthy();
    expect(findInHtml(doc, '[data-agy-wb-model-id="intl-model"]')).toBeNull();
    expect(findInHtml(doc, '[data-agy-hub-control="wb-models-select"][data-agy-hub-value="cn-model-2"]')?.getAttribute('data-agy-hub-source-id')).toBe(
      WORKBUDDY_SOURCE_CN,
    );
    expect(findInHtml(doc, '[data-agy-hub-control="wb-save-mult"][data-agy-hub-value="cn-model-2"]')?.getAttribute('data-agy-hub-source-id')).toBe(
      WORKBUDDY_SOURCE_CN,
    );
    expect(findInHtml(doc, '[data-agy-hub-control="wb-models-refresh"]')?.getAttribute('data-agy-hub-source-id')).toBe(
      WORKBUDDY_SOURCE_CN,
    );

    const freeSub = findInHtml(doc, '.agy-hub-wb-fq-sub--exhausted');
    expect(freeSub?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(freeSub?.getAttribute('data-agy-wb-reset-at')).toBe(RESET_AT);
    expect(freeSub?.getAttribute('data-agy-wb-reset-tz')).toBe('Asia/Shanghai');
    expect(freeSub?.textContent).toContain('00:00 重置');
    const resetDay = findInHtml(doc, '[data-agy-hub-control="free-quota-reset-day"]');
    expect(resetDay?.getAttribute('data-agy-hub-value')).toBe('cn-free');
    expect(resetDay?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);

    const modelSelect = findInHtml(doc, '[data-agy-hub-control="wb-model"]') as HTMLSelectElement;
    expect(modelSelect.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(modelSelect.value).toBe('cn-model');
    expect((findInHtml(doc, '[data-agy-hub-control="wb-auto"]') as HTMLSelectElement).value).toBe('false');
    expect((findInHtml(doc, '[data-agy-hub-control="wb-max-turns"]') as HTMLInputElement).value).toBe('15');
    expect((findInHtml(doc, '[data-agy-hub-control="wb-credits"]') as HTMLInputElement).value).toBe('0');
    expect((findInHtml(doc, '[data-agy-hub-input="wb-reconcile-credits"]') as HTMLInputElement).value).toBe('111');
  });

  it('renders INTL isolated fields, warning, login state and canonical source modal', () => {
    const html = renderCapabilityCard(
      cardDeps(makeDualSnapshot(), WORKBUDDY_SOURCE_INTL, {
        selectedProviderId: WORKBUDDY_SOURCE_INTL,
        wbModelDropdownOpen: true,
        wbLoginModalOpen: true,
      }),
    );
    const doc = parseHtml(html);

    const intlSwitch = findInHtml(doc, '[data-agy-hub-wb-switch-active="intl"]');
    expect(intlSwitch).toBeTruthy();
    expect(intlSwitch?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(doc.querySelector('.agy-hub-wb-switch-thumb')?.getAttribute('aria-hidden')).toBe('true');
    expect(doc.querySelector('.agy-hub-panel-title')?.textContent).toBe('WorkBuddy');

    const quadBar = findInHtml(doc, '.agy-hub-wb-quad-bar');
    expect(quadBar?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(quadBar?.getAttribute('data-agy-hub-edition')).toBe('intl');
    expect(quadBar?.textContent).toContain('222');
    expect(quadBar?.textContent).toContain('25%');
    expect(quadBar?.textContent).toContain('75/100');
    expect(quadBar?.textContent).toContain('Cache 40%');
    expect(quadBar?.textContent).toContain('paused');
    const warning = findInHtml(doc, '[data-agy-wb-credential-warning="true"]');
    expect(warning?.textContent).toContain('Windows Credential Manager conflict detected');
    expect(warning?.getAttribute('data-agy-wb-credential-conflict')).toBe('true');

    expect(findInHtml(doc, '[data-agy-wb-logged-in="false"]')?.textContent).toContain('未登录');
    expect(findInHtml(doc, '[data-agy-wb-logged-in="true"]')).toBeNull();
    const loginBtn = findInHtml(doc, '.agy-hub-panel-head [data-agy-hub-control="open-login"]');
    expect(loginBtn?.getAttribute('data-agy-hub-value')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(loginBtn?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(loginBtn?.getAttribute('data-agy-hub-edition')).toBe('intl');
    expect(loginBtn?.textContent).toContain('Login');

    expect(doc.querySelector('.agy-hub-wb-picker-trigger .agy-hub-wb-model-label')?.textContent).toBe(
      'INTL Model',
    );
    expect(findInHtml(doc, '[data-agy-wb-model-id="intl-model"]')).toBeTruthy();
    expect(findInHtml(doc, '[data-agy-wb-model-id="cn-model"]')).toBeNull();
    expect(findInHtml(doc, '[data-agy-hub-control="wb-edit-mult"]')?.getAttribute('data-agy-hub-source-id')).toBe(
      WORKBUDDY_SOURCE_INTL,
    );

    const freeSub = findInHtml(doc, '.agy-hub-wb-fq-sub--exhausted');
    expect(freeSub?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(freeSub?.getAttribute('data-agy-wb-reset-tz')).toBe('UTC');
    expect(freeSub?.textContent).toContain('16:00 重置');
    const resetDay = findInHtml(doc, '[data-agy-hub-control="free-quota-reset-day"]');
    expect(resetDay?.getAttribute('data-agy-hub-value')).toBe('intl-free');
    expect(resetDay?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);

    expect((findInHtml(doc, '[data-agy-hub-control="wb-model"]') as HTMLSelectElement).value).toBe(
      'intl-model',
    );
    expect((findInHtml(doc, '[data-agy-hub-control="wb-auto"]') as HTMLSelectElement).value).toBe('true');
    expect((findInHtml(doc, '[data-agy-hub-control="wb-max-turns"]') as HTMLInputElement).value).toBe('20');
    expect((findInHtml(doc, '[data-agy-hub-control="wb-credits"]') as HTMLInputElement).value).toBe('5');
    expect((findInHtml(doc, '[data-agy-hub-input="wb-reconcile-credits"]') as HTMLInputElement).value).toBe(
      '222',
    );
    for (const control of [
      'wb-checkin-claim',
      'wb-checkin-dismiss',
      'wb-health-reset',
      'wb-model',
      'wb-auto',
      'wb-max-turns',
      'wb-credits',
      'wb-reconcile',
      'wb-picker-toggle',
      'wb-models-refresh',
    ]) {
      const el = findInHtml(doc, `[data-agy-hub-control="${control}"]`);
      expect(el?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    }

    const modal = findInHtml(doc, '[data-agy-wb-login-modal="open"]');
    expect(modal).toBeTruthy();
    const regionButtons = doc.querySelectorAll('[data-agy-hub-control="wb-login-region"]');
    expect(regionButtons).toHaveLength(1);
    const onlyBtn = regionButtons[0] as HTMLElement;
    expect(onlyBtn.getAttribute('data-agy-hub-value')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(onlyBtn.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(onlyBtn.getAttribute('data-agy-hub-edition')).toBe('intl');
    expect(onlyBtn.textContent).toContain('WorkBuddy INTL (国际版)');
    expect(findInHtml(doc, '[data-agy-hub-control="wb-login-region"][data-agy-hub-value="iOA"]')).toBeNull();
  });

  it('falls back to legacy single-source fields and preserves the 5-option login modal', () => {
    const snapshot = makeLegacySnapshot();
    const html = renderCapabilityCard({
      stats: null,
      snapshot,
      subagentConfig: null,
      now: NOW,
      selectedProviderId: 'workbuddy',
      workbuddySnapshot: makeLegacyV2(),
      wbModelDropdownOpen: true,
      wbLoginModalOpen: true,
    });
    const doc = parseHtml(html);

    expect(findInHtml(doc, '[data-agy-hub-wb-switch-active="cn"]')).toBeTruthy();
    expect(doc.querySelector('.agy-hub-panel-title')?.textContent).toBe('WorkBuddy');
    const quadBar = findInHtml(doc, '.agy-hub-wb-quad-bar');
    expect(quadBar?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(quadBar?.getAttribute('data-agy-hub-edition')).toBe('cn');
    expect(quadBar?.textContent).toContain('88');
    expect(doc.querySelector('.agy-hub-wb-picker-trigger .agy-hub-wb-model-label')?.textContent).toBe(
      'Legacy Model',
    );
    expect((findInHtml(doc, '[data-agy-hub-control="wb-max-turns"]') as HTMLInputElement).value).toBe('12');
    expect((findInHtml(doc, '[data-agy-hub-control="wb-credits"]') as HTMLInputElement).value).toBe('2');
    expect(findInHtml(doc, '[data-agy-wb-logged-in="true"]')).toBeTruthy();
    const loginBtn = findInHtml(doc, '.agy-hub-panel-head [data-agy-hub-control="open-login"]');
    expect(loginBtn?.getAttribute('data-agy-hub-value')).toBe('workbuddy');
    expect(loginBtn?.getAttribute('data-agy-hub-edition')).toBe('cn');

    const regionButtons = doc.querySelectorAll('[data-agy-hub-control="wb-login-region"]');
    expect(regionButtons).toHaveLength(5);
    for (const edition of ['cn', 'intl', 'cloudhosted', 'selfhosted', 'iOA']) {
      expect(
        findInHtml(doc, `[data-agy-hub-control="wb-login-region"][data-agy-hub-value="${edition}"]`),
      ).toBeTruthy();
    }
  });

  it('uses activeWorkbuddySourceId when a legacy workbuddy provider id is selected on a dual snapshot', () => {
    const html = renderCapabilityCard(
      cardDeps(makeDualSnapshot(), 'workbuddy', {
        activeWorkbuddySourceId: WORKBUDDY_SOURCE_INTL,
        wbModelDropdownOpen: true,
      }),
    );
    const doc = parseHtml(html);
    expect(findInHtml(doc, '[data-agy-hub-wb-switch-active="intl"]')).toBeTruthy();
    expect(doc.querySelector('.agy-hub-panel-title')?.textContent).toBe('WorkBuddy');
    const quadBar = findInHtml(doc, '.agy-hub-wb-quad-bar');
    expect(quadBar?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(quadBar?.textContent).toContain('222');
    expect(findInHtml(doc, '[data-agy-wb-logged-in="false"]')).toBeTruthy();
    expect(doc.querySelector('.agy-hub-wb-picker-trigger .agy-hub-wb-model-label')?.textContent).toBe(
      'INTL Model',
    );
  });

  it('renders both WorkBuddy pages with identical unified layout, title and page-specific bindings', () => {
    const dual = makeDualSnapshot();
    const cnHtml = renderCapabilityCard(
      cardDeps(dual, WORKBUDDY_SOURCE_CN, { selectedProviderId: WORKBUDDY_SOURCE_CN }),
    );
    const intlHtml = renderCapabilityCard(
      cardDeps(dual, WORKBUDDY_SOURCE_INTL, { selectedProviderId: WORKBUDDY_SOURCE_INTL }),
    );
    expect(cnHtml.startsWith('<div class="agy-hub-wb-switch"')).toBe(true);
    expect(intlHtml.startsWith('<div class="agy-hub-wb-switch"')).toBe(true);

    const cnDoc = parseHtml(cnHtml);
    const intlDoc = parseHtml(intlHtml);
    const skeleton = (doc: Document) =>
      Array.from(doc.body.children).map((el) => `${el.tagName}.${el.className}`);
    expect(skeleton(intlDoc)).toEqual(skeleton(cnDoc));
    for (const doc of [cnDoc, intlDoc]) {
      expect(doc.querySelectorAll('.agy-hub-panel-title')).toHaveLength(1);
      expect(doc.querySelector('.agy-hub-panel-title')?.textContent).toBe('WorkBuddy');
      expect(doc.querySelectorAll('.agy-hub-wb-switch')).toHaveLength(1);
      expect(doc.querySelectorAll('.agy-hub-wb-quad-bar')).toHaveLength(1);
      expect(doc.querySelectorAll('.agy-hub-wb-switch-thumb')).toHaveLength(1);
    }

    const cnRoot = findInHtml(cnDoc, '[data-agy-hub-wb-switch-active="cn"]');
    const intlRoot = findInHtml(intlDoc, '[data-agy-hub-wb-switch-active="intl"]');
    expect(cnRoot?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(intlRoot?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);

    const cnQuad = findInHtml(cnDoc, '.agy-hub-wb-quad-bar');
    const intlQuad = findInHtml(intlDoc, '.agy-hub-wb-quad-bar');
    expect(cnQuad?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(cnQuad?.getAttribute('data-agy-hub-edition')).toBe('cn');
    expect(intlQuad?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(intlQuad?.getAttribute('data-agy-hub-edition')).toBe('intl');

    for (const [doc, sourceId] of [
      [cnDoc, WORKBUDDY_SOURCE_CN],
      [intlDoc, WORKBUDDY_SOURCE_INTL],
    ] as const) {
      for (const control of ['wb-max-turns', 'wb-credits', 'wb-reconcile', 'wb-checkin-dismiss', 'wb-health-reset']) {
        expect(findInHtml(doc, `[data-agy-hub-control="${control}"]`)?.getAttribute('data-agy-hub-source-id')).toBe(sourceId);
      }
      const openLogin = findInHtml(doc, '.agy-hub-panel-head [data-agy-hub-control="open-login"]');
      expect(openLogin?.getAttribute('data-agy-hub-value')).toBe(sourceId);
      expect(openLogin?.getAttribute('data-agy-hub-source-id')).toBe(sourceId);
    }
  });
});

describe('Contract v1 §F — dock, overview, capsule and task drawer source isolation', () => {
  it('collapses dual WorkBuddy sources into one dock button and one unified overview row with aggregated alerts', () => {
    const dual = makeDualSnapshot();
    const snaps = {
      [WORKBUDDY_SOURCE_CN]: makeCnV2(),
      [WORKBUDDY_SOURCE_INTL]: makeIntlV2(),
    };

    for (const sourceId of [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL] as const) {
      const dockDoc = parseHtml(
        renderSourceRail({
          stats: null,
          snapshot: dual,
          subagentConfig: null,
          now: NOW,
          selectedProviderId: sourceId,
          workbuddySnapshots: snaps,
        }),
      );
      const unifiedButtons = dockDoc.querySelectorAll<HTMLElement>(
        '[data-agy-hub-control="select-provider"][data-agy-hub-wb-unified="true"]',
      );
      expect(unifiedButtons).toHaveLength(1);
      const unifiedBtn = unifiedButtons[0];
      expect(unifiedBtn.getAttribute('data-agy-hub-value')).toBe(sourceId);
      expect(unifiedBtn.getAttribute('title')).toBe('WorkBuddy');
      expect(unifiedBtn.getAttribute('aria-label')).toBe('WorkBuddy');
      expect(unifiedBtn.classList.contains('agy-hub-dock-btn--active')).toBe(true);
      expect(dockDoc.querySelector('.agy-hub-dock-parent')).toBeNull();
      const wbDockItems = Array.from(dockDoc.querySelectorAll<HTMLElement>('.agy-hub-dock-btn')).filter((btn) =>
        isHudWorkbuddyAlias(btn.getAttribute('data-agy-hub-value')),
      );
      expect(wbDockItems).toHaveLength(1);
      // Aggregated alert dot: CN (0) + INTL (1) = 1 on the single unified button.
      expect(unifiedBtn.querySelector('.agy-hub-wb-alert-dot')?.getAttribute('aria-label')).toBe(
        '1 WorkBuddy alert',
      );
    }

    // Single pinned WorkBuddy alias still yields one active unified dock button.
    const singlePinnedSnap = {
      ...dual,
      state: { ...dual.state, ui: { pinnedSlots: ['deepseek', WORKBUDDY_SOURCE_INTL] } },
    } as HubPublicSnapshot;
    const singlePinnedDoc = parseHtml(
      renderSourceRail({
        stats: null,
        snapshot: singlePinnedSnap,
        subagentConfig: null,
        now: NOW,
        selectedProviderId: WORKBUDDY_SOURCE_CN,
        workbuddySnapshots: snaps,
      }),
    );
    const singlePinnedBtn = singlePinnedDoc.querySelector<HTMLElement>(
      '[data-agy-hub-control="select-provider"][data-agy-hub-wb-unified="true"]',
    );
    expect(singlePinnedBtn?.getAttribute('data-agy-hub-value')).toBe(WORKBUDDY_SOURCE_CN);
    expect(singlePinnedBtn?.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(singlePinnedDoc.querySelector('.agy-hub-dock-parent')).toBeNull();

    // Aggregated alert sum across both canonical sources (CN 2 + INTL 1 = 3).
    const cnAlert = {
      code: 'cn_alert',
      severity: 'warn' as const,
      message: 'CN alert',
      action: 'health-reset' as const,
    };
    const sumSnaps = {
      [WORKBUDDY_SOURCE_CN]: {
        ...makeCnV2(),
        quad: { ...makeQuad('cn'), actionAlerts: [cnAlert, { ...cnAlert, code: 'cn_alert_2' }] },
      },
      [WORKBUDDY_SOURCE_INTL]: makeIntlV2(),
    };
    const sumDoc = parseHtml(
      renderSourceRail({
        stats: null,
        snapshot: dual,
        subagentConfig: null,
        now: NOW,
        selectedProviderId: WORKBUDDY_SOURCE_CN,
        workbuddySnapshots: sumSnaps,
      }),
    );
    expect(sumDoc.querySelector('.agy-hub-wb-alert-dot')?.getAttribute('aria-label')).toBe(
      '3 WorkBuddy alerts',
    );

    // Legacy fallback alert count when per-source counts are absent.
    const fallbackDoc = parseHtml(
      renderSourceDock({
        providers: dual.providers,
        pinnedSlots: ['deepseek', WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL],
        activeProviderId: WORKBUDDY_SOURCE_CN,
        activeWorkbuddySourceId: WORKBUDDY_SOURCE_CN,
        workbuddyAlertCount: 2,
      }),
    );
    expect(
      fallbackDoc
        .querySelector('[data-agy-hub-wb-unified="true"] .agy-hub-wb-alert-dot')
        ?.getAttribute('aria-label'),
    ).toBe('2 WorkBuddy alerts');

    // Overview panel + legacy provider list: both emit exactly one unified WorkBuddy row.
    const overviewDoc = parseHtml(
      renderOverviewPanel({
        stats: null,
        snapshot: dual,
        subagentConfig: null,
        now: NOW,
        selectedProviderId: 'overview',
      }),
    );
    const overviewRows = overviewDoc.querySelectorAll<HTMLElement>('[data-agy-hub-wb-unified="true"]');
    expect(overviewRows).toHaveLength(1);
    const overviewRow = overviewRows[0];
    expect(overviewDoc.querySelectorAll('.agy-hub-prov-row')).toHaveLength(2);
    expect(overviewRow.querySelector('.agy-hub-prov-name')?.textContent).toBe('WorkBuddy');
    expect(overviewRow.querySelector('.agy-hub-prov-main')?.getAttribute('data-agy-hub-value')).toBe(
      WORKBUDDY_SOURCE_CN,
    );
    expect(overviewRow.classList.contains('agy-hub-prov-row--active')).toBe(false);
    expect(overviewRow.querySelector('.agy-hub-pin-btn')?.classList.contains('agy-hub-active')).toBe(true);
    expect(
      overviewDoc.querySelector('[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy-intl"]'),
    ).toBeNull();

    for (const sourceId of [WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL] as const) {
      const activeDoc = parseHtml(
        renderOverviewPanel({
          stats: null,
          snapshot: dual,
          subagentConfig: null,
          now: NOW,
          selectedProviderId: sourceId,
        }),
      );
      const activeRow = activeDoc.querySelector<HTMLElement>('[data-agy-hub-wb-unified="true"]');
      expect(activeRow?.querySelector('.agy-hub-prov-main')?.getAttribute('data-agy-hub-value')).toBe(sourceId);
      expect(activeRow?.classList.contains('agy-hub-prov-row--active')).toBe(true);
      expect(activeRow?.querySelector('.agy-hub-pin-btn')?.classList.contains('agy-hub-active')).toBe(true);
    }

    // Legacy `workbuddy` selection highlights the unified row and resolves snapshot active source.
    const intlActiveSnap = {
      ...dual,
      workbuddyActiveSource: WORKBUDDY_SOURCE_INTL,
      state: { ...dual.state, workbuddyActiveSource: WORKBUDDY_SOURCE_INTL },
    } as HubPublicSnapshot;
    const legacySelectedDoc = parseHtml(
      renderOverviewPanel({
        stats: null,
        snapshot: intlActiveSnap,
        subagentConfig: null,
        now: NOW,
        selectedProviderId: 'workbuddy',
      }),
    );
    const legacySelectedRow = legacySelectedDoc.querySelector<HTMLElement>('[data-agy-hub-wb-unified="true"]');
    expect(legacySelectedRow?.querySelector('.agy-hub-prov-main')?.getAttribute('data-agy-hub-value')).toBe(
      WORKBUDDY_SOURCE_INTL,
    );
    expect(legacySelectedRow?.classList.contains('agy-hub-prov-row--active')).toBe(true);

    // First WorkBuddy position is preserved when providers are interleaved.
    const interleavedSnap = {
      ...dual,
      providers: [makeProvider('cn'), makeDeepseekProvider(), makeProvider('intl')],
    } as HubPublicSnapshot;
    const interleavedDoc = parseHtml(
      renderOverviewPanel({
        stats: null,
        snapshot: interleavedSnap,
        subagentConfig: null,
        now: NOW,
        selectedProviderId: 'overview',
      }),
    );
    expect(
      Array.from(interleavedDoc.querySelectorAll('.agy-hub-prov-row .agy-hub-prov-name')).map(
        (el) => el.textContent,
      ),
    ).toEqual(['WorkBuddy', 'DeepSeek']);

    // Pinned star active if ANY WorkBuddy alias is pinned; inactive when none pinned.
    const intlAliasPinnedSnap = {
      ...dual,
      state: { ...dual.state, ui: { pinnedSlots: [WORKBUDDY_SOURCE_INTL] } },
    } as HubPublicSnapshot;
    const intlAliasPinnedDoc = parseHtml(
      renderOverviewPanel({
        stats: null,
        snapshot: intlAliasPinnedSnap,
        subagentConfig: null,
        now: NOW,
        selectedProviderId: 'overview',
      }),
    );
    expect(
      intlAliasPinnedDoc
        .querySelector('[data-agy-hub-wb-unified="true"] .agy-hub-pin-btn')
        ?.classList.contains('agy-hub-active'),
    ).toBe(true);
    const noWbPinnedSnap = {
      ...dual,
      state: { ...dual.state, ui: { pinnedSlots: ['deepseek'] } },
    } as HubPublicSnapshot;
    const noWbPinnedDoc = parseHtml(
      renderOverviewPanel({
        stats: null,
        snapshot: noWbPinnedSnap,
        subagentConfig: null,
        now: NOW,
        selectedProviderId: 'overview',
      }),
    );
    expect(
      noWbPinnedDoc
        .querySelector('[data-agy-hub-wb-unified="true"] .agy-hub-pin-btn')
        ?.classList.contains('agy-hub-active'),
    ).toBe(false);

    // Legacy providerCards.renderProviderList uses the same unified row.
    const listDoc = parseHtml(
      renderProviderList({
        stats: null,
        snapshot: dual,
        subagentConfig: null,
        now: NOW,
        selectedProviderId: WORKBUDDY_SOURCE_INTL,
      }),
    );
    const listRows = listDoc.querySelectorAll<HTMLElement>('[data-agy-hub-wb-unified="true"]');
    expect(listRows).toHaveLength(1);
    expect(listRows[0].querySelector('.agy-hub-prov-name')?.textContent).toBe('WorkBuddy');
    expect(listRows[0].querySelector('.agy-hub-prov-main')?.getAttribute('data-agy-hub-value')).toBe(
      WORKBUDDY_SOURCE_INTL,
    );
    expect(listRows[0].classList.contains('agy-hub-prov-row--active')).toBe(true);
    expect(listRows[0].querySelector('.agy-hub-pin-btn')?.classList.contains('agy-hub-active')).toBe(true);

    // Priority modal intentionally keeps separate CN/INTL entries for routing order.
    const priorityDoc = parseHtml(
      renderOverviewPanel({
        stats: null,
        snapshot: dual,
        subagentConfig: null,
        now: NOW,
        selectedProviderId: 'overview',
        priorityModalOpen: true,
      }),
    );
    expect(
      priorityDoc.querySelector('.agy-hub-priority-row[data-agy-hub-provider="workbuddy-cn"]'),
    ).toBeTruthy();
    expect(
      priorityDoc.querySelector('.agy-hub-priority-row[data-agy-hub-provider="workbuddy-intl"]'),
    ).toBeTruthy();
    expect(
      priorityDoc.querySelector('[data-agy-hub-control="priority-move-up"][data-agy-hub-value="workbuddy-cn"]'),
    ).toBeTruthy();
    expect(
      priorityDoc.querySelector('[data-agy-hub-control="priority-move-down"][data-agy-hub-value="workbuddy-intl"]'),
    ).toBeTruthy();

    // Capsule assertions remain canonical-source based.

    const intlSnap = {
      ...dual,
      activeSubagents: [
        makeActivity('cap-intl', 'workbuddy-intl', {
          tokensPerSec: 25,
          totalTokens: 1500,
        }),
      ],
      state: { ...dual.state, tasks: [] },
    } as HubPublicSnapshot;
    expect(selectCapsuleProvider(intlSnap, NOW)).toBe(WORKBUDDY_SOURCE_INTL);
    const intlModel = buildCapsuleModel({
      stats: null,
      snapshot: intlSnap,
      flash: null,
      now: NOW,
      theme: 'light',
    });
    expect(intlModel?.leaves.providerId).toBe(WORKBUDDY_SOURCE_INTL);
    expect(intlModel?.leaves.providerLabel).toBe('WB');
    expect(intlModel?.leaves.modelText).toBe('intl-model');
    expect(intlModel?.leaves.quotaText).toBe('$222');
    const intlCapsuleHtml = renderCapsule({ stats: null, snapshot: intlSnap, flash: null, now: NOW });
    expect(intlCapsuleHtml).not.toContain('intl-model');
    expect(intlCapsuleHtml).toContain('WB');
    expect(intlCapsuleHtml).toContain('$222');
    expect(intlCapsuleHtml).toContain('agy-hub-rate');
    expect(intlCapsuleHtml).toContain('25 tok/s');
    expect(intlCapsuleHtml).toContain('agy-hub-today');
    expect(intlCapsuleHtml).toContain('Day 0');

    const legacyCnSnap = {
      ...dual,
      activeSubagents: [
        makeActivity('cap-cn', 'workbuddy', { tokensPerSec: 12, totalTokens: 1200 }),
      ],
      state: { ...dual.state, tasks: [] },
    } as HubPublicSnapshot;
    expect(selectCapsuleProvider(legacyCnSnap, NOW)).toBe('workbuddy');
    const legacyCnModel = buildCapsuleModel({
      stats: null,
      snapshot: legacyCnSnap,
      flash: null,
      now: NOW,
      theme: 'light',
    });
    expect(legacyCnModel?.leaves.providerId).toBe('workbuddy');
    expect(legacyCnModel?.leaves.modelText).toBe('cn-model');
    expect(legacyCnModel?.leaves.quotaText).toBe('$111');
  });

  it('filters tasks and activities by source with legacy workbuddy→workbuddy-cn alias and INTL isolation', () => {
    const dual = makeDualSnapshot();
    const legacyCnActive = activeTasks(dual, 'workbuddy').map((t) => t.taskId);
    expect(legacyCnActive).toEqual(expect.arrayContaining(['t-cn-legacy', 't-cn']));
    expect(legacyCnActive).not.toContain('t-intl');
    const cnActive = activeTasks(dual, WORKBUDDY_SOURCE_CN).map((t) => t.taskId);
    expect(cnActive).toEqual(expect.arrayContaining(['t-cn-legacy', 't-cn']));
    expect(cnActive).not.toContain('t-intl');
    expect(activeTasks(dual, WORKBUDDY_SOURCE_INTL).map((t) => t.taskId)).toEqual(['t-intl']);

    expect(recentTasks(dual, 'workbuddy').map((t) => t.taskId)).toEqual(['t-cn-done']);
    expect(recentTasks(dual, WORKBUDDY_SOURCE_CN).map((t) => t.taskId)).toEqual(['t-cn-done']);
    expect(recentTasks(dual, WORKBUDDY_SOURCE_INTL).map((t) => t.taskId)).toEqual(['t-intl-done']);

    const cnDrawer = renderTaskDrawer(dual, NOW, WORKBUDDY_SOURCE_CN);
    expect(cnDrawer).toContain('data-agy-hub-task="t-cn-legacy"');
    expect(cnDrawer).toContain('data-agy-hub-task="t-cn"');
    expect(cnDrawer).toContain('data-agy-hub-task="t-cn-done"');
    expect(cnDrawer).toContain('data-agy-hub-activity="act-cn"');
    expect(cnDrawer).not.toContain('data-agy-hub-task="t-intl"');
    expect(cnDrawer).not.toContain('data-agy-hub-task="t-intl-done"');
    expect(cnDrawer).not.toContain('data-agy-hub-activity="act-intl"');

    const intlDrawer = renderTaskDrawer(dual, NOW, WORKBUDDY_SOURCE_INTL);
    expect(intlDrawer).toContain('data-agy-hub-task="t-intl"');
    expect(intlDrawer).toContain('data-agy-hub-task="t-intl-done"');
    expect(intlDrawer).toContain('data-agy-hub-activity="act-intl"');
    expect(intlDrawer).not.toContain('data-agy-hub-task="t-cn-legacy"');
    expect(intlDrawer).not.toContain('data-agy-hub-task="t-cn"');
    expect(intlDrawer).not.toContain('data-agy-hub-activity="act-cn"');
  });

  it('renders top slider with thumb, labels and segmented pill CSS', () => {
    const html = renderWorkbuddySourceSwitch(WORKBUDDY_SOURCE_INTL);
    const doc = parseHtml(html);
    const track = findInHtml(doc, '[data-agy-hub-wb-switch-active="intl"]');
    expect(track?.classList.contains('agy-hub-wb-switch')).toBe(true);
    expect(track?.getAttribute('role')).toBe('group');
    expect(track?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    const thumb = track?.querySelector('.agy-hub-wb-switch-thumb');
    expect(thumb?.getAttribute('aria-hidden')).toBe('true');
    const thumbPos = html.indexOf('agy-hub-wb-switch-thumb');
    expect(thumbPos).toBeGreaterThanOrEqual(0);
    expect(thumbPos).toBeLessThan(html.indexOf('data-agy-hub-wb-switch="cn"'));
    const cnBtn = findInHtml(doc, '[data-agy-hub-wb-switch="cn"]');
    const intlBtn = findInHtml(doc, '[data-agy-hub-wb-switch="intl"]');
    expect(cnBtn?.textContent).toBe('国内版');
    expect(intlBtn?.textContent).toBe('国际版');
    expect(cnBtn?.getAttribute('data-agy-hub-control')).toBe('wb-source-switch');
    expect(cnBtn?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(cnBtn?.getAttribute('data-agy-hub-provider-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(cnBtn?.getAttribute('data-agy-hub-edition')).toBe('cn');
    expect(cnBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(cnBtn?.classList.contains('agy-hub-wb-switch-btn')).toBe(true);
    expect(cnBtn?.classList.contains('agy-hub-active')).toBe(false);
    expect(intlBtn?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(intlBtn?.getAttribute('data-agy-hub-provider-id')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(intlBtn?.getAttribute('data-agy-hub-edition')).toBe('intl');
    expect(intlBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(intlBtn?.classList.contains('agy-hub-active')).toBe(true);

    // CSS: sliding segmented pill track, animated thumb translateX(100%) for intl.
    expect(HUD_CSS).toContain('.agy-hub-wb-switch{');
    expect(HUD_CSS).toMatch(/\.agy-hub-wb-switch\{[^}]*flex:none/);
    expect(HUD_CSS).toContain('.agy-hub-wb-switch-thumb{');
    expect(HUD_CSS).toContain('transition:transform .22s cubic-bezier(0.22,1,0.36,1)');
    expect(HUD_CSS).toContain(
      '.agy-hub-wb-switch[data-agy-hub-wb-switch-active="intl"] .agy-hub-wb-switch-thumb{transform:translateX(100%);}',
    );
    expect(HUD_CSS).toMatch(/\.agy-hub-wb-switch-btn\{[^}]*z-index:1/);
    expect(HUD_CSS).not.toContain('.agy-hub-wb-switch-thumb{display:none');
  });

  it('defines WorkBuddy group helper without changing per-source hudProviderIdsMatch semantics', () => {
    expect(hudWorkbuddyGroupMatch(WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL)).toBe(true);
    expect(hudWorkbuddyGroupMatch('workbuddy', WORKBUDDY_SOURCE_INTL)).toBe(true);
    expect(hudWorkbuddyGroupMatch('workbuddy_cli', WORKBUDDY_SOURCE_CN)).toBe(true);
    expect(hudWorkbuddyGroupMatch('deepseek', WORKBUDDY_SOURCE_CN)).toBe(false);
    expect(hudWorkbuddyGroupMatch('deepseek', 'deepseek')).toBe(true);
    expect(hudProviderIdsMatch(WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL)).toBe(false);
    expect(hudProviderIdsMatch('workbuddy', WORKBUDDY_SOURCE_CN)).toBe(true);
    expect(isHudWorkbuddyAlias('workbuddy-intl')).toBe(true);
    expect(isHudWorkbuddyAlias('deepseek')).toBe(false);
    expect(resolveHudActiveWorkbuddySource(makeDualSnapshot(), 'overview')).toBe(WORKBUDDY_SOURCE_CN);
    expect(resolveHudActiveWorkbuddySource(makeDualSnapshot(), WORKBUDDY_SOURCE_INTL)).toBe(
      WORKBUDDY_SOURCE_INTL,
    );
    expect(
      resolveHudActiveWorkbuddySource(
        {
          ...makeDualSnapshot(),
          workbuddyActiveSource: WORKBUDDY_SOURCE_INTL,
        } as HubPublicSnapshot,
        'workbuddy',
      ),
    ).toBe(WORKBUDDY_SOURCE_INTL);
  });

  it('preserves legacy single-source WorkBuddy dock and overview behavior', () => {
    const legacy = makeLegacySnapshot();
    const dockDoc = parseHtml(
      renderSourceRail({
        stats: null,
        snapshot: legacy,
        subagentConfig: null,
        now: NOW,
        selectedProviderId: 'workbuddy',
        workbuddySnapshot: makeLegacyV2(),
      }),
    );
    const legacyDockBtn = dockDoc.querySelector<HTMLElement>(
      '[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy"]',
    );
    expect(legacyDockBtn).toBeTruthy();
    expect(legacyDockBtn?.getAttribute('title')).toBe('WorkBuddy');
    expect(legacyDockBtn?.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(legacyDockBtn?.getAttribute('data-agy-hub-wb-unified')).toBeNull();
    expect(
      Array.from(dockDoc.querySelectorAll<HTMLElement>('.agy-hub-dock-btn')).filter((btn) =>
        isHudWorkbuddyAlias(btn.getAttribute('data-agy-hub-value')),
      ),
    ).toHaveLength(1);

    const overviewDoc = parseHtml(
      renderOverviewPanel({
        stats: null,
        snapshot: legacy,
        subagentConfig: null,
        now: NOW,
        selectedProviderId: 'workbuddy',
      }),
    );
    const wbRows = Array.from(overviewDoc.querySelectorAll<HTMLElement>('.agy-hub-prov-row')).filter(
      (row) => isHudWorkbuddyAlias(row.querySelector('.agy-hub-prov-main')?.getAttribute('data-agy-hub-value')),
    );
    expect(wbRows).toHaveLength(1);
    expect(wbRows[0].getAttribute('data-agy-hub-wb-unified')).toBeNull();
    expect(wbRows[0].querySelector('.agy-hub-prov-name')?.textContent).toBe('WorkBuddy');
    expect(wbRows[0].querySelector('.agy-hub-prov-main')?.getAttribute('data-agy-hub-value')).toBe('workbuddy');
    expect(wbRows[0].classList.contains('agy-hub-prov-row--active')).toBe(true);
    expect(wbRows[0].querySelector('.agy-hub-pin-btn')?.classList.contains('agy-hub-active')).toBe(true);
  });
});

interface HubHarness {
  dom: JSDOM;
  doc: Document;
  hub: FloatingHub;
  invoked: Array<{ channel: string; args: unknown[] }>;
  setCurrentSnap: (snap: HubPublicSnapshot) => void;
  pushFlash: (event: Record<string, unknown>) => void;
}

async function setupHub(initial: HubPublicSnapshot): Promise<HubHarness> {
  const dom = new JSDOM('<!doctype html><html><body><textarea></textarea></body></html>', {
    url: 'http://localhost/',
  });
  const win = dom.window as unknown as Window & typeof globalThis & Record<string, any>;
  if (!win.matchMedia) {
    win.matchMedia = () =>
      ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }) as any;
  }
  let currentSnap = initial;
  const invoked: Array<{ channel: string; args: unknown[] }> = [];
  const listeners = new Map<string, Array<(...args: any[]) => void>>();
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      invoked.push({ channel, args });
      switch (channel) {
        case 'hub:get-state':
          return currentSnap;
        case 'deepseek:get-stats':
          return { success: true, configured: true };
        case 'deepseek:get-subagent-config':
          return { success: false };
        case 'hub:workbuddy-snapshot': {
          const payload = args[0] as { sourceId?: string } | undefined;
          return payload?.sourceId === WORKBUDDY_SOURCE_INTL ? makeIntlV2() : makeCnV2();
        }
        case 'hub:set-workbuddy': {
          const patch = args[0] as Record<string, unknown> | undefined;
          if (patch && typeof patch.sourceId === 'string') {
            const sid =
              patch.sourceId === WORKBUDDY_SOURCE_INTL ? WORKBUDDY_SOURCE_INTL : WORKBUDDY_SOURCE_CN;
            currentSnap = {
              ...currentSnap,
              workbuddyActiveSource: sid,
              state: { ...currentSnap.state, workbuddyActiveSource: sid },
            } as HubPublicSnapshot;
          }
          return { ok: true };
        }
        case 'hub:workbuddy-action': {
          const action = String(args[0] ?? '');
          const payload = (args[1] ?? {}) as Record<string, unknown>;
          const isIntl = payload.sourceId === WORKBUDDY_SOURCE_INTL;
          if (action === 'models-select' && typeof payload.modelId === 'string') {
            return isIntl
              ? makeIntlV2({ selectedModelId: payload.modelId })
              : makeCnV2({ selectedModelId: payload.modelId });
          }
          return isIntl ? makeIntlV2() : makeCnV2();
        }
        case 'hub:reconcile-workbuddy-credits':
          return { ok: true };
        case 'hub:open-provider-login':
          return { ok: true, loggedIn: false };
        default:
          return { ok: true };
      }
    }),
    on: vi.fn((channel: string, fn: (...args: any[]) => void) => {
      const list = listeners.get(channel) ?? [];
      list.push(fn);
      listeners.set(channel, list);
    }),
    send: vi.fn(),
    removeListener: vi.fn(),
  };

  const hub = createFloatingHub({ ipc, document: dom.window.document, window: win });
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
  hub.setSnapshot(initial);
  await flush();
  return {
    dom,
    doc: dom.window.document,
    hub,
    invoked,
    setCurrentSnap: (snap) => {
      currentSnap = snap;
    },
    pushFlash: (event) => {
      for (const fn of listeners.get('hub:flash') ?? []) {
        fn({}, event);
      }
    },
  };
}

function clickDom(dom: JSDOM, el: Element | null): void {
  if (!el) throw new Error('Missing element to click');
  el.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
}

function changeDom(dom: JSDOM, el: HTMLElement | null, value: string): void {
  if (!el) throw new Error('Missing element to change');
  if (el instanceof dom.window.HTMLInputElement || el instanceof dom.window.HTMLSelectElement) {
    el.value = value;
  } else {
    el.setAttribute('value', value);
  }
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

describe('Contract v1 §F — floatingHub multiprofile switching, actions and ISOLATION', () => {
  it('switches CN/INTL via top controls, persists sourceId, routes actions with sourceId, and filters drawer tasks', async () => {
    const dual = makeDualSnapshot();
    const h = await setupHub(dual);
    const popover = h.hub.popover!;
    h.hub.badge!.click();
    await flush();

    // Select CN from the dock → loads source-scoped v2 snapshot.
    clickDom(
      h.dom,
      popover.querySelector(
        '[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy-cn"]',
      ),
    );
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-snapshot',
      args: [{ sourceId: WORKBUDDY_SOURCE_CN }],
    });
    expect(
      popover.querySelector('[data-agy-hub-wb-switch-active="cn"]'),
    ).toBeTruthy();
    expect(popover.querySelector('.agy-hub-panel-title')?.textContent).toBe('WorkBuddy');
    expect(popover.querySelector('.agy-hub-wb-quad-bar')?.textContent).toContain('111');
    expect(popover.querySelector('[data-agy-wb-logged-in="true"]')).toBeTruthy();

    // Task drawer is filtered to CN + legacy alias.
    expect(popover.querySelector('[data-agy-hub-task="t-cn-legacy"]')).toBeTruthy();
    expect(popover.querySelector('[data-agy-hub-task="t-cn"]')).toBeTruthy();
    expect(popover.querySelector('[data-agy-hub-task="t-cn-done"]')).toBeTruthy();
    expect(popover.querySelector('[data-agy-hub-activity="act-cn"]')).toBeTruthy();
    expect(popover.querySelector('[data-agy-hub-task="t-intl"]')).toBeNull();
    expect(popover.querySelector('[data-agy-hub-task="t-intl-done"]')).toBeNull();
    expect(popover.querySelector('[data-agy-hub-activity="act-intl"]')).toBeNull();

    // CN actions carry sourceId.
    changeDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-max-turns"]'), '22');
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:set-workbuddy',
      args: [{ maxTurns: 22, sourceId: WORKBUDDY_SOURCE_CN }],
    });

    const reconcileInput = popover.querySelector('[data-agy-hub-input="wb-reconcile-credits"]');
    expect(reconcileInput?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    changeDom(h.dom, reconcileInput, '55');
    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-reconcile"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:reconcile-workbuddy-credits',
      args: [{ remainingCredits: 55, sourceId: WORKBUDDY_SOURCE_CN }],
    });

    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-health-reset"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: ['health-reset', { sourceId: WORKBUDDY_SOURCE_CN }],
    });

    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-checkin-dismiss"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: ['checkin-dismiss-today', { source: 'hud', sourceId: WORKBUDDY_SOURCE_CN }],
    });

    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-checkin-claim"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:open-provider-login',
      args: [{ providerId: WORKBUDDY_SOURCE_CN, sourceId: WORKBUDDY_SOURCE_CN, edition: 'cn' }],
    });
    expect(
      h.invoked.some(
        (call) =>
          call.channel === 'hub:workbuddy-action' &&
          Array.isArray(call.args) &&
          call.args[0] === 'checkin-claim',
      ),
    ).toBe(false);

    // Open model dropdown → select model, unlock free quota, edit multiplier, refresh.
    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-picker-toggle"]'));
    await flush();
    clickDom(
      h.dom,
      popover.querySelector(
        '[data-agy-hub-control="wb-models-select"][data-agy-hub-value="cn-model-2"]',
      ),
    );
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: ['models-select', { modelId: 'cn-model-2', sourceId: WORKBUDDY_SOURCE_CN }],
    });

    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-picker-toggle"]'));
    await flush();
    const resetDayBtn = popover.querySelector(
      '[data-agy-hub-control="free-quota-reset-day"][data-agy-hub-value="cn-free"]',
    );
    expect(resetDayBtn?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    clickDom(h.dom, resetDayBtn);
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: ['free-quota-reset-day', { modelId: 'cn-free', sourceId: WORKBUDDY_SOURCE_CN }],
    });

    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-models-refresh"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: ['models-refresh', { sourceId: WORKBUDDY_SOURCE_CN }],
    });

    clickDom(
      h.dom,
      popover.querySelector(
        '[data-agy-hub-control="wb-edit-mult"][data-agy-hub-value="cn-model-2"]',
      ),
    );
    await flush();
    changeDom(h.dom, popover.querySelector('[data-agy-hub-input="wb-mult-edit"]'), '0.25');
    clickDom(
      h.dom,
      popover.querySelector('[data-agy-hub-control="wb-save-mult"][data-agy-hub-value="cn-model-2"]'),
    );
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: [
        'models-override',
        { modelId: 'cn-model-2', patch: { multiplier: 0.25 }, sourceId: WORKBUDDY_SOURCE_CN },
      ],
    });

    // Switch to INTL via top switch → persists via hub:set-workbuddy and loads INTL v2.
    clickDom(h.dom, popover.querySelector('[data-agy-hub-wb-switch="intl"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:set-workbuddy',
      args: [{ sourceId: WORKBUDDY_SOURCE_INTL }],
    });
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-snapshot',
      args: [{ sourceId: WORKBUDDY_SOURCE_INTL }],
    });
    expect(popover.querySelector('[data-agy-hub-wb-switch-active="intl"]')).toBeTruthy();
    expect(popover.querySelector('.agy-hub-panel-title')?.textContent).toBe('WorkBuddy');
    expect(popover.querySelector('.agy-hub-wb-quad-bar')?.textContent).toContain('222');
    expect(popover.querySelector('[data-agy-wb-logged-in="false"]')).toBeTruthy();
    expect((popover.querySelector('[data-agy-hub-control="wb-max-turns"]') as HTMLInputElement).value).toBe(
      '20',
    );
    expect(
      popover.querySelector('.agy-hub-panel-head [data-agy-hub-control="open-login"]')?.getAttribute(
        'data-agy-hub-value',
      ),
    ).toBe(WORKBUDDY_SOURCE_INTL);

    // INTL task drawer is isolated from CN and legacy workbuddy tasks/activities.
    expect(popover.querySelector('[data-agy-hub-task="t-intl"]')).toBeTruthy();
    expect(popover.querySelector('[data-agy-hub-task="t-intl-done"]')).toBeTruthy();
    expect(popover.querySelector('[data-agy-hub-activity="act-intl"]')).toBeTruthy();
    expect(popover.querySelector('[data-agy-hub-task="t-cn-legacy"]')).toBeNull();
    expect(popover.querySelector('[data-agy-hub-task="t-cn"]')).toBeNull();
    expect(popover.querySelector('[data-agy-hub-task="t-cn-done"]')).toBeNull();
    expect(popover.querySelector('[data-agy-hub-activity="act-cn"]')).toBeNull();

    // INTL actions carry Intl sourceId.
    changeDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-max-turns"]'), '25');
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:set-workbuddy',
      args: [{ maxTurns: 25, sourceId: WORKBUDDY_SOURCE_INTL }],
    });
    clickDom(h.dom, popover.querySelector('[data-agy-hub-control="wb-health-reset"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: ['health-reset', { sourceId: WORKBUDDY_SOURCE_INTL }],
    });

    // Independent INTL login launch carries providerId/sourceId/edition.
    clickDom(
      h.dom,
      popover.querySelector(
        '.agy-hub-panel-head [data-agy-hub-control="open-login"][data-agy-hub-value="workbuddy-intl"]',
      ),
    );
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:open-provider-login',
      args: [{ providerId: WORKBUDDY_SOURCE_INTL, sourceId: WORKBUDDY_SOURCE_INTL, edition: 'intl' }],
    });
    const pending = popover.querySelector('[data-agy-wb-login-status="active"]');
    expect(pending?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(pending?.textContent).toContain('正在跳转网页登录…');
  });

  it('keeps per-source login banners/timers independent across CN and INTL', async () => {
    vi.useFakeTimers();
    const dual = makeDualSnapshot();
    const h = await setupHub(dual);
    const popover = h.hub.popover!;
    h.hub.badge!.click();
    await flush();

    clickDom(
      h.dom,
      popover.querySelector(
        '[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy-cn"]',
      ),
    );
    await flush();

    // Start CN login → pending banner scoped to CN.
    clickDom(
      h.dom,
      popover.querySelector(
        '.agy-hub-panel-head [data-agy-hub-control="open-login"][data-agy-hub-value="workbuddy-cn"]',
      ),
    );
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:open-provider-login',
      args: [{ providerId: WORKBUDDY_SOURCE_CN, sourceId: WORKBUDDY_SOURCE_CN, edition: 'cn' }],
    });
    let banner = popover.querySelector('[data-agy-wb-login-status="active"]');
    expect(banner?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(banner?.textContent).toContain('正在跳转网页登录…');

    // INTL success flash arrives while viewing CN → must not overwrite CN banner.
    h.pushFlash({
      kind: 'login_success',
      providerId: WORKBUDDY_SOURCE_INTL,
      sourceId: WORKBUDDY_SOURCE_INTL,
      edition: 'intl',
      text: '✓ WorkBuddy 登录成功',
      message: '✓ WorkBuddy 登录成功',
      timestamp: Date.now(),
    });
    await flush();
    expect(popover.querySelector('[data-agy-wb-login-status="success"]')).toBeNull();
    banner = popover.querySelector('[data-agy-wb-login-status="active"]');
    expect(banner?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(banner?.textContent).toContain('正在跳转网页登录…');

    // Switch to INTL → INTL success banner is visible independently.
    clickDom(h.dom, popover.querySelector('[data-agy-hub-wb-switch="intl"]'));
    await flush();
    let success = popover.querySelector('[data-agy-wb-login-status="success"]');
    expect(success?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(success?.textContent).toContain('✓ WorkBuddy 登录成功（国际版 (International)）');
    expect(success?.className).toContain('agy-hub-wb-login-status--success');
    expect(popover.querySelector('[data-agy-wb-login-status="active"]')).toBeNull();

    // INTL success auto-clears at 8s; CN pending (15s) remains.
    await vi.advanceTimersByTimeAsync(8000);
    await flush();
    expect(popover.querySelector('[data-agy-wb-login-status="success"]')).toBeNull();

    clickDom(h.dom, popover.querySelector('[data-agy-hub-wb-switch="cn"]'));
    await flush();
    banner = popover.querySelector('[data-agy-wb-login-status="active"]');
    expect(banner?.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    expect(banner?.textContent).toContain('正在跳转网页登录…');

    await vi.advanceTimersByTimeAsync(7000);
    await flush();
    expect(popover.querySelector('[data-agy-wb-login-status]')).toBeNull();
  });

  it('preserves panel identity, focus and dirty per-source input across incremental snapshot morphs', async () => {
    const dual = makeDualSnapshot();
    const h = await setupHub(dual);
    const popover = h.hub.popover!;
    h.hub.badge!.click();
    await flush();

    clickDom(
      h.dom,
      popover.querySelector(
        '[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy-cn"]',
      ),
    );
    await flush();

    const panel = popover.querySelector<HTMLElement>('section.agy-hub-panel')!;
    const maxTurnsInput = popover.querySelector<HTMLInputElement>(
      '[data-agy-hub-control="wb-max-turns"]',
    )!;
    expect(maxTurnsInput).toBeTruthy();
    expect(maxTurnsInput.getAttribute('data-agy-hub-source-id')).toBe(WORKBUDDY_SOURCE_CN);
    maxTurnsInput.focus();
    maxTurnsInput.value = '44';
    expect(h.doc.activeElement).toBe(maxTurnsInput);
    const buildsBefore = h.hub.diagnostics.popoverHtmlBuilds;

    const updated = bumpSourceCredits(dual, WORKBUDDY_SOURCE_CN, 145);
    h.hub.setSnapshot(updated);
    await flush();

    expect(h.hub.diagnostics.popoverHtmlBuilds).toBe(buildsBefore + 1);
    expect(panel).toBe(popover.querySelector('section.agy-hub-panel'));
    expect(maxTurnsInput).toBe(
      popover.querySelector('[data-agy-hub-control="wb-max-turns"]'),
    );
    expect(maxTurnsInput.value).toBe('44');
    expect(h.doc.activeElement).toBe(maxTurnsInput);
    expect(popover.querySelector('.agy-hub-wb-quad-bar')?.textContent).toContain('145');
  });

  it('keeps one unified WorkBuddy dock button/panel/switch in sync across top slider page switches and snapshot morphs', async () => {
    const dual = makeDualSnapshot();
    const h = await setupHub(dual);
    const popover = h.hub.popover!;
    h.hub.badge!.click();
    await flush();

    // Unified dock entry opens the active page (CN) instead of separate CN/INTL buttons.
    const dockQuery = '[data-agy-hub-control="select-provider"][data-agy-hub-wb-unified="true"]';
    expect(popover.querySelectorAll(dockQuery)).toHaveLength(1);
    const initialDock = popover.querySelector<HTMLElement>(dockQuery)!;
    expect(initialDock.getAttribute('data-agy-hub-value')).toBe(WORKBUDDY_SOURCE_CN);
    expect(initialDock.getAttribute('title')).toBe('WorkBuddy');
    expect(initialDock.getAttribute('aria-label')).toBe('WorkBuddy');
    clickDom(h.dom, initialDock);
    await flush();

    const panel = popover.querySelector<HTMLElement>('section.agy-hub-panel')!;
    expect(panel).toBeTruthy();
    expect(popover.querySelector('.agy-hub-panel-title')?.textContent).toBe('WorkBuddy');
    expect(popover.querySelector('[data-agy-hub-wb-switch-active="cn"]')).toBeTruthy();
    expect(popover.querySelector('.agy-hub-wb-switch-thumb')).toBeTruthy();
    let unifiedDock = popover.querySelector<HTMLElement>(dockQuery)!;
    expect(unifiedDock.getAttribute('data-agy-hub-value')).toBe(WORKBUDDY_SOURCE_CN);
    expect(unifiedDock.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(popover.querySelector('.agy-hub-dock-parent')).toBeNull();
    expect(popover.querySelectorAll('.agy-hub-wb-switch')).toHaveLength(1);
    expect(popover.querySelectorAll('.agy-hub-panel-title')).toHaveLength(1);

    // Switch page via top slider → same panel identity, dock value/active track INTL, no duplicates.
    clickDom(h.dom, popover.querySelector('[data-agy-hub-wb-switch="intl"]'));
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:set-workbuddy',
      args: [{ sourceId: WORKBUDDY_SOURCE_INTL }],
    });
    expect(panel).toBe(popover.querySelector('section.agy-hub-panel'));
    expect(popover.querySelector('[data-agy-hub-wb-switch-active="intl"]')).toBeTruthy();
    expect(popover.querySelector('.agy-hub-panel-title')?.textContent).toBe('WorkBuddy');
    expect(popover.querySelectorAll('.agy-hub-wb-switch')).toHaveLength(1);
    expect(popover.querySelectorAll('.agy-hub-wb-switch-thumb')).toHaveLength(1);
    expect(popover.querySelectorAll(dockQuery)).toHaveLength(1);
    unifiedDock = popover.querySelector<HTMLElement>(dockQuery)!;
    expect(unifiedDock.getAttribute('data-agy-hub-value')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(unifiedDock.getAttribute('title')).toBe('WorkBuddy');
    expect(unifiedDock.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(popover.querySelector('[data-agy-hub-wb-unified="true"][data-agy-hub-value="workbuddy-cn"]')).toBeNull();
    expect(popover.querySelector('.agy-hub-dock-parent')).toBeNull();
    expect(popover.querySelector('.agy-hub-wb-quad-bar')?.textContent).toContain('222');
    expect(popover.querySelector('.agy-hub-wb-quad-bar')?.getAttribute('data-agy-hub-source-id')).toBe(
      WORKBUDDY_SOURCE_INTL,
    );
    expect(popover.querySelector('[data-agy-hub-task="t-intl"]')).toBeTruthy();
    expect(popover.querySelector('[data-agy-hub-task="t-cn"]')).toBeNull();

    // Incremental snapshot morph while on INTL keeps single dock/panel and updates values.
    const intlUpdated = bumpSourceCredits(dual, WORKBUDDY_SOURCE_INTL, 333);
    h.hub.setSnapshot(intlUpdated);
    await flush();
    expect(panel).toBe(popover.querySelector('section.agy-hub-panel'));
    expect(popover.querySelectorAll(dockQuery)).toHaveLength(1);
    unifiedDock = popover.querySelector<HTMLElement>(dockQuery)!;
    expect(unifiedDock.getAttribute('data-agy-hub-value')).toBe(WORKBUDDY_SOURCE_INTL);
    expect(unifiedDock.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(popover.querySelector('.agy-hub-panel-title')?.textContent).toBe('WorkBuddy');
    expect(popover.querySelector('.agy-hub-wb-quad-bar')?.textContent).toContain('333');
    expect(popover.querySelectorAll('.agy-hub-wb-switch')).toHaveLength(1);

    // Switch back to CN → dock value tracks back and content is CN-only (no stale INTL text).
    clickDom(h.dom, popover.querySelector('[data-agy-hub-wb-switch="cn"]'));
    await flush();
    expect(popover.querySelector('[data-agy-hub-wb-switch-active="cn"]')).toBeTruthy();
    expect(popover.querySelector('.agy-hub-panel-title')?.textContent).toBe('WorkBuddy');
    expect(popover.querySelectorAll(dockQuery)).toHaveLength(1);
    unifiedDock = popover.querySelector<HTMLElement>(dockQuery)!;
    expect(unifiedDock.getAttribute('data-agy-hub-value')).toBe(WORKBUDDY_SOURCE_CN);
    expect(unifiedDock.classList.contains('agy-hub-dock-btn--active')).toBe(true);
    expect(popover.querySelector('.agy-hub-wb-quad-bar')?.textContent).toContain('111');
    expect(popover.querySelector('.agy-hub-wb-quad-bar')?.textContent).not.toContain('333');
    expect(popover.querySelector('[data-agy-hub-task="t-cn"]')).toBeTruthy();
    expect(popover.querySelector('[data-agy-hub-task="t-intl"]')).toBeNull();
  });

  it('unifies WorkBuddy pin/unpin across aliases while preserving non-WorkBuddy pin behavior', async () => {
    const dual = makeDualSnapshot();
    const h = await setupHub(dual);
    const popover = h.hub.popover!;
    h.hub.badge!.click();
    await flush();

    // Open CN via unified dock. Header pin shows active when any WorkBuddy alias is pinned.
    clickDom(h.dom, popover.querySelector('[data-agy-hub-wb-unified="true"]'));
    await flush();
    const headerPin = popover.querySelector<HTMLElement>('.agy-hub-panel-head [data-agy-hub-control="pin"]');
    expect(headerPin?.classList.contains('agy-hub-active')).toBe(true);
    clickDom(h.dom, headerPin);
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:set-pinned-slots',
      args: [['deepseek']],
    });

    // Non-WorkBuddy pin still toggles only that provider (leaves WorkBuddy aliases untouched).
    clickDom(
      h.dom,
      popover.querySelector('[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]'),
    );
    await flush();
    const deepseekRow = Array.from(popover.querySelectorAll<HTMLElement>('.agy-hub-prov-row')).find(
      (row) => row.querySelector('.agy-hub-prov-main')?.getAttribute('data-agy-hub-value') === 'deepseek',
    );
    const deepseekPin = deepseekRow?.querySelector<HTMLElement>('[data-agy-hub-control="pin"]');
    expect(deepseekPin?.classList.contains('agy-hub-active')).toBe(true);
    clickDom(h.dom, deepseekPin);
    await flush();
    expect(h.invoked).toContainEqual({
      channel: 'hub:set-pinned-slots',
      args: [['workbuddy-cn', 'workbuddy-intl']],
    });

    // When no WorkBuddy alias is pinned, pin adds the active canonical source once.
    const unpinnedDual = {
      ...dual,
      workbuddyActiveSource: WORKBUDDY_SOURCE_INTL,
      state: {
        ...dual.state,
        workbuddyActiveSource: WORKBUDDY_SOURCE_INTL,
        ui: { pinnedSlots: ['deepseek'] },
      },
    } as HubPublicSnapshot;
    const h2 = await setupHub(unpinnedDual);
    const popover2 = h2.hub.popover!;
    h2.hub.badge!.click();
    await flush();
    clickDom(
      h2.dom,
      popover2.querySelector('[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]'),
    );
    await flush();
    const overviewWbRow = popover2.querySelector<HTMLElement>('[data-agy-hub-wb-unified="true"]');
    expect(overviewWbRow?.querySelector('.agy-hub-prov-main')?.getAttribute('data-agy-hub-value')).toBe(
      WORKBUDDY_SOURCE_INTL,
    );
    const overviewPin = overviewWbRow?.querySelector<HTMLElement>('[data-agy-hub-control="pin"]');
    expect(overviewPin?.classList.contains('agy-hub-active')).toBe(false);
    clickDom(h2.dom, overviewPin);
    await flush();
    expect(h2.invoked).toContainEqual({
      channel: 'hub:set-pinned-slots',
      args: [['deepseek', 'workbuddy-intl']],
    });
  });
});
