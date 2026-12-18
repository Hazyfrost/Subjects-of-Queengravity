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
/** USD cost for a request given input/output token counts. */
export declare function estimateCostUsd(model: ProviderModelSpec, inputTokens: number, outputTokens: number): number;
export declare class LocalLedger {
    private readonly now;
    private readonly file;
    private data;
    constructor(hubDir: string, now?: () => number);
    private load;
    private persist;
    record(providerId: string, model: ProviderModelSpec, inputTokens: number, outputTokens: number): LedgerEntry;
    entry(providerId: string): LedgerEntry;
    snapshot(provider: ProviderConfig, budgetWarnUsd?: number): ProviderQuotaSnapshot;
}
//# sourceMappingURL=localLedger.d.ts.map