import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  atomicWriteJsonWithBackup,
  getShanghaiDate,
  readJsonWithBackupFallback,
} from '../hub/atomicJson';
import {
  DEFAULT_WORKBUDDY_MODELS,
  WorkbuddyModelsManager,
  mergeModels,
} from '../hub/workbuddyModels';
import { OAuthCreditsQuota } from '../hub/quota/oauthCredits';
import {
  CliSubagentError,
  classifyCliError,
  createStreamJsonAccumulator,
} from '../hub/drivers/cliSubagent';
import type { FetchLike } from '../hub/drivers/balanceApi';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('Contract WorkBuddy v2 §1.1 — atomicJson', () => {
  it('computes Asia/Shanghai (UTC+8) date independent of host timezone', () => {
    // 2026-12-14 15:59:59 UTC == 2026-12-14 23:59:59 UTC+8
    expect(getShanghaiDate(Date.parse('2026-12-14T15:59:59Z'))).toBe('2026-12-14');
    // 2026-12-14 16:00:00 UTC == 2026-12-15 00:00:00 UTC+8
    expect(getShanghaiDate(Date.parse('2026-12-14T16:00:00Z'))).toBe('2026-12-15');
  });

  it('writes atomically with .bak backup and recovers from corrupt/0-byte primary', () => {
    const dir = makeTempDir('wb-atomic-');
    const file = path.join(dir, 'state.json');
    const validate = (v: unknown): v is { count: number } =>
      Boolean(v && typeof v === 'object' && typeof (v as { count?: unknown }).count === 'number');

    atomicWriteJsonWithBackup(file, { count: 1 });
    atomicWriteJsonWithBackup(file, { count: 2 });
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    expect(fs.existsSync(`${file}.bak`)).toBe(true);
    expect(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'))).toEqual({ count: 1 });

    // Corrupt primary with 0-byte file -> recovers from .bak (count: 1)
    fs.writeFileSync(file, '', 'utf8');
    const warn = vi.fn();
    const recovered = readJsonWithBackupFallback(file, validate, () => ({ count: 99 }), warn);
    expect(recovered).toEqual({ count: 1 });
    expect(warn).not.toHaveBeenCalled();

    // Corrupt both primary and .bak -> falls back to default and warns once
    fs.writeFileSync(file, '{invalid json', 'utf8');
    fs.writeFileSync(`${file}.bak`, '{"wrong":true}', 'utf8');
    const defaulted = readJsonWithBackupFallback(file, validate, () => ({ count: 99 }), warn);
    expect(defaulted).toEqual({ count: 99 });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('Contract WorkBuddy v2 §1.2 — workbuddyModels', () => {
  it('exposes 9-model baseline and merges overrides + staleFreeBadge rules', () => {
    expect(DEFAULT_WORKBUDDY_MODELS).toHaveLength(9);
    const nowMs = Date.parse('2026-12-14T12:00:00Z');
    const freshIso = new Date(nowMs - 2 * 3600_000).toISOString();
    const staleIso = new Date(nowMs - 25 * 3600_000).toISOString();

    const base = [
      { id: 'Hy4 flash', label: 'Hy4 flash', multiplier: 0, badge: 'free_now' as const, source: 'local_cache' as const, fetchedAt: freshIso },
      { id: 'Deepseek-V4.1-Flash', label: 'Deepseek-V4.1-Flash', multiplier: 0, badge: 'free_now' as const, source: 'local_cache' as const, fetchedAt: staleIso },
      { id: 'Fast', label: 'Fast', multiplier: 0.15, badge: 'beta' as const, source: 'preset' as const },
    ];

    const merged = mergeModels(
      base,
      {
        Fast: { badge: null, multiplier: 0.2 },
        'My-Custom': { custom: true, label: 'My Custom', multiplier: 0.5, iconKey: 'custom' },
      },
      nowMs,
    );

    const hy4 = merged.find((m) => m.id === 'Hy4 flash')!;
    const ds = merged.find((m) => m.id === 'Deepseek-V4.1-Flash')!;
    const fast = merged.find((m) => m.id === 'Fast')!;
    const custom = merged.find((m) => m.id === 'My-Custom')!;

    expect(hy4.staleFreeBadge).toBeUndefined();
    expect(ds.staleFreeBadge).toBe(true);
    expect(fast.badge).toBeNull();
    expect(fast.multiplier).toBe(0.2);
    expect(fast.overridden).toBe(true);
    expect(custom.isCustom).toBe(true);
    expect(custom.multiplier).toBe(0.5);
  });

  it('refreshes baseModels without touching overrides and detects multiplier drift', async () => {
    const dir = makeTempDir('wb-models-');
    const nowMs = Date.parse('2026-12-14T12:00:00Z');
    const mgr = new WorkbuddyModelsManager(dir, () => nowMs);

    mgr.setOverride('Fast', { multiplier: 0.25 });
    mgr.selectModel('Hy4 flash');

    const refreshed = await mgr.refresh(() => ({
      source: 'cli',
      fetchedAt: new Date(nowMs).toISOString(),
      models: [
        { id: 'Fast', label: 'Fast', multiplier: 0.15, source: 'cli' },
        { id: 'Hy4 flash', label: 'Hy4 flash', multiplier: 0, badge: 'free_now', source: 'cli' },
      ],
    }));

    expect(refreshed.syncSource).toBe('cli');
    expect(refreshed.selectedModelId).toBe('Hy4 flash');
    expect(refreshed.models.find((m) => m.id === 'Fast')?.multiplier).toBe(0.25);

    // Drift detection on 0x / free_now model that spent credits
    const drift = mgr.verifyMultiplierDrift('Hy4 flash', 1.5);
    expect(drift.drifted).toBe(true);
    const afterDrift = mgr.getSnapshot(nowMs).models.find((m) => m.id === 'Hy4 flash')!;
    expect(afterDrift.driftDetected).toBe(true);
    expect(afterDrift.badge).toBeNull();

    // Reset single override
    mgr.resetOverride('Fast');
    expect(mgr.getSnapshot(nowMs).models.find((m) => m.id === 'Fast')?.multiplier).toBe(0.15);
  });
});

describe('Contract WorkBuddy v2 §1.3 — OAuthCreditsQuota Quad-Telemetry', () => {
  it('deducts earliest expiring package first, then no-expiry, and computes expiringSoonCredits', () => {
    const dir = makeTempDir('wb-quad-');
    const nowMs = Date.parse('2026-12-14T12:00:00Z');
    const quota = new OAuthCreditsQuota(dir, () => nowMs);

    // No expiry packages -> expiringSoonCredits must be null
    quota.setPackages([{ id: 'perm', remaining: 100 }]);
    expect(quota.getQuadState(nowMs).expiringSoonCredits).toBeNull();

    // Add packages with expiry
    quota.setPackages([
      { id: 'no-exp', remaining: 50 },
      { id: 'exp-24h', remaining: 20, expiresAt: new Date(nowMs + 24 * 3600_000).toISOString() },
      { id: 'exp-72h', remaining: 30, expiresAt: new Date(nowMs + 72 * 3600_000).toISOString() },
    ]);

    const before = quota.getQuadState(nowMs);
    expect(before.totalRemaining).toBe(100);
    expect(before.expiringSoonCredits).toBe(20);

    // Deduct 25 -> exhausts exp-24h (20), takes 5 from exp-72h (25 left), no-exp untouched (50)
    quota.deductPackageCredits(25);
    const after = quota.getQuadState(nowMs);
    expect(after.packages.find((p) => p.id === 'exp-24h')?.exhausted).toBe(true);
    expect(after.packages.find((p) => p.id === 'exp-24h')?.remaining).toBe(0);
    expect(after.packages.find((p) => p.id === 'exp-72h')?.remaining).toBe(25);
    expect(after.packages.find((p) => p.id === 'no-exp')?.remaining).toBe(50);
    expect(after.expiringSoonCredits).toBe(0);
  });

  it('rolls daily token usage on Shanghai day boundary and tracks checkin / health / cooldowns', async () => {
    const dir = makeTempDir('wb-state-');
    let clock = Date.parse('2026-12-14T15:50:00Z'); // 23:50 Shanghai
    const quota = new OAuthCreditsQuota(dir, () => clock);

    quota.recordDailyUsage({
      inputTokens: 1000,
      cacheReadTokens: 3000,
      cacheWriteTokens: 500,
      outputTokens: 200,
      estimatedCreditsSpent: 0.5,
    });
    const q1 = quota.getQuadState();
    expect(q1.todayUsage.date).toBe('2026-12-14');
    expect(q1.billableTokens).toBe(1700);
    expect(q1.cacheHitRate).toBeCloseTo(0.75, 5);

    // Advance 15 min -> 00:05 Shanghai next day
    clock = Date.parse('2026-12-14T16:05:00Z');
    const q2 = quota.getQuadState();
    expect(q2.todayUsage.date).toBe('2026-12-15');
    expect(q2.billableTokens).toBe(0);

    // Manual checkin mark now dismisses locally (no fake server-verified claim)
    quota.markCheckinClaimed('ui');
    const markedCheckin = quota.getQuadState().checkin;
    expect(markedCheckin.localDismissedDate).toBe('2026-12-15');
    expect(markedCheckin.serverVerified).toBe(false);
    expect(markedCheckin.mode).toBe('client_link_only');

    // claimViaApi skipped when mode is manual_link
    const mockFetch = vi.fn<FetchLike>();
    const skipped = await quota.claimViaApi(mockFetch, { endpoint: 'https://example.test/checkin' });
    expect(skipped.skipped).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();

    // Switch to manual_api -> 403 pauses credential health + sets 24h blockedUntil (zero retries)
    quota.configureCheckin({ mode: 'manual_api', endpoint: 'https://example.test/checkin' });
    mockFetch.mockResolvedValueOnce({ status: 403, body: 'Forbidden' });
    const denied = await quota.claimViaApi(mockFetch);
    expect(denied.ok).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const q3 = quota.getQuadState();
    expect(q3.credentialHealth.status).toBe('paused');
    expect(q3.checkin.blockedUntil).toBeDefined();

    // Heal & reset & model cooldown
    quota.healCredentialHealth();
    expect(quota.getQuadState().credentialHealth.status).toBe('healthy');
    quota.resetCredentialHealth(true, '1.2.3');
    expect(quota.getQuadState().credentialHealth.cliVersion).toBe('1.2.3');

    quota.setModelCooldown('GPT-6-Astra', 60_000, 'pro_required');
    expect(quota.isModelCoolingDown('GPT-6-Astra', clock + 30_000)).toBe(true);
    expect(quota.isModelCoolingDown('GPT-6-Astra', clock + 61_000)).toBe(false);
  });
});

describe('Contract WorkBuddy v2 §1.4 — cliSubagent extensions', () => {
  it('classifies normalized CLI error categories and tracks cacheWrite tokens', () => {
    expect(classifyCliError(1, 'Error 401: token expired')).toBe('auth_expired');
    expect(classifyCliError(1, 'This model is Pro Only, please upgrade to pro')).toBe('pro_required');
    expect(classifyCliError(1, 'HTTP 429 Too Many Requests')).toBe('model_rate_limited');
    expect(classifyCliError(1, 'Max turns (12) exceeded')).toBe('max_turns');
    expect(classifyCliError(1, 'error_max_turns')).toBe('max_turns');
    expect(classifyCliError(1, 'approval prompts are unavailable in non-interactive mode')).toBe(
      'permission_required',
    );
    expect(classifyCliError(1, 'This tool requires user approval')).toBe('permission_required');
    expect(classifyCliError(1, 'context window exceeded: too many tokens')).toBe('context_overflow');
    expect(classifyCliError(1, 'code 14018 insufficient credits')).toBe('quota_exhausted');
    expect(classifyCliError(1, 'unexpected crash')).toBe('cli_error');

    const err = new CliSubagentError('AUTH_ERROR', 'expired', { errorCategory: 'auth_expired' });
    expect(err.errorCategory).toBe('auth_expired');

    const acc = createStreamJsonAccumulator();
    acc.push({
      request_id: 'r1',
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 25,
      },
    });
    expect(acc.getTotals().cacheWrite).toBe(25);
  });
});
