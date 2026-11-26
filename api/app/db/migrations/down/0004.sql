-- Reversão da 0004 (rodada por app/db/migrator.py rollback(conn, 4), numa transação; testada em
-- tests/test_migrations.py). Devolve a estrutura do índice legado ao estado da 0003, com as tabelas vazias: os dados
-- legados apagados pela 0004 não voltam (só pelo backup tirado antes dela).

CREATE TABLE public.documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    path TEXT UNIQUE NOT NULL,
    link_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('markdown', 'diagram')),
    title TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_documents_link_key ON public.documents (link_key);

CREATE TABLE public.links (
    source_id UUID NOT NULL REFERENCES public.documents(id) ON DELETE CASCADE,
    target_key TEXT NOT NULL,
    PRIMARY KEY (source_id, target_key)
);
CREATE INDEX idx_links_target_key ON public.links (target_key);

ALTER TABLE public.chunks ALTER COLUMN note_id DROP NOT NULL;
ALTER TABLE public.chunks ADD COLUMN document_id UUID REFERENCES public.documents(id) ON DELETE CASCADE;
ALTER TABLE public.chunks ADD CONSTRAINT chunks_document_id_ordinal_key UNIQUE (document_id, ordinal);
ALTER TABLE public.chunks ADD CONSTRAINT chunks_one_owner CHECK (num_nonnulls(document_id, note_id) = 1);
CREATE INDEX idx_chunks_missing_embedding ON public.chunks (document_id) WHERE embedding IS NULL;

DELETE FROM public.schema_migrations WHERE version = 4;
