-- 0002: application tables, relationships and indexes (PLAN.md §5).
--
-- Every user-owned row carries user_id. Child tables reference their parent through a composite
-- foreign key that includes user_id (and document_id where relevant), so the database itself
-- guarantees a child row belongs to the same user (and document) as its parent. Without this,
-- a user could attach their own row to another user's parent id: RLS checks the child's user_id,
-- and foreign-key checks bypass RLS.

-- ---------------------------------------------------------------------------------------------
-- users and sessions (accessed by the runtime only through auth_* functions and a column grant)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE public.users (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email         citext      NOT NULL UNIQUE CHECK (length(email) BETWEEN 3 AND 254),
  password_hash text        NOT NULL CHECK (length(password_hash) > 0),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.sessions (
  token_hash bytea       PRIMARY KEY CHECK (octet_length(token_hash) = 32),
  user_id    uuid        NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_id_idx    ON public.sessions (user_id);
CREATE INDEX sessions_expires_at_idx ON public.sessions (expires_at);

-- ---------------------------------------------------------------------------------------------
-- documents and versions
-- ---------------------------------------------------------------------------------------------
CREATE TABLE public.documents (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid        NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  title              text        NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  current_version_id uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
CREATE INDEX documents_user_id_idx ON public.documents (user_id);

CREATE TABLE public.document_versions (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id   uuid        NOT NULL,
  user_id       uuid        NOT NULL,
  version_no    integer     NOT NULL CHECK (version_no >= 1),
  -- Globally unique and immutable; NULL once the file has been released (superseded/failed).
  storage_key   text        UNIQUE CHECK (storage_key ~ '^objects/[0-9a-f-]{36}\.pdf$'),
  filename      text        NOT NULL CHECK (length(filename) BETWEEN 1 AND 255),
  size_bytes    bigint      NOT NULL CHECK (size_bytes > 0),
  page_count    integer     CHECK (page_count >= 0),
  status        text        NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued', 'processing', 'ready', 'superseded', 'failed', 'cancelled')),
  error_code    text,
  skipped_pages integer[]   NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, version_no),
  UNIQUE (id, document_id, user_id),
  FOREIGN KEY (document_id, user_id)
    REFERENCES public.documents (id, user_id) ON DELETE CASCADE
);
CREATE INDEX document_versions_user_status_idx ON public.document_versions (user_id, status);
CREATE INDEX document_versions_status_updated_idx ON public.document_versions (status, updated_at)
  WHERE status IN ('queued', 'processing');

-- The current version must be a version of the same document and the same user.
-- NO ACTION: a version cannot be deleted while it is still current.
ALTER TABLE public.documents
  ADD CONSTRAINT documents_current_version_fk
  FOREIGN KEY (current_version_id, id, user_id)
  REFERENCES public.document_versions (id, document_id, user_id);

-- ---------------------------------------------------------------------------------------------
-- chunks and blocks
-- ---------------------------------------------------------------------------------------------
CREATE TABLE public.chunks (
  id              uuid         PRIMARY KEY DEFAULT gen_random_uuid(),
  version_id      uuid         NOT NULL,
  document_id     uuid         NOT NULL,
  user_id         uuid         NOT NULL,
  ordinal         integer      NOT NULL CHECK (ordinal >= 0),
  kind            text         NOT NULL CHECK (kind IN ('text', 'table')),
  page_start      integer      NOT NULL CHECK (page_start >= 1),
  page_end        integer      NOT NULL,
  section_path    text[]       NOT NULL DEFAULT '{}',
  content         text         NOT NULL,
  embed_text      text         NOT NULL,
  embedding       vector(1024) NOT NULL,
  embedding_model text         NOT NULL,
  tsv             tsvector     GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  created_at      timestamptz  NOT NULL DEFAULT now(),
  CHECK (page_end >= page_start),
  UNIQUE (version_id, ordinal),
  UNIQUE (id, user_id),
  FOREIGN KEY (version_id, document_id, user_id)
    REFERENCES public.document_versions (id, document_id, user_id) ON DELETE CASCADE
);
CREATE INDEX chunks_user_version_idx ON public.chunks (user_id, version_id);
CREATE INDEX chunks_tsv_idx ON public.chunks USING gin (tsv);
CREATE INDEX chunks_embedding_hnsw_idx ON public.chunks
  USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);

CREATE TABLE public.chunk_blocks (
  chunk_id    uuid    NOT NULL,
  user_id     uuid    NOT NULL,
  block_index integer NOT NULL CHECK (block_index >= 0),
  page        integer NOT NULL CHECK (page >= 1),
  text        text    NOT NULL,
  PRIMARY KEY (chunk_id, block_index),
  FOREIGN KEY (chunk_id, user_id) REFERENCES public.chunks (id, user_id) ON DELETE CASCADE
);
CREATE INDEX chunk_blocks_user_id_idx ON public.chunk_blocks (user_id);

-- ---------------------------------------------------------------------------------------------
-- conversations, messages, citations
-- ---------------------------------------------------------------------------------------------
CREATE TABLE public.conversations (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid        NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  title      text        NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
CREATE INDEX conversations_user_updated_idx ON public.conversations (user_id, updated_at DESC);

CREATE TABLE public.messages (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id      uuid        NOT NULL,
  user_id              uuid        NOT NULL,
  role                 text        NOT NULL CHECK (role IN ('user', 'assistant')),
  content              text        NOT NULL,
  outcome              text
    CHECK (outcome IN ('answered', 'partial', 'not_found', 'conflict', 'error', 'redacted')),
  redaction_reason     text        CHECK (redaction_reason IN ('source_deleted', 'source_replaced')),
  missing_info         text[]      NOT NULL DEFAULT '{}',
  removed_claims_count integer     NOT NULL DEFAULT 0 CHECK (removed_claims_count >= 0),
  retrieval_meta       jsonb,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id),
  -- Only assistant messages have an outcome; a reason is present exactly when redacted.
  CHECK ((role = 'assistant') = (outcome IS NOT NULL)),
  CHECK ((outcome = 'redacted') = (redaction_reason IS NOT NULL)),
  FOREIGN KEY (conversation_id, user_id)
    REFERENCES public.conversations (id, user_id) ON DELETE CASCADE
);
CREATE INDEX messages_conversation_created_idx ON public.messages (conversation_id, created_at);
CREATE INDEX messages_user_id_idx ON public.messages (user_id);

-- Citations reference the cited document, version and chunk with NO ACTION: chunks or versions
-- cannot be deleted while a citation still points at them. Replacement and deletion must redact
-- the citing messages (deleting their citations) first, which the database therefore enforces.
CREATE TABLE public.citations (
  id          uuid    PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id  uuid    NOT NULL,
  user_id     uuid    NOT NULL,
  document_id uuid    NOT NULL,
  version_id  uuid    NOT NULL,
  chunk_id    uuid    NOT NULL,
  block_start integer NOT NULL CHECK (block_start >= 0),
  block_end   integer NOT NULL,
  page_start  integer NOT NULL CHECK (page_start >= 1),
  page_end    integer NOT NULL,
  quoted_text text    NOT NULL,
  doc_title   text    NOT NULL,
  version_no  integer NOT NULL CHECK (version_no >= 1),
  CHECK (block_end >= block_start),
  CHECK (page_end >= page_start),
  FOREIGN KEY (message_id, user_id) REFERENCES public.messages (id, user_id) ON DELETE CASCADE,
  FOREIGN KEY (version_id, document_id, user_id)
    REFERENCES public.document_versions (id, document_id, user_id),
  FOREIGN KEY (chunk_id, user_id) REFERENCES public.chunks (id, user_id)
);
CREATE INDEX citations_message_id_idx  ON public.citations (message_id);
CREATE INDEX citations_version_id_idx  ON public.citations (version_id);
CREATE INDEX citations_document_id_idx ON public.citations (document_id);
CREATE INDEX citations_chunk_id_idx    ON public.citations (chunk_id);
CREATE INDEX citations_user_id_idx     ON public.citations (user_id);

-- ---------------------------------------------------------------------------------------------
-- triggers
-- ---------------------------------------------------------------------------------------------
CREATE FUNCTION public.document_versions_before_update() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  -- Storage keys are immutable (D12): a key may only be released (set to NULL), never changed.
  IF NEW.storage_key IS DISTINCT FROM OLD.storage_key AND NEW.storage_key IS NOT NULL THEN
    RAISE EXCEPTION 'storage_key is immutable' USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$$;

CREATE TRIGGER document_versions_before_update
  BEFORE UPDATE ON public.document_versions
  FOR EACH ROW EXECUTE FUNCTION public.document_versions_before_update();
