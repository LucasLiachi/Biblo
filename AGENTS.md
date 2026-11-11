# Biblo — Instruções para Agentes (Codex e Antigravity)

O Biblo é governado pela fonte única de verdade do AILab, em `../.ai/`. Isso vale também em worktrees `../.worktrees/Biblo/<id>/`.

Antes de agir, leia `../AGENTS.md` (raiz do AILab): ele carrega `.ai/INDEX.md` e `.ai/CONSTITUTION.md`, e o `INDEX.md` roteia o resto.
Antigravity: veja também `../GEMINI.md`.

## Específico do Biblo
- Repositório Git próprio. Branch de task: `agent/<codex|antigravity>/<id>`; worktree só com tasks paralelas.
- Skills chegam por symlinks gerados por `bash ../.ai/scripts/sync-ai.sh` (`.agents/skills`).
- Documentação: `.docs/arquitetura.md`, `.docs/backend.md`, `.docs/design-system/`.
- Verificação: `docker compose --profile test run --rm biblo_api_test` e `cd web && npm run verify`.
- Design system: edite só `.docs/design-system/` e rode `npm run ds:sync`; as cópias em `web/` são geradas.
- `./bibliotecas` é dado do usuário (uma pasta mestra por biblioteca): testes nunca escrevem nele.
- Portas: web `127.0.0.1:6110`, API `127.0.0.1:6111` (`../.ai/context/MAP.md` § 1).
