import { useLayoutEffect, useMemo, useRef } from "react";

import { api } from "../api/client";
import { renderNoteHtml } from "../lib/livePreview/render";
import { cachedEmbed, externalImageButton, fillEmbed, followWikilink } from "../lib/livePreview/widgets";
import { renderMermaid } from "../lib/mermaid";
import type { LinkResolver } from "../lib/wikilinks";

interface MarkdownPreviewProps {
  source: string;
  /** Biblioteca do cliente de arquivos antigo (imagens relativas). Ignorado quando há `resolver`. */
  library: string;
  theme: "dark" | "light";
  onOpenLink: (target: string, section?: string | null) => void;
  onToggleTask?: (line: number) => void;
  /** Resolvedor da biblioteca (cliente v1): marca links quebrados, embute imagens e notas (transclusão). */
  resolver?: LinkResolver | null;
  /** Clique em link para nota inexistente (CA1). Sem ele, o link vai para `onOpenLink`. */
  onCreateFromLink?: (name: string) => void;
}

/** Profundidade máxima de transclusão (nota que embute nota que embute nota…). */
const MAX_EMBED_DEPTH = 2;

/**
 * Estilos do que só o renderizador novo produz (callout, embed, destaque, imagem externa). Texto fixo, nunca
 * conteúdo da nota.
 */
const PREVIEW_CSS = `
.md-preview .callout { border-left: 3px solid var(--accent-wikilink-fg); background: var(--accent-wikilink-bg); padding: var(--space-2) var(--space-4); border-radius: var(--radius-sm); color: var(--foreground); }
.md-preview .callout-title { display: block; font-weight: 600; }
.md-preview .callout-type { font-weight: 700; margin-right: 0.4em; }
.md-preview .md-embed { display: block; border: 1px solid var(--border); border-radius: var(--radius-md); padding: var(--space-2) var(--space-4); margin: var(--space-2) 0; }
.md-preview .md-embed .embed-title { font-weight: 600; background: none; border: 0; padding: 0; color: var(--accent-wikilink-fg); cursor: pointer; }
.md-preview .is-unresolved { opacity: 0.75; text-decoration: underline dashed; }
.md-preview .external-image { border: 1px dashed var(--border); background: none; padding: 0.3em 0.6em; cursor: pointer; color: var(--muted-foreground); }
.md-preview .tok-keyword { color: var(--accent-primary-fg); font-weight: 600; }
.md-preview .tok-string { color: var(--accent-canvas-fg); }
.md-preview .tok-number { color: var(--accent-wikilink-fg); }
.md-preview .tok-comment { color: var(--muted-foreground); font-style: italic; }
`;

export function MarkdownPreview({ source, library, theme, onOpenLink, onToggleTask, resolver, onCreateFromLink }: MarkdownPreviewProps) {
  const ref = useRef<HTMLElement>(null);
  const html = useMemo(
    () =>
      renderNoteHtml(source, {
        // Sem cliente v1, as imagens relativas continuam vindo do cliente de arquivos.
        assetUrl: resolver ? undefined : (rel) => api.assetUrl(library ? `${library}/${rel}` : rel),
      }),
    [source, library, resolver],
  );
  const handlers = useRef({ onOpenLink, onCreateFromLink, resolver });
  handlers.current = { onOpenLink, onCreateFromLink, resolver };

  // O HTML (já sanitizado em lib/livePreview/render.ts) é aplicado aqui, e não via dangerouslySetInnerHTML:
  // o React reaplicaria o markup a cada re-render do pai e apagaria o que é montado depois (Mermaid, embeds).
  useLayoutEffect(() => {
    const article = ref.current;
    if (!article) return;
    article.innerHTML = html;
    let cancelled = false;
    const h = {
      resolver,
      onOpenLink: (t: string, s: string | null) => handlers.current.onOpenLink(t, s),
      onCreateFromLink: handlers.current.onCreateFromLink ? (n: string) => handlers.current.onCreateFromLink?.(n) : undefined,
    };

    const enhance = (root: HTMLElement, depth: number, chain: string[]) => {
      root.querySelectorAll<HTMLElement>(".mermaid-block").forEach(async (block) => {
        const code = block.querySelector(".mermaid-source")?.textContent ?? "";
        try {
          const svg = await renderMermaid(code);
          if (!cancelled) block.innerHTML = svg; // saída do Mermaid em securityLevel "strict"
        } catch (err) {
          if (cancelled) return;
          const pre = document.createElement("pre");
          pre.className = "mermaid-error";
          pre.textContent = `Diagrama Mermaid inválido: ${err instanceof Error ? err.message : String(err)}`;
          block.replaceChildren(pre);
        }
      });
      root.querySelectorAll<HTMLButtonElement>("button.external-image").forEach((btn) => {
        const src = btn.dataset.externalSrc ?? "";
        btn.replaceWith(externalImageButton(src, btn.dataset.alt ?? "", "external-image"));
      });
      if (!resolver) return;
      root.querySelectorAll<HTMLAnchorElement>("a.wikilink").forEach((a) => {
        const target = a.dataset.wikilink ?? "";
        void resolver.resolve(target).then(
          (id) => {
            if (cancelled || id !== null) return;
            a.classList.add("is-unresolved");
            a.title = `"${target}" ainda não existe: clique para criar`;
          },
          () => undefined,
        );
      });
      root.querySelectorAll<HTMLElement>(".md-embed").forEach((box) => {
        const target = box.dataset.embed ?? "";
        const section = box.dataset.section ?? null;
        const label = section ? `${target} > ${section}` : target;
        if (depth >= MAX_EMBED_DEPTH) return; // fica o rótulo
        void cachedEmbed(resolver, target, section).then((result) => {
          if (cancelled) return;
          if (result.kind === "note" && chain.includes(result.noteId)) return; // ciclo: fica o rótulo
          fillEmbed(box, result, h, label);
          if (result.kind === "note") {
            const body = box.querySelector<HTMLElement>(".embed-body");
            if (body) enhance(body, depth + 1, [...chain, result.noteId]);
          }
        });
      });
    };
    enhance(article, 0, []);
    return () => {
      cancelled = true;
    };
  }, [html, theme, resolver]);

  return (
    <>
      <style>{PREVIEW_CSS}</style>
      <article
        ref={ref}
        className="md-preview"
        onClick={(e) => {
          const target = e.target as HTMLElement;
          const link = target.closest<HTMLElement>("[data-wikilink]");
          const task = target.closest<HTMLElement>("[data-task-line]");
          if (link) {
            e.preventDefault();
            void followWikilink(
              {
                resolver: handlers.current.resolver,
                onOpenLink: (t, s) => handlers.current.onOpenLink(t, s),
                onCreateFromLink: handlers.current.onCreateFromLink,
              },
              { target: link.dataset.wikilink ?? "", section: link.dataset.section ?? null, alias: null },
            );
          } else if (task && onToggleTask) {
            onToggleTask(Number(task.dataset.taskLine));
          }
        }}
        onKeyDown={(e) => {
          const task = (e.target as HTMLElement).closest<HTMLElement>("[data-task-line]");
          if (task && onToggleTask && (e.key === " " || e.key === "Enter")) {
            e.preventDefault();
            onToggleTask(Number(task.dataset.taskLine));
          }
        }}
      />
    </>
  );
}
