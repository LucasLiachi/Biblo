import { useCallback, useEffect, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import type { LocalGraphData, GraphNode, GraphEdge } from "../types";

interface SimNode extends GraphNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
}

interface LocalGraphViewProps {
  data: LocalGraphData | null;
  loading: boolean;
  error?: string | null;
  depth: number;
  onDepthChange: (depth: number) => void;
  onOpenPath: (path: string) => void;
  onOpenLink?: (target: string) => void;
}

// Cores do Canvas 2D extraídas dinamicamente dos tokens do Biblo (.docs/design-system/tokens.css)
function getCanvasColor(token: string, fallback: string): string {
  if (typeof window === "undefined") return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(token).trim() || fallback;
}

const getColors = () => ({
  bg: getCanvasColor("--canvas-bg", "#090d16"), // ds-allow-hex: fallback Canvas 2D
  centerNode: getCanvasColor("--brand-amber", "#f2a33a"), // ds-allow-hex: fallback Canvas 2D
  centerGlow: "rgba(242, 163, 58, 0.25)", // ds-allow-hex: halo central Canvas 2D
  neighborNode: getCanvasColor("--accent-primary-fg", "#818cf8"), // ds-allow-hex: fallback Canvas 2D
  neighborGlow: "rgba(129, 140, 248, 0.2)", // ds-allow-hex: halo vizinho Canvas 2D
  unresolvedNode: getCanvasColor("--muted", "#64748b"), // ds-allow-hex: fallback Canvas 2D
  edgeNormal: "rgba(100, 116, 139, 0.35)", // ds-allow-hex: aresta normal Canvas 2D
  edgeActive: getCanvasColor("--accent-wikilink-fg", "#38bdf8"), // ds-allow-hex: fallback Canvas 2D
  edgeUnresolved: "rgba(100, 116, 139, 0.25)", // ds-allow-hex: aresta pendente Canvas 2D
  text: getCanvasColor("--foreground", "#f1f5f9"), // ds-allow-hex: fallback Canvas 2D
  textMuted: getCanvasColor("--muted-foreground", "#94a3b8"), // ds-allow-hex: fallback Canvas 2D
});


export function LocalGraphView({
  data,
  loading,
  error,
  depth,
  onDepthChange,
  onOpenPath,
  onOpenLink,
}: LocalGraphViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const nodesRef = useRef<SimNode[]>([]);
  const edgesRef = useRef<GraphEdge[]>([]);
  const animFrameRef = useRef<number | null>(null);

  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const isDraggingRef = useRef(false);
  const draggedNodeRef = useRef<SimNode | null>(null);
  const dragStartPos = useRef<{ x: number; y: number } | null>(null);

  // Inicializa a simulação física com os dados recebidos
  const initSimulation = useCallback(() => {
    if (!data || !containerRef.current) return;
    const { width, height } = containerRef.current.getBoundingClientRect();
    const cx = width / 2 || 120;
    const cy = height / 2 || 120;

    const existingMap = new Map(nodesRef.current.map((n) => [n.id, n]));

    const simNodes: SimNode[] = data.nodes.map((node, i) => {
      const existing = existingMap.get(node.id);
      const isCenter = node.isCenter;
      const radius = isCenter ? 8 : node.unresolved ? 4 : 6;

      if (existing) {
        return {
          ...node,
          x: existing.x,
          y: existing.y,
          vx: existing.vx * 0.5,
          vy: existing.vy * 0.5,
          radius,
        };
      }

      if (isCenter) {
        return { ...node, x: cx, y: cy, vx: 0, vy: 0, radius };
      }

      // Distribui os vizinhos em círculo inicial com ligeiro jitter
      const angle = (i / Math.max(1, data.nodes.length - 1)) * Math.PI * 2;
      const dist = 45 + (i % 3) * 15;
      return {
        ...node,
        x: cx + Math.cos(angle) * dist + (Math.random() - 0.5) * 10,
        y: cy + Math.sin(angle) * dist + (Math.random() - 0.5) * 10,
        vx: 0,
        vy: 0,
        radius,
      };
    });

    nodesRef.current = simNodes;
    edgesRef.current = data.edges;
  }, [data]);

  useEffect(() => {
    initSimulation();
  }, [initSimulation]);

  // Loop de simulação de física de molas (force-directed) e renderização
  useEffect(() => {
    let active = true;

    const tick = () => {
      if (!active) return;
      const canvas = canvasRef.current;
      const container = containerRef.current;
      if (!canvas || !container) return;

      const rect = container.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = rect.width;
      const h = rect.height;

      if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);

      const nodes = nodesRef.current;
      const edges = edgesRef.current;
      const cx = w / 2;
      const cy = h / 2;

      // 1. Forças Físicas
      const kRepulsion = 1600;
      const kSpring = 0.05;
      const springLength = 55;
      const kGravity = 0.035;

      // Repulsão entre todos os pares
      for (let i = 0; i < nodes.length; i++) {
        const n1 = nodes[i];
        for (let j = i + 1; j < nodes.length; j++) {
          const n2 = nodes[j];
          const dx = n2.x - n1.x;
          const dy = n2.y - n1.y;
          const distSq = dx * dx + dy * dy || 1;
          const dist = Math.sqrt(distSq);

          // Força repulsiva
          const force = kRepulsion / distSq;
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;

          if (!n1.isCenter && n1 !== draggedNodeRef.current) {
            n1.vx -= fx;
            n1.vy -= fy;
          }
          if (!n2.isCenter && n2 !== draggedNodeRef.current) {
            n2.vx += fx;
            n2.vy += fy;
          }

          // Colisão suave
          const minDist = n1.radius + n2.radius + 8;
          if (dist < minDist) {
            const overlap = (minDist - dist) * 0.4;
            const ox = (dx / dist) * overlap;
            const oy = (dy / dist) * overlap;
            if (!n1.isCenter && n1 !== draggedNodeRef.current) {
              n1.x -= ox;
              n1.y -= oy;
            }
            if (!n2.isCenter && n2 !== draggedNodeRef.current) {
              n2.x += ox;
              n2.y += oy;
            }
          }
        }
      }

      // Atração de arestas (molas)
      const nodeMap = new Map(nodes.map((n) => [n.id, n]));
      for (const edge of edges) {
        const src = nodeMap.get(edge.source);
        const tgt = nodeMap.get(edge.target);
        if (!src || !tgt) continue;

        const dx = tgt.x - src.x;
        const dy = tgt.y - src.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const displacement = dist - springLength;
        const force = displacement * kSpring;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;

        if (!src.isCenter && src !== draggedNodeRef.current) {
          src.vx += fx;
          src.vy += fy;
        }
        if (!tgt.isCenter && tgt !== draggedNodeRef.current) {
          tgt.vx -= fx;
          tgt.vy -= fy;
        }
      }

      // Gravidade central e atualização de posições
      for (const node of nodes) {
        if (node.isCenter) {
          // Mantém o centro fixado no meio com amortecimento
          node.x = cx;
          node.y = cy;
          node.vx = 0;
          node.vy = 0;
          continue;
        }
        if (node === draggedNodeRef.current) {
          continue;
        }

        // Gravidade para o centro
        node.vx += (cx - node.x) * kGravity;
        node.vy += (cy - node.y) * kGravity;

        // Amortecimento
        node.vx *= 0.82;
        node.vy *= 0.82;

        node.x += node.vx;
        node.y += node.vy;

        // Limites do viewport com margem
        const pad = node.radius + 4;
        node.x = Math.max(pad, Math.min(w - pad, node.x));
        node.y = Math.max(pad, Math.min(h - pad, node.y));
      }

      // 2. Renderização das Arestas
      const colors = getColors();
      const hoveredId = hoveredNodeId;
      for (const edge of edges) {
        const src = nodeMap.get(edge.source);
        const tgt = nodeMap.get(edge.target);
        if (!src || !tgt) continue;

        const isHighlighted = hoveredId && (edge.source === hoveredId || edge.target === hoveredId);
        const isUnresolved = src.unresolved || tgt.unresolved;

        ctx.beginPath();
        ctx.moveTo(src.x, src.y);
        ctx.lineTo(tgt.x, tgt.y);

        if (isHighlighted) {
          ctx.strokeStyle = colors.edgeActive;
          ctx.lineWidth = 1.8;
          ctx.setLineDash([]);
        } else if (isUnresolved) {
          ctx.strokeStyle = colors.edgeUnresolved;
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
        } else {
          ctx.strokeStyle = colors.edgeNormal;
          ctx.lineWidth = 1;
          ctx.setLineDash([]);
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);

      // 3. Renderização dos Nós
      for (const node of nodes) {
        const isHovered = node.id === hoveredId;

        // Halo / Glow
        if (node.isCenter || isHovered) {
          ctx.beginPath();
          ctx.arc(node.x, node.y, node.radius + 4, 0, Math.PI * 2);
          ctx.fillStyle = node.isCenter ? colors.centerGlow : colors.neighborGlow;
          ctx.fill();
        }

        // Corpo do Nó
        ctx.beginPath();
        ctx.arc(node.x, node.y, node.radius, 0, Math.PI * 2);

        if (node.isCenter) {
          ctx.fillStyle = colors.centerNode;
          ctx.fill();
        } else if (node.unresolved) {
          ctx.fillStyle = colors.bg;
          ctx.fill();
          ctx.lineWidth = 1.2;
          ctx.setLineDash([2, 2]);
          ctx.strokeStyle = colors.unresolvedNode;
          ctx.stroke();
          ctx.setLineDash([]);
        } else {
          ctx.fillStyle = isHovered ? colors.edgeActive : colors.neighborNode;
          ctx.fill();
        }

        // Rótulo textual
        const showLabel = node.isCenter || isHovered || nodes.length <= 8;
        if (showLabel) {
          ctx.font = node.isCenter ? "600 11px Inter, sans-serif" : "500 10px Inter, sans-serif";
          ctx.textAlign = "center";
          ctx.fillStyle = node.isCenter ? colors.centerNode : isHovered ? colors.text : colors.textMuted;

          const text = node.title.length > 18 ? `${node.title.slice(0, 16)}…` : node.title;
          ctx.fillText(text, node.x, node.y + node.radius + 12);
        }
      }

      ctx.restore();
      animFrameRef.current = requestAnimationFrame(tick);
    };

    animFrameRef.current = requestAnimationFrame(tick);

    return () => {
      active = false;
      if (animFrameRef.current !== null) {
        cancelAnimationFrame(animFrameRef.current);
      }
    };
  }, [hoveredNodeId]);

  // Gestão de Interações do Mouse
  const getMousePos = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  };

  const findNodeAt = (x: number, y: number): SimNode | null => {
    for (let i = nodesRef.current.length - 1; i >= 0; i--) {
      const node = nodesRef.current[i];
      const dx = x - node.x;
      const dy = y - node.y;
      if (dx * dx + dy * dy <= (node.radius + 6) * (node.radius + 6)) {
        return node;
      }
    }
    return null;
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const pos = getMousePos(e);
    if (isDraggingRef.current && draggedNodeRef.current) {
      draggedNodeRef.current.x = pos.x;
      draggedNodeRef.current.y = pos.y;
      draggedNodeRef.current.vx = 0;
      draggedNodeRef.current.vy = 0;
      return;
    }

    const hit = findNodeAt(pos.x, pos.y);
    setHoveredNodeId(hit ? hit.id : null);
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const pos = getMousePos(e);
    const hit = findNodeAt(pos.x, pos.y);
    if (hit) {
      isDraggingRef.current = true;
      draggedNodeRef.current = hit;
      dragStartPos.current = pos;
    }
  };

  const handleMouseUp = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (isDraggingRef.current && draggedNodeRef.current && dragStartPos.current) {
      const pos = getMousePos(e);
      const dx = pos.x - dragStartPos.current.x;
      const dy = pos.y - dragStartPos.current.y;
      const movedDist = Math.sqrt(dx * dx + dy * dy);

      // Se moveu menos de 4px, considera como clique/navegação
      if (movedDist < 4) {
        const node = draggedNodeRef.current;
        if (!node.isCenter) {
          if (node.path) {
            onOpenPath(node.path);
          } else if (node.title && onOpenLink) {
            onOpenLink(node.title);
          }
        }
      }
    }

    isDraggingRef.current = false;
    draggedNodeRef.current = null;
    dragStartPos.current = null;
  };

  const handleMouseLeave = () => {
    isDraggingRef.current = false;
    draggedNodeRef.current = null;
    dragStartPos.current = null;
    setHoveredNodeId(null);
  };

  const nodeCount = data?.nodes.length ?? 0;
  const edgeCount = data?.edges.length ?? 0;

  return (
    <div className="local-graph-container" ref={containerRef} style={{ display: "flex", flexDirection: "column", height: "100%", position: "relative" }}>
      <div className="local-graph-toolbar" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "4px 0 8px 0", borderBottom: "1px solid var(--border)", marginBottom: "8px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
          <span style={{ fontSize: "var(--text-xs)", color: "var(--muted-foreground)", textTransform: "uppercase", letterSpacing: "0.05em" }}>
            Profundidade:
          </span>
          <div className="view-mode-selector" role="radiogroup" aria-label="Profundidade do Grafo" style={{ display: "inline-flex" }}>
            <button
              type="button"
              className={`view-mode-btn ${depth === 1 ? "active" : ""}`}
              onClick={() => onDepthChange(1)}
              title="1 salto (conexões diretas)"
              style={{ padding: "1px 6px", fontSize: "var(--text-xs)" }}
            >
              1
            </button>
            <button
              type="button"
              className={`view-mode-btn ${depth === 2 ? "active" : ""}`}
              onClick={() => onDepthChange(2)}
              title="2 saltos (vizinhos dos vizinhos)"
              style={{ padding: "1px 6px", fontSize: "var(--text-xs)" }}
            >
              2
            </button>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-icon"
          title="Recentralizar grafo"
          aria-label="Recentralizar grafo"
          onClick={initSimulation}
          style={{ width: "22px", height: "22px", padding: 0 }}
        >
          <RotateCcw size={12} />
        </button>
      </div>

      <div style={{ flex: 1, position: "relative", minHeight: "220px", background: "var(--canvas-bg)", borderRadius: "var(--radius-sm)", border: "1px solid var(--border)", overflow: "hidden" }}>
        {loading && (
          <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "var(--overlay-bg)", zIndex: 2 }}>
            <span style={{ fontSize: "var(--text-xs)", color: "var(--muted-foreground)" }}>Calculando topologia…</span>
          </div>
        )}

        {error ? (
          <div style={{ position: "absolute", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", padding: "var(--space-3)" }}>
            <p className="empty" style={{ margin: 0, textAlign: "center" }}>{error}</p>
          </div>
        ) : (
          <canvas
            ref={canvasRef}
            onMouseMove={handleMouseMove}
            onMouseDown={handleMouseDown}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseLeave}
            style={{ width: "100%", height: "100%", display: "block", cursor: hoveredNodeId ? "pointer" : "default" }}
          />
        )}
      </div>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "6px", fontSize: "11px", color: "var(--muted-foreground)" }}>
        <span>{nodeCount} {nodeCount === 1 ? "nota" : "notas"} · {edgeCount} {edgeCount === 1 ? "link" : "links"}</span>
        <span style={{ fontStyle: "italic", fontSize: "10px" }}>Clique no nó para abrir</span>
      </div>
    </div>
  );
}
