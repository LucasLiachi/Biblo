# Biblo — Adaptador Claude Code

O Biblo é governado pelo SSOT do AILab (`../.ai/`). O `CLAUDE.md` da raiz do AILab é carregado como ancestral e importa
`INDEX.md` e `CONSTITUTION.md`. Aqui fica só o que é específico do Biblo.

## Específico do Biblo
- **Repositório Git próprio**: commits vão para `Biblo/`. Specs em `../.ai/specs/` (módulo `BIBLO`); tasks em `../.ai/tasks/open/`.
- **Branch de task**: `agent/claude-code/<id>` no checkout principal; worktree só com tasks paralelas, em `../.worktrees/Biblo/<id>`
  (`../.ai/process/COORDINATION.md` § 2).
- **Stack**: React 19 + Vite + CodeMirror 6 + Excalidraw (`web/`); FastAPI + asyncpg (`api/`);
  PostgreSQL 17 + pgvector na rede interna `biblo_net`. Web em `127.0.0.1:6110`, API em `127.0.0.1:6111`.
- **Documentação**: `.docs/arquitetura.md` (serviços, API, índice, frontend, configuração), `.docs/backend.md` (regras
  do backend), `.docs/design-system/` (tokens, componentes, marca, proteção).
- **Verificação**: `docker compose --profile test run --rm --build biblo_api_test` (backend; sem `--build` roda a imagem antiga) e `cd web && npm run verify`
  (design system + typecheck + testes + build).
- **Design system**: edite só `.docs/design-system/` e rode `npm run ds:sync`. `web/src/styles/tokens.css`,
  `web/src/styles/bundle.css` e `web/public/brand/*` são cópias geradas.
- **Bibliotecas**: `./bibliotecas/<nome>` é dado do usuário e fica fora do Git. Na raiz só existem bibliotecas; tudo o
  mais vive dentro de uma. Testes nunca escrevem em `./bibliotecas`.
- **Subir**: `(cd .. && scripts/lab up Biblo)`; recriar a `biblo_net` sem perder o volume: `../.ai/context/COMMANDS.md` § 3.

## Ponte de IA (gerada por `bash ../.ai/scripts/sync-ai.sh`, não edite)
`.claude/skills`, `.claude/agents` → SSOT na raiz.
