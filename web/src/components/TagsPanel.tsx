import { useEffect, useMemo, useState } from "react";
import type { ApiV1, NoteSummary, TagCount } from "../api/v1";

export function suggestTags(tags: TagCount[], query: string): TagCount[] {
  const cleaned = query.trim().replace(/^#+/, "").toLowerCase();
  if (!cleaned) return tags;
  return tags.filter((t) => t.name.toLowerCase().includes(cleaned));
}

export interface TagsPanelProps {
  api: ApiV1;
  libraryId?: string;
  onSelectTag?: (tagName: string) => void;
  onOpenNote?: (noteId: string) => void;
}

export function TagsPanel({ api, libraryId, onSelectTag, onOpenNote }: TagsPanelProps) {
  const [tags, setTags] = useState<TagCount[]>([]);
  const [query, setQuery] = useState("");
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [taggedNotes, setTaggedNotes] = useState<NoteSummary[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    api.tags
      .list(libraryId ? { library_id: libraryId } : {})
      .then((res) => {
        if (!active) return;
        setTags(res);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [api, libraryId]);

  const filtered = useMemo(() => suggestTags(tags, query), [tags, query]);

  const handleChooseTag = (tagName: string) => {
    setActiveTag(tagName);
    onSelectTag?.(tagName);
    api.notes
      .list({
        library_id: libraryId,
        tag: tagName,
      })
      .then((res) => {
        setTaggedNotes(res.items);
      });
  };

  return (
    <section
      aria-label="Painel de tags"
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
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
        <h3 style={{ margin: 0, fontSize: "1rem" }}>Tags</h3>
        <input
          type="search"
          aria-label="Filtrar tags"
          placeholder="Filtrar #tag..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{
            padding: "4px 8px",
            borderRadius: "4px",
            border: "1px solid var(--border-subtle, var(--border-color))",
            background: "var(--surface-elevated, var(--bg-primary))",
            color: "var(--text-primary)",
            fontSize: "0.85rem",
          }}
        />
      </header>

      {loading ? (
        <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--text-muted)" }}>Carregando tags...</p>
      ) : (
        <ul
          aria-label="Lista de tags"
          style={{
            listStyle: "none",
            margin: 0,
            padding: 0,
            display: "flex",
            flexWrap: "wrap",
            gap: "6px",
          }}
        >
          {filtered.map((tag) => (
            <li key={tag.name}>
              <button
                type="button"
                onClick={() => handleChooseTag(tag.name)}
                style={{
                  padding: "4px 10px",
                  borderRadius: "999px",
                  border: "1px solid var(--border-subtle, var(--border-color))",
                  background:
                    activeTag === tag.name
                      ? "var(--accent-primary, var(--text-accent))"
                      : "var(--surface-elevated, var(--bg-primary))",
                  color: "var(--text-primary)",
                  cursor: "pointer",
                  fontSize: "0.82rem",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                <span>#{tag.name}</span>
                <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>({tag.count})</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {activeTag && (
        <div
          style={{
            borderTop: "1px solid var(--border-subtle, var(--border-color))",
            paddingTop: "8px",
          }}
        >
          <h4 style={{ margin: "0 0 6px 0", fontSize: "0.85rem" }}>Notas com #{activeTag}</h4>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "4px" }}>
            {taggedNotes.map((note) => (
              <li key={note.id}>
                <button
                  type="button"
                  onClick={() => onOpenNote?.(note.id)}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "var(--text-primary)",
                    cursor: "pointer",
                    padding: "2px 0",
                    fontSize: "0.84rem",
                    textDecoration: "underline",
                  }}
                >
                  {note.title}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
