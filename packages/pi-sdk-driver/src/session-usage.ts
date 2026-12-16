import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type {
  SessionPlanLimit,
  SessionPlanLimits,
  SessionPromptCache,
  SessionTokenCounts,
  SessionUsageSnapshot,
} from "@pi-gui/session-driver";

/**
 * Reads context, cache and usage from pi at a turn boundary. pi owns every
 * number here; this only reshapes it for the desktop contract.
 */
export function readSessionUsage(
  session: AgentSession,
  planLimits: SessionPlanLimits | undefined,
): SessionUsageSnapshot | undefined {
  const model = session.model;
  if (!model) return undefined;

  const stats = session.getSessionStats();
  const contextUsage = stats.contextUsage;
  const compaction = session.settingsManager.getCompactionSettings(model);
  const branch = session.sessionManager.getBranch();

  return {
    ...(contextUsage
      ? {
          context: {
            tokens: contextUsage.tokens,
            contextWindow: contextUsage.contextWindow,
            ...(compaction.enabled && contextUsage.contextWindow > compaction.reserveTokens
              ? { compactAtTokens: contextUsage.contextWindow - compaction.reserveTokens }
              : {}),
          },
        }
      : {}),
    ...withLastTurn(latestAssistantUsage(branch)),
    cache: promptCache(session, model, branch),
    totals: {
      input: stats.tokens.input,
      output: stats.tokens.output,
      cacheRead: stats.tokens.cacheRead,
      cacheWrite: stats.tokens.cacheWrite,
      cost: stats.cost,
    },
    // Kimi Coding and Antigravity are subscription-backed despite non-built-in OAuth auth.
    subscription:
      model.provider === "kimi-coding" ||
      model.provider === "antigravity" ||
      session.modelRuntime.isUsingSubscription(model.provider),
    ...(planLimits && planLimits.provider === model.provider ? { planLimits } : {}),
  };
}

type BranchEntry = ReturnType<AgentSession["sessionManager"]["getBranch"]>[number];
type SessionModel = NonNullable<AgentSession["model"]>;

interface AssistantUsage {
  readonly counts: SessionTokenCounts;
  readonly provider: string;
  readonly model: string;
  /** When the request started, which is when the provider last touched its cache entry. */
  readonly requestedAtMs: number;
}

function withLastTurn(usage: AssistantUsage | undefined): { lastTurn?: SessionTokenCounts } {
  return usage ? { lastTurn: usage.counts } : {};
}

function latestAssistantUsage(branch: readonly BranchEntry[]): AssistantUsage | undefined {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
    const message = entry.message;
    if (message.stopReason === "aborted" || message.stopReason === "error") continue;
    const { input, output, cacheRead, cacheWrite } = message.usage;
    if (input + output + cacheRead + cacheWrite === 0) continue;
    return {
      counts: { input, output, cacheRead, cacheWrite },
      provider: message.provider,
      model: message.model,
      requestedAtMs: message.timestamp,
    };
  }
  return undefined;
}

function promptCache(
  session: AgentSession,
  model: SessionModel,
  branch: readonly BranchEntry[],
): SessionPromptCache {
  const warming = session.cacheWarmingStatus;
  const nextRefreshAt =
    warming?.state === "scheduled" && warming.nextWarmAt !== undefined
      ? new Date(warming.nextWarmAt).toISOString()
      : undefined;
  const ttlMs = promptCacheTtlMs(model);
  const touchedAtMs = latestCacheTouchMs(model, branch);
  return {
    ...(ttlMs !== undefined ? { lifetimeSeconds: ttlMs / 1000 } : {}),
    ...(ttlMs !== undefined && touchedAtMs !== undefined
      ? { expiresAt: new Date(touchedAtMs + ttlMs).toISOString() }
      : {}),
    ...(nextRefreshAt ? { nextRefreshAt } : {}),
  };
}

/**
 * Mirrors pi's `getPromptCacheTtlMs`, which pi does not export. AgentSession
 * never sets `cacheRetention`, so the tier comes from `PI_CACHE_RETENTION`.
 */
function promptCacheTtlMs(model: SessionModel): number | undefined {
  const retention = process.env.PI_CACHE_RETENTION === "long" ? "long" : "short";
  const seconds = model.promptCache?.[retention];
  return seconds === undefined ? undefined : seconds * 1000;
}

/**
 * Latest request that touched the current model's cache entry: its last reply,
 * or a cache-warming refresh after it. Another model's requests do not count.
 */
function latestCacheTouchMs(
  model: SessionModel,
  branch: readonly BranchEntry[],
): number | undefined {
  const reply = latestAssistantUsage(branch);
  if (!reply || reply.provider !== model.provider || reply.model !== model.id) return undefined;
  let latest = reply.requestedAtMs;
  for (const entry of branch) {
    if (entry.type !== "usage" || entry.kind !== "cache_warm") continue;
    if (entry.provider !== model.provider) continue;
    const at = Date.parse(entry.timestamp);
    if (Number.isFinite(at) && at > latest) latest = at;
  }
  return latest;
}

export interface HudGoogleAiUltraConfig {
  readonly renewalDay?: number;
  readonly status?: "active" | "exhausted";
}

function daysInUtcMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/**
 * Computes the next monthly UTC renewal timestamp (00:00:00.000Z) for a billing
 * day-of-month (1..31), clamping to the last day of shorter/leap months.
 */
export function computeNextMonthlyRenewalIso(
  renewalDay: number,
  nowMs = Date.now(),
): string | undefined {
  if (!Number.isInteger(renewalDay) || renewalDay < 1 || renewalDay > 31) {
    return undefined;
  }
  const now = new Date(nowMs);
  if (!Number.isFinite(now.getTime())) {
    return undefined;
  }
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const currentMonthDay = Math.min(renewalDay, daysInUtcMonth(year, month));
  const currentMonthMs = Date.UTC(year, month, currentMonthDay, 0, 0, 0, 0);
  if (currentMonthMs > nowMs) {
    return new Date(currentMonthMs).toISOString();
  }
  const nextMonthStart = new Date(Date.UTC(year, month + 1, 1));
  const nextYear = nextMonthStart.getUTCFullYear();
  const nextMonth = nextMonthStart.getUTCMonth();
  const nextMonthDay = Math.min(renewalDay, daysInUtcMonth(nextYear, nextMonth));
  return new Date(Date.UTC(nextYear, nextMonth, nextMonthDay, 0, 0, 0, 0)).toISOString();
}

export function resolveHudConfigPath(overridePath?: string): string {
  const configured = overridePath?.trim() || process.env.PI_HUD_CONFIG_PATH?.trim();
  return configured || join(homedir(), ".pi", "agent", "hud-config.json");
}

/**
 * Reads optional `googleAiUltra` settings (`renewalDay`, `status`) from
 * `~/.pi/agent/hud-config.json` (or `PI_HUD_CONFIG_PATH`).
 */
export function readGoogleAiUltraHudConfig(
  configPath?: string,
): HudGoogleAiUltraConfig | undefined {
  const targetPath = resolveHudConfigPath(configPath);
  let raw: string;
  try {
    raw = readFileSync(targetPath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const ultra = (parsed as Record<string, unknown>).googleAiUltra;
  if (!ultra || typeof ultra !== "object") return undefined;
  const record = ultra as Record<string, unknown>;
  const rawDay = record.renewalDay;
  const renewalDay =
    typeof rawDay === "number" && Number.isInteger(rawDay) && rawDay >= 1 && rawDay <= 31
      ? rawDay
      : undefined;
  const rawStatus = record.status;
  const status = rawStatus === "active" || rawStatus === "exhausted" ? rawStatus : undefined;
  if (renewalDay === undefined && status === undefined) return undefined;
  return {
    ...(renewalDay !== undefined ? { renewalDay } : {}),
    ...(status !== undefined ? { status } : {}),
  };
}

export function resolveGoogleAiUltraEstimatedRenewalIso(
  configPath?: string,
  nowMs = Date.now(),
): string | undefined {
  const config = readGoogleAiUltraHudConfig(configPath);
  if (config?.renewalDay === undefined) return undefined;
  return computeNextMonthlyRenewalIso(config.renewalDay, nowMs);
}

/**
 * Captures plan-limit headers from provider responses. pi fires
 * `after_provider_response` only on HTTP transports; Codex over WebSocket
 * (pi's default) never reports them. Also tracks Google AI Ultra 429 monthly
 * third-party allowance exhaustion and clears it on a subsequent 2xx response.
 */
export function createPlanLimitsExtension(options: {
  readonly onPlanLimits: (limits: SessionPlanLimits) => void;
  readonly onClearPlanLimits?: (provider: string) => void;
  readonly getGoogleAiUltraRenewalResetsAt?: () => string | undefined;
}): ExtensionFactory {
  return (pi) => {
    pi.on("after_provider_response", (event, context) => {
      const provider = context.model?.provider;
      if (!provider) return;
      if (event.status === 429 && provider === "google-ai-ultra") {
        const fallbackResetsAt = options.getGoogleAiUltraRenewalResetsAt
          ? options.getGoogleAiUltraRenewalResetsAt()
          : resolveGoogleAiUltraEstimatedRenewalIso();
        options.onPlanLimits({
          provider,
          limits: parseGoogleAiUltraRateLimitStatus(
            event.status,
            event.headers,
            Date.now(),
            fallbackResetsAt,
          ),
          reportedAt: new Date().toISOString(),
        });
        return;
      }
      if (event.status < 200 || event.status >= 300) return;
      const limits = parsePlanLimitHeaders(event.headers);
      if (limits.length > 0) {
        options.onPlanLimits({ provider, limits, reportedAt: new Date().toISOString() });
      } else if (provider === "google-ai-ultra") {
        options.onClearPlanLimits?.(provider);
      }
    });
  };
}

const MONTHLY_WINDOW_MINUTES = 30 * 24 * 60;

export function parseGoogleAiUltraRateLimitStatus(
  status: number,
  rawHeaders: Readonly<Record<string, string>> = {},
  nowMs = Date.now(),
  fallbackResetsAt?: string,
): SessionPlanLimit[] {
  if (status !== 429) return [];
  let resetsAt: string | undefined;
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (name.toLowerCase() !== "retry-after" || !value.trim()) continue;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds > 0) {
      resetsAt = new Date(nowMs + seconds * 1000).toISOString();
    } else {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) resetsAt = new Date(parsed).toISOString();
    }
  }
  const effectiveResetsAt = resetsAt ?? (fallbackResetsAt?.trim() || undefined);
  return [
    {
      windowMinutes: MONTHLY_WINDOW_MINUTES,
      usedPercent: 100,
      ...(effectiveResetsAt ? { resetsAt: effectiveResetsAt } : {}),
    },
  ];
}

interface AgyUsageBucketPayload {
  readonly window?: unknown;
  readonly name?: unknown;
  readonly remaining_fraction?: unknown;
  readonly remainingFraction?: unknown;
  readonly remaining?: unknown;
  readonly reset_time?: unknown;
  readonly resetTime?: unknown;
}

interface AgyUsageGroupPayload {
  readonly name?: unknown;
  readonly buckets?: unknown;
}

/**
 * Parses `agy usage --json` output into `SessionPlanLimit[]` for the matching
 * Antigravity model family (`Claude and GPT models` vs `Gemini Models`).
 */
export function parseAgyUsageJsonToPlanLimits(
  rawJson: string,
  modelId?: string,
): SessionPlanLimit[] {
  let payload: unknown;
  try {
    payload = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!payload || typeof payload !== "object") return [];
  const top = payload as Record<string, unknown>;
  const inner =
    top.event !== undefined && top.result && typeof top.result === "object"
      ? (top.result as Record<string, unknown>)
      : top;
  const command =
    inner.command && typeof inner.command === "object"
      ? (inner.command as Record<string, unknown>)
      : undefined;
  const data =
    command?.data && typeof command.data === "object"
      ? (command.data as Record<string, unknown>)
      : inner.data && typeof inner.data === "object"
        ? (inner.data as Record<string, unknown>)
        : undefined;
  const rawGroups = Array.isArray(data?.groups) ? (data.groups as AgyUsageGroupPayload[]) : [];
  if (rawGroups.length === 0) return [];

  const wantsThirdParty = Boolean(modelId && /claude|gpt|opus|sonnet|haiku/i.test(modelId));
  const selectedGroup =
    rawGroups.find(
      (group) =>
        typeof group?.name === "string" &&
        (wantsThirdParty ? /claude|gpt/i.test(group.name) : /gemini/i.test(group.name)),
    ) ?? rawGroups[0];

  const buckets = Array.isArray(selectedGroup?.buckets)
    ? (selectedGroup.buckets as AgyUsageBucketPayload[])
    : [];

  const limits: SessionPlanLimit[] = [];
  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== "object") continue;
    const rawFrac = bucket.remaining_fraction ?? bucket.remainingFraction ?? bucket.remaining;
    const frac = typeof rawFrac === "number" ? rawFrac : Number(rawFrac);
    if (!Number.isFinite(frac)) continue;
    const clamped = Math.max(0, Math.min(1, frac));
    const winRaw = typeof bucket.window === "string" ? bucket.window.toLowerCase() : "";
    const nameRaw = typeof bucket.name === "string" ? bucket.name.toLowerCase() : "";
    const windowMinutes =
      winRaw === "5h" || nameRaw.includes("five hour") || nameRaw.includes("5h")
        ? 5 * 60
        : winRaw === "weekly" || nameRaw.includes("weekly")
          ? 7 * 24 * 60
          : undefined;
    if (windowMinutes === undefined) continue;
    const resetsAt =
      typeof bucket.reset_time === "string" && bucket.reset_time.trim()
        ? bucket.reset_time.trim()
        : typeof bucket.resetTime === "string" && bucket.resetTime.trim()
          ? bucket.resetTime.trim()
          : undefined;
    const usedPercent = Math.max(0, Math.min(100, Math.round((1 - clamped) * 1000) / 10));
    limits.push({
      windowMinutes,
      usedPercent,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  return limits.sort((a, b) => a.windowMinutes - b.windowMinutes);
}

export function parsePlanLimitHeaders(
  rawHeaders: Readonly<Record<string, string>>,
  nowMs = Date.now(),
): SessionPlanLimit[] {
  const headers = new Map(
    Object.entries(rawHeaders).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const number = (name: string): number | undefined => {
    const raw = headers.get(name);
    if (raw === undefined || raw.trim() === "") return undefined;
    const value = Number(raw);
    return Number.isFinite(value) ? value : undefined;
  };
  const epochSeconds = (name: string): string | undefined => {
    const value = number(name);
    return value !== undefined && value > 0 ? new Date(value * 1000).toISOString() : undefined;
  };

  const limits: SessionPlanLimit[] = [];

  // ChatGPT subscription (Codex): verified against a live response on 2026-09-24.
  for (const slot of ["primary", "secondary"] as const) {
    const windowMinutes = number(`x-codex-${slot}-window-minutes`);
    const usedPercent = number(`x-codex-${slot}-used-percent`);
    if (!windowMinutes || usedPercent === undefined) continue;
    const resetAfter = number(`x-codex-${slot}-reset-after-seconds`);
    const resetsAt =
      epochSeconds(`x-codex-${slot}-reset-at`) ??
      (resetAfter ? new Date(nowMs + resetAfter * 1000).toISOString() : undefined);
    limits.push({ windowMinutes, usedPercent, ...(resetsAt ? { resetsAt } : {}) });
  }

  // Claude subscription unified limits: utilization is a 0-1 fraction.
  // Not yet checked against a live response.
  for (const [slot, windowMinutes] of [
    ["5h", 5 * 60],
    ["7d", 7 * 24 * 60],
  ] as const) {
    const utilization = number(`anthropic-ratelimit-unified-${slot}-utilization`);
    if (utilization === undefined) continue;
    const resetsAt = epochSeconds(`anthropic-ratelimit-unified-${slot}-reset`);
    limits.push({
      windowMinutes,
      usedPercent: utilization * 100,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  return limits;
}
