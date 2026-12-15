import { open, stat } from "node:fs/promises";
import type {
  ChildThreadLink,
  OrchestrationChildThreadStatus,
} from "../../contracts/desktop-state";
import type { SessionCatalogEntry } from "@pi-gui/catalogs";

const HEADER_SCAN_BYTES = 16 * 1024;

interface CachedSubsessionScan {
  readonly mtimeMs: number;
  readonly size: number;
  readonly parentSessionId: string | null;
}

export interface PiWebSubsessionLink {
  readonly parentSessionId: string;
  readonly childSessionId: string;
}

/**
 * Extracts a PI WEB tracked subsession provenance link from a session JSONL header.
 * PI WEB writes `{ type: "custom", customType: "pi-web.subsession.spawned", data: { spawnedBySessionId, spawnedSessionId } }`
 * near the top of every child subsession file.
 */
export function parsePiWebSubsessionLinkFromText(raw: string): PiWebSubsessionLink | undefined {
  const lines = raw.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.includes("pi-web.subsession.spawned")) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        parsed.type !== "custom" ||
        parsed.customType !== "pi-web.subsession.spawned" ||
        !parsed.data ||
        typeof parsed.data !== "object"
      ) {
        continue;
      }
      const data = parsed.data as Record<string, unknown>;
      const parentSessionId =
        typeof data.spawnedBySessionId === "string" ? data.spawnedBySessionId.trim() : "";
      const childSessionId =
        typeof data.spawnedSessionId === "string" ? data.spawnedSessionId.trim() : "";
      if (parentSessionId && childSessionId && parentSessionId !== childSessionId) {
        return { parentSessionId, childSessionId };
      }
    } catch {
      // Ignore partial trailing line inside the bounded header buffer
    }
  }
  return undefined;
}

async function readHead(filePath: string, maxBytes: number): Promise<string> {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

function childStatusFromSession(
  status: SessionCatalogEntry["status"],
): OrchestrationChildThreadStatus {
  if (status === "running") return "running";
  if (status === "failed") return "failed";
  return "complete";
}

export class ExternalSubsessionLinkScanner {
  private readonly cache = new Map<string, CachedSubsessionScan>();

  async discover(sessions: readonly SessionCatalogEntry[]): Promise<readonly ChildThreadLink[]> {
    const sessionsByWorkspaceAndId = new Map<string, SessionCatalogEntry>();
    const activeFiles = new Set<string>();
    for (const session of sessions) {
      sessionsByWorkspaceAndId.set(
        `${session.workspaceId}:${session.sessionRef.sessionId}`,
        session,
      );
      if (session.sessionFilePath) {
        activeFiles.add(session.sessionFilePath);
      }
    }
    for (const cachedPath of this.cache.keys()) {
      if (!activeFiles.has(cachedPath)) {
        this.cache.delete(cachedPath);
      }
    }

    const discovered: ChildThreadLink[] = [];
    for (const session of sessions) {
      const filePath = session.sessionFilePath;
      if (!filePath) continue;
      const parentSessionId = await this.scanFileParent(filePath);
      if (!parentSessionId) continue;
      const parentKey = `${session.workspaceId}:${parentSessionId}`;
      if (!sessionsByWorkspaceAndId.has(parentKey)) continue;
      const childSessionId = session.sessionRef.sessionId;
      if (parentSessionId === childSessionId) continue;

      discovered.push({
        id: `pi-web-subsession:${session.workspaceId}:${childSessionId}`,
        parentWorkspaceId: session.workspaceId,
        parentSessionId,
        childWorkspaceId: session.workspaceId,
        childSessionId,
        title: session.title || "Subsession",
        status: childStatusFromSession(session.status),
      });
    }
    return discovered;
  }

  private async scanFileParent(filePath: string): Promise<string | null> {
    try {
      const info = await stat(filePath);
      const cached = this.cache.get(filePath);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return cached.parentSessionId;
      }
      const head = await readHead(filePath, Math.min(info.size, HEADER_SCAN_BYTES));
      const link = parsePiWebSubsessionLinkFromText(head);
      const parentSessionId = link?.parentSessionId ?? null;
      this.cache.set(filePath, {
        mtimeMs: info.mtimeMs,
        size: info.size,
        parentSessionId,
      });
      return parentSessionId;
    } catch {
      return null;
    }
  }
}

export function mergeChildThreadLinks(
  orchestrationLinks: readonly ChildThreadLink[],
  externalLinks: readonly ChildThreadLink[],
  previous: readonly ChildThreadLink[] = [],
): readonly ChildThreadLink[] {
  const merged = (() => {
    if (externalLinks.length === 0) return orchestrationLinks;
    const existingChildKeys = new Set(
      orchestrationLinks.map((link) => `${link.childWorkspaceId}:${link.childSessionId}`),
    );
    const additions = externalLinks.filter(
      (link) => !existingChildKeys.has(`${link.childWorkspaceId}:${link.childSessionId}`),
    );
    if (additions.length === 0) return orchestrationLinks;
    return [...orchestrationLinks, ...additions];
  })();

  if (
    previous.length === merged.length &&
    merged.every((link, index) => {
      const prev = previous[index];
      return (
        prev !== undefined &&
        prev.id === link.id &&
        prev.parentWorkspaceId === link.parentWorkspaceId &&
        prev.parentSessionId === link.parentSessionId &&
        prev.childWorkspaceId === link.childWorkspaceId &&
        prev.childSessionId === link.childSessionId &&
        prev.title === link.title &&
        prev.status === link.status
      );
    })
  ) {
    return previous;
  }
  return merged;
}
