"""Tabela EXPLÍCITA e versionada do mapeamento da biblioteca legada `principal` → biblioteca `second-brain` (KB-T07-PRINCIPAL).

Nada aqui é heurística: cada arquivo de origem tem a sua linha, com área, subárea (pastas do CONTRATO § 7, conferidas
contra `biblo.taxonomy_*` da migração 0002), importância (CORE/SUPPORT/TEMP do slug), conceito, data AAAA-MM-DD (o mtime
do arquivo em 2026-11-05, gravado aqui para o slug não mudar se o arquivo for copiado sem preservar a data) e a
justificativa. Arquivo que não está na tabela NÃO é importado: aparece no relatório em `arquivos_fora_da_tabela`.

Decisões do humano (2026-11-05): tudo entra DENTRO das áreas/subáreas do CONTRATO (validação ligada); a `.lixeira/` entra
(notas ARQUIVADAS, importância TEMP); o arquivo corrompido entra como anexo, nunca como nota; `.biblo/settings.json`
(configuração, pode ter segredo) nunca é lido nem importado.

Slug da nota: `AAAA-MM-DD_<ÁREA>_<SUB>_<IMPORTÂNCIA>_<conceito>_vNN` (CONTRATO § 6); conceito em kebab-case, sem acento, ≤ 60.
"""

from __future__ import annotations

from dataclasses import dataclass

LIBRARY_NAME = "principal"  # prefixo de origem: `importacao:principal/<caminho>`
EXCLUDED_DIRS: dict[str, str] = {
    ".biblo": "configuração da biblioteca legada (pode conter segredo): nunca lida nem importada (decisão do humano)",
}

TEC = "TEC_Tecnologia"
DEV = "DEV_Desenvolvimento-Software"
FRR = "FRR_Ferramentas"


@dataclass(frozen=True)
class NoteEntry:
    src: str  # caminho na biblioteca legada
    area: str  # pasta da área (CONTRATO § 7)
    sub: str  # pasta da subárea
    importance: str  # CORE | SUPPORT | TEMP
    concept: str
    date: str  # AAAA-MM-DD (mtime do arquivo)
    why: str
    version: int = 1
    archived: bool = False
    aliases: tuple[str, ...] = ()  # nomes antigos (stem) pelos quais outras notas a citam em [[wikilink]]
    attach: tuple[str, ...] = ()  # `src` de anexos ligados à nota (note_attachments)


@dataclass(frozen=True)
class AttachmentEntry:
    src: str
    area: str
    sub: str
    mime: str
    why: str
    archived: bool = False  # veio da lixeira (o schema não tem status de anexo: fica registrado na origem e no relatório)


NOTES: tuple[NoteEntry, ...] = (
    NoteEntry(
        "notas/arquitetura.md",
        TEC,
        DEV,
        "CORE",
        "arquitetura-tecnica-do-biblo",
        "2026-10-12",
        "Arquitetura técnica (React, FastAPI, PostgreSQL) do Biblo: desenvolvimento de software; fundamental e atemporal.",
        aliases=("arquitetura",),
        attach=("diagramas/fluxo.excalidraw",),
    ),  # fmt: skip
    NoteEntry(
        "notas/bem-vindo.md",
        TEC,
        FRR,
        "SUPPORT",
        "bem-vindo-ao-biblo",
        "2026-10-12",
        "Guia de uso do Biblo (atalhos, wikilinks, Excalidraw): documentação de uma ferramenta, não de desenvolvimento.",
        aliases=("bem-vindo",),
    ),  # fmt: skip
    NoteEntry(
        "notas/nova-nota.md",
        TEC,
        FRR,
        "TEMP",
        "nova-nota",
        "2026-10-12",
        "Placeholder vazio ('# nova-nota') criado pela ferramenta: entra como rascunho TEMP, ativo.",
        aliases=("nova-nota",),
    ),  # fmt: skip
    NoteEntry(
        "projetos/arquitetura-conflito-202610121948.md",
        TEC,
        DEV,
        "TEMP",
        "arquitetura-tecnica-do-biblo-copia-de-conflito",
        "2026-10-12",
        "Cópia de conflito da arquitetura (+ uma linha de edição concorrente): conceito distinto para o slug não colidir; "
        "TEMP por ser duplicata.",
        aliases=("arquitetura-conflito-202610121948",),
        attach=("diagramas/fluxo.excalidraw",),
    ),  # fmt: skip
    NoteEntry(
        "projetos/modulo-a/especificacao.md",
        TEC,
        DEV,
        "SUPPORT",
        "especificacao-do-modulo-a",
        "2026-10-14",
        "Especificação (tabela e fluxograma de exemplo) do módulo A: desenvolvimento; ligada ao diagrama da mesma pasta.",
        attach=("projetos/modulo-a/arquitetura-diagrama.excalidraw",),
    ),  # fmt: skip
    NoteEntry(
        ".lixeira/nota-2028.md",
        TEC,
        FRR,
        "TEMP",
        "nota-2028",
        "2026-10-12",
        "Nota de teste ('Documento carregado no Biblo Knowledge Studio') vinda da lixeira: arquivada.",
        archived=True,
    ),  # fmt: skip
    NoteEntry(
        ".lixeira/nota-6563.md",
        TEC,
        FRR,
        "TEMP",
        "nota-6563",
        "2026-10-12",
        "Nota de teste ('Documento aberto no Biblo Knowledge Studio') vinda da lixeira: arquivada.",
        archived=True,
    ),  # fmt: skip
)

JSON_MIME = "application/json"
ATTACHMENTS: tuple[AttachmentEntry, ...] = (
    AttachmentEntry(
        "diagramas/fluxo.excalidraw",
        TEC,
        DEV,
        JSON_MIME,
        "Diagrama do fluxo vault/FastAPI/PostgreSQL/React: tema da arquitetura.",
    ),
    AttachmentEntry(
        "projetos/modulo-a/arquitetura-diagrama.excalidraw",
        TEC,
        DEV,
        JSON_MIME,
        "Diagrama vazio do módulo A (projetos): mesmo tema da especificação.",
    ),  # fmt: skip
    AttachmentEntry(
        "projetos/novo-diagrama.excalidraw", TEC, DEV, JSON_MIME, "Diagrama vazio na pasta de projetos: sem nota clara."
    ),
    AttachmentEntry(
        "assets/wallpapers-1.jpg",
        TEC,
        FRR,
        "image/jpeg",
        "Imagem de teste do Biblo (papel de parede, 100 KB, sem relação com nota): fica em Ferramentas.",
    ),  # fmt: skip
    AttachmentEntry(".lixeira/diagrama-0275.excalidraw", TEC, FRR, JSON_MIME, "Diagrama de teste da lixeira.", archived=True),
    AttachmentEntry(".lixeira/diagrama-2561.excalidraw", TEC, FRR, JSON_MIME, "Diagrama de teste da lixeira.", archived=True),
    AttachmentEntry(".lixeira/diagrama-6121.excalidraw", TEC, FRR, JSON_MIME, "Diagrama de teste da lixeira.", archived=True),
    AttachmentEntry(".lixeira/diagrama-8932.excalidraw", TEC, FRR, JSON_MIME, "Diagrama de teste da lixeira.", archived=True),
    AttachmentEntry(".lixeira/diagrama-9086.excalidraw", TEC, FRR, JSON_MIME, "Diagrama de teste da lixeira.", archived=True),
    AttachmentEntry(
        ".lixeira/bem-vindo.md.corrompido-com-json-de-diagrama",
        TEC,
        FRR,
        "application/octet-stream",
        "Arquivo corrompido (JSON de diagrama no lugar de uma nota): nunca vira nota; anexo opaco.",
        archived=True,
    ),  # fmt: skip
)
