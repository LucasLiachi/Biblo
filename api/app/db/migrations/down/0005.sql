-- Reversão da 0005 (rodada por app/db/migrator.py rollback(conn, 5), numa transação; testada em
-- tests/test_migrations.py). Volta a FK composta. Falha (e nada muda) se alguma nota entregue já mudou de biblioteca:
-- nesse caso, mova a nota de volta antes.

ALTER TABLE biblo.deliveries DROP CONSTRAINT deliveries_note_exists;
ALTER TABLE biblo.deliveries ADD CONSTRAINT deliveries_note_same_library
    FOREIGN KEY (note_id, library_id) REFERENCES biblo.notes (id, library_id) ON DELETE RESTRICT;

DELETE FROM public.schema_migrations WHERE version = 5;
