export type QuotaPoolId = "antigravity" | "google-ai-ultra" | "claude-local" | "codex" | "litellm";

export type QuotaPoolStatus = "ok" | "warning" | "exhausted" | "unknown";

export interface QuotaWindowSummary {
  readonly windowMinutes: number;
  readonly label: string;
  readonly usedPercent: number;
  readonly remainingPercent: number;
  readonly resetsAt?: string;
}

export interface QuotaPoolSnapshot {
  readonly id: QuotaPoolId;
  readonly label: string;
  readonly shortLabel: string;
  readonly status: QuotaPoolStatus;
  readonly summary: string;
  readonly detail?: string;
  readonly windows?: readonly QuotaWindowSummary[];
  readonly resetsAt?: string;
}

export interface MultiPoolQuotaSnapshot {
  readonly fetchedAt: string;
  readonly pools: readonly QuotaPoolSnapshot[];
}
