import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { SessionCatalogEntry } from "@pi-gui/catalogs";
import {
  ExternalSubsessionLinkScanner,
  mergeChildThreadLinks,
  parsePiWebSubsessionLinkFromText,
} from "../../electron/orchestration/subsession-links";

test("parsePiWebSubsessionLinkFromText extracts pi-web.subsession.spawned parent/child ids", () => {
  const raw = [
    JSON.stringify({ type: "session", version: 3, id: "child-1", cwd: "/tmp/ws" }),
    JSON.stringify({
      type: "custom",
      customType: "pi-web.subsession.spawned",
      data: { spawnedBySessionId: "parent-1", spawnedSessionId: "child-1" },
    }),
  ].join("\n");

  expect(parsePiWebSubsessionLinkFromText(raw)).toEqual({
    parentSessionId: "parent-1",
    childSessionId: "child-1",
  });
});

test("ExternalSubsessionLinkScanner discovers nested pi-web subsessions and merges without duplicating orchestration links", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-gui-subsession-links-"));
  try {
    const parentFile = join(dir, "parent.jsonl");
    const childFile = join(dir, "child.jsonl");
    await writeFile(
      parentFile,
      `${JSON.stringify({ type: "session", version: 3, id: "parent-1", cwd: dir })}\n`,
      "utf8",
    );
    await writeFile(
      childFile,
      [
        JSON.stringify({ type: "session", version: 3, id: "child-1", cwd: dir }),
        JSON.stringify({
          type: "custom",
          customType: "pi-web.subsession.spawned",
          data: { spawnedBySessionId: "parent-1", spawnedSessionId: "child-1" },
        }),
      ].join("\n"),
      "utf8",
    );

    const sessions: SessionCatalogEntry[] = [
      {
        sessionRef: { workspaceId: dir, sessionId: "parent-1" },
        workspaceId: dir,
        title: "Parent thread",
        updatedAt: "2026-12-15T00:00:00.000Z",
        status: "idle",
        sessionFilePath: parentFile,
      },
      {
        sessionRef: { workspaceId: dir, sessionId: "child-1" },
        workspaceId: dir,
        title: "Worker 3",
        updatedAt: "2026-12-15T00:01:00.000Z",
        status: "running",
        sessionFilePath: childFile,
      },
    ];

    const scanner = new ExternalSubsessionLinkScanner();
    const discovered = await scanner.discover(sessions);
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      parentWorkspaceId: dir,
      parentSessionId: "parent-1",
      childWorkspaceId: dir,
      childSessionId: "child-1",
      title: "Worker 3",
      status: "running",
    });

    const merged = mergeChildThreadLinks(
      [
        {
          id: "orch-1",
          parentWorkspaceId: dir,
          parentSessionId: "parent-1",
          childWorkspaceId: dir,
          childSessionId: "child-1",
          title: "Already tracked",
          status: "running",
        },
      ],
      discovered,
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe("orch-1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
