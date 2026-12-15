import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  seedAgentDir,
  seedNamedTextSessionFixture,
  selectSession,
  selectSidePanel,
} from "../helpers/electron-app";

test("mirrored pi-web subsession nests under its parent without ui-state orchestrationChildren, and HTML/SVG artifacts render live previews", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir("pi-subsession-artifact-e2e-");
  const agentDir = join(userDataDir, "agent");
  const workspacePath = await makeWorkspace("subsession-artifact-ws");
  await seedAgentDir(agentDir, { withOpenAiAuth: false, withDefaultModel: false });

  await writeFile(
    join(workspacePath, "report.html"),
    "<!doctype html><html><body><h1>Live Artifact Report</h1><p>Antigravity + AI Ultra</p></body></html>\n",
    "utf8",
  );
  await writeFile(
    join(workspacePath, "diagram.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#1E00D7"/></svg>\n',
    "utf8",
  );

  const parent = await seedNamedTextSessionFixture(agentDir, workspacePath, {
    title: "Parent Orchestrator",
    userText: "Run delegated Claude analysis",
    assistantText: "Delegated to worker",
  });
  const child = await seedNamedTextSessionFixture(agentDir, workspacePath, {
    title: "[Claude] Delegated Worker",
    userText: "Analyze deliverability runs",
    assistantText: "Worker findings ready",
  });

  // Inject pi-web.subsession.spawned into the child JSONL (matching sync-pi-projects.mjs & PI WEB)
  const sessionFiles = await readdir(join(agentDir, "sessions"), { recursive: true });
  const childFileRel = sessionFiles.find(
    (file) => typeof file === "string" && file.endsWith(".jsonl") && file.includes(child.sessionId),
  );
  const parentFileRel = sessionFiles.find(
    (file) =>
      typeof file === "string" && file.endsWith(".jsonl") && file.includes(parent.sessionId),
  );
  if (!childFileRel || !parentFileRel) throw new Error("Missing seeded session JSONL files");

  const childFilePath = join(agentDir, "sessions", childFileRel);
  const parentFilePath = join(agentDir, "sessions", parentFileRel);
  const childLines = (await readFile(childFilePath, "utf8")).trim().split("\n");
  const childHeader = JSON.parse(childLines[0]!) as Record<string, unknown>;
  childHeader.parentSession = parentFilePath;
  const spawnedMarker = JSON.stringify({
    type: "custom",
    customType: "pi-web.subsession.spawned",
    data: {
      version: 1,
      spawnedBySessionId: parent.sessionId,
      spawnedSessionId: child.sessionId,
      delegatedSource: "code_cli",
    },
    id: "subsession-link-1",
    parentId: null,
    timestamp: new Date().toISOString(),
  });
  await writeFile(
    childFilePath,
    `${[JSON.stringify(childHeader), spawnedMarker, ...childLines.slice(1)].join("\n")}\n`,
    "utf8",
  );

  const harness = await launchDesktop(userDataDir, {
    agentDir,
    initialWorkspaces: [workspacePath],
    testMode: "background",
    scrubProviderEnv: true,
  });

  try {
    const window = await harness.firstWindow();

    // 1. Verify external pi-web subsession nests under its parent automatically
    const group = window.getByRole("group", {
      name: "Children of Parent Orchestrator",
      exact: true,
    });
    await expect(group.locator(".session-row")).toHaveCount(1);
    await expect(group).toContainText("[Claude] Delegated Worker");

    await selectSession(window, "[Claude] Delegated Worker");
    await expect(window.locator(".canvas--thread")).toContainText("Worker findings ready");

    // 2. Verify HTML & SVG artifacts open in sandboxed live preview and toggle to Source
    await selectSidePanel(window, "Files");
    const tree = window.getByTestId("file-workbench-tree");
    await tree.locator('.file-workbench__tree-row--file[data-file-path="report.html"]').click();
    const htmlFrame = window.getByTestId("file-workbench-artifact-preview");
    await expect(htmlFrame).toBeVisible();
    await expect(htmlFrame).toHaveAttribute("sandbox", "allow-scripts");

    await window.getByRole("button", { name: "Source" }).click();
    await expect(window.getByTestId("file-workbench-artifact-preview")).toHaveCount(0);
    await expect(window.getByTestId("file-editor")).toContainText("Live Artifact Report");

    await tree.locator('.file-workbench__tree-row--file[data-file-path="diagram.svg"]').click();
    await expect(window.getByTestId("file-workbench-artifact-preview")).toBeVisible();
  } finally {
    await harness.close();
  }
});
