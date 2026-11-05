/**
 * Funções puras de apoio ao mock e às fixtures (links, tags, frontmatter, hash, diff).
 * Não são o parser do editor (`lib/wikilinks*` é do ED-T04): aqui basta reproduzir o que a API faria.
 */
import type { DiffLine, Frontmatter } from "./types";

export interface ParsedLink {
  target: string;
  section: string | null;
  alias: string | null;
  line: number;
}

const WIKILINK = /(!?)\[\[([^\]|#\n]+)(?:#([^\]|\n]*))?(?:\|([^\]\n]*))?\]\]/g;

/** Wikilinks `[[alvo#seção|apelido]]`, sem os embeds `![[...]]`. */
export function parseWikilinks(body: string): ParsedLink[] {
  const out: ParsedLink[] = [];
  body.split("\n").forEach((text, i) => {
    for (const m of text.matchAll(WIKILINK)) {
      if (m[1] === "!") continue;
      out.push({ target: m[2].trim(), section: m[3]?.trim() || null, alias: m[4]?.trim() || null, line: i });
    }
  });
  return out;
}

/** Nomes dos embeds `![[anexo.png]]` (sem `#`/`|`). */
export function parseEmbeds(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(WIKILINK)) if (m[1] === "!") out.push(m[2].trim());
  return out;
}

const TAG = /(^|[\s,(])#([\p{L}\p{N}_/-]+)/gu;

/** Tags do frontmatter (`tags: []`) mais `#tag` do corpo, normalizadas em minúsculas. */
export function extractTags(frontmatter: Frontmatter, body: string): string[] {
  const set = new Set<string>();
  const fm = frontmatter.tags;
  if (Array.isArray(fm)) for (const t of fm) set.add(String(t).replace(/^#/, "").toLowerCase());
  const plain = body.replace(WIKILINK, " ").replace(/```[\s\S]*?```/g, " ");
  for (const m of plain.matchAll(TAG)) set.add(m[2].toLowerCase());
  return [...set].sort();
}

/** Hash determinístico (FNV-1a 32 bits, hex). No mock substitui o sha256 do backend. */
export function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** "sha256" falso de 64 hex, determinístico, para fixtures de anexos. */
export function fakeSha256(text: string): string {
  let out = "";
  for (let i = 0; out.length < 64; i++) out += hashText(`${i}:${text}`);
  return out.slice(0, 64);
}

/** Frontmatter YAML simples (`chave: valor`, listas `[a, b]`, números). Devolve o corpo sem o bloco. */
export function splitFrontmatter(text: string): { frontmatter: Frontmatter; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return { frontmatter: {}, body: text };
  const frontmatter: Frontmatter = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([\w-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const raw = kv[2].trim();
    let value: unknown = raw;
    if (/^\[.*\]$/.test(raw)) {
      const inner = raw.slice(1, -1).trim();
      value = inner ? inner.split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")) : [];
    } else if (/^\d+$/.test(raw)) value = Number(raw);
    else value = raw.replace(/^["']|["']$/g, "");
    frontmatter[kv[1]] = value;
  }
  return { frontmatter, body: text.slice(m[0].length) };
}

/** Diff de linhas por LCS (suficiente para notas de fixture). */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split("\n");
  const b = after.split("\n");
  const n = a.length;
  const m = b.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      out.push({ op: "equal", old_line: i + 1, new_line: j + 1, text: a[i] });
      i++;
      j++;
    } else if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) {
      out.push({ op: "add", old_line: null, new_line: j + 1, text: b[j] });
      j++;
    } else {
      out.push({ op: "remove", old_line: i + 1, new_line: null, text: a[i] });
      i++;
    }
  }
  return out;
}
