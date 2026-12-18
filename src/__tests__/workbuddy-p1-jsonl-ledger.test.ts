import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  emptyWorkbuddyJsonlSessionSummary,
  locateWorkbuddySessionJsonl,
  parseWorkbuddySessionJsonlContent,
  readWorkbuddySessionJsonl,
  type WorkbuddyJsonlSessionSummary,
} from '../hub/quota/workbuddyJsonlLedger';
import { OAuthCreditsQuota } from '../hub/quota/oauthCredits';
import { QuotaManager } from '../hub/quota';
import { HubStateStore } from '../hub/stateStore';
import type { WorkbuddyFreeQuota } from '../hub/types';

const SESSION = 'sess-p1-abc123';
const MODEL = 'deepseek-v4.1-flash';
const RESET_SECONDS = '1797437013';
const NOW = Date.parse('2026-12-16T12:00:00.000Z');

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

function noProbe(): WorkbuddyFreeQuota {
  return { remainingPercent: null, source: 'unavailable' };
}

function makeQuota(hubDir: string, nowMs: number = NOW): OAuthCreditsQuota {
  return new OAuthCreditsQuota(hubDir, () => nowMs, undefined, {
    freeQuotaProbe: noProbe,
  });
}

/** Fixture with real row shapes: CN paid, INTL free+quota, duplicate, credit-usage, truncated tail. */
function fixtureContent(): string {
  const rows: Array<Record<string, unknown>> = [
    {
      type: 'function_call',
      id: 'call-1',
      parentId: 'root',
      sessionId: SESSION,
      timestamp: '2026-12-16T08:00:00.000Z',
      providerData: {
        conversationRequestId: 'req-aaaa-1111',
        messageId: 'msg-1',
        stepSeq: 1,
        model: 'hy4flash',
        requestModelId: 'hy4flash',
        requestModelName: 'Hunyuan Hy4 Flash',
        rawUsage: { credit: 2.13, model_calls: 1, input_tokens: 100 },
        usage: { input: 100, output: 20 },
        traceId: 'trace-1',
        agent: 'main',
      },
    },
    {
      type: 'message',
      id: 'call-2',
      sessionId: SESSION,
      providerData: {
        conversationRequestId: 'req-bbbb-2222',
        messageId: 'msg-2',
        stepSeq: 2,
        model: 'hy4flash',
        rawUsage: { credit: 0.14, model_calls: 1 },
      },
    },
    {
      type: 'function_call',
      id: 'call-3',
      sessionId: SESSION,
      providerData: {
        conversationRequestId: 'req-cccc-3333',
        messageId: 'msg-3',
        stepSeq: 3,
        model: 'hy4flash',
        rawUsage: { credit: 0.17, model_calls: 1 },
      },
    },
    {
      // payload.providerData fallback; INTL free row with quota.
      type: 'message',
      id: 'call-4',
      sessionId: SESSION,
      payload: {
        providerData: {
          conversationRequestId: 'req-dddd-4444',
          messageId: 'msg-4',
          stepSeq: 4,
          model: MODEL,
          rawUsage: {
            credit: 0,
            original_credit: 0.5,
            quota: {
              model: MODEL,
              percent: 2,
              reset_at: RESET_SECONDS,
              shared_models: [MODEL],
            },
          },
        },
      },
    },
    {
      // Duplicate of row 1 by providerData (different top-level id + credit).
      type: 'function_call',
      id: 'call-5-dupe',
      sessionId: SESSION,
      providerData: {
        conversationRequestId: 'req-aaaa-1111',
        messageId: 'msg-1',
        stepSeq: 5,
        model: 'hy4flash',
        rawUsage: { credit: 99 },
      },
    },
    {
      // Synthetic credit-usage row using entry-level credit fallbacks.
      type: 'credit-usage',
      id: 'call-6',
      sessionId: SESSION,
      credit: 0.09,
      original_credit: 0.09,
      providerData: {
        conversationRequestId: 'req-eeee-5555',
        messageId: 'msg-6',
        stepSeq: 6,
      },
    },
  ];
  const head = rows.map((row) => JSON.stringify(row)).join('\n');
  return `${head}\n{"type":"function_call","id":"call-7","providerData":`;
}

function fixtureSummary(): WorkbuddyJsonlSessionSummary {
  return { ...parseWorkbuddySessionJsonlContent(fixtureContent(), SESSION), found: true };
}

describe('WorkBuddy P1 — JSONL ledger parsing (Contract §1/§2)', () => {
  it('parses real JSONL shapes with 2-decimal totals and no float drift', () => {
    const summary = parseWorkbuddySessionJsonlContent(fixtureContent(), SESSION);

    expect(summary.found).toBe(false); // content parser does not mark file found
    expect(summary.records).toHaveLength(5); // duplicate + truncated tail excluded
    expect(summary.parseErrors).toBe(1);
    expect(summary.truncatedLines).toBe(1);

    expect(summary.totals.actualCents).toBe(253);
    expect(summary.totals.originalCents).toBe(303);
    expect(summary.totals.actualCredits).toBe(2.53);
    expect(summary.totals.originalCredits).toBe(3.03);
    expect(summary.totals.freeSavedCredits).toBe(0.5);

    expect(summary.records.map((r) => r.credit)).toEqual([2.13, 0.14, 0.17, 0, 0.09]);
    expect(summary.records[0].dedupeKey).toBe(`${SESSION}:req-aaaa-1111:message:msg-1`);
    expect(summary.records[4].dedupeKey).toBe(`${SESSION}:req-eeee-5555:message:msg-6`);
  });

  it('deduplicates via providerData fields and supports stage/stepSeq fallback', () => {
    const lines = [
      { type: 'function_call', id: 'same-id', providerData: { conversationRequestId: 'r1', messageId: 'm1', rawUsage: { credit: 1 } } },
      { type: 'function_call', id: 'same-id', providerData: { conversationRequestId: 'r2', messageId: 'm2', rawUsage: { credit: 2 } } },
      { type: 'function_call', id: 'a', providerData: { conversationRequestId: 'r3', stepSeq: 7, rawUsage: { credit: 3 } } },
      { type: 'function_call', id: 'b', providerData: { conversationRequestId: 'r3', stepSeq: 7, rawUsage: { credit: 4 } } },
    ].map((row) => JSON.stringify(row));
    const summary = parseWorkbuddySessionJsonlContent(lines.join('\n'), SESSION);

    expect(summary.records).toHaveLength(3);
    expect(summary.records.map((r) => r.credit)).toEqual([1, 2, 3]);
    expect(summary.records[2].dedupeKey).toBe(`${SESSION}:r3:stage:7`);
  });

  it('maps free quota consumed percent to remainingPercent and ISO resetAt', () => {
    const summary = fixtureSummary();
    const quota = summary.freeQuotas[MODEL];

    expect(quota).toBeDefined();
    expect(quota.model).toBe(MODEL);
    expect(quota.percentUsed).toBe(2);
    expect(quota.remainingPercent).toBe(98);
    expect(quota.resetAt).toBe(new Date(Number(RESET_SECONDS) * 1000).toISOString());
    expect(quota.sharedModels).toEqual([MODEL]);
  });

  it('locates and reads a session JSONL by filename (invalid ids rejected)', () => {
    const profileDir = makeTempDir('wb-p1-profile-');
    const nested = path.join(profileDir, '.codebuddy', 'projects', 'encoded-cwd');
    fs.mkdirSync(nested, { recursive: true });
    const file = path.join(nested, `${SESSION}.jsonl`);
    fs.writeFileSync(file, fixtureContent(), 'utf8');

    expect(locateWorkbuddySessionJsonl(profileDir, SESSION)).toBe(file);
    expect(locateWorkbuddySessionJsonl(profileDir, '../bad')).toBeNull();

    const summary = readWorkbuddySessionJsonl(profileDir, SESSION);
    expect(summary.found).toBe(true);
    expect(summary.filePath).toBe(file);
    expect(summary.records).toHaveLength(5);

    const missing = readWorkbuddySessionJsonl(profileDir, 'no-such-session');
    expect(missing).toEqual(emptyWorkbuddyJsonlSessionSummary('no-such-session'));
  });
});

describe('WorkBuddy P1 — applyJsonlLedger (Contract §1/§2)', () => {
  it('marks jsonl_missing and leaves balances untouched when no ledger data', () => {
    const quota = makeQuota(makeTempDir('wb-p1-missing-'));
    quota.reconcileManual({ remainingCredits: 50 });
    const before = quota.getData();

    const result = quota.applyJsonlLedger(emptyWorkbuddyJsonlSessionSummary(SESSION), NOW);
    const after = quota.getData();

    expect(result.creditSource).toBe('jsonl_missing');
    expect(result.found).toBe(false);
    expect(result.appliedRecords).toBe(0);
    expect(after.remainingCredits).toBe(before.remainingCredits);
    expect(after.spentTodayCredits).toBe(before.spentTodayCredits);
  });

  it('applies records once and is idempotent (including across a fresh driver)', () => {
    const hubDir = makeTempDir('wb-p1-apply-');
    const quota = makeQuota(hubDir);
    quota.reconcileManual({ remainingCredits: 100 });
    const summary = fixtureSummary();

    const first = quota.applyJsonlLedger(summary, NOW);
    expect(first.found).toBe(true);
    expect(first.appliedRecords).toBe(5);
    expect(first.skippedRecords).toBe(0);
    expect(first.actualCredits).toBe(2.53);
    expect(first.originalCredits).toBe(3.03);
    expect(first.freeSavedCredits).toBe(0.5);
    expect(first.creditSource).toBe('jsonl_ledger');
    expect(first.freeQuotasUpdated).toContain(MODEL);

    const data = quota.getData();
    expect(data.spentTodayCredits).toBe(2.53);
    expect(data.spentTodayOriginalCredits).toBe(3.03);
    expect(data.spentMonthCredits).toBe(2.53);
    expect(data.remainingCredits).toBe(97.47);
    expect(data.source).toBe('jsonl_ledger');

    const second = quota.applyJsonlLedger(summary, NOW);
    expect(second.appliedRecords).toBe(0);
    expect(second.skippedRecords).toBe(5);
    expect(second.actualCredits).toBe(0);
    expect(quota.getData().remainingCredits).toBe(97.47);
    expect(quota.getData().spentTodayCredits).toBe(2.53);

    const reopened = makeQuota(hubDir);
    const third = reopened.applyJsonlLedger(summary, NOW);
    expect(third.appliedRecords).toBe(0);
    expect(third.actualCredits).toBe(0);
    expect(reopened.getData().remainingCredits).toBe(97.47);
  });

  it('persists free quota with remainingPercent and resetAt ISO', () => {
    const quota = makeQuota(makeTempDir('wb-p1-fq-'));
    const result = quota.applyJsonlLedger(fixtureSummary(), NOW);

    expect(result.freeQuotasUpdated).toContain(MODEL);
    const applied = quota.getFreeQuotaForModel(MODEL);
    expect(applied).toBeDefined();
    expect(applied?.mode).toBe('server_exact');
    expect(applied?.serverRemaining).toBe(98);
    expect(applied?.resetAt).toBe(new Date(Number(RESET_SECONDS) * 1000).toISOString());
  });

  it('decrements manual baseline and packages by actual credits only', () => {
    const quota = makeQuota(makeTempDir('wb-p1-decr-'));
    quota.reconcileManual({ remainingCredits: 100 });
    quota.setPackages([
      { id: 'p1', remaining: 10, expiresAt: '2030-01-01T00:00:00.000Z' },
      { id: 'p2', remaining: 5, expiresAt: '2030-01-01T00:00:00.000Z' },
    ]);

    quota.applyJsonlLedger(fixtureSummary(), NOW);

    const data = quota.getData();
    // Actual 2.53 (not original 3.03) is deducted from remainingCredits.
    expect(data.remainingCredits).toBe(97.47);
    const packages = quota.getQuadState(NOW).packages;
    expect(packages[0].remaining).toBe(7.47);
    expect(packages[1].remaining).toBe(5);
    // Quad computed fields follow the actual/original cents.
    const quad = quota.getQuadState(NOW);
    expect(quad.todayActualCredits).toBe(2.53);
    expect(quad.todayOriginalCredits).toBe(3.03);
    expect(quad.todayFreeSavedCredits).toBe(0.5);
    expect(quad.creditSource).toBe('jsonl_ledger');
  });

  it('resets daily cents on day rollover but keeps ledgerSeen', () => {
    let nowMs = NOW;
    const quota = makeQuota(makeTempDir('wb-p1-roll-'), nowMs);
    const summary = fixtureSummary();
    const seenKeys = summary.records.map((r) => r.dedupeKey);

    quota.applyJsonlLedger(summary, nowMs);
    expect(quota.getQuadState(nowMs).todayActualCredits).toBe(2.53);

    nowMs = Date.parse('2026-12-17T12:00:00.000Z');
    const replay = quota.applyJsonlLedger(summary, nowMs);
    expect(replay.appliedRecords).toBe(0);
    expect(quota.getQuadState(nowMs).todayActualCredits).toBe(0);

    const state = quota.getQuadState(nowMs);
    for (const key of seenKeys) expect(state.ledgerSeen?.[key]).toBeDefined();

    const newRecord = {
      dedupeKey: `${SESSION}:req-new:message:msg-new`,
      requestId: 'req-new',
      sessionId: SESSION,
      credit: 1,
      originalCredit: 1,
      creditCents: 100,
      originalCreditCents: 100,
      lineIndex: 99,
    };
    const fresh = quota.applyJsonlLedger(
      { found: true, sessionId: SESSION, records: [newRecord], freeQuotas: {} },
      nowMs,
    );
    expect(fresh.appliedRecords).toBe(1);
    expect(quota.getQuadState(nowMs).todayActualCredits).toBe(1);
  });

  it('leaves recordCliFrameCredits behavior unchanged', () => {
    const quota = makeQuota(makeTempDir('wb-p1-cli-'));

    const first = quota.recordCliFrameCredits(2, { remainingCredits: 98, freeQuotaPercent: 40 });
    expect(first.spentTodayCredits).toBe(2);
    expect(first.spentMonthCredits).toBe(2);
    expect(first.remainingCredits).toBe(98);
    expect(first.source).toBe('cli_frame');
    expect(quota.getFreeQuota().remainingPercent).toBe(40);

    const second = quota.recordCliFrameCredits(1.5);
    expect(second.spentTodayCredits).toBe(3.5);
    expect(second.spentMonthCredits).toBe(3.5);
    expect(second.remainingCredits).toBe(96.5);
  });
});

describe('WorkBuddy P1 — QuotaManager.recordWorkbuddyJsonlUsage (Contract §1/§2)', () => {
  it('reads, applies, and refreshes the snapshot; dedupes on retry', () => {
    const hubDir = makeTempDir('wb-p1-hub-');
    const profileDir = makeTempDir('wb-p1-mgr-profile-');
    const projects = path.join(profileDir, '.codebuddy', 'projects', 'encoded-cwd');
    fs.mkdirSync(projects, { recursive: true });
    fs.writeFileSync(path.join(projects, `${SESSION}.jsonl`), fixtureContent(), 'utf8');

    const store = new HubStateStore({
      dataDir: hubDir,
      watch: false,
      cliReady: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    } as never);
    const manager = new QuotaManager({ store, hubDir, now: () => NOW });

    const first = manager.recordWorkbuddyJsonlUsage(profileDir, SESSION);
    expect(first.summary.found).toBe(true);
    expect(first.summary.records).toHaveLength(5);
    expect(first.result.appliedRecords).toBe(5);
    expect(first.result.actualCredits).toBe(2.53);
    expect(first.result.creditSource).toBe('jsonl_ledger');
    expect(store.getState().quotas.workbuddy).toBeDefined();

    const retry = manager.recordWorkbuddyJsonlUsage(profileDir, SESSION);
    expect(retry.result.appliedRecords).toBe(0);
    expect(retry.result.actualCredits).toBe(0);

    const missing = manager.recordWorkbuddyJsonlUsage(profileDir, undefined);
    expect(missing.summary.found).toBe(false);
    expect(missing.result.creditSource).toBe('jsonl_missing');
    expect(missing.result.appliedRecords).toBe(0);
  });
});

/** Real assistant-turn shape (Contract §3 evidence): reasoning line then message line, same ids. */
function reasoningThenMessageContent(options: {
  requestId?: string;
  messageId?: string;
  credit: number;
  originalCredit?: number;
  messageQuota?: Record<string, unknown>;
}): string {
  const requestId = options.requestId ?? 'turn-1';
  const messageId = options.messageId ?? 'msg-turn-1';
  const reasoning = {
    type: 'reasoning',
    id: 'assistant-turn-line-3',
    sessionId: SESSION,
    providerData: { conversationRequestId: requestId, messageId, stepSeq: 1 },
  };
  const message = {
    type: 'message',
    id: 'assistant-turn-line-4',
    sessionId: SESSION,
    providerData: {
      conversationRequestId: requestId,
      messageId,
      stepSeq: 1,
      model: 'hy4flash',
      rawUsage: {
        credit: options.credit,
        ...(options.originalCredit !== undefined
          ? { original_credit: options.originalCredit }
          : {}),
        ...(options.messageQuota ? { quota: options.messageQuota } : {}),
      },
    },
  };
  return [reasoning, message].map((row) => JSON.stringify(row)).join('\n');
}

describe('WorkBuddy P1 — JSONL ledger dedupe precedence (Contract §3)', () => {
  it('credit-bearing message row wins over a preceding reasoning row with no rawUsage', () => {
    const summary = parseWorkbuddySessionJsonlContent(
      reasoningThenMessageContent({ credit: 1.12 }),
      SESSION,
    );

    expect(summary.records).toHaveLength(1);
    const record = summary.records[0];
    expect(record.dedupeKey).toBe(`${SESSION}:turn-1:message:msg-turn-1`);
    expect(record.credit).toBe(1.12);
    expect(record.creditCents).toBe(112);
    expect(record.originalCredit).toBe(1.12);
    expect(record.originalCreditCents).toBe(112);
    expect(record.lineIndex).toBe(1);
    expect(summary.totals.actualCredits).toBe(1.12);
    expect(summary.totals.actualCents).toBe(112);
    expect(summary.totals.originalCredits).toBe(1.12);
    expect(summary.totals.originalCents).toBe(112);
    expect(summary.totals.freeSavedCredits).toBe(0);
  });

  it('uses deterministic first-explicit-wins precedence without summing duplicate rows', () => {
    const requestId = 'turn-precedence';
    const messageId = 'msg-precedence';
    const rows = [
      { type: 'reasoning', providerData: { conversationRequestId: requestId, messageId } },
      { type: 'message', providerData: { conversationRequestId: requestId, messageId, rawUsage: { credit: 1.12 } } },
      { type: 'message', providerData: { conversationRequestId: requestId, messageId, rawUsage: { credit: 9.99 } } },
      { type: 'reasoning', providerData: { conversationRequestId: requestId, messageId } },
    ];
    const summary = parseWorkbuddySessionJsonlContent(
      rows.map((row) => JSON.stringify(row)).join('\n'),
      SESSION,
    );

    expect(summary.records).toHaveLength(1);
    expect(summary.records[0].creditCents).toBe(112); // first explicit, not 9.99 and not 0/ summed
    expect(summary.records[0].lineIndex).toBe(1);
    expect(summary.totals.actualCents).toBe(112);

    // Reversed order: explicit row first, later non-credit row must not overwrite it.
    const reversed = [
      { type: 'message', providerData: { conversationRequestId: 'turn-r', messageId: 'msg-r', rawUsage: { credit: 0.5 } } },
      { type: 'reasoning', providerData: { conversationRequestId: 'turn-r', messageId: 'msg-r' } },
    ];
    const reversedSummary = parseWorkbuddySessionJsonlContent(
      reversed.map((row) => JSON.stringify(row)).join('\n'),
      SESSION,
    );
    expect(reversedSummary.records).toHaveLength(1);
    expect(reversedSummary.records[0].creditCents).toBe(50);
    expect(reversedSummary.records[0].lineIndex).toBe(0);
  });

  it('explicit credit:0 free row wins over reasoning and preserves free-saved savings', () => {
    const summary = parseWorkbuddySessionJsonlContent(
      reasoningThenMessageContent({ credit: 0, originalCredit: 0.5 }),
      SESSION,
    );

    expect(summary.records).toHaveLength(1);
    expect(summary.records[0].creditCents).toBe(0);
    expect(summary.records[0].originalCreditCents).toBe(50);
    expect(summary.totals.actualCents).toBe(0);
    expect(summary.totals.originalCents).toBe(50);
    expect(summary.totals.freeSavedCredits).toBe(0.5);
  });

  it('quota-only and non-credit rows still update freeQuotas', () => {
    const quotaOnly = {
      type: 'reasoning',
      providerData: {
        conversationRequestId: 'turn-q',
        messageId: 'msg-q',
        rawUsage: {
          quota: { model: 'quota-only-model', percent: 10, reset_at: RESET_SECONDS },
        },
      },
    };
    const withQuota = {
      type: 'message',
      providerData: {
        conversationRequestId: 'turn-q2',
        messageId: 'msg-q2',
        rawUsage: {
          credit: 1.12,
          quota: { model: MODEL, percent: 25, reset_at: RESET_SECONDS, shared_models: [MODEL] },
        },
      },
    };
    const summary = parseWorkbuddySessionJsonlContent(
      [quotaOnly, withQuota].map((row) => JSON.stringify(row)).join('\n'),
      SESSION,
    );

    expect(summary.records).toHaveLength(2);
    expect(summary.records[1].creditCents).toBe(112);
    expect(summary.freeQuotas['quota-only-model'].percentUsed).toBe(10);
    expect(summary.freeQuotas[MODEL].percentUsed).toBe(25);
    expect(summary.freeQuotas[MODEL].remainingPercent).toBe(75);
  });

  it('ledger apply counts the winning credit once and stays idempotent across drivers', () => {
    const hubDir = makeTempDir('wb-p1-dedupe-apply-');
    const quota = makeQuota(hubDir);
    quota.reconcileManual({ remainingCredits: 100 });
    const summary: WorkbuddyJsonlSessionSummary = {
      ...parseWorkbuddySessionJsonlContent(
        reasoningThenMessageContent({ credit: 1.12 }),
        SESSION,
      ),
      found: true,
    };

    const first = quota.applyJsonlLedger(summary, NOW);
    expect(first.appliedRecords).toBe(1);
    expect(first.skippedRecords).toBe(0);
    expect(first.actualCredits).toBe(1.12);
    expect(quota.getData().remainingCredits).toBe(98.88);
    expect(quota.getQuadState(NOW).todayActualCredits).toBe(1.12);

    const replay = quota.applyJsonlLedger(summary, NOW);
    expect(replay.appliedRecords).toBe(0);
    expect(replay.skippedRecords).toBe(1);
    expect(replay.actualCredits).toBe(0);
    expect(quota.getData().remainingCredits).toBe(98.88);

    const reopened = makeQuota(hubDir);
    expect(reopened.applyJsonlLedger(summary, NOW).appliedRecords).toBe(0);
    expect(reopened.getData().remainingCredits).toBe(98.88);
  });
});
