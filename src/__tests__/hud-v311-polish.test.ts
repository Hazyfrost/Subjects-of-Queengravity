import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hasWorkbuddyLocalAuth } from '../hub/drivers/cliSubagent';
import { renderCapabilityCard } from '../hud/providerCards';
import { buildCapsuleModel } from '../hud/capsuleView';
import { renderSourceDock } from '../hud/sourceDock';
import type { HubPublicSnapshot, VisibleProviderSummary } from '../hud/types';

function makeWorkbuddySnapshot(loggedIn?: boolean): {
  snapshot: HubPublicSnapshot;
  provider: VisibleProviderSummary;
} {
  const provider: VisibleProviderSummary = {
    id: 'workbuddy',
    label: 'WorkBuddy CLI',
    driver: 'cli_subagent',
    category: 'cli',
    configured: true,
    hasApiKey: false,
    defaultModel: 'workbuddy-default',
    models: ['workbuddy-default'],
  };
  const snapshot: HubPublicSnapshot = {
    version: 1,
    cliReady: true,
    providers: [provider],
    state: {
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 10 },
      workbuddy: {
        enabled: true,
        edition: 'cn',
        ...(loggedIn !== undefined ? { loggedIn } : {}),
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: false,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
        maxTurns: 25,
        creditFuseLimit: 100,
        officialCredits: 50,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'oauth',
        lastSyncAt: null,
      },
      providerSettings: {},
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: ['deepseek', 'workbuddy'] },
    },
  };
  return { snapshot, provider };
}

describe('hasWorkbuddyLocalAuth', () => {
  const tmpDirs: string[] = [];
  const makeTmp = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wb-auth-'));
    tmpDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('returns false when directory does not exist or is empty', () => {
    const missing = path.join(os.tmpdir(), `agy-wb-missing-${Date.now()}`);
    expect(hasWorkbuddyLocalAuth(missing)).toBe(false);

    const empty = makeTmp();
    expect(hasWorkbuddyLocalAuth(empty)).toBe(false);

    fs.writeFileSync(path.join(empty, 'entry_0.info'), '');
    expect(hasWorkbuddyLocalAuth(empty)).toBe(false);
  });

  it('returns true when directory contains a non-empty entry_*.info file', () => {
    const dir = makeTmp();
    fs.writeFileSync(path.join(dir, 'entry_1.info'), '{"token":"ok"}');
    expect(hasWorkbuddyLocalAuth(dir)).toBe(true);
  });
});

describe('WorkBuddy Connection card login status', () => {
  it('shows 本地未验证 / Switch Account ↗ when workbuddy.loggedIn is true but never verified', () => {
    const { snapshot } = makeWorkbuddySnapshot(true);
    const html = renderCapabilityCard({
      snapshot,
      subagentConfig: null,
      selectedProviderId: 'workbuddy',
      metricRange: 'today',
    });
    expect(html).toContain('data-agy-wb-logged-in="true"');
    expect(html).toContain('data-agy-wb-auth-state="unverified_local"');
    expect(html).toContain('本地未验证');
    expect(html).toContain('Switch Account \u2197');
    expect(html).not.toContain('\u2713 Logged in');
    expect(html).toContain('data-agy-hub-control="open-login"');
    expect(html).toContain('aria-label="Login"');
  });

  it('shows 未登录 and Login ↗ when workbuddy.loggedIn is false', () => {
    const { snapshot } = makeWorkbuddySnapshot(false);
    const html = renderCapabilityCard({
      snapshot,
      subagentConfig: null,
      selectedProviderId: 'workbuddy',
      metricRange: 'today',
    });
    expect(html).toContain('data-agy-wb-logged-in="false"');
    expect(html).toContain('data-agy-wb-auth-state="disconnected"');
    expect(html).toContain('未登录');
    expect(html).toContain('Login \u2197');
    expect(html).toContain('data-agy-hub-control="open-login"');
  });
});

describe('HUD English singular/plural grammar', () => {
  it('uses singular/plural error labels in capsuleView and sourceDock', () => {
    const { snapshot, provider } = makeWorkbuddySnapshot(true);

    const cap1 = buildCapsuleModel({ snapshot: { ...snapshot, errorAgentCount: 1 }, stats: null });
    expect(cap1?.html).toContain('aria-label="1 error"');
    expect(cap1?.html).not.toContain('aria-label="1 errors"');

    const cap2 = buildCapsuleModel({ snapshot: { ...snapshot, errorAgentCount: 2 }, stats: null });
    expect(cap2?.html).toContain('aria-label="2 errors"');

    const dock1 = renderSourceDock({
      providers: [provider],
      activeProviderId: 'overview',
      pinnedSlots: ['workbuddy'],
      errorAgentCount: 1,
      workbuddyAlertCount: 1,
    });
    expect(dock1).toContain('aria-label="1 error"');
    expect(dock1).toContain('aria-label="1 WorkBuddy alert"');

    const dock2 = renderSourceDock({
      providers: [provider],
      activeProviderId: 'overview',
      pinnedSlots: ['workbuddy'],
      errorAgentCount: 3,
      workbuddyAlertCount: 2,
    });
    expect(dock2).toContain('aria-label="3 errors"');
    expect(dock2).toContain('aria-label="2 WorkBuddy alerts"');
  });
});
