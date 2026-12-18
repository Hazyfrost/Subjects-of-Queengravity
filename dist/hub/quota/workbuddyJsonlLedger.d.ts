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
export declare function emptyWorkbuddyJsonlSessionSummary(sessionId?: string): WorkbuddyJsonlSessionSummary;
/** Locate `<sessionId>.jsonl` under `.codebuddy/projects` (depth <= 2), newest mtime wins. */
export declare function locateWorkbuddySessionJsonl(profileDir: string, sessionId: string): string | null;
/** Parse JSONL text into deduped usage records + free quota snapshots. */
export declare function parseWorkbuddySessionJsonlContent(content: string, sessionId: string): WorkbuddyJsonlSessionSummary;
/** Parse a session JSONL file. `sessionId` defaults to the file basename. */
export declare function parseWorkbuddySessionJsonlFile(filePath: string, sessionId?: string): WorkbuddyJsonlSessionSummary;
/** Locate and read a profile's session JSONL; not found -> empty summary. */
export declare function readWorkbuddySessionJsonl(profileDir: string, sessionId: string): WorkbuddyJsonlSessionSummary;
//# sourceMappingURL=workbuddyJsonlLedger.d.ts.map