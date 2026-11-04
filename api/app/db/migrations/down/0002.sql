-- Reversão da 0002 (rodada por app/db/migrator.py rollback(conn, 2), numa transação; testada em
-- tests/test_migrations.py). Devolve o índice legado em public exatamente ao estado da 0001.
-- ⛔ DESTRUTIVA: apaga todo o conhecimento do schema biblo (notas, revisões, anexos, entregas, tokens, auditoria).
-- Só com confirmação humana explícita e backup (pg_dump) antes: Constitution § 8.

DELETE FROM public.chunks WHERE note_id IS NOT NULL;
DROP INDEX public.idx_chunks_note_missing_embedding;
ALTER TABLE public.chunks DROP CONSTRAINT chunks_note_ordinal_unique;
ALTER TABLE public.chunks DROP CONSTRAINT chunks_one_owner;
ALTER TABLE public.chunks DROP COLUMN note_id;
ALTER TABLE public.chunks ALTER COLUMN document_id SET NOT NULL;

DROP SCHEMA biblo CASCADE;

DELETE FROM public.schema_migrations WHERE version = 2;
