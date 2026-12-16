import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { buildMultiPoolQuotaSnapshot } from "../../electron/platform/multi-pool-quota";
import { buildPiWebSessionUrl, openExternalUrlOrLog } from "../../electron/platform/pi-web-link";
import { renderMermaidModel } from "../../src/features/conversation/mermaid-renderer";

test("buildMultiPoolQuotaSnapshot aggregates Antigravity, Google AI Ultra renewal, and secondary pools", () => {
  const agyJson = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                window: "5h",
                name: "Five Hour Limit Remaining",
                remaining_fraction: 0.92,
                reset_time: "2026-12-16T02:00:00Z",
              },
              {
                window: "weekly",
                name: "Weekly Limit Remaining",
                remaining_fraction: 0.64,
                reset_time: "2026-12-20T00:00:00Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { window: "5h", name: "Five Hour Limit Remaining", remaining_fraction: 0.85 },
            ],
          },
        ],
      },
    },
  });

  const snapshot = buildMultiPoolQuotaSnapshot({
    nowMs: Date.parse("2026-12-15T20:00:00.000Z"),
    agyUsageJson: agyJson,
    googleAiUltraConfig: { renewalDay: 25, status: "active" },
    hasClaudeLocalDir: true,
    hasCodexDir: true,
    litellmConfigured: true,
  });

  const agy = snapshot.pools.find((pool) => pool.id === "antigravity");
  expect(agy?.status).toBe("ok");
  expect(agy?.summary).toBe("AGY 92%");
  expect(agy?.windows).toHaveLength(2);

  const ultra = snapshot.pools.find((pool) => pool.id === "google-ai-ultra");
  expect(ultra?.status).toBe("ok");
  expect(ultra?.summary).toBe("Ultra Active");
  expect(ultra?.resetsAt).toBe("2026-12-25T00:00:00.000Z");

  expect(snapshot.pools.find((pool) => pool.id === "claude-local")?.status).toBe("ok");
  expect(snapshot.pools.find((pool) => pool.id === "codex")?.status).toBe("ok");
  expect(snapshot.pools.find((pool) => pool.id === "litellm")?.status).toBe("ok");
});

test("buildMultiPoolQuotaSnapshot marks Google AI Ultra exhausted when session reports 100% usage", () => {
  const snapshot = buildMultiPoolQuotaSnapshot({
    nowMs: Date.parse("2026-12-15T20:00:00.000Z"),
    googleAiUltraConfig: { renewalDay: 25, status: "active" },
    sessionUsages: [
      {
        cache: {},
        totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        subscription: true,
        planLimits: {
          provider: "google-ai-ultra",
          reportedAt: "2026-12-15T19:59:00.000Z",
          limits: [{ windowMinutes: 30 * 24 * 60, usedPercent: 100 }],
        },
      },
    ],
  });

  const ultra = snapshot.pools.find((pool) => pool.id === "google-ai-ultra");
  expect(ultra?.status).toBe("exhausted");
  expect(ultra?.summary).toBe("Ultra Exhausted");
  expect(ultra?.resetsAt).toBe("2026-12-25T00:00:00.000Z");
});

test("renderMermaidModel renders flowchart, sequence, state, and fallback offline", () => {
  const flow = renderMermaidModel(
    "flowchart LR\n  A[Prompt] -->|route| B{Pool Check}\n  B --> C([Antigravity])\n  B -.-> D((Ultra))",
  );
  expect(flow.kind).toBe("flowchart");
  expect(flow.nodes).toHaveLength(4);
  expect(flow.edges).toHaveLength(3);
  expect(flow.edges[0]?.label).toBe("route");

  const seq = renderMermaidModel(
    "sequenceDiagram\n  participant UI as Pi Desktop\n  participant Main as Electron Main\n  UI->>Main: refreshMultiPoolQuota\n  Main-->>UI: snapshot",
  );
  expect(seq.kind).toBe("sequence");
  expect(seq.lifelines).toHaveLength(2);
  expect(seq.edges).toHaveLength(2);

  const state = renderMermaidModel(
    "stateDiagram-v2\n  [*] --> Active\n  Active --> Exhausted : 429\n  Exhausted --> [*]",
  );
  expect(state.kind).toBe("state");
  expect(state.nodes.some((node) => node.shape === "start")).toBe(true);
  expect(state.nodes.some((node) => node.shape === "end")).toBe(true);

  const fallback = renderMermaidModel('pie title Pets\n  "Dogs" : 386');
  expect(fallback.kind).toBe("fallback");
  expect(fallback.fallbackMessage).toContain("pie title Pets");
});

test("buildPiWebSessionUrl and openExternalUrlOrLog build deep links and log without browser popups", async () => {
  expect(buildPiWebSessionUrl("sess-123", "http://127.0.0.1:8504/")).toBe(
    "http://127.0.0.1:8504/?session=sess-123",
  );
  expect(buildPiWebSessionUrl("sess/with spaces", "https://pi.example.com")).toBe(
    "https://pi.example.com/?session=sess%2Fwith+spaces",
  );

  const tempDir = await mkdtemp(join(tmpdir(), "pi-web-link-test-"));
  const logPath = join(tempDir, "external-urls.log");
  let openedExternally = false;
  await openExternalUrlOrLog(
    "http://127.0.0.1:8504/?session=sess-123",
    async () => {
      openedExternally = true;
    },
    logPath,
  );
  expect(openedExternally).toBe(false);
  const logged = (await readFile(logPath, "utf8")).trim();
  expect(logged).toBe("http://127.0.0.1:8504/?session=sess-123");
});
