import { useEffect, useState } from "react";
import type { ApiV1, Attachment } from "../api/v1";

export interface AttachmentsViewProps {
  api: ApiV1;
  libraryId: string;
  onOpenNote?: (noteId: string) => void;
}

export function AttachmentsView({ api, libraryId, onOpenNote }: AttachmentsViewProps) {
  const [items, setItems] = useState<Attachment[]>([]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<Attachment | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    api.attachments
      .list({ library_id: libraryId, q: query || undefined })
      .then((res) => {
        if (!active) return;
        setItems(res);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, libraryId, query]);

  const handleUpload = async (file: File | null) => {
    if (!file) return;
    const created = await api.attachments.upload(file, {
      library_id: libraryId,
      name: file.name,
    });
    setItems((prev) => [created, ...prev]);
    setSelected(created);
  };

  return (
    <section
      aria-label="Gestão de anexos"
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
      <header style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
        <h3 style={{ margin: 0, fontSize: "1rem" }}>Anexos</h3>
        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          <input
            type="search"
            aria-label="Buscar anexos"
            placeholder="Buscar anexo..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            style={{
              padding: "4px 8px",
              borderRadius: "4px",
              border: "1px solid var(--border-subtle, var(--border-color))",
              background: "var(--surface-elevated, var(--bg-primary))",
              color: "var(--text-primary)",
            }}
          />
          <label
            style={{
              fontSize: "0.82rem",
              padding: "4px 10px",
              borderRadius: "4px",
              border: "1px solid var(--border-subtle, var(--border-color))",
              background: "var(--surface-elevated, var(--bg-primary))",
              cursor: "pointer",
            }}
          >
            Enviar anexo
            <input
              type="file"
              aria-label="Enviar anexo"
              style={{ display: "none" }}
              onChange={(e) => handleUpload(e.target.files?.[0] ?? null)}
            />
          </label>
        </div>
      </header>

      {loading ? (
        <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--text-muted)" }}>Carregando anexos...</p>
      ) : (
        <ul
          aria-label="Lista de anexos"
          style={{
            listStyle: "none",
            margin: 0,
            padding: 0,
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          }}
        >
          {items.map((att) => (
            <li
              key={att.id}
              style={{
                padding: "10px",
                borderRadius: "6px",
                border: "1px solid var(--border-subtle, var(--border-color))",
                background: "var(--surface-elevated, var(--bg-primary))",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                <div>
                  <strong>{att.name}</strong>{" "}
                  <span style={{ fontSize: "0.78rem", color: "var(--text-muted)" }}>
                    ({att.mime} · {Math.max(1, Math.round(att.size / 1024))} KB)
                  </span>
                </div>
                <button
                  type="button"
                  aria-label={`Pré-visualizar ${att.name}`}
                  onClick={() => setSelected(att)}
                  style={{
                    padding: "4px 8px",
                    borderRadius: "4px",
                    border: "1px solid var(--border-subtle, var(--border-color))",
                    background: "var(--surface-panel, var(--bg-secondary))",
                    color: "var(--text-primary)",
                    cursor: "pointer",
                    fontSize: "0.8rem",
                  }}
                >
                  Pré-visualizar
                </button>
              </div>

              <div style={{ fontSize: "0.8rem", color: "var(--text-muted)", display: "flex", gap: "6px", flexWrap: "wrap" }}>
                <span>Usado em:</span>
                {att.used_by.length === 0 ? (
                  <span>Nenhuma nota</span>
                ) : (
                  att.used_by.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => onOpenNote?.(u.id)}
                      style={{
                        background: "transparent",
                        border: "none",
                        color: "var(--text-primary)",
                        textDecoration: "underline",
                        cursor: "pointer",
                        padding: 0,
                        fontSize: "0.8rem",
                      }}
                    >
                      {u.title}
                    </button>
                  ))
                )}
              </div>
            </li>
          ))}
        </ul>
      )}

      {selected && (
        <div
          aria-label="Pré-visualização do anexo"
          style={{
            padding: "12px",
            borderRadius: "6px",
            border: "1px solid var(--border-subtle, var(--border-color))",
            background: "var(--surface-elevated, var(--bg-primary))",
          }}
        >
          <h4 style={{ margin: "0 0 8px 0", fontSize: "0.88rem" }}>Pré-visualização: {selected.name}</h4>
          {selected.mime.startsWith("image/") ? (
            <img
              src={api.attachments.url(selected.id)}
              alt={selected.name}
              style={{ maxWidth: "100%", maxHeight: "240px", borderRadius: "4px" }}
            />
          ) : (
            <a
              href={api.attachments.url(selected.id)}
              target="_blank"
              rel="noreferrer"
              style={{ color: "var(--text-primary)", textDecoration: "underline", fontSize: "0.85rem" }}
            >
              Abrir {selected.name}
            </a>
          )}
        </div>
      )}
    </section>
  );
}
