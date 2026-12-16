import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BrowserWindow } from "electron";
import { resolveExistingWorkspacePath, resolveWorkspacePath } from "./workspace-paths";

const ARTIFACT_EXTENSION_RE = /\.(?:html|htm|svg)$/i;

function assertArtifactExtension(filePath: string): void {
  if (!ARTIFACT_EXTENSION_RE.test(filePath)) {
    throw new Error("Only HTML and SVG artifacts support browser/PDF actions.");
  }
}

export interface ExportArtifactPdfResult {
  readonly outputPath: string;
  readonly relativePath: string;
}

export async function openArtifactInBrowser(
  workspacePath: string,
  filePath: string,
  openUrl: (url: string) => Promise<void>,
): Promise<{ readonly url: string }> {
  assertArtifactExtension(filePath);
  const resolved = await resolveExistingWorkspacePath(workspacePath, filePath);
  const url = pathToFileURL(resolved).toString();
  await openUrl(url);
  return { url };
}

export async function exportArtifactToPdf(
  workspacePath: string,
  filePath: string,
): Promise<ExportArtifactPdfResult> {
  assertArtifactExtension(filePath);
  const resolved = await resolveExistingWorkspacePath(workspacePath, filePath);
  const realWorkspaceRoot = await realpath(path.resolve(workspacePath));
  const parsed = path.parse(resolved);
  const outputPath = path.join(parsed.dir, `${parsed.name}.pdf`);
  // Ensure output remains inside the workspace root.
  const relativePath = path.relative(realWorkspaceRoot, outputPath).replaceAll("\\", "/");
  resolveWorkspacePath(realWorkspaceRoot, relativePath);

  const isSvg = /\.svg$/i.test(resolved);
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 900,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  try {
    if (isSvg) {
      const svgContent = await readFile(resolved, "utf8");
      const wrapped = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:16px;background:#ffffff;display:flex;align-items:center;justify-content:center}svg{max-width:100%;height:auto}</style></head><body>${svgContent}</body></html>`;
      await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(wrapped)}`);
    } else {
      await win.loadFile(resolved);
    }
    const pdfBuffer = await win.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
    });
    await writeFile(outputPath, pdfBuffer);
    return { outputPath, relativePath };
  } finally {
    if (!win.isDestroyed()) {
      win.destroy();
    }
  }
}
