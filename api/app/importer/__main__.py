"""CLI: python -m app.importer --from /importar/second-brain --library second-brain [--apply]."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import asyncpg

from app import db
from app.config import settings
from app.importer.runner import Options, run_import

LIST_LIMIT = 15


def human_summary(rep: dict[str, Any]) -> str:
    r = rep["resumo"]
    n, a, ln = r["notas"], r["anexos"], r["links"]
    verb = "gravadas" if rep["modo"] == "apply" else "a criar"
    lines = [
        f"== Importação second-brain ({rep['modo'].upper()}) ==",
        f"vault: {rep['vault']}  ·  biblioteca: {rep['biblioteca']['slug']}",
        "",
        f"NOTAS    encontradas {n['encontradas']} · {verb} {n['criadas']} · atualizadas {n['atualizadas']}"
        f" · ignoradas (iguais) {n['ignoradas_iguais']} · conflitos {n['conflitos']} · NÃO importadas {n['nao_importadas']}"
        f" · com aviso do CONTRATO {n['com_aviso_do_contrato']}",
        f"ANEXOS   encontrados {a['encontrados']} · {verb} {a['criados']} · atualizados {a['atualizados']}"
        f" · ignorados (iguais) {a['ignorados_iguais']} · conflitos {a['conflitos']} · NÃO importados {a['nao_importados']}",
        f"LINKS    wikilinks {ln['wikilinks']} · resolvidos {ln['resolvidos']} · quebrados {ln['quebrados']}"
        f" (em título de eixo {ln['quebrados_em_titulo_de_eixo']}, demais {ln['quebrados_demais']}) · ambíguos {ln['ambiguos']}",
        f"ANEXOS CITADOS  resolvidos {r['anexos_citados']['resolvidos']} · quebrados {r['anexos_citados']['quebrados']}",
        f"PASTAS   {'criadas' if rep['modo'] == 'apply' else 'a criar'}: {r.get('pastas_criadas', r.get('pastas_a_criar'))}",
        f"ERROS    {r['erros']}",
    ]

    def block(title: str, items: list[Any], fmt: Any) -> None:
        if not items:
            return
        lines.append("")
        lines.append(f"{title} ({len(items)}):")
        lines.extend(f"  - {fmt(i)}" for i in items[:LIST_LIMIT])
        if len(items) > LIST_LIMIT:
            lines.append(f"  … e mais {len(items) - LIST_LIMIT} (veja o JSON: --json ou --report)")

    if rep.get("mapeadas"):
        lines.append("")
        m = r["mapeadas"]
        lines.append(f"MAPEADAS (pasta legada → pasta do CONTRATO): notas {m['notas']} · anexos {m['anexos']}")
    block("Mapeadas", rep.get("mapeadas", []), lambda i: f"[{i['tipo']}] {i['origem']} → {i['destino']}")
    block("Pastas sem mapeamento (não importadas)", rep.get("sem_mapeamento", []), lambda i: f"{i['pasta']} ({i['itens']} itens)")
    block("Notas NÃO importadas", rep["notas"]["nao_importadas"], lambda i: f"{i['caminho']}: {i['motivo']}")
    block("Conflitos de notas", rep["notas"]["conflitos"], lambda i: f"{i['caminho']}: {i['motivo']}")
    block("Conflitos de anexos", rep["anexos"]["conflitos"], lambda i: f"{i['caminho']}: {i['motivo']}")
    block("Anexos NÃO importados", rep["anexos"]["nao_importados"], lambda i: f"{i['caminho']}: {i['motivo']}")
    block(
        "Violações do CONTRATO (nota/anexo)",
        rep["violacoes_do_contrato"],
        lambda i: f"[{i['severidade']}/{i['codigo']}] {i['caminho']} → {i['acao']}",
    )
    block(
        "Links quebrados fora de títulos de eixo",
        [b for b in rep["links_quebrados"] if not b["em_titulo_de_eixo"]],
        lambda i: f"{i['nota']} → [[{i['alvo']}]] ({i['motivo']})",
    )
    block("Anexos citados e ausentes", rep["anexos_citados_quebrados"], lambda i: f"{i['nota']} → {i['alvo']}")
    block("Erros", rep["erros"], lambda i: f"{i['caminho']}: {i['erro']}")
    return "\n".join(lines)


def parse_args(argv: list[str] | None) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="python -m app.importer", description="Importa o vault second-brain para o banco do Biblo.")
    p.add_argument("--from", dest="source", required=True, type=Path, help="raiz do vault (montada somente leitura)")
    p.add_argument("--library", required=True, help="slug da biblioteca de destino (ex.: second-brain)")
    p.add_argument("--apply", action="store_true", help="grava no banco (o padrão é DRY-RUN: só relatório)")
    p.add_argument("--include-nonconforming", action="store_true", help="grava também o que viola o CONTRATO de forma bloqueante")
    p.add_argument("--strict", action="store_true", help="não grava notas com nem um aviso do CONTRATO")
    p.add_argument("--report", type=Path, help="grava o relatório JSON neste arquivo")
    p.add_argument("--json", action="store_true", help="imprime o relatório JSON completo em vez do resumo")
    return p.parse_args(argv)


async def main_async(args: argparse.Namespace) -> dict[str, Any]:
    # Dry-run: a própria sessão do banco é somente leitura, então nada grava nem por engano.
    server_settings = dict(db.SERVER_SETTINGS)
    if not args.apply:
        server_settings["default_transaction_read_only"] = "on"
    pool = await asyncpg.create_pool(
        user=settings.DB_USER,
        password=settings.DB_PASSWORD,
        database=settings.DB_NAME,
        host=settings.DB_HOST,
        port=settings.DB_PORT,
        min_size=1,
        max_size=2,
        server_settings=server_settings,
    )
    try:
        opts = Options(apply=args.apply, include_nonconforming=args.include_nonconforming, strict=args.strict)
        return await run_import(pool, args.source, args.library, opts)
    finally:
        await pool.close()


def write_report(path: Path, report: dict[str, Any]) -> None:
    """Nome de arquivo não UTF-8 (surrogate) não pode derrubar a gravação do relatório: vira \\udcXX."""
    path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8", errors="backslashreplace")


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    report = asyncio.run(main_async(args))
    if args.report:
        write_report(args.report, report)
    if reconfigure := getattr(sys.stdout, "reconfigure", None):  # nome não UTF-8 não derruba o resumo
        reconfigure(errors="backslashreplace")
    print(json.dumps(report, ensure_ascii=False, indent=2) if args.json else human_summary(report))
    return 1 if report["erros"] else 0


if __name__ == "__main__":
    sys.exit(main())
