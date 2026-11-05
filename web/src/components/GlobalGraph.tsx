import { useEffect, useMemo, useState } from "react";
import type { ApiV1, GraphNodeV1, GraphV1, Library, TagCount, TaxonomyArea } from "../api/v1";

export interface GlobalGraphProps {
  api: ApiV1;
  initialLibraryId?: string;
  onOpenNote?: (noteId: string) => void;
}

export function GlobalGraph({ api, initialLibraryId = "", onOpenNote }: GlobalGraphProps) {
  const [libraries, setLibraries] = useState<Library[]>([]);
  const [taxonomy, setTaxonomy] = useState<TaxonomyArea[]>([]);
  const [tags, setTags] = useState<TagCount[]>([]);

  const [libraryId, setLibraryId] = useState<string>(initialLibraryId);
  const [area, setArea] = useState<string>("");
  const [tag, setTag] = useState<string>("");

  const [graph, setGraph] = useState<GraphV1>({ nodes: [], edges: [], center: null, depth: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([
      api.libraries.list(),
      api.taxonomy.get(),
      api.tags.list(libraryId ? { library_id: libraryId } : {}),
    ])
      .then(([libs, tax, tagList]) => {
        if (!active) return;
        setLibraries(libs);
        setTaxonomy(tax.areas);
        setTags(tagList);
      })
      .catch(() => {
        // Ignora erro de metadados auxiliares
      });
    return () => {
      active = false;
    };
  }, [api, libraryId]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    api.graph
      .global({
        library_id: libraryId || undefined,
        area: area || undefined,
        tag: tag || undefined,
      })
      .then((res) => {
        if (!active) return;
        setGraph(res);
      })
      .catch((err) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : "Erro ao carregar grafo global.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, libraryId, area, tag]);

  const positionedNodes = useMemo(() => {
    const count = graph.nodes.length;
    if (count === 0) return [];
    const cx = 240;
    const cy = 140;
    const radius = Math.min(cx, cy) - 34;
    return graph.nodes.map((node, index) => {
      const angle = (2 * Math.PI * index) / count;
      return {
        node,
        x: Math.round(cx + radius * Math.cos(angle)),
        y: Math.round(cy + radius * Math.sin(angle)),
      };
    });
  }, [graph.nodes]);

  const nodeCoords = useMemo(() => {
    const map = new Map<string, { x: number; y: number }>();
    for (const item of positionedNodes) {
      map.set(item.node.id, { x: item.x, y: item.y });
    }
    return map;
  }, [positionedNodes]);

  const handleActivateNode = (node: GraphNodeV1) => {
    setSelectedNodeId(node.id);
    if (node.note_id) {
      onOpenNote?.(node.note_id);
    }
  };

  return (
    <section
      aria-label="Grafo global de conhecimento"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        padding: "16px",
        background: "var(--surface-panel, var(--bg-secondary))",
        color: "var(--text-primary)",
        borderRadius: "8px",
        border: "1px solid var(--border-subtle, var(--border-color))",
      }}
    >
      <header
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
        }}
      >
        <div>
          <h3 style={{ margin: 0, fontSize: "1rem" }}>Grafo Global</h3>
          <span style={{ fontSize: "0.8rem", color: "var(--text-muted)" }}>
            {graph.nodes.length} nós · {graph.edges.length} conexões
          </span>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
          <label style={{ display: "flex", alignItems: "center", gap: "4px", fontSize: "0.82rem" }}>
            <span>Biblioteca:</span>
            <select
              aria-label="Filtrar por biblioteca"
              value={libraryId}
              onChange={(e) => setLibraryId(e.target.value)}
              style={{
                padding: "4px 8px",
                borderRadius: "4px",
                border: "1px solid var(--border-subtle, var(--border-color))",
                background: "var(--surface-elevated, var(--bg-primary))",
                color: "var(--text-primary)",
              }}
            >
              <option value="">Todas</option>
              {libraries.map((lib) => (
                <option key={lib.id} value={lib.id}>
                  {lib.name}
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: "flex", alignItems: "center", gap: "4px", fontSize: "0.82rem" }}>
            <span>Área:</span>
            <select
              aria-label="Filtrar por área"
              value={area}
              onChange={(e) => setArea(e.target.value)}
              style={{
                padding: "4px 8px",
                borderRadius: "4px",
                border: "1px solid var(--border-subtle, var(--border-color))",
                background: "var(--surface-elevated, var(--bg-primary))",
                color: "var(--text-primary)",
              }}
            >
              <option value="">Todas</option>
              {taxonomy.map((a) => (
                <option key={a.code} value={a.code}>
                  {a.code} — {a.name}
                </option>
              ))}
            </select>
          </label>

          <label style={{ display: "flex", alignItems: "center", gap: "4px", fontSize: "0.82rem" }}>
            <span>Tag:</span>
            <select
              aria-label="Filtrar por tag"
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              style={{
                padding: "4px 8px",
                borderRadius: "4px",
                border: "1px solid var(--border-subtle, var(--border-color))",
                background: "var(--surface-elevated, var(--bg-primary))",
                color: "var(--text-primary)",
              }}
            >
              <option value="">Todas</option>
              {tags.map((t) => (
                <option key={t.name} value={t.name}>
                  #{t.name} ({t.count})
                </option>
              ))}
            </select>
          </label>
        </div>
      </header>

      {error && (
        <div role="alert" style={{ color: "var(--status-danger, var(--text-danger))" }}>
          {error}
        </div>
      )}

      {loading ? (
        <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--text-muted)" }}>Carregando grafo...</p>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "1fr 260px", gap: "12px", alignItems: "start" }}>
          <svg
            aria-label="Visualização do grafo global"
            viewBox="0 0 480 280"
            style={{
              width: "100%",
              height: "260px",
              background: "var(--surface-elevated, var(--bg-primary))",
              borderRadius: "6px",
              border: "1px solid var(--border-subtle, var(--border-color))",
            }}
          >
            {graph.edges.map((edge, idx) => {
              const s = nodeCoords.get(edge.source);
              const t = nodeCoords.get(edge.target);
              if (!s || !t) return null;
              return (
                <line
                  key={`${edge.source}-${edge.target}-${idx}`}
                  x1={s.x}
                  y1={s.y}
                  x2={t.x}
                  y2={t.y}
                  stroke="var(--border-strong, var(--border-color))"
                  strokeDasharray={edge.target.startsWith("missing:") ? "4 3" : undefined}
                  strokeWidth={1.5}
                />
              );
            })}
            {positionedNodes.map(({ node, x, y }) => {
              const isSelected = selectedNodeId === node.id;
              return (
                <g
                  key={node.id}
                  transform={`translate(${x}, ${y})`}
                  style={{ cursor: node.note_id ? "pointer" : "default" }}
                  onClick={() => handleActivateNode(node)}
                >
                  <circle
                    r={isSelected ? 9 : 7}
                    fill={
                      node.unresolved
                        ? "var(--status-warning, var(--text-muted))"
                        : "var(--accent-primary, var(--text-accent))"
                    }
                  />
                  <text x={11} y={4} fontSize="10" fill="var(--text-primary)">
                    {node.title}
                  </text>
                </g>
              );
            })}
          </svg>

          <ul
            aria-label="Nós do grafo global"
            style={{
              listStyle: "none",
              margin: 0,
              padding: "8px",
              maxHeight: "260px",
              overflowY: "auto",
              background: "var(--surface-elevated, var(--bg-primary))",
              borderRadius: "6px",
              border: "1px solid var(--border-subtle, var(--border-color))",
              display: "flex",
              flexDirection: "column",
              gap: "6px",
            }}
          >
            {graph.nodes.map((node) => (
              <li key={node.id}>
                <button
                  type="button"
                  onClick={() => handleActivateNode(node)}
                  disabled={!node.note_id}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    padding: "6px 8px",
                    borderRadius: "4px",
                    border: "1px solid var(--border-subtle, var(--border-color))",
                    background: "var(--surface-panel, var(--bg-secondary))",
                    color: "var(--text-primary)",
                    cursor: node.note_id ? "pointer" : "not-allowed",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    fontSize: "0.82rem",
                  }}
                >
                  <span>{node.title}</span>
                  {node.area && (
                    <span style={{ fontSize: "0.72rem", color: "var(--text-muted)" }}>{node.area}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
