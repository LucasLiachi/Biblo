"""Mapeamento explícito e versionado das pastas legadas do vault para as pastas do CONTRATO § 7 (KB-T07, decisão humana).

O vault não é alterado: só o DESTINO no banco muda. Nada aqui é heurística: cada par abaixo foi conferido contra
`biblo.taxonomy_areas` / `biblo.taxonomy_subareas` (migração 0002) e usa o mesmo CÓDIGO de área e de subárea.
Pasta legada sem par na tabela fica "sem mapeamento": continua fora da taxonomia e não é importada.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from app.importer.vault import Taxonomy

#: pasta de área legada → pasta de área do CONTRATO
AREA_FOLDER_MAP: dict[str, str] = {
    "TEC_Tec": "TEC_Tecnologia",
    "ADM_Adm": "ADM_Administracao",
    "EXA_Exa": "EXA_Ciencias-Exatas",
}

#: (pasta de área do CONTRATO, pasta de subárea legada) → pasta de subárea do CONTRATO
SUBAREA_FOLDER_MAP: dict[tuple[str, str], str] = {
    ("TEC_Tecnologia", "DADOS_Dados"): "DADOS_Ciencia-Dados",
    ("TEC_Tecnologia", "DEV_Dev"): "DEV_Desenvolvimento-Software",
    ("TEC_Tecnologia", "IA_Ia"): "IA_Inteligencia-Artificial",
    ("TEC_Tecnologia", "INF_Inf"): "INF_Infraestrutura-Redes",
    ("ADM_Administracao", "ESTR_Estr"): "ESTR_Planejamento-Estrategico",
    ("ADM_Administracao", "FIN_Fin"): "FIN_Financas",
    ("ADM_Administracao", "GEST_Gest"): "GEST_Gestao-Lideranca",
    ("EXA_Ciencias-Exatas", "EST_Est"): "EST_Estatistica",
}


def map_parts(parts: tuple[str, ...], taxonomy: Taxonomy) -> tuple[str, ...]:
    """`parts` = pastas abaixo de knowledge/ ou recursos/. Devolve o destino, ou `parts` igual se não há mapeamento
    completo (a pasta fica fora da taxonomia e o importador a recusa como antes)."""
    if not parts:
        return parts
    area = AREA_FOLDER_MAP.get(parts[0], parts[0])
    if area not in taxonomy.areas:
        return parts
    if len(parts) == 1:
        return (area,) if area != parts[0] else parts
    sub = SUBAREA_FOLDER_MAP.get((area, parts[1]), parts[1])
    if sub not in taxonomy.areas[area][1]:
        return parts  # subárea sem equivalente exato: não inventa
    return (area, sub, *parts[2:])


def map_link_key(key: str) -> str:
    """Chave de wikilink (minúscula, com '/') escrita com pastas legadas → a mesma com as pastas do CONTRATO.
    Usa só as tabelas acima; quem decide se o alvo existe é o resolvedor."""
    segs = key.split("/")
    area_l = {k.lower(): v for k, v in AREA_FOLDER_MAP.items()}
    sub_l = {(a.lower(), k.lower()): v for (a, k), v in SUBAREA_FOLDER_MAP.items()}
    out: list[str] = []
    area: str | None = None
    for seg in segs[:-1]:  # o último segmento é o nome da nota
        if seg in area_l:
            area = area_l[seg]
            out.append(area.lower())
        elif area is not None and (area.lower(), seg) in sub_l:
            out.append(sub_l[(area.lower(), seg)].lower())
            area = None
        else:
            area = None
            out.append(seg)
    return "/".join([*out, segs[-1]])
