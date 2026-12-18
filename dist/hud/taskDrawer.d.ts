import { HubPublicSnapshot, TaskSnapshot } from './types';
export declare const RECENT_TASK_LIMIT = 5;
/** Contract UI v3.6 §2 — format saved tokens for the subtle compaction history pill. */
export declare function formatCompactedSavedTokens(savedTokensEst: number | undefined): string;
/** Contract UI v3.6 §2 — subtle gray pill `Compressed ×N · 省 ~Xk` for compacted runs. */
export declare function renderCompactionBadge(run: {
    compactionCount?: number;
    savedTokensEst?: number;
} | null | undefined): string;
/** Aggregate compaction metrics for a provider's task history rows. */
export declare function providerCompactionSummary(snapshot: HubPublicSnapshot | null, providerId: string): {
    compactionCount: number;
    savedTokensEst: number;
} | null;
export declare function activeTasks(snapshot: HubPublicSnapshot | null, providerId?: string): TaskSnapshot[];
export declare function recentTasks(snapshot: HubPublicSnapshot | null, providerId?: string): TaskSnapshot[];
/** Bottom task drawer: active subagents + running/queued tasks first, then the most recent finished. */
export declare function renderTaskDrawer(snapshot: HubPublicSnapshot | null, now: number, providerId?: string): string;
//# sourceMappingURL=taskDrawer.d.ts.map