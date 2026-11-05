-- Reversão da 0003 (rodada por app/db/migrator.py rollback(conn, 3), numa transação; testada em
-- tests/test_revisions_migration.py). Só remove o índice: nenhum dado é tocado.

DROP INDEX biblo.idx_note_revisions_restored_from;
