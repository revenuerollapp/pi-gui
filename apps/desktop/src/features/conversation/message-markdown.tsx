import { isValidElement, memo, useMemo, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { MermaidBlock } from "./mermaid-block";
import {
  remarkWorkspaceFileLines,
  workspaceFileLineFromAnchorProps,
  type WorkspaceFileLine,
} from "./workspace-file-line";

const REMARK_PLUGINS = [remarkGfm];

function allowSafeMarkdownUrl(url: string): string {
  const trimmed = url.trim();
  if (/^file:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return defaultUrlTransform(url);
}

function extractMermaidCode(children: ReactNode): string | null {
  if (!isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    return null;
  }
  const className = children.props.className ?? "";
  if (!/\blanguage-mermaid\b/i.test(className)) {
    return null;
  }
  const raw = children.props.children;
  if (typeof raw === "string") return raw.replace(/\n$/, "");
  if (Array.isArray(raw)) return raw.map(String).join("").replace(/\n$/, "");
  return raw === undefined || raw === null ? "" : String(raw).replace(/\n$/, "");
}

function markdownComponents(
  onOpenWorkspaceFileLine?: (target: WorkspaceFileLine) => void,
): Components {
  return {
    pre: ({ children }) => {
      const mermaidCode = extractMermaidCode(children);
      if (mermaidCode !== null) {
        return <MermaidBlock code={mermaidCode} />;
      }
      return <pre>{children}</pre>;
    },
    code: ({ className, children }) => {
      const code = String(children).replace(/\n$/, "");
      return <code className={className}>{code}</code>;
    },
    a: ({ href, children, ...props }) => {
      const file = onOpenWorkspaceFileLine ? workspaceFileLineFromAnchorProps(props) : null;
      if (file && onOpenWorkspaceFileLine) {
        return (
          <button
            className="message__file-link"
            data-end-line={file.endLine}
            data-line={file.line}
            data-path={file.path}
            data-testid="workspace-file-link"
            type="button"
            onClick={() => onOpenWorkspaceFileLine(file)}
          >
            {children}
          </button>
        );
      }
      if (href && /^file:\/\//i.test(href)) {
        return (
          <a
            href={href}
            rel="noreferrer"
            target="_blank"
            onClick={(event) => {
              event.preventDefault();
              if (window.piApp) {
                window.piApp.openExternalFile(href).catch(() => undefined);
              }
            }}
          >
            {children}
          </a>
        );
      }
      return (
        <a href={href} rel="noreferrer" target="_blank">
          {children}
        </a>
      );
    },
    table: ({ children }) => (
      <div className="message__table-scroll">
        <table>{children}</table>
      </div>
    ),
  };
}

const PLAIN_MARKDOWN_COMPONENTS = markdownComponents();

// Memoized: remark parsing is the dominant render cost on long threads, and the
// timeline re-renders on every streaming tick. `text` is a string, so shallow
// comparison skips the re-parse for every message except the one still growing.
export const MessageMarkdown = memo(function MessageMarkdown({
  text,
  workspacePath,
  onOpenWorkspaceFileLine,
  annotationRoot = false,
}: {
  readonly text: string;
  /** Marks this text as what transcript annotations anchor to. */
  readonly annotationRoot?: boolean;
  readonly workspacePath?: string;
  readonly onOpenWorkspaceFileLine?: (target: WorkspaceFileLine) => void;
}) {
  const components = useMemo(
    () =>
      onOpenWorkspaceFileLine
        ? markdownComponents(onOpenWorkspaceFileLine)
        : PLAIN_MARKDOWN_COMPONENTS,
    [onOpenWorkspaceFileLine],
  );
  const remarkPlugins = useMemo(
    () =>
      onOpenWorkspaceFileLine
        ? [remarkGfm, remarkWorkspaceFileLines(workspacePath ?? null)]
        : REMARK_PLUGINS,
    [onOpenWorkspaceFileLine, workspacePath],
  );
  return (
    <div className="message__content" data-annotation-root={annotationRoot ? "" : undefined}>
      <ReactMarkdown
        components={components}
        remarkPlugins={remarkPlugins}
        urlTransform={allowSafeMarkdownUrl}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
