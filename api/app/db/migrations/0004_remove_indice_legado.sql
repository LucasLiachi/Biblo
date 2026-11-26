-- 0004 (KB-D11): remove o índice legado de arquivos (public.documents e public.links), que ninguém lê desde o corte
-- para o banco (KB-T06). public.chunks fica, só com chunks de nota; index_meta fica (guarda INDEX_VERSION).
-- Os dados removidos eram derivados dos arquivos antigos e descartáveis. Mesmo assim, no ambiente real esta migração
-- só roda depois de backup (pg_dump) e com aprovação humana: Constitution § 8.

DELETE FROM public.chunks WHERE note_id IS NULL;
ALTER TABLE public.chunks DROP CONSTRAINT chunks_one_owner;
-- Leva junto a FK para documents, o UNIQUE (document_id, ordinal) e o idx_chunks_missing_embedding.
ALTER TABLE public.chunks DROP COLUMN document_id;
ALTER TABLE public.chunks ALTER COLUMN note_id SET NOT NULL;

DROP TABLE public.links;
DROP TABLE public.documents;
