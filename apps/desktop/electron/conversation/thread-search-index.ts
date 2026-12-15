import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ScheduledTaskRecord, WorkspaceRecord } from "../../contracts/desktop-state";
import type {
  ThreadSearchMatch,
  ThreadSearchOptions,
  ThreadSearchSource,
} from "../../contracts/ipc";

const execFileAsync = promisify(execFile);

interface CachedSessionTranscript {
  readonly mtimeMs: number;
  readonly text: string;
  readonly lowerText: string;
}

interface ExternalSessionRow {
  readonly id: string;
  readonly source: "claude" | "codex";
  readonly subSource: string;
  readonly title: string;
  readonly summary: string;
  readonly tags: string;
  readonly localPath: string;
  readonly updatedAt: string;
  readonly status: string;
  readonly isScheduled: boolean;
  readonly titleLower: string;
  readonly summaryLower: string;
  readonly tagsLower: string;
}

const MAX_TRANSCRIPT_CHARS = 200_000;
const SESSION_DIR_SCAN_TTL_MS = 5_000;
const EXTERNAL_DB_SCAN_TTL_MS = 10_000;
const DEFAULT_RESULT_LIMIT = 60;
const SNIPPET_RADIUS = 56;
const RECENT_EXTERNAL_CONTENT_SCAN_LIMIT = 80;
const DEFAULT_SOURCES: readonly ThreadSearchSource[] = ["pi", "claude", "codex"];

const CLAUDE_SUBSOURCES = new Set(["cowork", "code_desktop", "code_cli", "claude_web"]);
const CODEX_SUBSOURCES = new Set(["codex_desktop", "codex_cli"]);

export class ThreadSearchIndex {
  private readonly transcriptCache = new Map<string, CachedSessionTranscript>();
  private sessionFileMap = new Map<string, string>();
  private sessionFileMapAt = 0;
  private externalRows: readonly ExternalSessionRow[] = [];
  private externalDbMtimeMs = 0;
  private externalDbCheckedAt = 0;
  private readonly sessionsRoot: string;
  private readonly orchestratorDbPath: string;

  constructor(options?: { readonly agentDir?: string; readonly orchestratorDbPath?: string }) {
    const agentDir = options?.agentDir ?? path.join(os.homedir(), ".pi", "agent");
    this.sessionsRoot = path.join(agentDir, "sessions");
    this.orchestratorDbPath =
      options?.orchestratorDbPath ??
      path.join(os.homedir(), ".pi-orchestrator", "pi_orchestrator.sqlite");
  }

  async search(
    workspaces: readonly WorkspaceRecord[],
    rawQuery: string,
    options?: ThreadSearchOptions,
    scheduledTasks: readonly ScheduledTaskRecord[] = [],
  ): Promise<readonly ThreadSearchMatch[]> {
    const query = rawQuery.trim();
    const scheduledOnly = Boolean(options?.scheduledOnly);
    if (!query && !scheduledOnly) {
      return [];
    }

    const lowerQuery = query.toLowerCase();
    const tokens = lowerQuery ? lowerQuery.split(/\s+/).filter(Boolean) : [];
    const includeArchived = Boolean(options?.includeArchived);
    const limit = Math.max(1, Math.min(200, options?.limit ?? DEFAULT_RESULT_LIMIT));
    const activeSources = new Set<ThreadSearchSource>(
      options?.sources && options.sources.length > 0 ? options.sources : DEFAULT_SOURCES,
    );
    const searchContent = query.length >= 2;

    const scored: Array<{ readonly match: ThreadSearchMatch; readonly score: number }> = [];

    // 1. Pi threads (+ Pi scheduled tasks)
    if (activeSources.has("pi")) {
      if (searchContent && !scheduledOnly) {
        await this.refreshSessionFileMap();
      }

      const scheduledSessionIds = new Set<string>();
      for (const task of scheduledTasks) {
        if (task.target.kind === "existing-thread") {
          scheduledSessionIds.add(task.target.sessionId);
        }
        for (const run of task.runs) {
          if (run.sessionId) {
            scheduledSessionIds.add(run.sessionId);
          }
        }
      }

      // Include Pi scheduled task definitions themselves when scheduledOnly or matching query
      for (const task of scheduledTasks) {
        const title = task.title || "Scheduled task";
        const instruction = task.instruction || "";
        const titleLower = title.toLowerCase();
        const instructionLower = instruction.toLowerCase();
        const workspace = workspaces.find((w) => w.id === task.target.workspaceId);
        const workspaceName = workspace?.name ?? "Scheduled";

        let score = 0;
        let matchSource: "title" | "content" | null = null;
        let snippet: string | undefined;

        if (tokens.length === 0) {
          score = 600;
          matchSource = "title";
          snippet = instruction ? truncateSnippet(instruction) : undefined;
        } else if (titleLower.includes(lowerQuery)) {
          score = 1150;
          matchSource = "title";
          snippet = instruction ? truncateSnippet(instruction) : undefined;
        } else if (tokens.every((t) => titleLower.includes(t))) {
          score = 850;
          matchSource = "title";
          snippet = instruction ? truncateSnippet(instruction) : undefined;
        } else if (tokens.every((t) => instructionLower.includes(t))) {
          const idx = instructionLower.indexOf(tokens[0]!);
          score = 450;
          matchSource = "content";
          snippet = extractSnippet(instruction, Math.max(0, idx), tokens[0]!.length);
        }

        if (matchSource) {
          const latestRunSessionId = task.runs[task.runs.length - 1]?.sessionId;
          const linkedSessionId =
            latestRunSessionId ??
            (task.target.kind === "existing-thread" ? task.target.sessionId : undefined);
          scored.push({
            score,
            match: {
              id: `pi-sched:${task.id}`,
              source: "pi",
              subSource: "pi_scheduled",
              workspaceId: task.target.workspaceId,
              ...(linkedSessionId ? { sessionId: linkedSessionId } : {}),
              title,
              workspaceName,
              matchSource,
              ...(snippet ? { snippet } : {}),
              updatedAt: task.lastRunAt ?? task.updatedAt,
              archived: task.status === "completed",
              isScheduled: true,
            },
          });
        }
      }

      for (const workspace of workspaces) {
        const workspaceNameLower = workspace.name.toLowerCase();
        for (const session of workspace.sessions) {
          const archived = Boolean(session.archivedAt);
          if (archived && !includeArchived) {
            continue;
          }
          const isScheduled = scheduledSessionIds.has(session.id);
          if (scheduledOnly && !isScheduled) {
            continue;
          }

          const title = session.title || "New thread";
          const titleLower = title.toLowerCase();
          const combinedMeta = `${titleLower} ${workspaceNameLower}`;

          let score = 0;
          let matchSource: "title" | "content" | null = null;
          let snippet: string | undefined;

          if (tokens.length === 0) {
            score = 500;
            matchSource = "title";
          } else if (titleLower.includes(lowerQuery)) {
            score = titleLower.startsWith(lowerQuery) ? 1200 : 1000;
            matchSource = "title";
          } else if (tokens.every((token) => titleLower.includes(token))) {
            score = 800;
            matchSource = "title";
          } else if (tokens.every((token) => combinedMeta.includes(token))) {
            score = 550;
            matchSource = "title";
          }

          if (!matchSource && searchContent) {
            const transcript = await this.readPiSessionTranscript(session.id);
            if (transcript) {
              const phraseIndex = transcript.lowerText.indexOf(lowerQuery);
              if (phraseIndex >= 0) {
                score = 450;
                matchSource = "content";
                snippet = extractSnippet(transcript.text, phraseIndex, query.length);
              } else if (tokens.every((token) => transcript.lowerText.includes(token))) {
                const firstIndex = transcript.lowerText.indexOf(tokens[0]!);
                score = 300;
                matchSource = "content";
                snippet = extractSnippet(
                  transcript.text,
                  Math.max(0, firstIndex),
                  tokens[0]!.length,
                );
              }
            }
          }

          if (!matchSource) {
            continue;
          }

          if (archived) {
            score -= 100;
          }

          scored.push({
            score,
            match: {
              id: `pi:${workspace.id}:${session.id}`,
              source: "pi",
              subSource: "pi",
              workspaceId: workspace.id,
              sessionId: session.id,
              title,
              workspaceName: workspace.name,
              matchSource,
              ...(snippet ? { snippet } : {}),
              updatedAt: session.updatedAt,
              archived,
              isScheduled,
            },
          });
        }
      }
    }

    // 2. Claude & Codex sessions from ~/.pi-orchestrator/pi_orchestrator.sqlite
    if (activeSources.has("claude") || activeSources.has("codex")) {
      await this.refreshExternalSessions();
      let contentScansUsed = 0;

      for (const row of this.externalRows) {
        if (!activeSources.has(row.source)) {
          continue;
        }
        if (scheduledOnly && !row.isScheduled) {
          continue;
        }
        const archived = row.status === "archived";
        if (archived && !includeArchived) {
          continue;
        }

        let score = 0;
        let matchSource: "title" | "content" | null = null;
        let snippet: string | undefined;

        if (tokens.length === 0) {
          // Browsing scheduled/recurring runs with empty query
          score = row.isScheduled ? 550 : 300;
          matchSource = "title";
          snippet = row.summary ? truncateSnippet(row.summary) : undefined;
        } else if (row.titleLower.includes(lowerQuery)) {
          score = row.titleLower.startsWith(lowerQuery) ? 1050 : 900;
          matchSource = "title";
          snippet = row.summary ? truncateSnippet(row.summary) : undefined;
        } else if (tokens.every((t) => row.titleLower.includes(t))) {
          score = 720;
          matchSource = "title";
          snippet = row.summary ? truncateSnippet(row.summary) : undefined;
        } else if (row.summaryLower && tokens.every((t) => row.summaryLower.includes(t))) {
          const idx = row.summaryLower.indexOf(tokens[0]!);
          score = 520;
          matchSource = "content";
          snippet = extractSnippet(row.summary, Math.max(0, idx), tokens[0]!.length);
        } else if (
          row.tagsLower &&
          tokens.every((t) => `${row.titleLower} ${row.tagsLower} ${row.subSource}`.includes(t))
        ) {
          score = 480;
          matchSource = "title";
        } else if (
          searchContent &&
          row.localPath &&
          contentScansUsed < RECENT_EXTERNAL_CONTENT_SCAN_LIMIT
        ) {
          contentScansUsed += 1;
          const transcript = await this.readExternalTranscript(row.localPath);
          if (transcript) {
            const phraseIndex = transcript.lowerText.indexOf(lowerQuery);
            if (phraseIndex >= 0) {
              score = 400;
              matchSource = "content";
              snippet = extractSnippet(transcript.text, phraseIndex, query.length);
            } else if (tokens.every((token) => transcript.lowerText.includes(token))) {
              const firstIndex = transcript.lowerText.indexOf(tokens[0]!);
              score = 260;
              matchSource = "content";
              snippet = extractSnippet(
                transcript.text,
                Math.max(0, firstIndex),
                tokens[0]!.length,
              );
            }
          }
        }

        if (!matchSource) {
          continue;
        }

        if (row.isScheduled && scheduledOnly) {
          score += 100;
        }
        if (archived) {
          score -= 100;
        }

        scored.push({
          score,
          match: {
            id: `${row.source}:${row.id}`,
            source: row.source,
            subSource: row.subSource,
            title: row.title,
            workspaceName: formatSubSourceLabel(row.subSource),
            matchSource,
            ...(snippet ? { snippet } : {}),
            updatedAt: row.updatedAt,
            archived,
            isScheduled: row.isScheduled,
            ...(row.localPath ? { localPath: row.localPath } : {}),
          },
        });
      }
    }

    scored.sort((left, right) => {
      if (right.score !== left.score) {
        return right.score - left.score;
      }
      return right.match.updatedAt.localeCompare(left.match.updatedAt);
    });

    return scored.slice(0, limit).map((entry) => entry.match);
  }

  private async refreshSessionFileMap(): Promise<void> {
    const now = Date.now();
    if (now - this.sessionFileMapAt < SESSION_DIR_SCAN_TTL_MS && this.sessionFileMap.size > 0) {
      return;
    }

    const nextMap = new Map<string, string>();
    try {
      const dirs = await readdir(this.sessionsRoot, { withFileTypes: true });
      await Promise.all(
        dirs
          .filter((entry) => entry.isDirectory())
          .map(async (dirEntry) => {
            const dirPath = path.join(this.sessionsRoot, dirEntry.name);
            try {
              const files = await readdir(dirPath);
              for (const file of files) {
                if (!file.endsWith(".jsonl")) continue;
                const underscore = file.lastIndexOf("_");
                if (underscore < 0) continue;
                const sessionId = file.slice(underscore + 1, -".jsonl".length);
                if (sessionId) {
                  nextMap.set(sessionId, path.join(dirPath, file));
                }
              }
            } catch {
              // Skip unreadable subdirectories.
            }
          }),
      );
    } catch {
      // Sessions directory may not exist yet.
    }

    this.sessionFileMap = nextMap;
    this.sessionFileMapAt = now;
  }

  private async refreshExternalSessions(): Promise<void> {
    const now = Date.now();
    if (
      now - this.externalDbCheckedAt < EXTERNAL_DB_SCAN_TTL_MS &&
      this.externalRows.length > 0
    ) {
      return;
    }
    this.externalDbCheckedAt = now;

    let mtimeMs: number;
    try {
      const fileStat = await stat(this.orchestratorDbPath);
      mtimeMs = fileStat.mtimeMs;
    } catch {
      return;
    }

    if (mtimeMs === this.externalDbMtimeMs && this.externalRows.length > 0) {
      return;
    }

    try {
      const sql = [
        "SELECT id, source, COALESCE(title, '') AS title, COALESCE(summary, '') AS summary,",
        "COALESCE(tags, '') AS tags, COALESCE(local_path, '') AS local_path,",
        "COALESCE(updated_at, started_at, '') AS updated_at, COALESCE(status, 'active') AS status",
        "FROM sessions",
        "WHERE source IN ('cowork','code_desktop','code_cli','claude_web','codex_desktop','codex_cli')",
        "  AND (COALESCE(title, '') != '' OR COALESCE(summary, '') != '' OR COALESCE(tags, '') LIKE '%scheduled%')",
        "ORDER BY COALESCE(updated_at, started_at, '') DESC",
        "LIMIT 2500;",
      ].join(" ");

      const { stdout } = await execFileAsync(
        "sqlite3",
        ["-readonly", "-json", this.orchestratorDbPath, sql],
        { maxBuffer: 16 * 1024 * 1024, timeout: 4_000 },
      );
      const parsed = JSON.parse(stdout || "[]") as unknown;
      if (!Array.isArray(parsed)) {
        return;
      }

      const rows: ExternalSessionRow[] = [];
      for (const item of parsed) {
        if (!isRecord(item)) continue;
        const subSource = typeof item.source === "string" ? item.source : "";
        const source: "claude" | "codex" | null = CLAUDE_SUBSOURCES.has(subSource)
          ? "claude"
          : CODEX_SUBSOURCES.has(subSource)
            ? "codex"
            : null;
        if (!source) continue;

        const rawTitle = typeof item.title === "string" ? item.title.trim() : "";
        const summary = typeof item.summary === "string" ? normalizeWhitespace(item.summary) : "";
        const tags = typeof item.tags === "string" ? item.tags : "";
        const localPath = typeof item.local_path === "string" ? item.local_path : "";
        const updatedAt = typeof item.updated_at === "string" ? item.updated_at : "";
        const status = typeof item.status === "string" ? item.status : "active";
        const tagsLower = tags.toLowerCase();
        const isScheduled =
          tagsLower.includes("scheduled") ||
          tagsLower.includes("recurring") ||
          tagsLower.includes("cron") ||
          localPath.toLowerCase().includes("scheduled");
        const title =
          rawTitle ||
          (summary ? truncateSnippet(summary, 64) : "") ||
          path.basename(localPath || String(item.id ?? "Session"));

        rows.push({
          id: String(item.id ?? ""),
          source,
          subSource,
          title,
          summary,
          tags,
          localPath,
          updatedAt,
          status,
          isScheduled,
          titleLower: title.toLowerCase(),
          summaryLower: summary.toLowerCase(),
          tagsLower,
        });
      }

      this.externalRows = rows;
      this.externalDbMtimeMs = mtimeMs;
    } catch {
      // Orchestrator DB unavailable or sqlite3 missing; gracefully skip external results.
    }
  }

  private async readPiSessionTranscript(
    sessionId: string,
  ): Promise<CachedSessionTranscript | undefined> {
    const filePath = this.sessionFileMap.get(sessionId);
    if (!filePath) {
      return undefined;
    }
    return this.readCachedFile(filePath, extractSearchableTranscriptText);
  }

  private async readExternalTranscript(
    filePath: string,
  ): Promise<CachedSessionTranscript | undefined> {
    if (!filePath.endsWith(".jsonl") && !filePath.endsWith(".json")) {
      return undefined;
    }
    return this.readCachedFile(filePath, extractExternalTranscriptText);
  }

  private async readCachedFile(
    filePath: string,
    extractor: (raw: string) => string,
  ): Promise<CachedSessionTranscript | undefined> {
    let mtimeMs: number;
    try {
      const fileStat = await stat(filePath);
      if (fileStat.size > 8 * 1024 * 1024) {
        return undefined;
      }
      mtimeMs = fileStat.mtimeMs;
    } catch {
      return undefined;
    }

    const cached = this.transcriptCache.get(filePath);
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached;
    }

    try {
      const raw = await readFile(filePath, "utf8");
      const text = extractor(raw);
      const entry: CachedSessionTranscript = {
        mtimeMs,
        text,
        lowerText: text.toLowerCase(),
      };
      this.transcriptCache.set(filePath, entry);
      return entry;
    } catch {
      return undefined;
    }
  }
}

export function extractSearchableTranscriptText(rawJsonl: string): string {
  const parts: string[] = [];
  let totalChars = 0;

  for (const line of rawJsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(parsed) || parsed.type !== "message" || !isRecord(parsed.message)) {
      continue;
    }
    const role = parsed.message.role;
    if (role !== "user" && role !== "assistant") {
      continue;
    }
    const chunk = extractMessageContentText(parsed.message.content);
    if (!chunk) continue;

    const remaining = MAX_TRANSCRIPT_CHARS - totalChars;
    if (remaining <= 0) break;
    const bounded = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
    parts.push(bounded);
    totalChars += bounded.length + 1;
  }

  return parts.join(" ");
}

function extractExternalTranscriptText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{") && !trimmed.includes("\n")) {
    try {
      const obj = JSON.parse(trimmed) as unknown;
      if (isRecord(obj)) {
        const fields = [obj.title, obj.initialMessage, obj.summary, obj.prompt]
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map(normalizeWhitespace);
        return fields.join(" ").slice(0, MAX_TRANSCRIPT_CHARS);
      }
    } catch {
      return "";
    }
  }

  const parts: string[] = [];
  let totalChars = 0;
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(t);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;

    let chunk = "";
    if (isRecord(parsed.message)) {
      chunk = extractMessageContentText(parsed.message.content);
    } else if (isRecord(parsed.payload)) {
      const payload = parsed.payload;
      if (typeof payload.message === "string") {
        chunk = normalizeWhitespace(payload.message);
      } else if (Array.isArray(payload.content)) {
        chunk = extractMessageContentText(payload.content);
      }
    }
    if (!chunk) continue;
    const remaining = MAX_TRANSCRIPT_CHARS - totalChars;
    if (remaining <= 0) break;
    const bounded = chunk.length > remaining ? chunk.slice(0, remaining) : chunk;
    parts.push(bounded);
    totalChars += bounded.length + 1;
  }
  return parts.join(" ");
}

function extractMessageContentText(content: unknown): string {
  if (typeof content === "string") {
    return normalizeWhitespace(content);
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const segments: string[] = [];
  for (const block of content) {
    if (
      isRecord(block) &&
      (block.type === "text" || block.type === "input_text" || block.type === "output_text") &&
      typeof block.text === "string"
    ) {
      const cleaned = normalizeWhitespace(block.text);
      if (cleaned) {
        segments.push(cleaned);
      }
    }
  }
  return segments.join(" ");
}

function formatSubSourceLabel(subSource: string): string {
  switch (subSource) {
    case "cowork":
      return "Claude Cowork";
    case "code_desktop":
      return "Claude Desktop";
    case "code_cli":
      return "Claude Code";
    case "claude_web":
      return "Claude Web";
    case "codex_desktop":
      return "Codex Desktop";
    case "codex_cli":
      return "Codex CLI";
    default:
      return subSource;
  }
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateSnippet(value: string, maxLen = 110): string {
  const clean = normalizeWhitespace(value);
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1).trimEnd()}…` : clean;
}

export function extractSnippet(text: string, matchIndex: number, matchLength: number): string {
  const start = Math.max(0, matchIndex - SNIPPET_RADIUS);
  const end = Math.min(text.length, matchIndex + matchLength + SNIPPET_RADIUS);
  let slice = text.slice(start, end).trim();
  if (start > 0) {
    slice = `…${slice}`;
  }
  if (end < text.length) {
    slice = `${slice}…`;
  }
  return slice;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
