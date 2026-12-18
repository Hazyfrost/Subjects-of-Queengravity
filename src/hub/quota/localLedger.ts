/**
 * Local-ledger quota driver (Contract v1 §2, §3).
 * Tracks daily/monthly USD spend in <hubDir>/ledger.json using provider
 * price_per_1m_in/out, and flags budgetWarnUsd warnings. Atomic writes.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ProviderConfig, ProviderModelSpec, ProviderQuotaSnapshot } from '../types';

export interface LedgerEntry {
  day: string;
  month: string;
  spentTodayUsd: number;
  spentMonthUsd: number;
  requests: number;
}

export interface LedgerFile {
  version: 1;
  updatedAt: string;
  providers: Record<string, LedgerEntry>;
}

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function utcMonth(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

function emptyEntry(now: number): LedgerEntry {
  return { day: utcDay(now), month: utcMonth(now), spentTodayUsd: 0, spentMonthUsd: 0, requests: 0 };
}

function roll(entry: LedgerEntry, now: number): LedgerEntry {
  const day = utcDay(now);
  const month = utcMonth(now);
  return {
    day,
    month,
    spentTodayUsd: entry.day === day ? entry.spentTodayUsd : 0,
    spentMonthUsd: entry.month === month ? entry.spentMonthUsd : 0,
    requests: entry.day === day ? entry.requests : 0,
  };
}

function writeAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

/** USD cost for a request given input/output token counts. */
export function estimateCostUsd(model: ProviderModelSpec, inputTokens: number, outputTokens: number): number {
  const inRate = model.price_per_1m_in ?? 0;
  const outRate = model.price_per_1m_out ?? 0;
  return (inputTokens / 1_000_000) * inRate + (outputTokens / 1_000_000) * outRate;
}

export class LocalLedger {
  private readonly file: string;
  private data: LedgerFile;

  constructor(
    hubDir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.file = path.join(hubDir, 'ledger.json');
    this.data = this.load();
  }

  private load(): LedgerFile {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<LedgerFile>;
      if (raw && raw.version === 1 && raw.providers && typeof raw.providers === 'object') {
        return { version: 1, updatedAt: raw.updatedAt ?? new Date(this.now()).toISOString(), providers: raw.providers };
      }
    } catch {
      /* start clean */
    }
    return { version: 1, updatedAt: new Date(this.now()).toISOString(), providers: {} };
  }

  private persist(): void {
    this.data.updatedAt = new Date(this.now()).toISOString();
    try {
      writeAtomic(this.file, this.data);
    } catch {
      /* ledger persistence must not fail a task */
    }
  }

  record(providerId: string, model: ProviderModelSpec, inputTokens: number, outputTokens: number): LedgerEntry {
    const now = this.now();
    const current = roll(this.data.providers[providerId] ?? emptyEntry(now), now);
    const cost = estimateCostUsd(model, inputTokens, outputTokens);
    const next: LedgerEntry = {
      ...current,
      spentTodayUsd: current.spentTodayUsd + cost,
      spentMonthUsd: current.spentMonthUsd + cost,
      requests: current.requests + 1,
    };
    this.data.providers[providerId] = next;
    this.persist();
    return next;
  }

  entry(providerId: string): LedgerEntry {
    const now = this.now();
    return roll(this.data.providers[providerId] ?? emptyEntry(now), now);
  }

  snapshot(provider: ProviderConfig, budgetWarnUsd?: number): ProviderQuotaSnapshot {
    const entry = this.entry(provider.id);
    const warn = budgetWarnUsd !== undefined && budgetWarnUsd > 0 && entry.spentMonthUsd >= budgetWarnUsd;
    return {
      providerId: provider.id,
      driver: 'local_ledger',
      status: warn ? 'warn' : 'ok',
      source: 'local_ledger',
      spentTodayUsd: Number(entry.spentTodayUsd.toFixed(6)),
      spentMonthUsd: Number(entry.spentMonthUsd.toFixed(6)),
      ...(budgetWarnUsd !== undefined ? { budgetWarnUsd } : {}),
      updatedAt: new Date(this.now()).toISOString(),
    };
  }
}
