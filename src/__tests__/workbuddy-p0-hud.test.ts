import { describe, expect, it } from 'vitest';
import { renderCapabilityCard } from '../hud/providerCards';
import type { HubPublicSnapshot, WorkbuddyAuthState, WorkbuddyV2Snapshot } from '../hud/types';

/**
 * Minimal fixture mirroring hub-workbuddy-http-hud.test.ts (WorkBuddy v3.1 Thin
 * HUD rendering). Fixtures are cast because the legacy check-in proof fields
 * intentionally violate the post-P0 types (contract §R5/§R6).
 */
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
      updatedAt: new Date().toISOString(),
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
        // No calibrated credits from legacy fields — null quad must render
        // as uncalibrated rather than falling back to a number here.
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
        date: '2026-12-15',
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
    now: Date.now(),
    selectedProviderId: 'workbuddy',
    workbuddySnapshot,
  });
}

/** Dot class inside the quad-bar Health item (not the provider-header dot). */
function quadHealthDot(html: string): string | undefined {
  return html.match(/data-agy-wb-quad="health"[\s\S]*?agy-hub-dot (agy-hub-dot--\w+)/)?.[1];
}

function checkinButton(html: string, control: string): string {
  const marker = `data-agy-hub-control="${control}"`;
  const at = html.indexOf(marker);
  return at < 0 ? '' : html.slice(at).split('</button>')[0];
}

describe('WorkBuddy P0 HUD (contract §R5 / §R6)', () => {
  it('R5.1 renders —（未校准） for null totalRemaining and the number when finite', () => {
    const nullHtml = renderWb({ quad: { totalRemaining: null } });
    expect(nullHtml).toMatch(/class="agy-hub-wb-quad-val[^"]*"[^>]*>—（未校准）<\/span>/);

    const finiteHtml = renderWb({ quad: { totalRemaining: 42 } });
    expect(finiteHtml).toMatch(/class="agy-hub-wb-quad-val[^"]*"[^>]*>42<\/span>/);
    expect(finiteHtml).not.toContain('—（未校准）');
  });

  it('R5.2 renders exact labels/attrs for all five auth states and the matching health dot', () => {
    const cases: Array<[WorkbuddyAuthState, string]> = [
      ['connected_verified', '已验证'],
      ['unverified_local', '本地未验证'],
      ['auth_expired', '已失效'],
      ['account_restricted', '账号受限'],
      ['disconnected', '未登录'],
    ];

    for (const [state, label] of cases) {
      const loggedIn = state === 'connected_verified' || state === 'unverified_local';
      const html = renderWb({ wb: { loggedIn, auth: { state, verifiedAt: null } } });

      expect(html).toContain(`data-agy-wb-auth-state="${state}"`);
      expect(html).toContain(label);
      expect(html).toContain(`data-agy-wb-quad-auth="${state}"`);

      const dot = quadHealthDot(html);
      if (state === 'connected_verified') {
        expect(html).toContain(`✓ ${label}`);
        expect(dot).toBe('agy-hub-dot--ok');
      } else {
        expect(html).not.toContain(`✓ ${label}`);
        expect(dot).not.toBe('agy-hub-dot--ok');
      }
      if (state === 'auth_expired' || state === 'account_restricted') {
        expect(dot).toBe('agy-hub-dot--warn');
      }
    }

    const pausedHtml = renderWb({
      wb: {
        loggedIn: true,
        auth: { state: 'connected_verified', verifiedAt: null },
        credentialHealth: { status: 'paused', cliInstalled: true, consecutiveFailures: 0 },
      },
    });
    expect(quadHealthDot(pausedHtml)).toBe('agy-hub-dot--warn');
  });

  it('R5.2 treats legacy loggedIn=true without auth as 本地未验证, never as verified', () => {
    const legacyIn = renderWb({ wb: { loggedIn: true } });
    expect(legacyIn).toContain('data-agy-wb-auth-state="unverified_local"');
    expect(legacyIn).toContain('本地未验证');
    expect(legacyIn).not.toContain('✓ Logged in');
    expect(legacyIn).not.toContain('✓ 已验证');
    expect(legacyIn).toContain('Switch Account ↗');

    const legacyOut = renderWb({ wb: { loggedIn: false } });
    expect(legacyOut).toContain('data-agy-wb-auth-state="disconnected"');
    expect(legacyOut).toContain('未登录');
    expect(legacyOut).toContain('Login ↗');
  });

  it('R5.3 ignores legacy check-in proof and disables dismiss when dismissed today', () => {
    const legacy = renderWb({
      quad: {
        checkin: {
          mode: 'manual_api',
          lastClaimedDate: '2026-12-15',
          lastClaimSource: 'x',
        } as any,
      },
    });
    expect(legacy).toContain('今日未签到');
    expect(legacy).toContain('打开客户端签到');
    expect(legacy).toContain('今日不再提醒');
    expect(legacy).toContain('data-agy-hub-control="wb-checkin-claim"');
    expect(legacy).toContain('data-agy-hub-control="wb-checkin-dismiss"');
    expect(legacy).not.toContain('Claimed today');
    expect(legacy).not.toContain('✓ 已领');
    expect(checkinButton(legacy, 'wb-checkin-dismiss')).not.toMatch(/disabled|aria-disabled/);

    const dismissed = renderWb({
      quad: {
        checkin: {
          mode: 'client_link_only',
          serverVerified: false,
          localDismissedDate: '2026-12-15',
        },
      },
    });
    expect(checkinButton(dismissed, 'wb-checkin-dismiss')).toMatch(/disabled|aria-disabled="true"/);
  });
});
