import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OAuthCreditsQuota } from '../hub/quota/oauthCredits';
import type { FetchLike } from '../hub/quota/balanceApi';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('WorkBuddy P0 credits — Contract §R4/§R6', () => {
  it('resets credential health to unknown or cli_missing and clears pause state', () => {
    const nowMs = Date.parse('2026-12-14T12:00:00Z');
    const quota = new OAuthCreditsQuota(makeTempDir('wb-p0-health-'), () => nowMs);

    quota.resetCredentialHealth(true);
    let health = quota.getQuadState().credentialHealth;
    expect(health.status).toBe('unknown');
    expect(health.lastVerifiedAt).toBeUndefined();

    quota.pauseCredentialHealth('tok', 401);
    expect(quota.getQuadState().credentialHealth.status).toBe('paused');

    quota.resetCredentialHealth(true, '1.2.3');
    health = quota.getQuadState().credentialHealth;
    expect(health.status).toBe('unknown');
    expect(health.consecutiveFailures).toBe(0);
    expect(health.pausedReason).toBeUndefined();
    expect(health.lastErrorCode).toBeUndefined();

    quota.resetCredentialHealth(false);
    expect(quota.getQuadState().credentialHealth.status).toBe('cli_missing');
  });

  it('reports null totalRemaining until packages or a manual baseline exist', () => {
    const nowMs = Date.parse('2026-12-14T12:00:00Z');
    const quota = new OAuthCreditsQuota(makeTempDir('wb-p0-credits-'), () => nowMs);

    expect(quota.getQuadState(nowMs).totalRemaining).toBeNull();

    quota.setPackages([
      { id: 'a', remaining: 5 },
      { id: 'b', remaining: 7 },
    ]);
    expect(quota.getQuadState(nowMs).totalRemaining).toBe(12);

    quota.setPackages([]);
    quota.reconcileManual({ remainingCredits: 0 });
    expect(quota.getQuadState(nowMs).totalRemaining).toBe(0);

    quota.reconcileManual({ remainingCredits: 12 });
    expect(quota.getQuadState(nowMs).totalRemaining).toBe(12);
  });

  it('keeps check-in client-link-only for defaults, dismissal, and manual claims', () => {
    const nowMs = Date.parse('2026-12-14T16:05:00Z');
    const quota = new OAuthCreditsQuota(makeTempDir('wb-p0-checkin-'), () => nowMs);

    const initial = quota.getQuadState(nowMs);
    expect(initial.checkin.mode).toBe('client_link_only');
    expect(initial.checkin.serverVerified).toBe(false);

    const dismissed = quota.dismissCheckinToday(nowMs);
    expect(dismissed.localDismissedDate).toBe(quota.getQuadState(nowMs).todayUsage.date);
    expect(dismissed.mode).toBe('client_link_only');
    expect(dismissed.serverVerified).toBe(false);

    const fresh = new OAuthCreditsQuota(makeTempDir('wb-p0-checkin-mark-'), () => nowMs);
    fresh.markCheckinClaimed('ui');
    const marked = fresh.getQuadState(nowMs).checkin;
    expect(marked.localDismissedDate).toBe('2026-12-15');
    expect(marked.lastClaimedDate).toBeUndefined();
  });

  it('does not mark check-in server-verified after a successful manual API claim', async () => {
    const nowMs = Date.parse('2026-12-14T16:05:00Z');
    const quota = new OAuthCreditsQuota(makeTempDir('wb-p0-checkin-api-'), () => nowMs);
    quota.configureCheckin({ mode: 'manual_api', endpoint: 'https://example.test/checkin' });

    const mockFetch = vi.fn<FetchLike>();
    mockFetch.mockResolvedValueOnce({ status: 200, body: 'ok' });

    const result = await quota.claimViaApi(mockFetch);
    expect(result.ok).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(quota.getQuadState().checkin.serverVerified !== true).toBe(true);
  });
});
