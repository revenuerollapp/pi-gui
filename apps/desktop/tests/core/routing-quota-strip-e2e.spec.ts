import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { computeNextMonthlyRenewalIso } from "@pi-gui/pi-sdk-driver/session-usage";
import {
  desktopShortcut,
  emitTestSessionEvents,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  seedNamedTextSessionFixture,
  selectSession,
  selectSidePanel,
} from "../helpers/electron-app";

test("quota strip, Ultra renewal ContextMeter, Tie v3.5 theme, Mermaid SVG, artifact PDF/Browser, and Open in Pi Web work end-to-end", async () => {
  test.setTimeout(90_000);
  const userDataDir = await makeUserDataDir("pi-best-in-class-e2e-");
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("best-in-class-ws");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });

  const hudConfigPath = join(userDataDir, "hud-config.json");
  const renewalDay = 28;
  await writeFile(
    hudConfigPath,
    JSON.stringify({ googleAiUltra: { renewalDay, status: "active" } }),
    "utf8",
  );

  const externalUrlLogPath = join(userDataDir, "external-urls.log");
  const piWebBaseUrl = "http://127.0.0.1:8504";
  const mockAgyUsageJson = JSON.stringify({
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
                remaining_fraction: 0.91,
                reset_time: new Date(Date.now() + 2 * 3600_000).toISOString(),
              },
              {
                window: "weekly",
                name: "Weekly Limit Remaining",
                remaining_fraction: 0.68,
                reset_time: new Date(Date.now() + 4 * 86400_000).toISOString(),
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                window: "5h",
                name: "Five Hour Limit Remaining",
                remaining_fraction: 0.84,
              },
            ],
          },
        ],
      },
    },
  });

  await writeFile(
    join(workspacePath, "report.html"),
    "<!doctype html><html><body><h1>Tie v3.5 Artifact Report</h1><p>Export PDF verification</p></body></html>\n",
    "utf8",
  );

  const mermaidMarkdown = [
    "Here is the routing flow:",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[Prompt] -->|route| B{Quota Pool}",
    "  B --> C([Antigravity])",
    "  B --> D([AI Ultra])",
    "```",
  ].join("\n");

  const seeded = await seedNamedTextSessionFixture(agentDir, workspacePath, {
    title: "Best-in-Class Verification Thread",
    userText: "Show routing diagram",
    assistantText: mermaidMarkdown,
  });

  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    testMode: "background",
    scrubProviderEnv: true,
    envOverrides: {
      PI_HUD_CONFIG_PATH: hudConfigPath,
      PI_APP_AGY_USAGE_JSON: mockAgyUsageJson,
      PI_WEB_URL: piWebBaseUrl,
      PI_APP_EXTERNAL_URL_LOG: externalUrlLogPath,
    },
  });

  try {
    const window = await harness.firstWindow();
    await selectSession(window, "Best-in-Class Verification Thread");

    // 1. Verify always-visible Multi-Pool Quota Strip & popover
    const quotaStrip = window.getByTestId("quota-strip");
    await expect(quotaStrip).toBeVisible();
    await expect(quotaStrip).toContainText("AGY 91%");
    await expect(quotaStrip).toContainText("Ultra Active");

    await quotaStrip.locator(".quota-strip__trigger").click();
    const popover = window.getByTestId("quota-strip-popover");
    await expect(popover).toBeVisible();
    await expect(popover).toContainText("Antigravity");
    await expect(popover).toContainText("Google AI Ultra");
    await expect(popover).toContainText("resets in");
    await quotaStrip.locator(".quota-strip__trigger").click();

    // 2. Emit Google AI Ultra 429 usage snapshot with computed renewal date and verify ContextMeter
    const state = await getDesktopState(window);
    const activeWorkspace = state.workspaces.find((ws) =>
      ws.sessions.some((session) => session.id === seeded.sessionId),
    );
    expect(activeWorkspace).toBeTruthy();

    const expectedRenewalIso = computeNextMonthlyRenewalIso(renewalDay);
    expect(expectedRenewalIso).toBeTruthy();

    await emitTestSessionEvents(harness, [
      {
        type: "sessionUpdated",
        sessionRef: {
          workspaceId: activeWorkspace!.id,
          sessionId: seeded.sessionId,
        },
        timestamp: new Date().toISOString(),
        snapshot: {
          ref: {
            workspaceId: activeWorkspace!.id,
            sessionId: seeded.sessionId,
          },
          title: "Best-in-Class Verification Thread",
          status: "idle",
          updatedAt: new Date().toISOString(),
          preview: "Here is the routing flow",
          config: { provider: "google-ai-ultra", modelId: "claude-opus-4-6" },
          usage: {
            context: { tokens: 12_000, contextWindow: 200_000, compactAtTokens: 184_000 },
            cache: {},
            totals: { input: 8_000, output: 4_000, cacheRead: 0, cacheWrite: 0, cost: 0 },
            subscription: true,
            planLimits: {
              provider: "google-ai-ultra",
              reportedAt: new Date().toISOString(),
              limits: [
                {
                  windowMinutes: 30 * 24 * 60,
                  usedPercent: 100,
                  resetsAt: expectedRenewalIso,
                },
              ],
            },
          },
        },
      },
    ]);

    const contextRing = window.locator(".context-meter__ring");
    await expect(contextRing).toBeVisible();
    await contextRing.hover();
    const contextCard = window.locator(".context-meter__card");
    await expect(contextCard).toBeVisible();
    await expect(contextCard).toContainText("100% of monthly limit");
    await expect(contextCard).toContainText("resets in");
    await expect(quotaStrip).toContainText("Ultra Exhausted");

    // 3. Verify inline offline Mermaid SVG diagram & Source toggle
    const mermaidDiagram = window.getByTestId("mermaid-diagram");
    await expect(mermaidDiagram).toBeVisible();
    await expect(mermaidDiagram.locator("svg")).toBeVisible();
    await expect(mermaidDiagram).toContainText("Quota Pool");

    const sourceToggle = mermaidDiagram.getByTestId("mermaid-source-toggle");
    await sourceToggle.click();
    await expect(mermaidDiagram.getByTestId("mermaid-source")).toContainText("flowchart LR");
    await expect(mermaidDiagram.locator("svg")).toHaveCount(0);
    await sourceToggle.click();
    await expect(mermaidDiagram.locator("svg")).toBeVisible();

    // 4. Verify One-Click "Open in Pi Web" deep link logs exact URL without popping browser
    const piWebButton = window.getByTestId("open-in-pi-web");
    await expect(piWebButton).toBeVisible();
    await piWebButton.click();
    await expect
      .poll(async () => (await readFile(externalUrlLogPath, "utf8").catch(() => "")).trim())
      .toContain(`${piWebBaseUrl}/?session=${encodeURIComponent(seeded.sessionId)}`);

    // 5. Verify Artifact Preview Actions: Open in Browser & Export PDF
    await selectSidePanel(window, "Files");
    const tree = window.getByTestId("file-workbench-tree");
    await tree.locator('.file-workbench__tree-row--file[data-file-path="report.html"]').click();
    await expect(window.getByTestId("file-workbench-artifact-preview")).toBeVisible();

    const openBrowserBtn = window.getByTestId("artifact-open-browser");
    const exportPdfBtn = window.getByTestId("artifact-export-pdf");
    await expect(openBrowserBtn).toBeVisible();
    await expect(exportPdfBtn).toBeVisible();

    await openBrowserBtn.click();
    const expectedHtmlUrl = pathToFileURL(
      await realpath(join(workspacePath, "report.html")),
    ).toString();
    await expect
      .poll(async () => (await readFile(externalUrlLogPath, "utf8").catch(() => "")).trim())
      .toContain(expectedHtmlUrl);

    await exportPdfBtn.click();
    await expect(window.getByTestId("artifact-export-status")).toContainText("Exported report.pdf");
    const pdfBytes = await readFile(join(workspacePath, "report.pdf"));
    expect(pdfBytes.subarray(0, 5).toString("ascii")).toBe("%PDF-");

    // 6. Verify Tie v3.5 Theme Preset in Settings -> Appearance
    await window.keyboard.press(desktopShortcut(","));
    await expect(window.getByTestId("settings-surface")).toBeVisible();
    await window.getByRole("button", { name: "Appearance", exact: true }).click();
    await window.getByRole("radio", { name: "Light", exact: true }).click();
    await window.getByLabel("Color preset").selectOption({ label: "Tie v3.5" });

    await expect.poll(async () => (await getDesktopState(window)).themePresetId).toBe("tie");
    await expect
      .poll(() =>
        window.evaluate(() => ({
          preset: document.documentElement.dataset.themePreset,
          accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
          fontUi: getComputedStyle(document.documentElement).getPropertyValue("--font-ui").trim(),
        })),
      )
      .toEqual({
        preset: "tie",
        accent: "#1e00d7",
        fontUi: expect.stringContaining("Instrument Sans"),
      });
  } finally {
    await harness.close();
  }
});
