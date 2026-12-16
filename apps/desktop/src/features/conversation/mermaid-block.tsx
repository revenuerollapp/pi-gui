import { useId, useMemo, useState } from "react";
import { renderMermaidModel, type MermaidSvgNode } from "./mermaid-renderer";

interface MermaidBlockProps {
  readonly code: string;
}

/**
 * Offline-safe Mermaid diagram component for transcript and Markdown file
 * previews. Includes a Source toggle to inspect raw Mermaid syntax.
 */
export function MermaidBlock({ code }: MermaidBlockProps) {
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const markerId = useId();
  const model = useMemo(() => renderMermaidModel(code), [code]);

  const handleCopy = () => {
    void navigator.clipboard
      .writeText(code)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {
        // Clipboard unavailable in restricted contexts.
      });
  };

  return (
    <figure className="mermaid-block" data-testid="mermaid-diagram" data-kind={model.kind}>
      <div className="mermaid-block__header">
        <span className="mermaid-block__title">{model.title}</span>
        <div className="mermaid-block__actions">
          <button
            type="button"
            className={`mermaid-block__button${showSource ? " mermaid-block__button--active" : ""}`}
            data-testid="mermaid-source-toggle"
            aria-pressed={showSource}
            onClick={() => setShowSource((current) => !current)}
          >
            {showSource ? "Diagram" : "Source"}
          </button>
          <button type="button" className="mermaid-block__button" onClick={handleCopy}>
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>

      {showSource ? (
        <pre className="mermaid-block__source" data-testid="mermaid-source">
          <code className="language-mermaid">{code}</code>
        </pre>
      ) : (
        <div className="mermaid-block__canvas">
          <svg
            className="mermaid-block__svg"
            viewBox={`0 0 ${model.width} ${model.height}`}
            width={model.width}
            height={model.height}
            role="img"
            aria-label={model.title}
          >
            <defs>
              <marker
                id={markerId}
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" className="mermaid-block__arrow-head" />
              </marker>
            </defs>

            {model.lifelines.map((lifeline) => (
              <g key={lifeline.id} className="mermaid-block__lifeline">
                <line
                  x1={lifeline.x}
                  y1={lifeline.topY + lifeline.height}
                  x2={lifeline.x}
                  y2={lifeline.bottomY}
                  className="mermaid-block__lifeline-rule"
                />
                <rect
                  x={lifeline.x - lifeline.width / 2}
                  y={lifeline.topY}
                  width={lifeline.width}
                  height={lifeline.height}
                  rx="8"
                  className="mermaid-block__node-shape"
                />
                <text
                  x={lifeline.x}
                  y={lifeline.topY + lifeline.height / 2 + 4}
                  textAnchor="middle"
                  className="mermaid-block__node-label"
                >
                  {lifeline.label}
                </text>
              </g>
            ))}

            {model.edges.map((edge) => (
              <g key={edge.id} className="mermaid-block__edge">
                <path
                  d={edge.path}
                  fill="none"
                  className="mermaid-block__edge-path"
                  strokeDasharray={edge.dashed ? "5 4" : undefined}
                  strokeWidth={edge.thick ? 2.4 : 1.5}
                  markerEnd={edge.arrow ? `url(#${markerId})` : undefined}
                />
                {edge.label && edge.labelX !== undefined && edge.labelY !== undefined ? (
                  <text
                    x={edge.labelX}
                    y={edge.labelY}
                    textAnchor="middle"
                    className="mermaid-block__edge-label"
                  >
                    {edge.label}
                  </text>
                ) : null}
              </g>
            ))}

            {model.nodes.map((node) => (
              <MermaidNodeElement key={node.id} node={node} />
            ))}

            {model.fallbackMessage ? (
              <text
                x={model.width / 2}
                y={model.height / 2 + 4}
                textAnchor="middle"
                className="mermaid-block__edge-label"
              >
                {model.fallbackMessage}
              </text>
            ) : null}
          </svg>
        </div>
      )}
    </figure>
  );
}

function MermaidNodeElement({ node }: { readonly node: MermaidSvgNode }) {
  const cx = node.x + node.width / 2;
  const cy = node.y + node.height / 2;

  if (node.shape === "start") {
    return (
      <g className="mermaid-block__node">
        <circle cx={cx} cy={cy} r="9" className="mermaid-block__state-start" />
      </g>
    );
  }

  if (node.shape === "end") {
    return (
      <g className="mermaid-block__node">
        <circle cx={cx} cy={cy} r="11" className="mermaid-block__node-shape" />
        <circle cx={cx} cy={cy} r="6" className="mermaid-block__state-start" />
      </g>
    );
  }

  if (node.shape === "diamond") {
    const points = `${cx},${node.y - 4} ${node.x + node.width + 6},${cy} ${cx},${node.y + node.height + 4} ${node.x - 6},${cy}`;
    return (
      <g className="mermaid-block__node">
        <polygon points={points} className="mermaid-block__node-shape" />
        <text x={cx} y={cy + 4} textAnchor="middle" className="mermaid-block__node-label">
          {node.label}
        </text>
      </g>
    );
  }

  if (node.shape === "circle") {
    const r = Math.max(node.height / 2, 22);
    return (
      <g className="mermaid-block__node">
        <circle cx={cx} cy={cy} r={r} className="mermaid-block__node-shape" />
        <text x={cx} y={cy + 4} textAnchor="middle" className="mermaid-block__node-label">
          {node.label}
        </text>
      </g>
    );
  }

  const rx = node.shape === "stadium" ? node.height / 2 : node.shape === "round" ? 10 : 6;
  return (
    <g className="mermaid-block__node">
      <rect
        x={node.x}
        y={node.y}
        width={node.width}
        height={node.height}
        rx={rx}
        className="mermaid-block__node-shape"
      />
      <text x={cx} y={cy + 4} textAnchor="middle" className="mermaid-block__node-label">
        {node.label}
      </text>
    </g>
  );
}
