import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import { PiSdkDriver } from "../dist/pi-sdk-driver.js";
import { createAgentSessionRuntimeWithNpmFallback } from "../dist/npm-package-fallback.js";
import {
  computeNextMonthlyRenewalIso,
  parseAgyUsageJsonToPlanLimits,
  parseGoogleAiUltraRateLimitStatus,
  parsePlanLimitHeaders,
  readGoogleAiUltraHudConfig,
  resolveGoogleAiUltraEstimatedRenewalIso,
} from "../dist/session-usage.js";

type StreamFunction = AgentSessionRuntime["session"]["agent"]["streamFunction"];

const REQUEST_STARTED_AT = Date.parse("2026-09-24T12:00:00.000Z");

const reply: StreamFunction = (model) => {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 200,
      output: 50,
      cacheRead: 9000,
      cacheWrite: 800,
      totalTokens: 10050,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
    },
    stopReason: "stop",
    timestamp: REQUEST_STARTED_AT,
  };
  stream.push({ type: "start", partial: { ...message, content: [] } });
  stream.push({ type: "done", reason: "stop", message });
  return stream;
};

async function runOneTurn(t: TestContext, promptCache: Record<string, number> | undefined) {
  const root = await mkdtemp(join(tmpdir(), "pi-gui-session-usage-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "workspace");
  await mkdir(agentDir);
  await mkdir(cwd);
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousRetention = process.env.PI_CACHE_RETENTION;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  delete process.env.PI_CACHE_RETENTION;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousRetention !== undefined) process.env.PI_CACHE_RETENTION = previousRetention;
  });
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("session usage tests must never use the network");
  });
  await writeFile(join(agentDir, "auth.json"), "{}");
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({ packages: [], cacheWarming: "off", compaction: { reserveTokens: 16000 } }),
  );
  await writeFile(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        "usage-test": {
          baseUrl: "http://127.0.0.1:9/never-contact",
          apiKey: "LOCAL_TEST_CANARY",
          api: "openai-completions",
          models: [
            {
              id: "scripted",
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 4096,
              ...(promptCache ? { promptCache } : {}),
            },
            {
              id: "other",
              input: ["text"],
              contextWindow: 64000,
              maxTokens: 4096,
              ...(promptCache ? { promptCache } : {}),
            },
          ],
        },
      },
    }),
  );

  const driver = new PiSdkDriver({
    agentDir,
    catalogFilePath: join(root, "catalogs.json"),
    createAgentSessionRuntimeImpl: async (options) => {
      const runtime = await createAgentSessionRuntimeWithNpmFallback({ ...options, tools: [] });
      runtime.session.agent.streamFunction = reply;
      return runtime;
    },
  });
  const snapshot = await driver.createSession(
    { workspaceId: "usage-workspace", path: cwd },
    { initialModel: { provider: "usage-test", modelId: "scripted" } },
  );
  const events: SessionDriverEvent[] = [];
  const completed = new Promise<Extract<SessionDriverEvent, { type: "runCompleted" }>>(
    (resolve) => {
      const unsubscribe = driver.subscribe(snapshot.ref, (event) => {
        events.push(event);
        if (event.type === "runCompleted") resolve(event);
      });
      t.after(async () => {
        unsubscribe();
        await driver.closeSession(snapshot.ref);
      });
    },
  );
  await driver.sendUserMessage(snapshot.ref, { text: "hello" });
  return { driver, opened: snapshot, completed: await completed, events };
}

await test("a fresh session reports its context window before any turn", async (t) => {
  const { opened } = await runOneTurn(t, undefined);
  assert.equal(opened.usage?.context?.contextWindow, 128000);
  assert.equal(opened.usage?.lastTurn, undefined);
  assert.deepEqual(opened.usage?.cache, {});
});

await test("a completed turn reports pi's context, cache and totals", async (t) => {
  const { completed } = await runOneTurn(t, { short: 300 });
  const usage = completed.snapshot.usage;
  assert.ok(usage);
  assert.ok(usage.context);
  // pi counts the last reply's input + output + cache read + cache write.
  assert.equal(usage.context.tokens, 10050);
  assert.equal(usage.context.contextWindow, 128000);
  assert.equal(usage.context.compactAtTokens, 128000 - 16000);
  assert.deepEqual(usage.lastTurn, { input: 200, output: 50, cacheRead: 9000, cacheWrite: 800 });
  assert.deepEqual(usage.totals, {
    input: 200,
    output: 50,
    cacheRead: 9000,
    cacheWrite: 800,
    cost: 0.25,
  });
  assert.equal(usage.subscription, false);
  // The cache entry lapses one lifetime after the request that last touched it.
  assert.deepEqual(usage.cache, {
    lifetimeSeconds: 300,
    expiresAt: new Date(REQUEST_STARTED_AT + 300_000).toISOString(),
  });
});

await test("switching models drops the old model's cache expiry", async (t) => {
  const { driver, completed, events } = await runOneTurn(t, { short: 300 });
  await driver.setSessionModel(completed.sessionRef, { provider: "usage-test", modelId: "other" });
  const latest = events.filter((event) => event.type === "sessionUpdated").at(-1);
  assert.ok(latest?.type === "sessionUpdated");
  assert.equal(latest.snapshot.usage?.context?.contextWindow, 64000);
  // The last reply was the other model's, so nothing is cached for this one.
  assert.deepEqual(latest.snapshot.usage?.cache, { lifetimeSeconds: 300 });
});

await test("a model without a declared cache lifetime reports unknown expiry", async (t) => {
  const { completed } = await runOneTurn(t, undefined);
  assert.deepEqual(completed.snapshot.usage?.cache, {});
});

await test("Codex plan-limit headers parse into windows", () => {
  // Shape captured from a live ChatGPT-subscription Codex response.
  const limits = parsePlanLimitHeaders({
    "x-codex-plan-type": "pro",
    "x-codex-primary-used-percent": "72",
    "x-codex-primary-window-minutes": "10080",
    "x-codex-primary-reset-at": "1790416878",
    "x-codex-primary-reset-after-seconds": "144545",
    "x-codex-secondary-used-percent": "0",
    "x-codex-secondary-window-minutes": "0",
    "x-codex-secondary-reset-at": "",
  });
  assert.deepEqual(limits, [
    {
      windowMinutes: 10080,
      usedPercent: 72,
      resetsAt: new Date(1790416878 * 1000).toISOString(),
    },
  ]);
});

await test("Claude unified limit headers parse as percentages", () => {
  const limits = parsePlanLimitHeaders({
    "Anthropic-Ratelimit-Unified-5h-Utilization": "0.41",
    "anthropic-ratelimit-unified-5h-reset": "1790416878",
  });
  assert.equal(limits.length, 1);
  assert.equal(limits[0]?.windowMinutes, 300);
  assert.ok(Math.abs((limits[0]?.usedPercent ?? 0) - 41) < 1e-9);
});

await test("responses without plan headers report nothing", () => {
  assert.deepEqual(parsePlanLimitHeaders({ "content-type": "text/event-stream" }), []);
});

await test("Antigravity agy usage JSON maps matching Gemini vs Claude/GPT quota windows", () => {
  const raw = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                window: "weekly",
                name: "Weekly Limit Remaining",
                remaining_fraction: 0.53,
                reset_time: "2026-12-19T22:02:13Z",
              },
              {
                window: "5h",
                name: "Five Hour Limit Remaining",
                remaining_fraction: 0.94,
                reset_time: "2026-12-15T10:19:58Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { window: "weekly", name: "Weekly Limit Remaining", remaining_fraction: 0.8 },
              { window: "5h", name: "Five Hour Limit Remaining", remaining_fraction: 0.9 },
            ],
          },
        ],
      },
    },
  });

  const geminiLimits = parseAgyUsageJsonToPlanLimits(raw, "gemini-4-neon");
  assert.deepEqual(geminiLimits, [
    { windowMinutes: 300, usedPercent: 6, resetsAt: "2026-12-15T10:19:58Z" },
    { windowMinutes: 10080, usedPercent: 47, resetsAt: "2026-12-19T22:02:13Z" },
  ]);

  const claudeLimits = parseAgyUsageJsonToPlanLimits(raw, "claude-opus-5-5");
  assert.deepEqual(claudeLimits, [
    { windowMinutes: 300, usedPercent: 10 },
    { windowMinutes: 10080, usedPercent: 20 },
  ]);
});

await test("Google AI Ultra 429 status maps to exhausted monthly plan limit", () => {
  const limits = parseGoogleAiUltraRateLimitStatus(
    429,
    { "Retry-After": "1800" },
    Date.parse("2026-12-15T05:00:00.000Z"),
    "2027-01-10T00:00:00.000Z",
  );
  assert.deepEqual(limits, [
    {
      windowMinutes: 30 * 24 * 60,
      usedPercent: 100,
      resetsAt: "2026-12-15T05:30:00.000Z",
    },
  ]);

  // When Google omits Retry-After, fall back to the configured renewal date.
  const fallbackLimits = parseGoogleAiUltraRateLimitStatus(
    429,
    {},
    Date.parse("2026-12-15T05:00:00.000Z"),
    "2027-01-10T00:00:00.000Z",
  );
  assert.deepEqual(fallbackLimits, [
    {
      windowMinutes: 30 * 24 * 60,
      usedPercent: 100,
      resetsAt: "2027-01-10T00:00:00.000Z",
    },
  ]);
  assert.deepEqual(parseGoogleAiUltraRateLimitStatus(200, {}), []);
});

await test("computeNextMonthlyRenewalIso handles short months, leap years, and rollover", () => {
  // Upcoming day in current month.
  assert.equal(
    computeNextMonthlyRenewalIso(20, Date.parse("2026-03-10T12:00:00.000Z")),
    "2026-03-20T00:00:00.000Z",
  );
  // Same day already passed midnight -> rolls to next month.
  assert.equal(
    computeNextMonthlyRenewalIso(10, Date.parse("2026-03-10T12:00:00.000Z")),
    "2026-04-10T00:00:00.000Z",
  );
  // Short month clamping: renewalDay 31 in Jan 31 -> Feb 28 (non-leap 2026).
  assert.equal(
    computeNextMonthlyRenewalIso(31, Date.parse("2026-01-31T01:00:00.000Z")),
    "2026-02-28T00:00:00.000Z",
  );
  // Leap year clamping: renewalDay 31 in Jan 31, 2028 -> Feb 29, 2028.
  assert.equal(
    computeNextMonthlyRenewalIso(31, Date.parse("2028-01-31T01:00:00.000Z")),
    "2028-02-29T00:00:00.000Z",
  );
  // 30-day month clamping: renewalDay 31 in Apr -> Apr 30.
  assert.equal(
    computeNextMonthlyRenewalIso(31, Date.parse("2026-04-05T00:00:00.000Z")),
    "2026-04-30T00:00:00.000Z",
  );
  // Year rollover: Dec -> Jan.
  assert.equal(
    computeNextMonthlyRenewalIso(5, Date.parse("2026-12-15T00:00:00.000Z")),
    "2027-01-05T00:00:00.000Z",
  );
  // Invalid values return undefined.
  assert.equal(computeNextMonthlyRenewalIso(0), undefined);
  assert.equal(computeNextMonthlyRenewalIso(32), undefined);
  assert.equal(computeNextMonthlyRenewalIso(15.5), undefined);
});

await test("readGoogleAiUltraHudConfig reads PI_HUD_CONFIG_PATH and resolves estimated renewal", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-hud-config-"));
  const hudPath = join(dir, "hud-config.json");
  await writeFile(
    hudPath,
    JSON.stringify({ googleAiUltra: { renewalDay: 28, status: "active" } }),
    "utf8",
  );
  const previous = process.env.PI_HUD_CONFIG_PATH;
  process.env.PI_HUD_CONFIG_PATH = hudPath;
  t.after(() => {
    if (previous === undefined) delete process.env.PI_HUD_CONFIG_PATH;
    else process.env.PI_HUD_CONFIG_PATH = previous;
  });

  assert.deepEqual(readGoogleAiUltraHudConfig(), { renewalDay: 28, status: "active" });
  assert.equal(
    resolveGoogleAiUltraEstimatedRenewalIso(undefined, Date.parse("2026-12-15T12:00:00.000Z")),
    "2026-12-28T00:00:00.000Z",
  );
});
