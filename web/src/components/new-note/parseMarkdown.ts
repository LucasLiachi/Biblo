import type { Frontmatter } from "../../api/v1";

export interface ParsedMarkdown {
  frontmatter: Frontmatter;
  body: string;
  /** Título achado no cabeçalho do CONTRATO (`> **Título:**`) ou no primeiro `# `. */
  title: string | null;
}

function unquote(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s[0] === '"' && s.endsWith('"')) || (s[0] === "'" && s.endsWith("'")))) return s.slice(1, -1);
  return s;
}

function scalar(raw: string): unknown {
  const s = raw.trim();
  if (/^\d+$/.test(s)) return Number(s);
  return unquote(s);
}

/**
 * Parser do texto colado. Cobre o subconjunto de YAML do CONTRATO § 6: escalares, números,
 * listas em linha (`[a, b]`) e em bloco (`- item`). Aceita BOM, CRLF e fechamento por `---` ou `...`.
 * Não depende do `api/v1/wiki.ts`, que é só do mock.
 */
export function parsePastedMarkdown(input: string): ParsedMarkdown {
  const text = input.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const m = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
  const frontmatter: Frontmatter = {};
  let body = text;
  if (m) {
    body = text.slice(m[0].length);
    let currentList: string | null = null;
    for (const line of m[1].split("\n")) {
      const item = /^\s+-\s*(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
      if (item && currentList) {
        (frontmatter[currentList] as unknown[]).push(scalar(item[1]));
        continue;
      }
      const kv = /^([\w-]+):\s*(.*)$/.exec(line);
      if (!kv) continue;
      const [, key, rawValue] = kv;
      const raw = rawValue.trim();
      currentList = null;
      if (raw === "") {
        frontmatter[key] = [];
        currentList = key;
      } else if (/^\[.*\]$/.test(raw)) {
        const inner = raw.slice(1, -1).trim();
        frontmatter[key] = inner ? inner.split(",").map((s) => unquote(s)).filter((s) => s !== "") : [];
      } else {
        frontmatter[key] = scalar(raw);
      }
    }
  }
  const title =
    /^>\s*\*\*Título:\*\*\s*(.+)$/m.exec(body)?.[1].trim() ?? /^#\s+(.+)$/m.exec(body)?.[1].trim() ?? null;
  return { frontmatter, body, title };
}
