-- 0003: índice para a compactação de autosaves (KB-T03, ressalva da revisão; spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO § 3.3).
--
-- A compactação roda a cada revisão não-autosave e precisa saber, para cada autosave da nota, se alguma restauração
-- aponta para ele (restored_from_id). Sem índice, essa checagem varre note_revisions inteira. Parcial: só as
-- revisões `restauracao` têm restored_from_id.
-- Reverter: `migrator.rollback(conn, 3)` (down/0003.sql), que só remove o índice. Não edite depois de aplicado.

CREATE INDEX idx_note_revisions_restored_from ON biblo.note_revisions (restored_from_id)
    WHERE restored_from_id IS NOT NULL;
