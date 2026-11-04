-- 0002: o banco passa a ser a fonte do conhecimento (spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO § 3.1, KB-T01).
--
-- Tudo novo fica no schema `biblo` e é sempre referenciado com prefixo. O índice legado (public.documents, chunks,
-- links, index_meta) continua intacto e em uso pelo indexador atual; a migração dos dados dele para as notas é do
-- KB-T06. Única mudança no legado: public.chunks ganha `note_id` (nulo para os chunks atuais).
-- Reverter: `migrator.rollback(conn, 2)`, que roda down/0002.sql (testado). Apaga o conhecimento do schema biblo:
-- ação destrutiva, Constitution § 8.
--
-- Nenhum nome de tabela/índice/sequência do schema biblo repete um de public (teste). O role da produção se chama
-- `biblo` e o search_path padrão é ("$user", public): psql, scripts ou um rollback de código resolvem `links`,
-- `chunks` e `documents` sem prefixo, e precisam continuar caindo em public. A API ainda fixa search_path = public.
-- Não edite depois de aplicado: mudança nova = arquivo novo.

CREATE SCHEMA biblo;

-- ── Funções de apoio ───────────────────────────────────────────────────────────────────────────────────────

CREATE FUNCTION biblo.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    NEW.updated_at := now();
    RETURN NEW;
END $$;

-- Tabelas só de acréscimo (audit_log): nada de UPDATE nem DELETE.
CREATE FUNCTION biblo.forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'biblo.%: registro imutável (% bloqueado)', TG_TABLE_NAME, TG_OP;
END $$;

-- Revisões: histórico imutável. UPDATE nunca; DELETE só de autosave (compactação, § 3.3) ou, para apagar uma nota
-- de vez (K4: comando com confirmação), com `SET LOCAL biblo.allow_revision_purge = 'on'` na transação.
CREATE FUNCTION biblo.guard_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'biblo.note_revisions: revisão imutável (UPDATE bloqueado)';
    END IF;
    IF OLD.kind <> 'autosave' AND coalesce(current_setting('biblo.allow_revision_purge', true), '') <> 'on' THEN
        RAISE EXCEPTION 'biblo.note_revisions: revisão % imutável (só autosave pode ser compactado)', OLD.kind;
    END IF;
    RETURN OLD;
END $$;

CREATE FUNCTION biblo.has_no_duplicates(items TEXT[]) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT count(*) = count(DISTINCT x) FROM unnest(items) AS x
$$;

-- ── Taxonomia (CONTRATO § 7; pastas do § 3) ────────────────────────────────────────────────────────────────

CREATE TABLE biblo.taxonomy_areas (
    code TEXT PRIMARY KEY CHECK (code ~ '^[A-Z]{2,5}$'),
    name TEXT NOT NULL CHECK (btrim(name) <> ''),
    folder TEXT NOT NULL UNIQUE CHECK (folder LIKE code || '\_%'),
    position INT NOT NULL UNIQUE
);

CREATE TABLE biblo.taxonomy_subareas (
    area_code TEXT NOT NULL REFERENCES biblo.taxonomy_areas (code) ON DELETE RESTRICT,
    code TEXT NOT NULL CHECK (code ~ '^[A-Z]{2,5}$'),
    name TEXT NOT NULL CHECK (btrim(name) <> ''),
    folder TEXT NOT NULL CHECK (folder LIKE code || '\_%'),
    position INT NOT NULL,
    PRIMARY KEY (area_code, code),
    UNIQUE (area_code, folder),
    UNIQUE (area_code, position)
);

INSERT INTO biblo.taxonomy_areas (code, name, folder, position) VALUES
    ('TEC', 'Tecnologia', 'TEC_Tecnologia', 1),
    ('ADM', 'Administração', 'ADM_Administracao', 2),
    ('HUM', 'Ciências Humanas', 'HUM_Ciencias-Humanas', 3),
    ('EXA', 'Ciências Exatas', 'EXA_Ciencias-Exatas', 4),
    ('SAU', 'Ciências da Saúde', 'SAU_Ciencias-Saude', 5),
    ('SOC', 'Sociais Aplicadas', 'SOC_Sociais-Aplicadas', 6),
    ('BIO', 'Ciências Biológicas', 'BIO_Ciencias-Biologicas', 7),
    ('LLA', 'Linguística/Letras/Artes', 'LLA_Linguistica-Letras-Artes', 8),
    ('IDI', 'Idiomas', 'IDI_Idiomas', 9),
    ('ENG', 'Engenharias', 'ENG_Engenharias', 10),
    ('AGR', 'Ciências Agrárias', 'AGR_Ciencias-Agrarias', 11);

-- Pastas de subárea como estão no vault (o disco é a verdade, TAXONOMIA.md); ordem do CONTRATO § 7.
INSERT INTO biblo.taxonomy_subareas (area_code, code, name, folder, position) VALUES
    ('TEC', 'IA', 'Inteligência Artificial', 'IA_Inteligencia-Artificial', 1),
    ('TEC', 'DEV', 'Desenvolvimento de Software', 'DEV_Desenvolvimento-Software', 2),
    ('TEC', 'SEG', 'Segurança da Informação', 'SEG_Seguranca-Informacao', 3),
    ('TEC', 'INF', 'Infraestrutura e Redes', 'INF_Infraestrutura-Redes', 4),
    ('TEC', 'DADOS', 'Ciência de Dados', 'DADOS_Ciencia-Dados', 5),
    ('TEC', 'FRR', 'Ferramentas', 'FRR_Ferramentas', 6),
    ('ADM', 'GEST', 'Gestão e Liderança', 'GEST_Gestao-Lideranca', 1),
    ('ADM', 'MKT', 'Marketing e Vendas', 'MKT_Marketing-Vendas', 2),
    ('ADM', 'FIN', 'Finanças', 'FIN_Financas', 3),
    ('ADM', 'RH', 'Recursos Humanos', 'RH_Recursos-Humanos', 4),
    ('ADM', 'ESTR', 'Planejamento Estratégico', 'ESTR_Planejamento-Estrategico', 5),
    ('HUM', 'EDU', 'Educação', 'EDU_Educacao', 1),
    ('HUM', 'HIS', 'História', 'HIS_Historia', 2),
    ('HUM', 'PSI', 'Psicologia', 'PSI_Psicologia', 3),
    ('HUM', 'FIL', 'Filosofia', 'FIL_Filosofia', 4),
    ('EXA', 'MAT', 'Matemática', 'MAT_Matematica', 1),
    ('EXA', 'FIS', 'Física', 'FIS_Fisica', 2),
    ('EXA', 'QUI', 'Química', 'QUI_Quimica', 3),
    ('EXA', 'EST', 'Estatística', 'EST_Estatistica', 4),
    ('SAU', 'MED', 'Medicina', 'MED_Medicina', 1),
    ('SAU', 'NUT', 'Nutrição', 'NUT_Nutricao', 2),
    ('SAU', 'FAR', 'Farmácia', 'FAR_Farmacia', 3),
    ('SOC', 'DIR', 'Direito', 'DIR_Direito', 1),
    ('SOC', 'COM', 'Comunicação', 'COM_Comunicacao', 2),
    ('SOC', 'ECO', 'Economia', 'ECO_Economia', 3),
    ('SOC', 'SOC', 'Sociologia', 'SOC_Sociologia', 4),
    ('BIO', 'GEN', 'Genética', 'GEN_Genetica', 1),
    ('BIO', 'ECO', 'Ecologia', 'ECO_Ecologia', 2),
    ('BIO', 'MIC', 'Microbiologia', 'MIC_Microbiologia', 3),
    ('LLA', 'LET', 'Letras', 'LET_Letras', 1),
    ('LLA', 'LIN', 'Linguística', 'LIN_Linguistica', 2),
    ('IDI', 'EN', 'Inglês', 'EN_Ingles', 1),
    ('IDI', 'ES', 'Espanhol', 'ES_Espanhol', 2),
    ('IDI', 'JP', 'Japonês', 'JP_Japones', 3),
    ('ENG', 'CIV', 'Civil', 'CIV_Civil', 1),
    ('ENG', 'ELE', 'Elétrica', 'ELE_Eletrica', 2),
    ('ENG', 'PRO', 'Produção', 'PRO_Producao', 3),
    ('AGR', 'AGRO', 'Agronomia', 'AGRO_Agronomia', 1),
    ('AGR', 'VET', 'Medicina Veterinária', 'VET_Medicina-Veterinaria', 2);

-- ── Bibliotecas e pastas ───────────────────────────────────────────────────────────────────────────────────

CREATE TABLE biblo.libraries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    name TEXT NOT NULL CHECK (btrim(name) <> ''),
    description TEXT NOT NULL DEFAULT '',
    contract_validation BOOLEAN NOT NULL DEFAULT false,  -- K3: valida o CONTRATO (área/subárea, slug, frontmatter)
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Pastas virtuais. `path` é o caminho completo na biblioteca, sem barra inicial ("knowledge/TEC_Tecnologia").
-- Mover uma pasta = atualizar parent_id/path dela e das descendentes (prefixo), sem copiar notas.
CREATE TABLE biblo.folders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    library_id UUID NOT NULL REFERENCES biblo.libraries (id) ON DELETE RESTRICT,
    parent_id UUID,
    name TEXT NOT NULL CHECK (
        name = btrim(name) AND name <> '' AND name NOT IN ('.', '..') AND position('/' IN name) = 0
        AND position(E'\\' IN name) = 0
    ),
    path TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (library_id, path),
    UNIQUE (library_id, id),
    CONSTRAINT folders_parent_same_library FOREIGN KEY (library_id, parent_id)
        REFERENCES biblo.folders (library_id, id) ON DELETE RESTRICT,
    CONSTRAINT folders_path_matches_name CHECK (
        (parent_id IS NULL AND path = name)
        OR (parent_id IS NOT NULL AND parent_id <> id AND right(path, length(name) + 1) = '/' || name)
    )
);
CREATE INDEX idx_folders_parent ON biblo.folders (library_id, parent_id);
CREATE INDEX idx_folders_path_prefix ON biblo.folders (library_id, path text_pattern_ops);

-- ── Notas e revisões ───────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE biblo.notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    library_id UUID NOT NULL REFERENCES biblo.libraries (id) ON DELETE RESTRICT,
    folder_id UUID,  -- NULL = raiz da biblioteca
    -- Formato do CONTRATO § 6 é validado pela API (KB-T04) só nas bibliotecas com contract_validation; aqui, o mínimo.
    slug TEXT NOT NULL CHECK (slug = btrim(slug) AND slug <> '' AND slug !~ '[/\\]' AND slug NOT IN ('.', '..')),
    title TEXT NOT NULL CHECK (btrim(title) <> ''),
    area TEXT REFERENCES biblo.taxonomy_areas (code) ON DELETE RESTRICT,
    subarea TEXT,
    frontmatter JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(frontmatter) = 'object'),
    body TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ativa' CHECK (status IN ('ativa', 'arquivada')),
    archived_at TIMESTAMPTZ,
    current_revision INT,  -- número em note_revisions; NULL só dentro da transação que cria a nota
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),  -- sha256 do corpo
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by TEXT NOT NULL DEFAULT 'humano',
    updated_by TEXT NOT NULL DEFAULT 'humano',
    CONSTRAINT notes_slug_unique UNIQUE NULLS NOT DISTINCT (library_id, folder_id, slug),
    UNIQUE (id, library_id),
    CONSTRAINT notes_folder_same_library FOREIGN KEY (library_id, folder_id)
        REFERENCES biblo.folders (library_id, id) ON DELETE RESTRICT,
    CONSTRAINT notes_subarea_exists FOREIGN KEY (area, subarea)
        REFERENCES biblo.taxonomy_subareas (area_code, code) ON DELETE RESTRICT,
    CONSTRAINT notes_subarea_needs_area CHECK (subarea IS NULL OR area IS NOT NULL),
    CONSTRAINT notes_archived_at CHECK ((status = 'arquivada') = (archived_at IS NOT NULL))
);
CREATE INDEX idx_notes_status ON biblo.notes (library_id, status);
CREATE INDEX idx_notes_taxonomy ON biblo.notes (area, subarea);
CREATE INDEX idx_notes_updated ON biblo.notes (updated_at DESC);
CREATE INDEX idx_notes_frontmatter ON biblo.notes USING gin (frontmatter jsonb_path_ops);
CREATE INDEX idx_notes_title_tsv ON biblo.notes USING gin (to_tsvector('public.portuguese_unaccent'::regconfig, title));
CREATE INDEX idx_notes_title_lower ON biblo.notes (library_id, lower(title));

-- Histórico imutável (trigger guard_revision). Nunca some em cascata: arquivar é UPDATE da nota, e apagar a nota
-- de vez falha enquanto houver revisões (ON DELETE RESTRICT).
CREATE TABLE biblo.note_revisions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    note_id UUID NOT NULL REFERENCES biblo.notes (id) ON DELETE RESTRICT,
    number INT NOT NULL CHECK (number >= 1),
    body TEXT NOT NULL,
    frontmatter JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(frontmatter) = 'object'),
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    author TEXT NOT NULL CHECK (author IN ('humano', 'vegapunk', 'importacao', 'sistema')),
    kind TEXT NOT NULL CHECK (kind IN ('autosave', 'manual', 'nomeada', 'restauracao', 'entrega')),
    label TEXT,
    message TEXT,
    -- Um autosave apontado por restored_from_id não é compactável (o FK recusa o DELETE): a compactação do
    -- KB-T03 precisa pular esses autosaves.
    restored_from_id UUID REFERENCES biblo.note_revisions (id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (note_id, number),
    UNIQUE (id, note_id),
    CONSTRAINT note_revisions_named_has_label CHECK (kind <> 'nomeada' OR (label IS NOT NULL AND btrim(label) <> '')),
    CONSTRAINT note_revisions_restore_source CHECK (restored_from_id IS NULL OR kind = 'restauracao')
);
CREATE INDEX idx_note_revisions_kind ON biblo.note_revisions (note_id, kind, created_at);

-- current_revision aponta para uma revisão da própria nota; adiado para criar nota + revisão 1 na mesma transação.
ALTER TABLE biblo.notes ADD CONSTRAINT notes_current_revision_exists FOREIGN KEY (id, current_revision)
    REFERENCES biblo.note_revisions (note_id, number) DEFERRABLE INITIALLY DEFERRED;

CREATE TRIGGER note_revisions_immutable BEFORE UPDATE OR DELETE ON biblo.note_revisions
    FOR EACH ROW EXECUTE FUNCTION biblo.guard_revision();
CREATE TRIGGER note_revisions_no_truncate BEFORE TRUNCATE ON biblo.note_revisions
    FOR EACH STATEMENT EXECUTE FUNCTION biblo.forbid_change();

-- ── Anexos (K1: no banco, até 50 MB por arquivo) ───────────────────────────────────────────────────────────

CREATE TABLE biblo.attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    library_id UUID NOT NULL REFERENCES biblo.libraries (id) ON DELETE RESTRICT,
    folder_id UUID,  -- recursos/<AREA>/<SUBAREA> (CONTRATO § 3), para a exportação recriar as pastas
    name TEXT NOT NULL CHECK (name = btrim(name) AND name <> '' AND name !~ '[/\\]' AND name NOT IN ('.', '..')),
    mime TEXT NOT NULL CHECK (mime ~ '^[a-z0-9.+-]+/[a-z0-9.+-]+$'),
    size_bytes BIGINT NOT NULL CHECK (size_bytes BETWEEN 0 AND 52428800),
    sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    content BYTEA NOT NULL,
    origin TEXT NOT NULL CHECK (btrim(origin) <> ''),  -- upload, importacao (caminho no vault), vegapunk…
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT attachments_name_unique UNIQUE NULLS NOT DISTINCT (library_id, folder_id, name),
    CONSTRAINT attachments_folder_same_library FOREIGN KEY (library_id, folder_id)
        REFERENCES biblo.folders (library_id, id) ON DELETE RESTRICT,
    CONSTRAINT attachments_size_matches CHECK (octet_length(content) = size_bytes)
);
CREATE INDEX idx_attachments_sha256 ON biblo.attachments (library_id, sha256);

CREATE TABLE biblo.note_attachments (
    note_id UUID NOT NULL REFERENCES biblo.notes (id) ON DELETE CASCADE,
    attachment_id UUID NOT NULL REFERENCES biblo.attachments (id) ON DELETE RESTRICT,
    PRIMARY KEY (note_id, attachment_id)
);
CREATE INDEX idx_note_attachments_attachment ON biblo.note_attachments (attachment_id);

-- ── Derivados das notas (tags, links, chunks) ──────────────────────────────────────────────────────────────

CREATE TABLE biblo.tags (
    id BIGSERIAL PRIMARY KEY,
    name TEXT NOT NULL UNIQUE CHECK (name <> '' AND name = lower(name) AND name !~ '\s' AND left(name, 1) <> '#')
);

CREATE TABLE biblo.note_tags (
    note_id UUID NOT NULL REFERENCES biblo.notes (id) ON DELETE CASCADE,
    tag_id BIGINT NOT NULL REFERENCES biblo.tags (id) ON DELETE CASCADE,
    PRIMARY KEY (note_id, tag_id)
);
CREATE INDEX idx_note_tags_tag ON biblo.note_tags (tag_id);

-- Wikilinks resolvidos. target_note_id NULL = link quebrado; se o alvo some, o link vira quebrado (não some).
CREATE TABLE biblo.note_links (
    source_note_id UUID NOT NULL REFERENCES biblo.notes (id) ON DELETE CASCADE,
    target_key TEXT NOT NULL CHECK (target_key <> ''),
    target_note_id UUID REFERENCES biblo.notes (id) ON DELETE SET NULL,
    PRIMARY KEY (source_note_id, target_key)
);
CREATE INDEX idx_note_links_target_key ON biblo.note_links (target_key);
CREATE INDEX idx_note_links_target_note ON biblo.note_links (target_note_id) WHERE target_note_id IS NOT NULL;

-- Chunks (índice de busca/RAG) passam a poder apontar para uma nota. Os atuais seguem em document_id até o KB-T06.
ALTER TABLE public.chunks ALTER COLUMN document_id DROP NOT NULL;
ALTER TABLE public.chunks ADD COLUMN note_id UUID REFERENCES biblo.notes (id) ON DELETE CASCADE;
ALTER TABLE public.chunks ADD CONSTRAINT chunks_one_owner CHECK (num_nonnulls(document_id, note_id) = 1);
ALTER TABLE public.chunks ADD CONSTRAINT chunks_note_ordinal_unique UNIQUE (note_id, ordinal);
CREATE INDEX idx_chunks_note_missing_embedding ON public.chunks (note_id) WHERE embedding IS NULL AND note_id IS NOT NULL;

-- ── Clientes de serviço, entregas e auditoria ──────────────────────────────────────────────────────────────

-- Tokens de serviço (KB-T02). O hash é salgado (argon2/bcrypt), então a busca é pelo prefixo público do token;
-- o valor em claro só aparece uma vez, na criação.
CREATE TABLE biblo.api_clients (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE CHECK (btrim(name) <> ''),
    token_prefix TEXT NOT NULL UNIQUE CHECK (length(token_prefix) >= 8),
    token_hash TEXT NOT NULL UNIQUE,
    scopes TEXT[] NOT NULL CHECK (
        cardinality(scopes) >= 1 AND scopes <@ ARRAY['ler', 'publicar', 'escrever']::TEXT[] AND array_position(scopes, NULL) IS NULL
        AND biblo.has_no_duplicates(scopes)
    ),
    active BOOLEAN NOT NULL DEFAULT true,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at TIMESTAMPTZ,
    CONSTRAINT api_clients_revoked CHECK (active = (revoked_at IS NULL))
);

-- Uma linha por entrega de produtor. Desfazer = restaurar a revisão anterior (nada aqui é apagado em cascata).
CREATE TABLE biblo.deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    client_id UUID NOT NULL REFERENCES biblo.api_clients (id) ON DELETE RESTRICT,
    idempotency_key TEXT NOT NULL CHECK (btrim(idempotency_key) <> ''),  -- id do item no Vegapunk
    kind TEXT NOT NULL CHECK (kind IN ('criar', 'revisar')),
    library_id UUID NOT NULL REFERENCES biblo.libraries (id) ON DELETE RESTRICT,
    folder_id UUID,
    area TEXT REFERENCES biblo.taxonomy_areas (code) ON DELETE RESTRICT,
    subarea TEXT,
    note_id UUID NOT NULL,
    revision_id UUID NOT NULL,
    base_revision INT CHECK (base_revision >= 1),
    source_url TEXT,
    source_title TEXT,
    source_type TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT deliveries_idempotency UNIQUE (client_id, idempotency_key),
    CONSTRAINT deliveries_folder_same_library FOREIGN KEY (library_id, folder_id)
        REFERENCES biblo.folders (library_id, id) ON DELETE RESTRICT,
    CONSTRAINT deliveries_note_same_library FOREIGN KEY (note_id, library_id)
        REFERENCES biblo.notes (id, library_id) ON DELETE RESTRICT,
    CONSTRAINT deliveries_revision_of_note FOREIGN KEY (revision_id, note_id)
        REFERENCES biblo.note_revisions (id, note_id) ON DELETE RESTRICT,
    CONSTRAINT deliveries_subarea_exists FOREIGN KEY (area, subarea)
        REFERENCES biblo.taxonomy_subareas (area_code, code) ON DELETE RESTRICT,
    CONSTRAINT deliveries_subarea_needs_area CHECK (subarea IS NULL OR area IS NOT NULL),
    CONSTRAINT deliveries_revisar_has_base CHECK ((kind = 'revisar') = (base_revision IS NOT NULL))
);
CREATE INDEX idx_deliveries_created ON biblo.deliveries (created_at DESC);
CREATE INDEX idx_deliveries_note ON biblo.deliveries (note_id);

-- Só acréscimo (UPDATE, DELETE e TRUNCATE bloqueados). Cliente com auditoria não pode ser apagado: revogar é
-- active = false (SET NULL seria um UPDATE aqui, bloqueado pelo trigger).
CREATE TABLE biblo.audit_log (
    id BIGSERIAL PRIMARY KEY,
    actor TEXT NOT NULL CHECK (btrim(actor) <> ''),
    client_id UUID REFERENCES biblo.api_clients (id) ON DELETE RESTRICT,
    action TEXT NOT NULL CHECK (btrim(action) <> ''),
    target_type TEXT,
    target_id TEXT,
    details JSONB NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(details) = 'object'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_log_created ON biblo.audit_log (created_at DESC);
CREATE INDEX idx_audit_log_target ON biblo.audit_log (target_type, target_id);

CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON biblo.audit_log
    FOR EACH ROW EXECUTE FUNCTION biblo.forbid_change();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON biblo.audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION biblo.forbid_change();

CREATE TRIGGER libraries_touch BEFORE UPDATE ON biblo.libraries FOR EACH ROW EXECUTE FUNCTION biblo.touch_updated_at();
CREATE TRIGGER folders_touch BEFORE UPDATE ON biblo.folders FOR EACH ROW EXECUTE FUNCTION biblo.touch_updated_at();
CREATE TRIGGER notes_touch BEFORE UPDATE ON biblo.notes FOR EACH ROW EXECUTE FUNCTION biblo.touch_updated_at();

-- ── Semente: biblioteca second-brain com a árvore do CONTRATO § 3 (K3) ─────────────────────────────────────
-- knowledge/ e recursos/ espelhados, com as pastas de área e subárea. inbox/ não entra no Biblo (§ 3.4).

INSERT INTO biblo.libraries (slug, name, description, contract_validation)
VALUES ('second-brain', 'Second Brain', 'Base de conhecimento do Vegapunk (CONTRATO § 3).', true);

INSERT INTO biblo.folders (library_id, parent_id, name, path)
SELECT l.id, NULL, b.name, b.name
FROM biblo.libraries l, (VALUES ('knowledge'), ('recursos')) AS b (name)
WHERE l.slug = 'second-brain';

INSERT INTO biblo.folders (library_id, parent_id, name, path)
SELECT r.library_id, r.id, a.folder, r.path || '/' || a.folder
FROM biblo.folders r
JOIN biblo.libraries l ON l.id = r.library_id AND l.slug = 'second-brain'
CROSS JOIN biblo.taxonomy_areas a
WHERE r.parent_id IS NULL;

INSERT INTO biblo.folders (library_id, parent_id, name, path)
SELECT f.library_id, f.id, s.folder, f.path || '/' || s.folder
FROM biblo.folders f
JOIN biblo.libraries l ON l.id = f.library_id AND l.slug = 'second-brain'
JOIN biblo.taxonomy_areas a ON f.name = a.folder AND f.parent_id IS NOT NULL
JOIN biblo.taxonomy_subareas s ON s.area_code = a.code;
