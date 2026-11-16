import type { Frontmatter } from "../api/v1";

/**
 * Frontmatter do arquivo <-> do banco, sem perda de tipo. Valores que não são texto simples saem como JSON
 * (que é YAML válido em fluxo): `true`, `null`, `3`, `[1, 2]`, `["a, b"]`, `{"x": 1}`. Texto que poderia ser lido
 * como outro tipo sai entre aspas.
 */
const PLAIN = /^[\p{L}\p{N}_][\p{L}\p{N}_ ./()-]*$/u;

function isPlainString(s: string): boolean {
  if (!PLAIN.test(s) || s !== s.trim()) return false;
  return /^(true|false|null|-?\d+(\.\d+)?)$/i.test(s) ? false : true;
}

const key = (k: string) => (/^[^\s:#\-"'[{][^:]*$/.test(k) && k === k.trim() ? k : JSON.stringify(k));

function parseKey(raw: string): string {
  return raw.startsWith('"') ? (JSON.parse(raw) as string) : raw;
}

function emit(v: unknown): string {
  if (typeof v === "string") return isPlainString(v) ? v : JSON.stringify(v);
  return JSON.stringify(v ?? null);
}

/** Texto de arquivo (`---` frontmatter `---` corpo) a partir da nota do banco. */
export function serializeNote(frontmatter: Frontmatter, body: string): string {
  const keys = Object.keys(frontmatter);
  if (!keys.length) return body;
  return `---\n${keys.map((k) => `${key(k)}: ${emit(frontmatter[k])}`).join("\n")}\n---\n${body}`;
}

function value(raw: string): unknown {
  const s = raw.trim();
  if (s === "") return null;
  if (/^(true|false|null)$/.test(s) || /^-?\d+(\.\d+)?$/.test(s) || /^[[{"]/.test(s)) {
    try {
      return JSON.parse(s);
    } catch {
      /* YAML que não é JSON: cai para texto */
    }
  }
  if (/^\[.*\]$/.test(s)) return s.slice(1, -1).split(",").map((x) => x.trim().replace(/^(['"])(.*)\1$/, "$2")).filter(Boolean);
  if (s.length >= 2 && s[0] === "'" && s.endsWith("'")) return s.slice(1, -1);
  return s;
}

export interface ParsedNoteText {
  frontmatter: Frontmatter;
  body: string;
  title: string | null;
}

/** Texto de arquivo -> frontmatter (tipos preservados) e corpo. */
export function parseNoteText(input: string): ParsedNoteText {
  const text = input.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const m = /^---[ \t]*\n([\s\S]*?)\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
  const frontmatter: Frontmatter = {};
  let body = text;
  if (m) {
    body = text.slice(m[0].length);
    let list: string | null = null;
    for (const line of m[1].split("\n")) {
      const item = /^\s+-\s*(.*)$/.exec(line) ?? /^-\s+(.*)$/.exec(line);
      if (item && list) {
        (frontmatter[list] as unknown[]).push(value(item[1]));
        continue;
      }
      const kv = /^("(?:[^"\\]|\\.)*"|[^\s:#\-"'[{][^:]*?):\s*(.*)$/.exec(line);
      if (kv) kv[1] = parseKey(kv[1]);
      if (!kv) continue;
      list = null;
      if (kv[2].trim() === "") {
        frontmatter[kv[1]] = [];
        list = kv[1];
      } else frontmatter[kv[1]] = value(kv[2]);
    }
  }
  const title = /^>\s*\*\*Título:\*\*\s*(.+)$/m.exec(body)?.[1].trim() ?? /^#\s+(.+)$/m.exec(body)?.[1].trim() ?? null;
  return { frontmatter, body, title };
}
