"""Importador do vault second-brain para o banco do Biblo (KB-T07, spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO § 3.4).

`python -m app.importer --from /importar/second-brain --library second-brain [--apply]`. Sem `--apply` é DRY-RUN
(só relatório). O vault é lido somente leitura; nada é escrito, movido ou apagado nele.
"""
