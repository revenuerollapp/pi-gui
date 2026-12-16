import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SessionPlanLimit, SessionUsageSnapshot } from "@pi-gui/session-driver";
import {
  computeNextMonthlyRenewalIso,
  parseAgyUsageJsonToPlanLimits,
  readGoogleAiUltraHudConfig,
  resolveHudConfigPath,
  type HudGoogleAiUltraConfig,
} from "@pi-gui/pi-sdk-driver/session-usage";
import type {
  MultiPoolQuotaSnapshot,
  QuotaPoolSnapshot,
  QuotaPoolStatus,
  QuotaWindowSummary,
} from "../../contracts/quota";

const execFileAsync = promisify(execFile);
const DEFAULT_CACHE_TTL_MS = 60_000;

export interface BuildMultiPoolQuotaInput {
  readonly nowMs?: number;
  readonly agyUsageJson?: string;
  readonly googleAiUltraConfig?: HudGoogleAiUltraConfig;
  readonly sessionUsages?: readonly SessionUsageSnapshot[];
  readonly authProviders?: ReadonlySet<string>;
  readonly modelProviders?: ReadonlySet<string>;
  readonly hasClaudeLocalDir?: boolean;
  readonly hasCodexDir?: boolean;
  readonly litellmConfigured?: boolean;
}

function windowLabel(windowMinutes: number): string {
  if (windowMinutes >= 28 * 24 * 60) return "monthly";
  if (windowMinutes === 7 * 24 * 60) return "weekly";
  if (windowMinutes === 24 * 60) return "daily";
  if (windowMinutes % 60 === 0) return `${windowMinutes / 60}h`;
  return `${windowMinutes}m`;
}

function toWindowSummary(limit: SessionPlanLimit): QuotaWindowSummary {
  const usedPercent = Math.max(0, Math.min(100, Math.round(limit.usedPercent * 10) / 10));
  const remainingPercent = Math.max(0, Math.min(100, Math.round((100 - usedPercent) * 10) / 10));
  return {
    windowMinutes: limit.windowMinutes,
    label: windowLabel(limit.windowMinutes),
    usedPercent,
    remainingPercent,
    ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}),
  };
}

function statusFromRemaining(remainingPercent: number): QuotaPoolStatus {
  if (remainingPercent <= 0) return "exhausted";
  if (remainingPercent < 20) return "warning";
  return "ok";
}

function latestLimitsForProvider(
  usages: readonly SessionUsageSnapshot[],
  providerMatcher: (provider: string) => boolean,
): readonly SessionPlanLimit[] {
  let latestReportedMs = -1;
  let best: readonly SessionPlanLimit[] = [];
  for (const usage of usages) {
    const planLimits = usage.planLimits;
    if (!planLimits || !providerMatcher(planLimits.provider)) continue;
    const reportedMs = Date.parse(planLimits.reportedAt);
    const score = Number.isFinite(reportedMs) ? reportedMs : 0;
    if (score >= latestReportedMs) {
      latestReportedMs = score;
      best = planLimits.limits;
    }
  }
  return best;
}

function buildAntigravityPool(
  agyUsageJson: string | undefined,
  usages: readonly SessionUsageSnapshot[],
): QuotaPoolSnapshot {
  const parsedGemini = agyUsageJson
    ? parseAgyUsageJsonToPlanLimits(agyUsageJson, "gemini-4-neon")
    : [];
  const parsedThirdParty = agyUsageJson
    ? parseAgyUsageJsonToPlanLimits(agyUsageJson, "claude-opus-5-5")
    : [];
  const fallbackSession = latestLimitsForProvider(usages, (provider) => provider === "antigravity");
  const primaryLimits = parsedGemini.length > 0 ? parsedGemini : fallbackSession;

  if (primaryLimits.length === 0) {
    return {
      id: "antigravity",
      label: "Antigravity",
      shortLabel: "AGY",
      status: "unknown",
      summary: "AGY --",
      detail: "agy usage unavailable",
    };
  }

  const windows = primaryLimits.map(toWindowSummary);
  const lowestRemaining = Math.min(...windows.map((window) => window.remainingPercent));
  const fiveHour = windows.find((window) => window.windowMinutes === 5 * 60) ?? windows[0]!;
  const weekly = windows.find((window) => window.windowMinutes === 7 * 24 * 60);
  const status = statusFromRemaining(lowestRemaining);
  const thirdPartyFiveHour = parsedThirdParty.find((limit) => limit.windowMinutes === 5 * 60);
  const detailParts: string[] = [];
  if (weekly) {
    detailParts.push(`Weekly ${Math.round(weekly.remainingPercent)}% left`);
  }
  if (thirdPartyFiveHour) {
    detailParts.push(`Claude/GPT 5h ${Math.round(100 - thirdPartyFiveHour.usedPercent)}% left`);
  }

  return {
    id: "antigravity",
    label: "Antigravity",
    shortLabel: "AGY",
    status,
    summary: `AGY ${Math.round(fiveHour.remainingPercent)}%`,
    ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
    windows,
    ...(fiveHour.resetsAt ? { resetsAt: fiveHour.resetsAt } : {}),
  };
}

function buildGoogleAiUltraPool(
  config: HudGoogleAiUltraConfig | undefined,
  usages: readonly SessionUsageSnapshot[],
  authProviders: ReadonlySet<string>,
  nowMs: number,
): QuotaPoolSnapshot {
  const ultraLimits = latestLimitsForProvider(usages, (provider) => provider === "google-ai-ultra");
  const estimatedResetsAt =
    config?.renewalDay !== undefined
      ? computeNextMonthlyRenewalIso(config.renewalDay, nowMs)
      : undefined;
  const sessionExhausted = ultraLimits.some((limit) => limit.usedPercent >= 100);
  const resetsAt = ultraLimits.find((limit) => limit.resetsAt)?.resetsAt ?? estimatedResetsAt;
  const isExhausted = sessionExhausted || config?.status === "exhausted";
  const isActive =
    !isExhausted &&
    (config?.status === "active" ||
      config?.renewalDay !== undefined ||
      authProviders.has("google-ai-ultra") ||
      ultraLimits.length > 0);

  if (isExhausted) {
    return {
      id: "google-ai-ultra",
      label: "Google AI Ultra",
      shortLabel: "Ultra",
      status: "exhausted",
      summary: "Ultra Exhausted",
      detail: resetsAt
        ? "Monthly third-party allowance exhausted"
        : "Monthly allowance exhausted (set renewalDay in hud-config.json)",
      ...(ultraLimits.length > 0
        ? {
            windows: ultraLimits.map((limit) =>
              toWindowSummary(limit.resetsAt || !resetsAt ? limit : { ...limit, resetsAt }),
            ),
          }
        : {}),
      ...(resetsAt ? { resetsAt } : {}),
    };
  }

  if (isActive) {
    return {
      id: "google-ai-ultra",
      label: "Google AI Ultra",
      shortLabel: "Ultra",
      status: "ok",
      summary: "Ultra Active",
      ...(config?.renewalDay !== undefined
        ? { detail: `Est. renewal day ${config.renewalDay}` }
        : { detail: "Monthly third-party allowance active" }),
      ...(resetsAt ? { resetsAt } : {}),
    };
  }

  return {
    id: "google-ai-ultra",
    label: "Google AI Ultra",
    shortLabel: "Ultra",
    status: "unknown",
    summary: "Ultra --",
    detail: "Not configured",
  };
}

function buildSecondaryPool(options: {
  readonly id: "claude-local" | "codex" | "litellm";
  readonly label: string;
  readonly shortLabel: string;
  readonly limits: readonly SessionPlanLimit[];
  readonly available: boolean;
  readonly readyDetail: string;
}): QuotaPoolSnapshot {
  if (options.limits.length > 0) {
    const windows = options.limits.map(toWindowSummary);
    const lowestRemaining = Math.min(...windows.map((window) => window.remainingPercent));
    const primary = windows[0]!;
    return {
      id: options.id,
      label: options.label,
      shortLabel: options.shortLabel,
      status: statusFromRemaining(lowestRemaining),
      summary: `${options.shortLabel} ${Math.round(primary.remainingPercent)}%`,
      windows,
      ...(primary.resetsAt ? { resetsAt: primary.resetsAt } : {}),
    };
  }
  if (options.available) {
    return {
      id: options.id,
      label: options.label,
      shortLabel: options.shortLabel,
      status: "ok",
      summary: `${options.shortLabel} Ready`,
      detail: options.readyDetail,
    };
  }
  return {
    id: options.id,
    label: options.label,
    shortLabel: options.shortLabel,
    status: "unknown",
    summary: `${options.shortLabel} --`,
    detail: "Not detected",
  };
}

export function buildMultiPoolQuotaSnapshot(
  input: BuildMultiPoolQuotaInput,
): MultiPoolQuotaSnapshot {
  const nowMs = input.nowMs ?? Date.now();
  const usages = input.sessionUsages ?? [];
  const authProviders = input.authProviders ?? new Set<string>();
  const modelProviders = input.modelProviders ?? new Set<string>();

  const antigravity = buildAntigravityPool(input.agyUsageJson, usages);
  const googleAiUltra = buildGoogleAiUltraPool(
    input.googleAiUltraConfig,
    usages,
    authProviders,
    nowMs,
  );
  const claudeLocal = buildSecondaryPool({
    id: "claude-local",
    label: "Claude",
    shortLabel: "Claude",
    limits: latestLimitsForProvider(
      usages,
      (provider) => provider === "anthropic" || provider.includes("claude"),
    ),
    available: Boolean(
      input.hasClaudeLocalDir || authProviders.has("anthropic") || modelProviders.has("anthropic"),
    ),
    readyDetail: "Local Claude auth detected",
  });
  const codex = buildSecondaryPool({
    id: "codex",
    label: "Codex",
    shortLabel: "Codex",
    limits: latestLimitsForProvider(
      usages,
      (provider) => provider === "openai-codex" || provider === "openai",
    ),
    available: Boolean(
      input.hasCodexDir ||
      authProviders.has("openai-codex") ||
      authProviders.has("openai") ||
      modelProviders.has("openai-codex"),
    ),
    readyDetail: "Codex auth detected",
  });
  const litellm = buildSecondaryPool({
    id: "litellm",
    label: "LiteLLM",
    shortLabel: "LiteLLM",
    limits: latestLimitsForProvider(usages, (provider) =>
      provider.toLowerCase().includes("litellm"),
    ),
    available: Boolean(
      input.litellmConfigured ||
      [...modelProviders].some((provider) => provider.toLowerCase().includes("litellm")),
    ),
    readyDetail: "LiteLLM proxy configured",
  });

  return {
    fetchedAt: new Date(nowMs).toISOString(),
    pools: [antigravity, googleAiUltra, claudeLocal, codex, litellm],
  };
}

function readJsonKeys(filePath: string, nestedKey?: string): Set<string> {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return new Set();
    const target = nestedKey
      ? (parsed as Record<string, unknown>)[nestedKey]
      : (parsed as Record<string, unknown>);
    if (!target || typeof target !== "object") return new Set();
    return new Set(Object.keys(target as Record<string, unknown>));
  } catch {
    return new Set();
  }
}

function readAgyOverrideJson(): string | undefined {
  const inline = process.env.PI_APP_AGY_USAGE_JSON?.trim();
  if (inline) return inline;
  const filePath = process.env.PI_APP_AGY_USAGE_FILE?.trim();
  if (filePath) {
    try {
      return readFileSync(filePath, "utf8");
    } catch {
      return undefined;
    }
  }
  return undefined;
}

async function fetchAgyUsageJson(): Promise<string | undefined> {
  const override = readAgyOverrideJson();
  if (override !== undefined) return override;
  if (process.env.PI_APP_REAL_AUTH === "0" || process.env.NODE_ENV === "test") {
    return undefined;
  }
  const candidates = [
    process.env.AGY_BIN,
    join(homedir(), ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    "agy",
  ].filter((bin): bin is string => Boolean(bin));
  const agyBin = candidates.find((bin) => bin === "agy" || existsSync(bin)) ?? "agy";
  try {
    const { stdout } = await execFileAsync(agyBin, ["usage", "--json"], {
      timeout: 8000,
      maxBuffer: 256 * 1024,
    });
    return stdout?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export interface MultiPoolQuotaServiceOptions {
  readonly cacheTtlMs?: number;
  readonly agentDir?: () => string;
  readonly getSessionUsages: () => readonly SessionUsageSnapshot[];
  readonly onSnapshotUpdated: (snapshot: MultiPoolQuotaSnapshot) => void;
}

export class MultiPoolQuotaService {
  private readonly cacheTtlMs: number;
  private cachedAgyUsageJson: string | undefined;
  private lastAgyFetchAtMs = 0;
  private refreshInFlight: Promise<MultiPoolQuotaSnapshot> | undefined;
  private latestSnapshot: MultiPoolQuotaSnapshot | undefined;

  constructor(private readonly options: MultiPoolQuotaServiceOptions) {
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  /** Fast synchronous local snapshot so the strip renders immediately without blocking startup. */
  buildSyncSnapshot(): MultiPoolQuotaSnapshot {
    const overrideAgy = readAgyOverrideJson();
    if (overrideAgy !== undefined) {
      this.cachedAgyUsageJson = overrideAgy;
    }
    const snapshot = this.assembleSnapshot(this.cachedAgyUsageJson);
    this.latestSnapshot = snapshot;
    return snapshot;
  }

  getCachedSnapshot(): MultiPoolQuotaSnapshot {
    return this.latestSnapshot ?? this.buildSyncSnapshot();
  }

  /** Non-blocking refresh respecting 60s TTL unless `force` is true. */
  refresh(force = false): Promise<MultiPoolQuotaSnapshot> {
    const now = Date.now();
    const overrideAgy = readAgyOverrideJson();
    if (overrideAgy !== undefined) {
      this.cachedAgyUsageJson = overrideAgy;
      this.lastAgyFetchAtMs = now;
      const snapshot = this.assembleSnapshot(overrideAgy, now);
      this.latestSnapshot = snapshot;
      this.options.onSnapshotUpdated(snapshot);
      return Promise.resolve(snapshot);
    }

    if (!force && this.lastAgyFetchAtMs > 0 && now - this.lastAgyFetchAtMs < this.cacheTtlMs) {
      const snapshot = this.assembleSnapshot(this.cachedAgyUsageJson, now);
      this.latestSnapshot = snapshot;
      this.options.onSnapshotUpdated(snapshot);
      return Promise.resolve(snapshot);
    }

    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    const promise = fetchAgyUsageJson()
      .then((raw) => {
        if (raw !== undefined) {
          this.cachedAgyUsageJson = raw;
        }
        this.lastAgyFetchAtMs = Date.now();
        const snapshot = this.assembleSnapshot(this.cachedAgyUsageJson, this.lastAgyFetchAtMs);
        this.latestSnapshot = snapshot;
        this.options.onSnapshotUpdated(snapshot);
        return snapshot;
      })
      .finally(() => {
        this.refreshInFlight = undefined;
      });
    this.refreshInFlight = promise;
    return promise;
  }

  private assembleSnapshot(
    agyUsageJson: string | undefined,
    nowMs = Date.now(),
  ): MultiPoolQuotaSnapshot {
    const agentDir =
      this.options.agentDir?.() ??
      process.env.PI_CODING_AGENT_DIR?.trim() ??
      join(homedir(), ".pi", "agent");
    const hudPath = resolveHudConfigPath();
    const googleAiUltraConfig = readGoogleAiUltraHudConfig(hudPath);
    const authProviders = readJsonKeys(join(agentDir, "auth.json"));
    const modelProviders = readJsonKeys(join(agentDir, "models.json"), "providers");
    const home = homedir();
    return buildMultiPoolQuotaSnapshot({
      nowMs,
      agyUsageJson,
      googleAiUltraConfig,
      sessionUsages: this.options.getSessionUsages(),
      authProviders,
      modelProviders,
      hasClaudeLocalDir: existsSync(join(home, ".claude")),
      hasCodexDir: existsSync(join(home, ".codex")),
      litellmConfigured:
        Boolean(process.env.LITELLM_API_KEY?.trim() || process.env.LITELLM_BASE_URL?.trim()) ||
        [...modelProviders].some((provider) => provider.toLowerCase().includes("litellm")),
    });
  }
}
