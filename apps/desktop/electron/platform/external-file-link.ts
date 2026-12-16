import { statSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Explicit allowlist of non-executable local document / artifact extensions
 * that may be opened via OS default viewer when clicked as external `file://`
 * links outside the current workspace (e.g., Antigravity brain plans/reports).
 */
const SAFE_EXTERNAL_FILE_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".html",
  ".htm",
  ".svg",
  ".pdf",
  ".txt",
  ".json",
  ".csv",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".pptx",
  ".docx",
  ".xlsx",
  ".log",
]);

/**
 * Validates that a `file://` URL refers to a local regular file with a safe
 * non-executable document/artifact extension. Returns the decoded filesystem
 * path, or `null` if rejected or missing.
 */
export function parseSafeExternalFileUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:") {
      return null;
    }
    if (parsed.hostname && parsed.hostname !== "localhost") {
      return null;
    }
    const localPath = fileURLToPath(parsed);
    const ext = extname(localPath).toLowerCase();
    if (!SAFE_EXTERNAL_FILE_EXTENSIONS.has(ext)) {
      return null;
    }
    const stats = statSync(localPath);
    if (!stats.isFile()) {
      return null;
    }
    return localPath;
  } catch {
    return null;
  }
}
