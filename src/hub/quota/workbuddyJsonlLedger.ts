/**
 * WorkBuddy P1 (Contract v1 §1) — read-only session JSONL usage ledger.
 * Parses real CLI session JSONL rows into deduped credits usage and free quotas.
 * This module has no dependency on the credits driver to avoid cycles.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface WorkbuddyJsonlQuotaSnapshot {
  model: string;
  percentUsed: number;
  remainingPercent: number;
  resetAt: string;
  sharedModels: string[];
}

export interface WorkbuddyJsonlUsageRecord {
  dedupeKey: string;
  requestId: string;
  sessionId: string;
  credit: number;
  originalCredit: number;
  creditCents: number;
  originalCreditCents: number;
  lineIndex: number;
  model?: string;
}

export interface WorkbuddyJsonlSessionTotals {
  actualCredits: number;
  originalCredits: number;
  actualCents: number;
  originalCents: number;
  freeSavedCredits: number;
}

export interface WorkbuddyJsonlSessionSummary {
  found: boolean;
  sessionId: string;
  filePath?: string;
  records: WorkbuddyJsonlUsageRecord[];
  totals: WorkbuddyJsonlSessionTotals;
  freeQuotas: Record<string, WorkbuddyJsonlQuotaSnapshot>;
  parseErrors: number;
  truncatedLines: number;
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function finiteNum(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
}

function nonNegative(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function toCents(value: number): number {
  return Math.round(value * 100);
}

function twoDecimals(cents: number): number {
  return Math.round(cents) / 100;
}

function primitiveString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

export function emptyWorkbuddyJsonlSessionSummary(
  sessionId = '',
): WorkbuddyJsonlSessionSummary {
  return {
    found: false,
    sessionId,
    records: [],
    totals: {
      actualCredits: 0,
      originalCredits: 0,
      actualCents: 0,
      originalCents: 0,
      freeSavedCredits: 0,
    },
    freeQuotas: {},
    parseErrors: 0,
    truncatedLines: 0,
  };
}

/** Locate `<sessionId>.jsonl` under `.codebuddy/projects` (depth <= 2), newest mtime wins. */
export function locateWorkbuddySessionJsonl(
  profileDir: string,
  sessionId: string,
): string | null {
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) return null;
  const projectsRoot = path.join(profileDir, '.codebuddy', 'projects');
  const fileName = `${sessionId}.jsonl`;
  const matches: Array<{ file: string; mtimeMs: number }> = [];
  const seenDirs = new Set<string>();

  const visit = (dir: string, depth: number): void => {
    if (depth > 2) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name === fileName) {
        try {
          matches.push({ file: full, mtimeMs: fs.statSync(full).mtimeMs });
        } catch {
          /* ignore unreadable file */
        }
      } else if (entry.isDirectory()) {
        const canonical = path.resolve(full);
        if (seenDirs.has(canonical)) continue;
        seenDirs.add(canonical);
        visit(full, depth + 1);
      }
    }
  };
  visit(projectsRoot, 0);

  if (matches.length === 0) return null;
  matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return matches[0].file;
}

function parseQuota(rawQuota: unknown): WorkbuddyJsonlQuotaSnapshot | undefined {
  const quota = asObj(rawQuota);
  if (!quota) return undefined;
  const model = primitiveString(quota.model) || 'default';
  const percentUsed = nonNegative(finiteNum(quota.percent) ?? 0);
  const remainingPercent = nonNegative(100 - percentUsed);
  const resetSeconds = finiteNum(quota.reset_at ?? quota.resetAt);
  let resetAt = '';
  if (resetSeconds !== undefined) {
    try {
      const iso = new Date(resetSeconds * 1000).toISOString();
      if (Number.isFinite(Date.parse(iso))) resetAt = iso;
    } catch {
      resetAt = '';
    }
  }
  const sharedModels = Array.isArray(quota.shared_models)
    ? quota.shared_models
        .map((item) => primitiveString(item))
        .filter((item): item is string => typeof item === 'string' && item.length > 0)
    : [];
  return { model, percentUsed, remainingPercent, resetAt, sharedModels };
}

function dedupeKeyFor(
  entry: Record<string, unknown>,
  pd: Record<string, unknown>,
  sessionId: string,
  lineIndex: number,
): { dedupeKey: string; requestId: string } {
  const reqIdRaw =
    pd.conversationRequestId ??
    entry.conversationRequestId ??
    pd.requestId ??
    entry.requestId ??
    entry.id ??
    `line:${lineIndex}`;
  const requestId = primitiveString(reqIdRaw) ?? `line:${lineIndex}`;

  const messageId = primitiveString(pd.messageId ?? entry.messageId);
  const stepSeq = pd.stepSeq ?? entry.stepSeq;
  const stageId = primitiveString(entry.stageId ?? pd.stageId);
  const uuid = primitiveString(entry.uuid ?? pd.uuid);
  const lineFallback = primitiveString(uuid ?? entry.id);

  let subKey: string;
  if (messageId) {
    subKey = `message:${messageId}`;
  } else if (stepSeq !== undefined && stepSeq !== null) {
    subKey = `stage:${stepSeq}`;
  } else if (stageId) {
    subKey = `stage:${stageId}`;
  } else if (lineFallback) {
    subKey = `line:${lineFallback}`;
  } else {
    subKey = `line:${lineIndex}`;
  }
  return { dedupeKey: `${sessionId}:${requestId}:${subKey}`, requestId };
}

/** Parse JSONL text into deduped usage records + free quota snapshots. */
export function parseWorkbuddySessionJsonlContent(
  content: string,
  sessionId: string,
): WorkbuddyJsonlSessionSummary {
  const summary = emptyWorkbuddyJsonlSessionSummary(sessionId);
  const lines = content.split(/\r?\n/);
  let lastNonEmptyIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() !== '') lastNonEmptyIndex = i;
  }

  const seen = new Map<string, WorkbuddyJsonlUsageRecord>();
  // Parallel to `seen` so the exported record shape stays unchanged: whether the
  // winning row explicitly reported usage/credit (vs an implicit zero-cost row).
  const creditBearing = new Map<string, boolean>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;

    let entry: Record<string, unknown> | undefined;
    try {
      entry = asObj(JSON.parse(line));
    } catch {
      entry = undefined;
    }
    if (!entry) {
      summary.parseErrors += 1;
      if (i === lastNonEmptyIndex) summary.truncatedLines += 1;
      continue;
    }

    const payload = asObj(entry.payload);
    const payloadPd = asObj(payload?.providerData);
    const pd = asObj(entry.providerData) ?? payloadPd ?? {};

    const rawUsage =
      asObj(pd.rawUsage) ?? asObj(payloadPd?.rawUsage) ?? asObj(entry.rawUsage) ?? {};
    const dataObj = asObj(entry.data);

    let creditRaw: unknown = rawUsage.credit;
    let originalRaw: unknown = rawUsage.original_credit ?? rawUsage.originalCredit;
    if (entry.type === 'credit-usage') {
      creditRaw = rawUsage.credit ?? entry.credit ?? dataObj?.credit;
      originalRaw =
        rawUsage.original_credit ??
        rawUsage.originalCredit ??
        entry.original_credit ??
        entry.originalCredit ??
        dataObj?.original_credit ??
        dataObj?.originalCredit;
    }
    const explicitCredit = finiteNum(creditRaw);
    const explicitOriginal = finiteNum(originalRaw);
    // A row such as type:"reasoning" with no rawUsage has only an implicit credit=0.
    // It must not shadow a later row that explicitly reports usage/credit (even an
    // explicit credit:0 free row), while quota-only rows still parse below.
    const hasExplicitUsage = explicitCredit !== undefined || explicitOriginal !== undefined;
    const credit = explicitCredit ?? 0;
    const originalCredit = explicitOriginal ?? credit;
    const creditCents = toCents(credit);
    const originalCreditCents = toCents(originalCredit);

    const { dedupeKey, requestId } = dedupeKeyFor(entry, pd, sessionId, i);
    const existing = seen.get(dedupeKey);
    // Deterministic precedence: explicit credit replaces an implicit/non-credit row;
    // among explicit rows the first one wins. Never sum duplicate rows for one key.
    if (!existing || (hasExplicitUsage && creditBearing.get(dedupeKey) !== true)) {
      const model =
        primitiveString(pd.model ?? pd.requestModelId ?? payloadPd?.model ?? entry.model) ??
        existing?.model;
      seen.set(dedupeKey, {
        dedupeKey,
        requestId,
        sessionId,
        credit,
        originalCredit,
        creditCents,
        originalCreditCents,
        lineIndex: i,
        ...(model ? { model } : {}),
      });
      creditBearing.set(dedupeKey, hasExplicitUsage);
    }

    const quota = parseQuota(rawUsage.quota);
    if (quota) summary.freeQuotas[quota.model] = quota;
  }

  summary.records = Array.from(seen.values());
  let actualCents = 0;
  let originalCents = 0;
  let freeSavedCents = 0;
  for (const record of summary.records) {
    actualCents += record.creditCents;
    originalCents += record.originalCreditCents;
    freeSavedCents += Math.max(0, record.originalCreditCents - record.creditCents);
  }
  summary.totals = {
    actualCredits: twoDecimals(actualCents),
    originalCredits: twoDecimals(originalCents),
    actualCents,
    originalCents,
    freeSavedCredits: twoDecimals(freeSavedCents),
  };
  return summary;
}

/** Parse a session JSONL file. `sessionId` defaults to the file basename. */
export function parseWorkbuddySessionJsonlFile(
  filePath: string,
  sessionId?: string,
): WorkbuddyJsonlSessionSummary {
  const resolvedSessionId =
    sessionId ?? path.basename(filePath, path.extname(filePath));
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return emptyWorkbuddyJsonlSessionSummary(resolvedSessionId);
  }
  const summary = parseWorkbuddySessionJsonlContent(content, resolvedSessionId);
  summary.found = true;
  summary.filePath = filePath;
  return summary;
}

/** Locate and read a profile's session JSONL; not found -> empty summary. */
export function readWorkbuddySessionJsonl(
  profileDir: string,
  sessionId: string,
): WorkbuddyJsonlSessionSummary {
  const filePath = locateWorkbuddySessionJsonl(profileDir, sessionId);
  if (!filePath) return emptyWorkbuddyJsonlSessionSummary(sessionId);
  return parseWorkbuddySessionJsonlFile(filePath, sessionId);
}
