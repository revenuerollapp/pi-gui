import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import type { WorkspaceRecord } from "../../contracts/desktop-state";
import {
  extractSearchableTranscriptText,
  extractSnippet,
  ThreadSearchIndex,
} from "../../electron/conversation/thread-search-index";

const execFileAsync = promisify(execFile);

test("extractSearchableTranscriptText extracts user and assistant messages only", () => {
  const jsonl = [
    JSON.stringify({ type: "session", id: "s1" }),
    JSON.stringify({ type: "message", message: { role: "user", content: "Investigate BigDBM 500s" } }),
    JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Found 78.8% fast-fail 500s on /GetDataBy/IP" }],
      },
    }),
    JSON.stringify({
      type: "message",
      message: { role: "toolResult", content: [{ type: "text", text: "huge tool blob" }] },
    }),
  ].join("\n");

  const text = extractSearchableTranscriptText(jsonl);
  expect(text).toContain("Investigate BigDBM 500s");
  expect(text).toContain("Found 78.8% fast-fail 500s");
  expect(text).not.toContain("huge tool blob");
});

test("extractSnippet centers around match with ellipses", () => {
  const text = `${"a".repeat(80)} TARGET_TOKEN ${"b".repeat(80)}`;
  const snippet = extractSnippet(text, 81, "TARGET_TOKEN".length);
  expect(snippet.startsWith("…")).toBe(true);
  expect(snippet.endsWith("…")).toBe(true);
  expect(snippet).toContain("TARGET_TOKEN");
});

test("ThreadSearchIndex searches Pi transcripts, archived toggle, and Claude/Codex scheduled sqlite", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-thread-search-"));
  try {
    const agentDir = join(root, "agent");
    const sessDir = join(agentDir, "sessions", "--tmp-ws--");
    await mkdir(sessDir, { recursive: true });

    await writeFile(
      join(sessDir, "2026-12-14T10-00-00-000Z_sess-1.jsonl"),
      [
        JSON.stringify({ type: "message", message: { role: "user", content: "Check Aperture key" } }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", content: "Verified Tailscale Aperture rollout on tie-vps." },
        }),
      ].join("\n"),
    );

    const dbPath = join(root, "pi_orchestrator.sqlite");
    await execFileAsync("sqlite3", [
      dbPath,
      [
        "CREATE TABLE sessions (id TEXT, source TEXT, title TEXT, summary TEXT, tags TEXT, local_path TEXT, updated_at TEXT, started_at TEXT, status TEXT);",
        `INSERT INTO sessions VALUES ('c1', 'cowork', 'Recruiting: weekly role-context refresh', 'Refreshed Drive and Slack queues', '["scheduled"]', '', '2026-12-14T18:00:00Z', '2026-12-14T18:00:00Z', 'active');`,
        `INSERT INTO sessions VALUES ('x1', 'codex_desktop', 'SLA Tickets PR Sweep', 'Reviewed 244 PRs across 42 repos', '[]', '', '2026-12-14T17:00:00Z', '2026-12-14T17:00:00Z', 'active');`,
      ].join(" "),
    ]);

    const workspaces: WorkspaceRecord[] = [
      {
        id: "ws-1",
        name: "PI Orchestration",
        path: "/tmp/ws",
        lastOpenedAt: "2026-12-14T19:00:00Z",
        kind: "primary",
        sessions: [
          {
            id: "sess-1",
            title: "Vague First Prompt",
            status: "idle",
            updatedAt: "2026-12-14T19:00:00Z",
          } as WorkspaceRecord["sessions"][number],
          {
            id: "sess-archived",
            title: "Archived Aperture Notes",
            status: "idle",
            updatedAt: "2026-12-10T19:00:00Z",
            archivedAt: "2026-12-11T00:00:00Z",
          } as WorkspaceRecord["sessions"][number],
        ],
      },
    ];

    const index = new ThreadSearchIndex({ agentDir, orchestratorDbPath: dbPath });

    // Content match inside Pi transcript (hiding archived by default)
    const apertureMatches = await index.search(workspaces, "Aperture", { includeArchived: false });
    expect(apertureMatches.map((m) => m.sessionId)).toEqual(["sess-1"]);
    expect(apertureMatches[0]?.matchSource).toBe("content");
    expect(apertureMatches[0]?.snippet).toContain("Aperture");

    // Archived toggle reveals archived match
    const withArchived = await index.search(workspaces, "Aperture", { includeArchived: true });
    expect(withArchived.map((m) => m.sessionId)).toContain("sess-archived");

    // Scheduled-only browsing with empty query finds Claude scheduled run
    const scheduled = await index.search(workspaces, "", { scheduledOnly: true });
    expect(scheduled.length).toBe(1);
    expect(scheduled[0]?.source).toBe("claude");
    expect(scheduled[0]?.isScheduled).toBe(true);
    expect(scheduled[0]?.title).toContain("Recruiting");

    // Codex search finds Codex session
    const codex = await index.search(workspaces, "244 PRs", { sources: ["codex"] });
    expect(codex.length).toBe(1);
    expect(codex[0]?.source).toBe("codex");
    expect(codex[0]?.matchSource).toBe("content");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
