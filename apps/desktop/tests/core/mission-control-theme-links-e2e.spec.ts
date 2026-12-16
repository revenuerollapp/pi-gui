import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  desktopShortcut,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  seedNamedTextSessionFixture,
  selectSession,
} from "../helpers/electron-app";
import { expectExtensionViewReady } from "../helpers/desktop-extension-fixture";

const SCREENSHOT_DIR = process.env.PI_E2E_SCREENSHOT_DIR?.trim() || "";

interface ContrastResult {
  readonly label: string;
  readonly ratio: number;
  readonly fg: string;
  readonly bg: string;
}

async function measureContrast(page: Page, selectors: readonly { label: string; selector: string }[]): Promise<ContrastResult[]> {
  return page.evaluate((items) => {
    function parseRgb(str: string): [number, number, number, number] | null {
      const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i);
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
    }
    function effectiveBg(el: Element): [number, number, number] {
      let cur: Element | null = el;
      const layers: [number, number, number, number][] = [];
      while (cur) {
        const bg = parseRgb(getComputedStyle(cur).backgroundColor);
        if (bg && bg[3] > 0) {
          layers.push(bg);
          if (bg[3] >= 0.99) break;
        }
        cur = cur.parentElement;
      }
      let r = 255;
      let g = 255;
      let b = 255;
      for (let i = layers.length - 1; i >= 0; i--) {
        const [lr, lg, lb, la] = layers[i]!;
        r = lr * la + r * (1 - la);
        g = lg * la + g * (1 - la);
        b = lb * la + b * (1 - la);
      }
      return [r, g, b];
    }
    function luminance([r, g, b]: [number, number, number]): number {
      const ch = [r, g, b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
    }
    function contrast(a: [number, number, number], b: [number, number, number]): number {
      const l1 = luminance(a);
      const l2 = luminance(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    const out: { label: string; ratio: number; fg: string; bg: string }[] = [];
    for (const item of items) {
      const el = document.querySelector(item.selector);
      if (!el) continue;
      const cs = getComputedStyle(el);
      const fgParsed = parseRgb(cs.color);
      if (!fgParsed) continue;
      const bgRgb = effectiveBg(el);
      const fgRgb: [number, number, number] = [
        fgParsed[0] * fgParsed[3] + bgRgb[0] * (1 - fgParsed[3]),
        fgParsed[1] * fgParsed[3] + bgRgb[1] * (1 - fgParsed[3]),
        fgParsed[2] * fgParsed[3] + bgRgb[2] * (1 - fgParsed[3]),
      ];
      out.push({
        label: item.label,
        ratio: Number(contrast(fgRgb, bgRgb).toFixed(2)),
        fg: cs.color,
        bg: `rgb(${Math.round(bgRgb[0])}, ${Math.round(bgRgb[1])}, ${Math.round(bgRgb[2])})`,
      });
    }
    return out;
  }, [...selectors]);
}

function seedIsolatedOrchestratorDb(dbPath: string, workspacePath: string): void {
  const schemaPath = join(homedir(), ".pi-orchestrator", "schema.sql");
  const schema = readFileSync(schemaPath, "utf8");
  const sql = `${schema}\n
    INSERT INTO hosts (id, name, os, role, paths, last_seen)
    VALUES ('mac-local', 'Mac Mini', 'darwin', 'laptop', '{}', '2026-12-16T10:00:00Z');
    INSERT INTO projects (id, name, host_id, path, source)
    VALUES ('proj-1', 'e2e-ws', 'mac-local', '${workspacePath.replace(/'/g, "''")}', 'code_cli');
    INSERT INTO sessions (id, source, source_id, host_id, project_id, title, status, summary, started_at, updated_at)
    VALUES
      ('sess-claude-1', 'code_cli', 'c-1', 'mac-local', 'proj-1', 'Tie Design v3.5 Audit', 'idle',
       'Audited Tie v3.5 Instrument Sans tokens and Bone surfaces. Never expose sk-ant-api03-SECRETLEAKTEST9876543210 in batons.',
       '2026-12-16T08:00:00Z', '2026-12-16T09:00:00Z'),
      ('sess-codex-1', 'codex_cli', 'x-1', 'mac-local', 'proj-1', 'AWS Cost Optimization Relay', 'idle',
       'Identified $18k/mo Savings Plan opportunity across GCP and AWS workloads.',
       '2026-12-16T09:10:00Z', '2026-12-16T09:30:00Z');
  `;
  execFileSync("sqlite3", [dbPath], { input: sql, encoding: "utf8" });
}

test("isolated Desktop E2E: Tie v3.5 Light/Dark readability, Mission Control all tabs/buttons, and clickable artifact links", async () => {
  test.setTimeout(120_000);

  const userDataDir = await makeUserDataDir("pi-mc-links-e2e-");
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("mc-links-ws");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });

  // Symlink the real local-APFS pi-gui-hud extension into this isolated agentDir
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await symlink(
    join(homedir(), ".pi", "local-packages", "pi-gui-hud"),
    join(agentDir, "extensions", "pi-gui-hud"),
  );

  // Seed isolated configs & SQLite DB (never touches live user state)
  const hudConfigPath = join(agentDir, "hud-config.json");
  await writeFile(
    hudConfigPath,
    JSON.stringify({ googleAiUltra: { renewalDay: 28, status: "active" } }, null, 2),
    "utf8",
  );
  const failoverPath = join(agentDir, "smart-failover.json");
  await writeFile(
    failoverPath,
    JSON.stringify({ mode: "suggest", failoverThresholdPct: 20 }, null, 2),
    "utf8",
  );
  const orchDbPath = join(userDataDir, "pi_orchestrator.sqlite");
  seedIsolatedOrchestratorDb(orchDbPath, workspacePath);

  // Seed workspace files (markdown plan + HTML artifact) and external brain files
  await mkdir(join(workspacePath, "plans"), { recursive: true });
  await mkdir(join(workspacePath, "reports"), { recursive: true });
  await writeFile(
    join(workspacePath, "plans", "e2e-apfs-plan.md"),
    "# E2E APFS Plan Heading\n\nVerified workspace-relative markdown preview.\n",
    "utf8",
  );
  const htmlArtifactPath = join(workspacePath, "reports", "e2e-dashboard.html");
  await writeFile(
    htmlArtifactPath,
    "<!doctype html><html><body><h1>E2E Live HTML Artifact</h1><p>Rendered in side-pane.</p></body></html>",
    "utf8",
  );

  const externalDir = join(userDataDir, "external-brain");
  await mkdir(externalDir, { recursive: true });
  const externalPlanMd = join(externalDir, "post_reboot_apfs_plan.md");
  const externalDangerSh = join(externalDir, "danger.sh");
  await writeFile(externalPlanMd, "# External Brain Plan\n", "utf8");
  await writeFile(externalDangerSh, "#!/bin/sh\necho blocked\n", "utf8");

  const externalUrlLogPath = join(userDataDir, "external-urls.log");

  const assistantMarkdown = [
    "Links verification:",
    "- Workspace MD: [APFS Plan](./plans/e2e-apfs-plan.md)",
    `- Workspace HTML: [Live Dashboard](${pathToFileURL(htmlArtifactPath).toString()})`,
    `- External Brain MD: [Brain Plan](${pathToFileURL(externalPlanMd).toString()})`,
    `- Unsafe Script: [Danger Script](${pathToFileURL(externalDangerSh).toString()})`,
  ].join("\n");

  const session = await seedNamedTextSessionFixture(agentDir, workspacePath, {
    title: "Mission Control & Artifact Links E2E",
    userText: "Show plans and open Mission Control",
    assistantText: assistantMarkdown,
  });

  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    testMode: "background",
    envOverrides: {
      PI_HUD_CONFIG: hudConfigPath,
      PI_HUD_CONFIG_PATH: hudConfigPath,
      PI_SMART_FAILOVER_CONFIG: failoverPath,
      PI_ORCHESTRATOR_DB: orchDbPath,
      PI_APP_EXTERNAL_URL_LOG: externalUrlLogPath,
    },
  });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  try {
    const window = await harness.firstWindow();
    window.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    window.on("pageerror", (err) => pageErrors.push(String(err)));

    await selectSession(window, session.title);
    await expect(window.getByText("Links verification:")).toBeVisible({ timeout: 20_000 });

    // 1. Apply Tie v3.5 Light via real Settings -> Appearance UI & verify WCAG readability
    await window.keyboard.press(desktopShortcut(","));
    await expect(window.getByTestId("settings-surface")).toBeVisible();
    await window.getByRole("button", { name: "Appearance", exact: true }).click();
    await window.getByRole("radio", { name: "Light", exact: true }).click();
    await window.getByLabel("Color preset").selectOption({ label: "Tie v3.5" });
    await expect(window.locator("html")).toHaveAttribute("data-theme-preset", "tie");
    await expect.poll(async () => (await getDesktopState(window)).themeMode).toBe("light");
    await window.keyboard.press("Escape");
    await expect(window.getByTestId("settings-surface")).toHaveCount(0);

    const lightFont = await window.evaluate(() =>
      getComputedStyle(document.documentElement).getPropertyValue("--font-ui").trim(),
    );
    expect(lightFont).toContain("Instrument Sans");

    const lightContrast = await measureContrast(window, [
      { label: "message-body", selector: ".message__content p" },
      { label: "sidebar-item", selector: ".sidebar" },
      { label: "composer", selector: ".composer" },
    ]);
    for (const item of lightContrast) {
      expect(item.ratio, `Tie v3.5 Light contrast for ${item.label} (${item.fg} on ${item.bg})`).toBeGreaterThanOrEqual(4.5);
    }

    // 2. Open Mission Control via Extension views chooser & exercise all tabs/buttons
    const workbench = window.getByTestId("workbench");
    if (!(await workbench.isVisible())) {
      await window.getByTestId("toggle-side-panel").click();
    }
    const mcTab = workbench.getByRole("tab", { name: /Mission Control/i });
    if (await mcTab.count()) {
      await mcTab.click();
    } else {
      const chooser = window.getByTestId("workbench-chooser");
      if (!(await chooser.isVisible())) {
        await window.getByTestId("workbench-add-tab").click();
      }
      await expect(chooser.getByText("Extension views")).toBeVisible({ timeout: 15_000 });
      const mcButton = chooser.getByRole("button", { name: /Mission Control/i });
      await expect(mcButton).toBeVisible({ timeout: 15_000 });
      await mcButton.click();
    }

    await expectExtensionViewReady(window);
    const frame = window.frameLocator('[data-testid="extension-view-frame"]');
    await expect(frame.locator(".hud-header")).toBeVisible({ timeout: 15_000 });

    if (SCREENSHOT_DIR) {
      await window.screenshot({ path: join(SCREENSHOT_DIR, "desktop-tie-v35-light-mc.png") });
    }

    // Exercise Limits tab: Failover Policy mode buttons + Ultra renewal day + Probe + Refresh
    await frame.locator('button.tab[data-tab="limits"]').click();
    await expect(frame.locator('button[data-failover-mode="auto"]')).toBeVisible({ timeout: 10_000 });
    await frame.locator('button[data-failover-mode="auto"]').click();
    await expect(frame.locator('button[data-failover-mode="auto"]')).toHaveClass(/active/);

    // Verify smart-failover.json persisted mode: "auto"
    const savedFailover = JSON.parse(await readFile(failoverPath, "utf8")) as { mode?: string };
    expect(savedFailover.mode).toBe("auto");

    // Verify Google AI Ultra renewal selector & Probe button
    await expect(frame.locator('select[data-action="select-ultra-renewal"]')).toBeVisible();
    await frame.locator('select[data-action="select-ultra-renewal"]').selectOption("15");
    await frame.locator('button[data-action="probe-ultra"]').click();
    await frame.locator('button[data-action="refresh-limits"]').click();

    // Exercise Handoff tab: cross-account SQLite search + select + Compile Baton (<4KB + secret redaction)
    await frame.locator('button.tab[data-tab="handoff"]').click();
    await expect(frame.locator("#handoff-search-input")).toBeVisible({ timeout: 10_000 });
    await frame.locator("#handoff-search-input").fill("Tie");
    await frame.locator('button[data-action="handoff-search"]').click();
    const firstRow = frame.locator("tr[data-toggle-handoff-session]").first();
    await expect(firstRow).toBeVisible({ timeout: 10_000 });
    await firstRow.click();
    await frame.locator("#handoff-goal-input").fill("Continue Tie v3.5 rollout without leaking keys");
    await frame.locator('button[data-action="handoff-compile"]').click();
    const batonPreview = frame.locator("#handoff-baton-preview");
    await expect(batonPreview).toBeVisible({ timeout: 10_000 });
    const batonText = await batonPreview.inputValue();
    expect(batonText.length).toBeGreaterThan(20);
    expect(Buffer.byteLength(batonText, "utf8")).toBeLessThan(4096);
    expect(batonText).not.toContain("SECRETLEAKTEST9876543210");

    // Click through all remaining Mission Control tabs cleanly
    for (const tabId of ["tasks", "chat", "activity", "files", "plans", "context", "orchestrator"]) {
      const tabBtn: Locator = frame.locator(`button.tab[data-tab="${tabId}"]`);
      if (await tabBtn.count()) {
        await tabBtn.click();
        await expect(tabBtn).toHaveClass(/active/);
      }
    }

    // Switch back to Limits tab and test Tie v3.5 Dark via real Settings -> Appearance UI + WCAG contrast + screenshot
    await frame.locator('button.tab[data-tab="limits"]').click();
    await window.getByText("Links verification:").click();
    await window.keyboard.press(desktopShortcut(","));
    await expect(window.getByTestId("settings-surface")).toBeVisible();
    await window.getByRole("button", { name: "Appearance", exact: true }).click();
    await window.getByRole("radio", { name: "Dark", exact: true }).click();
    await expect.poll(async () => (await getDesktopState(window)).themeMode).toBe("dark");
    await window.keyboard.press("Escape");
    await expect(window.getByTestId("settings-surface")).toHaveCount(0);

    const darkContrast = await measureContrast(window, [
      { label: "message-body", selector: ".message__content p" },
      { label: "sidebar-item", selector: ".sidebar" },
      { label: "composer", selector: ".composer" },
    ]);
    for (const item of darkContrast) {
      expect(item.ratio, `Tie v3.5 Dark contrast for ${item.label} (${item.fg} on ${item.bg})`).toBeGreaterThanOrEqual(4.5);
    }

    if (SCREENSHOT_DIR) {
      await window.screenshot({ path: join(SCREENSHOT_DIR, "desktop-tie-v35-dark-mc.png") });
    }

    // Verify Mission Control iframe itself maintains WCAG contrast in Dark mode (guards against light-card regression)
    const mcIframeEl = await window.locator('[data-testid="extension-view-frame"]').elementHandle();
    const mcFrame = mcIframeEl ? await mcIframeEl.contentFrame() : null;
    expect(mcFrame).not.toBeNull();
    if (mcFrame) {
      const darkHudContrast = await mcFrame.evaluate(() => {
        function parseRgb(str: string): [number, number, number, number] | null {
          const m = str.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i);
          if (!m) return null;
          return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
        }
        function effectiveBg(el: Element): [number, number, number] {
          let cur: Element | null = el;
          const layers: [number, number, number, number][] = [];
          while (cur) {
            const bg = parseRgb(getComputedStyle(cur).backgroundColor);
            if (bg && bg[3] > 0) {
              layers.push(bg);
              if (bg[3] >= 0.99) break;
            }
            cur = cur.parentElement;
          }
          let r = 24, g = 24, b = 26;
          for (let i = layers.length - 1; i >= 0; i--) {
            const [lr, lg, lb, la] = layers[i]!;
            r = lr * la + r * (1 - la);
            g = lg * la + g * (1 - la);
            b = lb * la + b * (1 - la);
          }
          return [r, g, b];
        }
        function lum([r, g, b]: [number, number, number]): number {
          const c = [r, g, b].map((v) => {
            const s = v / 255;
            return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
          });
          return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
        }
        const results: { sel: string; ratio: number; bg: string; fg: string }[] = [];
        for (const sel of [".card", ".tab.active", ".btn"]) {
          const el = document.querySelector(sel);
          if (!el) continue;
          const cs = getComputedStyle(el);
          const fg = parseRgb(cs.color);
          if (!fg) continue;
          const bg = effectiveBg(el);
          const fgRgb: [number, number, number] = [
            fg[0] * fg[3] + bg[0] * (1 - fg[3]),
            fg[1] * fg[3] + bg[1] * (1 - fg[3]),
            fg[2] * fg[3] + bg[2] * (1 - fg[3]),
          ];
          const l1 = lum(fgRgb);
          const l2 = lum(bg);
          results.push({
            sel,
            ratio: Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2)),
            fg: cs.color,
            bg: `rgb(${Math.round(bg[0])},${Math.round(bg[1])},${Math.round(bg[2])})`,
          });
        }
        return results;
      });
      for (const r of darkHudContrast) {
        expect(r.ratio, `Dark Mission Control contrast for ${r.sel} (${r.fg} on ${r.bg})`).toBeGreaterThanOrEqual(4.5);
      }
    }

    // 3. Test Clickable Artifact & Markdown Links (workspace MD, workspace file:// HTML, external MD, blocked .sh)
    const mdLink = window.getByRole("button", { name: "APFS Plan" });
    await expect(mdLink).toBeVisible();
    await mdLink.click();
    await expect(window.getByText("E2E APFS Plan Heading")).toBeVisible({ timeout: 10_000 });

    const htmlLink = window.getByRole("button", { name: "Live Dashboard" });
    await expect(htmlLink).toBeVisible();
    await htmlLink.click();
    const artifactFrame = window.locator(".file-editor__artifact-frame");
    await expect(artifactFrame).toBeVisible({ timeout: 10_000 });
    await expect(artifactFrame).toHaveAttribute("srcdoc", /E2E Live HTML Artifact/);

    if (SCREENSHOT_DIR) {
      await window.screenshot({ path: join(SCREENSHOT_DIR, "desktop-clickable-artifact-preview.png") });
    }

    // External brain MD link opens cleanly via openExternalFileUrl (logged to externalUrlLogPath)
    const brainLink = window.getByRole("link", { name: "Brain Plan" });
    await expect(brainLink).toBeVisible();
    await brainLink.click();
    await expect
      .poll(async () => {
        try {
          return await readFile(externalUrlLogPath, "utf8");
        } catch {
          return "";
        }
      })
      .toContain(externalPlanMd);

    // Unsafe external .sh link is strictly blocked
    const dangerLink = window.getByRole("link", { name: "Danger Script" });
    await expect(dangerLink).toBeVisible();
    await dangerLink.click();
    await window.waitForTimeout(400);
    const logAfterDanger = await readFile(externalUrlLogPath, "utf8");
    expect(logAfterDanger).not.toContain(externalDangerSh);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors.filter((e) => !e.includes("favicon"))).toEqual([]);
  } finally {
    await harness.close();
  }
});
