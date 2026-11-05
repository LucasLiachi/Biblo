/**
 * Destaque de código leve para blocos cercados (live preview e leitura). O Biblo não carrega os pacotes de
 * linguagem do CodeMirror (`@codemirror/language-data`); este tokenizador cobre comentários, strings, números e
 * palavras-chave das linguagens mais comuns nas notas. Saída sempre como faixas ou texto escapado: nunca HTML do autor.
 */

export type TokenKind = "comment" | "string" | "number" | "keyword";

export interface CodeToken {
  from: number;
  to: number;
  kind: TokenKind;
}

const KEYWORDS = {
  c: "break case catch class const continue default do else enum export extends false finally for function if import in instanceof interface let new null return static super switch this throw true try type typeof undefined var void while yield async await of from as implements public private protected readonly",
  py: "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield self",
  sh: "if then else elif fi for while do done case esac in function return export local echo exit",
  sql: "select from where insert into values update set delete create table index view drop alter add join left right inner outer on group by order having limit offset as and or not null is in distinct union all primary key references default",
};

const FAMILY: Record<string, keyof typeof KEYWORDS> = {
  js: "c", jsx: "c", ts: "c", tsx: "c", javascript: "c", typescript: "c", java: "c", c: "c", cpp: "c", "c++": "c",
  cs: "c", csharp: "c", go: "c", rust: "c", rs: "c", kotlin: "c", swift: "c", php: "c", json: "c",
  py: "py", python: "py", rb: "py", ruby: "py",
  sh: "sh", bash: "sh", zsh: "sh", shell: "sh", yaml: "sh", yml: "sh", toml: "sh", dockerfile: "sh",
  sql: "sql", postgres: "sql", postgresql: "sql",
};

const keywordSets = new Map<string, Set<string>>();
function keywordsFor(family: keyof typeof KEYWORDS): Set<string> {
  let set = keywordSets.get(family);
  if (!set) keywordSets.set(family, (set = new Set(KEYWORDS[family].split(" "))));
  return set;
}

/** Faixas de destaque em `code` (posições relativas ao texto). */
export function highlightCode(code: string, lang: string): CodeToken[] {
  const family = FAMILY[lang.trim().toLowerCase()] ?? "c";
  const kw = keywordsFor(family);
  const hashComment = family === "py" || family === "sh";
  const tokens: CodeToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    const rest = code.slice(i);
    let m: RegExpExecArray | null = null;
    if ((family === "c" || family === "sql") && rest.startsWith("/*")) {
      const end = code.indexOf("*/", i + 2);
      const to = end < 0 ? code.length : end + 2;
      tokens.push({ from: i, to, kind: "comment" });
      i = to;
    } else if (
      (family === "c" && rest.startsWith("//")) ||
      (hashComment && ch === "#") ||
      (family === "sql" && rest.startsWith("--"))
    ) {
      const end = code.indexOf("\n", i);
      const to = end < 0 ? code.length : end;
      tokens.push({ from: i, to, kind: "comment" });
      i = to;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < code.length && code[j] !== ch && (code[j] !== "\n" || ch === "`")) j += code[j] === "\\" ? 2 : 1;
      const to = Math.min(j + 1, code.length);
      tokens.push({ from: i, to, kind: "string" });
      i = to;
    } else if ((m = /^\d[\d_]*(\.\d+)?([eE][+-]?\d+)?/.exec(rest)) && !/[\w$]/.test(code[i - 1] ?? "")) {
      tokens.push({ from: i, to: i + m[0].length, kind: "number" });
      i += m[0].length;
    } else if ((m = /^[A-Za-z_$][\w$]*/.exec(rest))) {
      const word = m[0];
      if (kw.has(family === "sql" ? word.toLowerCase() : word)) tokens.push({ from: i, to: i + word.length, kind: "keyword" });
      i += word.length;
    } else {
      i++;
    }
  }
  return tokens;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Código → HTML escapado com `<span class="tok-…">` (leitura). */
export function highlightToHtml(code: string, lang: string): string {
  let out = "";
  let last = 0;
  for (const t of highlightCode(code, lang)) {
    out += escapeHtml(code.slice(last, t.from));
    out += `<span class="tok-${t.kind}">${escapeHtml(code.slice(t.from, t.to))}</span>`;
    last = t.to;
  }
  return out + escapeHtml(code.slice(last));
}
