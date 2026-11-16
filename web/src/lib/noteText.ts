import type { Frontmatter } from "../api/v1";
import { parsePastedMarkdown } from "../components/new-note/parseMarkdown";

function scalar(v: unknown): string {
  const s = String(v);
  return /^[\w][\w .\-/]*$/.test(s) && !/^\d+$/.test(s) || typeof v === "number" ? s : JSON.stringify(s);
}

/** Texto de arquivo (`---` frontmatter `---` corpo) a partir da nota do banco. */
export function serializeNote(frontmatter: Frontmatter, body: string): string {
  const keys = Object.keys(frontmatter);
  if (!keys.length) return body;
  const lines = keys.map((k) => {
    const v = frontmatter[k];
    if (Array.isArray(v)) return v.length ? `${k}: [${v.map(scalar).join(", ")}]` : `${k}: []`;
    return `${k}: ${v === null || v === undefined ? "" : scalar(v)}`;
  });
  return `---\n${lines.join("\n")}\n---\n${body}`;
}

/** Texto de arquivo -> frontmatter e corpo (mesmo parser do "colar nota"). */
export const parseNoteText = parsePastedMarkdown;
