export type MermaidDiagramKind = "flowchart" | "sequence" | "state" | "fallback";

export interface MermaidSvgNode {
  readonly id: string;
  readonly label: string;
  readonly shape: "rect" | "round" | "diamond" | "circle" | "stadium" | "start" | "end";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface MermaidSvgEdge {
  readonly id: string;
  readonly path: string;
  readonly dashed?: boolean;
  readonly thick?: boolean;
  readonly arrow?: boolean;
  readonly label?: string;
  readonly labelX?: number;
  readonly labelY?: number;
}

export interface MermaidSvgLifeline {
  readonly id: string;
  readonly label: string;
  readonly x: number;
  readonly topY: number;
  readonly bottomY: number;
  readonly width: number;
  readonly height: number;
}

export interface MermaidRenderModel {
  readonly kind: MermaidDiagramKind;
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly nodes: readonly MermaidSvgNode[];
  readonly edges: readonly MermaidSvgEdge[];
  readonly lifelines: readonly MermaidSvgLifeline[];
  readonly fallbackMessage?: string;
}

interface ParsedFlowNode {
  id: string;
  label: string;
  shape: MermaidSvgNode["shape"];
}

interface ParsedFlowEdge {
  from: string;
  to: string;
  label?: string;
  dashed: boolean;
  thick: boolean;
  arrow: boolean;
}

function cleanLine(line: string): string {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("%%")) return "";
  return trimmed;
}

function unquote(text: string): string {
  const trimmed = text.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function estimateTextWidth(text: string, minWidth = 96, maxWidth = 240): number {
  return Math.max(minWidth, Math.min(maxWidth, text.length * 7.6 + 28));
}

function parseNodeToken(rawToken: string): ParsedFlowNode {
  const token = rawToken.trim();
  const patterns: readonly {
    readonly regex: RegExp;
    readonly shape: MermaidSvgNode["shape"];
  }[] = [
    { regex: /^([A-Za-z0-9_.-]+)\(\[(.+)\]\)$/, shape: "stadium" },
    { regex: /^([A-Za-z0-9_.-]+)\(\((.+)\)\)$/, shape: "circle" },
    { regex: /^([A-Za-z0-9_.-]+)\{(.+)\}$/, shape: "diamond" },
    { regex: /^([A-Za-z0-9_.-]+)\((.+)\)$/, shape: "round" },
    { regex: /^([A-Za-z0-9_.-]+)\[(.+)\]$/, shape: "rect" },
  ];
  for (const { regex, shape } of patterns) {
    const match = regex.exec(token);
    if (match) {
      return { id: match[1]!, label: unquote(match[2]!), shape };
    }
  }
  const bare = token.replace(/;$/, "").trim();
  return { id: bare, label: bare, shape: "rect" };
}

function parseFlowchart(lines: readonly string[]): MermaidRenderModel | null {
  const header = lines[0] ?? "";
  const dirMatch = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i.exec(header);
  const direction = (dirMatch?.[1] ?? "TD").toUpperCase();
  const horizontal = direction === "LR" || direction === "RL";
  const reversed = direction === "BT" || direction === "RL";

  const nodesMap = new Map<string, ParsedFlowNode>();
  const edges: ParsedFlowEdge[] = [];

  const upsertNode = (node: ParsedFlowNode) => {
    const existing = nodesMap.get(node.id);
    if (!existing) {
      nodesMap.set(node.id, node);
    } else if (existing.label === existing.id && node.label !== node.id) {
      nodesMap.set(node.id, node);
    }
  };

  for (const raw of lines.slice(1)) {
    const line = raw.replace(/;$/, "").trim();
    if (!line || /^(?:subgraph|end|classDef|class|style|linkStyle|click)\b/i.test(line)) {
      continue;
    }

    // Match edge operators: -->, ---, -.->, ==>, -- label -->, -->|label|
    const edgeMatch =
      /^(.+?)\s*(?:--\s+([^->]+?)\s+(-->|---)|(-->|-\.->|==>|---)\s*(?:\|([^|]+)\|)?)\s*(.+)$/.exec(
        line,
      );
    if (edgeMatch) {
      const leftRaw = edgeMatch[1]!.trim();
      const inlineLabel = edgeMatch[2]?.trim();
      const inlineOp = edgeMatch[3];
      const directOp = edgeMatch[4];
      const pipeLabel = edgeMatch[5]?.trim();
      const rightRaw = edgeMatch[6]!.trim();
      const op = inlineOp ?? directOp ?? "-->";
      const label = inlineLabel ?? pipeLabel;

      const leftNode = parseNodeToken(leftRaw);
      const rightNode = parseNodeToken(rightRaw);
      upsertNode(leftNode);
      upsertNode(rightNode);
      edges.push({
        from: leftNode.id,
        to: rightNode.id,
        ...(label ? { label: unquote(label) } : {}),
        dashed: op.includes("."),
        thick: op.includes("="),
        arrow: op.includes(">"),
      });
      continue;
    }

    const solo = parseNodeToken(line);
    if (solo.id) {
      upsertNode(solo);
    }
  }

  if (nodesMap.size === 0) return null;

  const nodeList = [...nodesMap.values()];
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const node of nodeList) {
    inDegree.set(node.id, 0);
    adj.set(node.id, []);
  }
  for (const edge of edges) {
    adj.get(edge.from)?.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  // BFS topological layering
  const layerById = new Map<string, number>();
  const queue: string[] = [];
  for (const node of nodeList) {
    if ((inDegree.get(node.id) ?? 0) === 0) {
      queue.push(node.id);
      layerById.set(node.id, 0);
    }
  }
  if (queue.length === 0 && nodeList[0]) {
    queue.push(nodeList[0].id);
    layerById.set(nodeList[0].id, 0);
  }
  const visited = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const currentLayer = layerById.get(current) ?? 0;
    for (const next of adj.get(current) ?? []) {
      const nextLayer = Math.max(layerById.get(next) ?? 0, currentLayer + 1);
      layerById.set(next, nextLayer);
      if (!visited.has(next)) {
        queue.push(next);
      }
    }
  }
  for (const node of nodeList) {
    if (!layerById.has(node.id)) {
      layerById.set(node.id, 0);
    }
  }

  const maxLayer = Math.max(0, ...layerById.values());
  const layers = new Map<number, ParsedFlowNode[]>();
  for (const node of nodeList) {
    const rawLayer = layerById.get(node.id) ?? 0;
    const layer = reversed ? maxLayer - rawLayer : rawLayer;
    const bucket = layers.get(layer) ?? [];
    bucket.push(node);
    layers.set(layer, bucket);
  }

  const padX = 28;
  const padY = 24;
  const nodeHeight = 40;
  const gapMain = horizontal ? 76 : 56;
  const gapCross = horizontal ? 24 : 28;

  const positioned = new Map<string, MermaidSvgNode>();
  const sortedLayerKeys = [...layers.keys()].sort((a, b) => a - b);

  const layerDims = sortedLayerKeys.map((key) => {
    const items = layers.get(key) ?? [];
    const widths = items.map((item) => estimateTextWidth(item.label));
    const maxW = Math.max(...widths, 110);
    const totalCross = horizontal
      ? items.length * nodeHeight + Math.max(0, items.length - 1) * gapCross
      : widths.reduce((sum, w) => sum + w, 0) + Math.max(0, items.length - 1) * gapCross;
    return { key, items, widths, maxW, totalCross };
  });

  const maxCrossSpan = Math.max(...layerDims.map((layer) => layer.totalCross), 180);

  let mainCursor = horizontal ? padX : padY;
  for (const layer of layerDims) {
    let crossCursor =
      (horizontal ? padY : padX) + Math.max(0, (maxCrossSpan - layer.totalCross) / 2);
    for (let index = 0; index < layer.items.length; index += 1) {
      const item = layer.items[index]!;
      const width = layer.widths[index]!;
      const x = horizontal ? mainCursor + (layer.maxW - width) / 2 : crossCursor;
      const y = horizontal ? crossCursor : mainCursor;
      positioned.set(item.id, {
        id: item.id,
        label: item.label,
        shape: item.shape,
        x,
        y,
        width,
        height: nodeHeight,
      });
      crossCursor += (horizontal ? nodeHeight : width) + gapCross;
    }
    mainCursor += (horizontal ? layer.maxW : nodeHeight) + gapMain;
  }

  const totalWidth = Math.max(
    280,
    horizontal ? mainCursor - gapMain + padX : maxCrossSpan + padX * 2,
  );
  const totalHeight = Math.max(
    140,
    horizontal ? maxCrossSpan + padY * 2 : mainCursor - gapMain + padY,
  );

  const svgEdges: MermaidSvgEdge[] = edges.flatMap((edge, index) => {
    const src = positioned.get(edge.from);
    const dst = positioned.get(edge.to);
    if (!src || !dst) return [];

    let x1: number;
    let y1: number;
    let x2: number;
    let y2: number;
    let path: string;

    if (horizontal) {
      const forward = dst.x >= src.x;
      x1 = forward ? src.x + src.width : src.x;
      y1 = src.y + src.height / 2;
      x2 = forward ? dst.x : dst.x + dst.width;
      y2 = dst.y + dst.height / 2;
      const midX = (x1 + x2) / 2;
      path = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
    } else {
      const downward = dst.y >= src.y;
      x1 = src.x + src.width / 2;
      y1 = downward ? src.y + src.height : src.y;
      x2 = dst.x + dst.width / 2;
      y2 = downward ? dst.y : dst.y + dst.height;
      const midY = (y1 + y2) / 2;
      path = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
    }

    return [
      {
        id: `edge-${index}`,
        path,
        dashed: edge.dashed,
        thick: edge.thick,
        arrow: edge.arrow,
        ...(edge.label
          ? {
              label: edge.label,
              labelX: (x1 + x2) / 2,
              labelY: (y1 + y2) / 2 - 6,
            }
          : {}),
      },
    ];
  });

  return {
    kind: "flowchart",
    title: `Flowchart (${direction})`,
    width: Math.ceil(totalWidth),
    height: Math.ceil(totalHeight),
    nodes: [...positioned.values()],
    edges: svgEdges,
    lifelines: [],
  };
}

function parseSequence(lines: readonly string[]): MermaidRenderModel | null {
  const participants = new Map<string, string>();
  const messages: {
    readonly from: string;
    readonly to: string;
    readonly label: string;
    readonly dashed: boolean;
  }[] = [];

  for (const line of lines.slice(1)) {
    const decl = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i.exec(line);
    if (decl) {
      participants.set(decl[1]!, unquote(decl[2] ?? decl[1]!));
      continue;
    }
    const msg =
      /^([A-Za-z0-9_.-]+?)\s*(-->>|->>|-->|->|--x|-x)\s*([A-Za-z0-9_.-]+?)\s*:\s*(.*)$/.exec(line);
    if (msg) {
      const from = msg[1]!;
      const op = msg[2]!;
      const to = msg[3]!;
      const label = msg[4]!.trim();
      if (!participants.has(from)) participants.set(from, from);
      if (!participants.has(to)) participants.set(to, to);
      messages.push({ from, to, label, dashed: op.startsWith("--") });
    }
  }

  if (participants.size === 0) return null;

  const entries = [...participants.entries()];
  const colGap = 156;
  const padX = 28;
  const topY = 20;
  const boxHeight = 34;
  const rowStart = topY + boxHeight + 34;
  const rowGap = 44;

  const bottomY = rowStart + Math.max(1, messages.length) * rowGap + 18;
  const lifelines: MermaidSvgLifeline[] = entries.map(([id, label], index) => {
    const width = estimateTextWidth(label, 96, 144);
    const x = padX + index * colGap + 72;
    return {
      id,
      label,
      x,
      topY,
      bottomY,
      width,
      height: boxHeight,
    };
  });
  const lifelineById = new Map(lifelines.map((item) => [item.id, item]));

  const edges: MermaidSvgEdge[] = messages.flatMap((msg, index) => {
    const src = lifelineById.get(msg.from);
    const dst = lifelineById.get(msg.to);
    if (!src || !dst) return [];
    const y = rowStart + index * rowGap;
    if (src.id === dst.id) {
      const loopW = 36;
      const loopH = 18;
      return [
        {
          id: `seq-${index}`,
          path: `M ${src.x} ${y} L ${src.x + loopW} ${y} L ${src.x + loopW} ${y + loopH} L ${src.x} ${y + loopH}`,
          dashed: msg.dashed,
          arrow: true,
          ...(msg.label
            ? { label: msg.label, labelX: src.x + loopW + 6, labelY: y + loopH / 2 }
            : {}),
        },
      ];
    }
    return [
      {
        id: `seq-${index}`,
        path: `M ${src.x} ${y} L ${dst.x} ${y}`,
        dashed: msg.dashed,
        arrow: true,
        ...(msg.label ? { label: msg.label, labelX: (src.x + dst.x) / 2, labelY: y - 8 } : {}),
      },
    ];
  });

  const width = Math.max(300, padX * 2 + Math.max(0, entries.length - 1) * colGap + 144);
  return {
    kind: "sequence",
    title: "Sequence Diagram",
    width: Math.ceil(width),
    height: Math.ceil(bottomY + 20),
    nodes: [],
    edges,
    lifelines,
  };
}

function parseStateDiagram(lines: readonly string[]): MermaidRenderModel | null {
  const translated: string[] = ["flowchart LR"];
  const aliases = new Map<string, string>();
  let startCount = 0;
  let endCount = 0;

  for (const line of lines.slice(1)) {
    const stateDecl = /^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i.exec(line);
    if (stateDecl) {
      aliases.set(stateDecl[2]!, stateDecl[1]!);
      translated.push(`${stateDecl[2]!}(${stateDecl[1]!})`);
      continue;
    }
    const trans =
      /^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/.exec(line);
    if (trans) {
      let from = trans[1]!;
      let to = trans[2]!;
      const label = trans[3]?.trim();
      if (from === "[*]") {
        startCount += 1;
        from = `__start_${startCount}((Start))`;
      } else if (aliases.has(from)) {
        from = `${from}(${aliases.get(from)!})`;
      } else {
        from = `${from}(${from})`;
      }
      if (to === "[*]") {
        endCount += 1;
        to = `__end_${endCount}((End))`;
      } else if (aliases.has(to)) {
        to = `${to}(${aliases.get(to)!})`;
      } else {
        to = `${to}(${to})`;
      }
      translated.push(label ? `${from} -->|${label}| ${to}` : `${from} --> ${to}`);
    }
  }

  const base = parseFlowchart(translated);
  if (!base) return null;
  return {
    ...base,
    kind: "state",
    title: "State Diagram",
    nodes: base.nodes.map((node) => {
      if (node.id.startsWith("__start_")) {
        return { ...node, shape: "start", label: "" };
      }
      if (node.id.startsWith("__end_")) {
        return { ...node, shape: "end", label: "" };
      }
      return { ...node, shape: "round" };
    }),
  };
}

/**
 * Offline-safe Mermaid diagram layout engine. Renders flowchart/graph,
 * sequenceDiagram, and stateDiagram-v2 into pure SVG geometry with zero
 * network/CDN requests.
 */
export function renderMermaidModel(rawCode: string): MermaidRenderModel {
  const lines = rawCode
    .split(/\r?\n/)
    .map(cleanLine)
    .filter((line) => line.length > 0);
  const first = lines[0] ?? "";

  let parsed: MermaidRenderModel | null = null;
  if (/^(?:flowchart|graph)\b/i.test(first)) {
    parsed = parseFlowchart(lines);
  } else if (/^sequenceDiagram\b/i.test(first)) {
    parsed = parseSequence(lines);
  } else if (/^stateDiagram(?:-v2)?\b/i.test(first)) {
    parsed = parseStateDiagram(lines);
  }

  if (parsed) {
    return parsed;
  }

  return {
    kind: "fallback",
    title: "Mermaid Diagram",
    width: 360,
    height: 92,
    nodes: [],
    edges: [],
    lifelines: [],
    fallbackMessage: first
      ? `Offline preview unavailable for "${first.slice(0, 48)}". Toggle Source to inspect raw Mermaid.`
      : "Empty Mermaid diagram.",
  };
}
