import type { ApiV1, Library, NoteSummary } from "../api/v1";
import { baseName, insideLibrary, libraryOf, parentOf, stripExtension } from "./paths";

/** Caminho de arquivo de uma nota: `biblioteca/pasta/slug.md` (a biblioteca vem pelo `slug`). */
export function pathOfNote(note: Pick<NoteSummary, "folder_path" | "slug">, library: Pick<Library, "slug">): string {
  return [library.slug, note.folder_path, `${note.slug}.md`].filter(Boolean).join("/");
}

/**
 * Acha a nota do banco que corresponde a um caminho da árvore de arquivos. Casa a biblioteca pelo `slug` ou pelo
 * `name`, e a nota pelo `slug` (e pela pasta, quando houver mais de uma com o mesmo slug). Qualquer falha ou resposta
 * fora do contrato vira `null`: o chamador cai no editor de arquivos.
 */
export async function findNoteByPath(api: ApiV1, path: string): Promise<NoteSummary | null> {
  try {
    const libs = await api.libraries.list();
    if (!Array.isArray(libs)) return null;
    const libName = libraryOf(path);
    const lib = libs.find((l) => l.slug === libName || l.name === libName);
    if (!lib) return null;
    const slug = stripExtension(baseName(path));
    const folder = parentOf(insideLibrary(path));
    const page = await api.notes.list({ library_id: lib.id, q: slug, limit: 50 });
    const items = Array.isArray(page?.items) ? page.items : [];
    const bySlug = items.filter((n) => n.slug === slug);
    return bySlug.find((n) => n.folder_path === folder) ?? (bySlug.length === 1 ? bySlug[0] : null);
  } catch {
    return null;
  }
}
