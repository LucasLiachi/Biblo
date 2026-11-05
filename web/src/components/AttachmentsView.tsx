import { useEffect, useState } from "react";
import type { ApiV1, Attachment } from "../api/v1";

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const SAFE_IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const SAFE_OPEN_MIMES = [...SAFE_IMAGE_MIMES, "application/pdf", "text/plain"];

function baseMime(mime: string): string {
  return mime.split(";")[0].trim().toLowerCase();
}

export function isSafeImage(mime: string): boolean {
  return SAFE_IMAGE_MIMES.includes(baseMime(mime));
}

export function isSafeToOpen(mime: string): boolean {
  return SAFE_OPEN_MIMES.includes(baseMime(mime));
}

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
  const [error, setError] = useState<string | null>(null);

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
    if (file.size > MAX_UPLOAD_BYTES) {
      setError(`O arquivo "${file.name}" excede o limite de 50 MB.`);
      return;
    }
    setError(null);
    try {
      const created = await api.attachments.upload(file, {
        library_id: libraryId,
        name: file.name,
      });
      setItems((prev) => [created, ...prev]);
      setSelected(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Falha ao enviar o anexo.");
    }
  };

  return (
    <section
      aria-label="Gestão de anexos"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        padding: "16px",
        background: "var(--panel-bg)",
        color: "var(--foreground)",
        borderRadius: "8px",
        border: "1px solid var(--border)",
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
              border: "1px solid var(--border)",
              background: "var(--card-bg)",
              color: "var(--foreground)",
            }}
          />
          <label
            style={{
              fontSize: "0.82rem",
              padding: "4px 10px",
              borderRadius: "4px",
              border: "1px solid var(--border)",
              background: "var(--card-bg)",
              cursor: "pointer",
            }}
          >
            Enviar anexo
            <input
              type="file"
              aria-label="Enviar anexo"
              style={{ display: "none" }}
              onChange={(e) => {
                void handleUpload(e.target.files?.[0] ?? null);
                e.target.value = "";
              }}
            />
          </label>
        </div>
      </header>

      {error && (
        <div role="alert" style={{ color: "var(--status-danger)" }}>
          {error}
        </div>
      )}

      {loading ? (
        <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--muted-foreground)" }}>Carregando anexos...</p>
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
                border: "1px solid var(--border)",
                background: "var(--card-bg)",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                <div>
                  <strong>{att.name}</strong>{" "}
                  <span style={{ fontSize: "0.78rem", color: "var(--muted-foreground)" }}>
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
                    border: "1px solid var(--border)",
                    background: "var(--panel-bg)",
                    color: "var(--foreground)",
                    cursor: "pointer",
                    fontSize: "0.8rem",
                  }}
                >
                  Pré-visualizar
                </button>
              </div>

              <div style={{ fontSize: "0.8rem", color: "var(--muted-foreground)", display: "flex", gap: "6px", flexWrap: "wrap" }}>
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
                        color: "var(--foreground)",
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
            border: "1px solid var(--border)",
            background: "var(--card-bg)",
          }}
        >
          <h4 style={{ margin: "0 0 8px 0", fontSize: "0.88rem" }}>Pré-visualização: {selected.name}</h4>
          {isSafeImage(selected.mime) ? (
            <img
              src={api.attachments.url(selected.id)}
              alt={selected.name}
              style={{ maxWidth: "100%", maxHeight: "240px", borderRadius: "4px" }}
            />
          ) : isSafeToOpen(selected.mime) ? (
            <a
              href={api.attachments.url(selected.id)}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: "var(--foreground)", textDecoration: "underline", fontSize: "0.85rem" }}
            >
              Abrir {selected.name}
            </a>
          ) : (
            <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--muted-foreground)" }}>
              Tipo de arquivo ({selected.mime}) não pode ser aberto por segurança.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
