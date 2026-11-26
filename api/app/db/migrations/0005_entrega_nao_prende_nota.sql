-- 0005 (KB-D14): o Biblo é independente do Vegapunk. Uma entrega é só um registro de recebimento: ela não prende a
-- nota à biblioteca onde chegou. Troca a FK composta (note_id, library_id) por uma FK simples para a nota.
-- `deliveries.library_id` continua sendo a biblioteca do momento da entrega (histórico, só acréscimo).
-- Não apaga nem altera linha nenhuma.

ALTER TABLE biblo.deliveries DROP CONSTRAINT deliveries_note_same_library;
ALTER TABLE biblo.deliveries ADD CONSTRAINT deliveries_note_exists
    FOREIGN KEY (note_id) REFERENCES biblo.notes (id) ON DELETE RESTRICT;
