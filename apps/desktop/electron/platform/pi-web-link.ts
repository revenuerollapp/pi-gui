import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const DEFAULT_PI_WEB_URL = "http://127.0.0.1:8504";

/**
 * Builds the Pi Web deep-link URL for a session using `PI_WEB_URL` (default
 * `http://127.0.0.1:8504`) and Pi Web's `?session=<id>` router query parameter.
 */
export function buildPiWebSessionUrl(sessionId: string, baseUrl?: string): string {
  const trimmedSessionId = sessionId.trim();
  if (!trimmedSessionId) {
    throw new Error("Session ID is required to build a Pi Web URL.");
  }
  const rawBase = (baseUrl ?? process.env.PI_WEB_URL ?? DEFAULT_PI_WEB_URL).trim();
  const normalizedBase = (rawBase || DEFAULT_PI_WEB_URL).replace(/\/+$/, "");
  const parsed = new URL(normalizedBase);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported Pi Web URL protocol: ${parsed.protocol}`);
  }
  parsed.searchParams.set("session", trimmedSessionId);
  return parsed.toString();
}

/**
 * Opens an external URL via `openExternalImpl`, or records it to
 * `PI_APP_EXTERNAL_URL_LOG` when configured so E2E tests verify the exact URL
 * without popping a browser window.
 */
export async function openExternalUrlOrLog(
  url: string,
  openExternalImpl: (targetUrl: string) => Promise<void>,
  logFilePathOverride?: string,
): Promise<string> {
  const logPath = (logFilePathOverride ?? process.env.PI_APP_EXTERNAL_URL_LOG)?.trim();
  if (logPath) {
    await mkdir(dirname(logPath), { recursive: true });
    await appendFile(logPath, `${url}\n`, "utf8");
    return url;
  }
  await openExternalImpl(url);
  return url;
}
