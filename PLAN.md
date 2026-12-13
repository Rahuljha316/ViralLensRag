# ViralLens "Chat With Your Documents": Implementation Plan

Status: **implemented through M8** (see the milestone table, section 17).
Source of truth for requirements: `ViralLens_Take-Home__Chat_With_Your_Documents.pdf`.
This document records every agreed decision and the milestone plan.

---

## 1. What we are building

A web app where anyone can sign up, upload their own PDFs and ask questions about them in plain language. Answers come only from the user's documents, carry checkable citations, and say "not found" when the evidence is not there.

The six user quotes in the brief are the quality bar:

| Quote | Requirement it creates |
|---|---|
| "A wrong answer is worse than no answer… see where each answer came from" | Grounded answers, citations, abstention, support checking |
| "Nobody else should ever see them, or anything taken from them" | Per-user isolation of files and every derived artefact |
| "Newer version… can't have answers coming from the old one" | Versioning with atomic switch-over and redaction |
| "Long PDFs full of tables" | Background processing, row-preserving table extraction |
| "Written by other people… don't know what's in them" | Document text treated as untrusted data |
| "When I delete something, I expect it to be gone" | Complete deletion plus redaction of dependent answers |

Brief constraints: TypeScript throughout; Next.js + Tailwind frontend; Express backend; RAG built from scratch (no turnkey chat-with-docs product or template); no secrets in the repo; runnable by deployed URL or one command; deliverables include README, AI setup, one AI mistake, demo video.

---

## 2. Decision log

| # | Decision |
|---|---|
| D1 | Modular monolith: Express API process + worker process from one codebase; Next.js UI only proxies to the API. No microservices. |
| D2 | One PostgreSQL + pgvector database for relational data, vectors, full-text search, sessions and the job queue. |
| D3 | `documents.current_version_id` is the only searchable version. Activation and deletion are single transactions. |
| D4 | Row-level security ENABLED and FORCED on every table in `public`. Runtime role cannot bypass it. User context is transaction-local. |
| D5 | Authentication through `SECURITY DEFINER` functions owned by a NOLOGIN role; runtime role has no access to `sessions` or `password_hash`. |
| D6 | Jobs are enqueued with pg-boss inside the same transaction as the state change (`send(..., { db })`). Reconciliation job as a safety net. |
| D7 | Retrieval: vector search + PostgreSQL full-text + RRF. Reranker deferred until evaluation shows a need. Retrieval scores are never proof of answerability. |
| D8 | Generation with numbered passages and block-level citation pointers returned as structured output (one contract for every LLM provider: Gemini, OpenAI, Anthropic), validated and mapped back to chunk, document, version and page. (Until the provider migration: Anthropic `search_result` blocks and native citations.) |
| D9 | Valid citation pointers are not semantic proof: lexical check + automated LLM support checking. Unsupported claims are **removed** and the answer is downgraded to PARTIAL with an explanation. |
| D10 | Replacement and deletion **redact** assistant messages that cited the old or deleted content, delete their citations and retrieval metadata, and keep the user's question, unless the question quotes removed text (M6: 8+ consecutive words or a shared identifier; titles and missing items alike). |
| D11 | Disclosure states exactly what goes to Voyage and to the configured LLM provider (and, only if one is configured, the fallback); the UI reads the provider names from `GET /api/meta/providers`. No retention or training claims until verified against current terms. |
| D12 | Storage keys are globally unique and immutable. `delete-file` is idempotent and needs no user context. |
| D13 | Staged uploads are cleaned up on rollback; an orphan sweeper is the backstop. |
| D14 | Entirely scanned PDFs are rejected; mixed PDFs are processed with a warning listing skipped pages. |
| D15 | The 500 MB per-user limit is a **logical** quota, not a physical disk cap. |
| D16 | Local development: database-only Docker container; Next.js, API and worker run natively. |
| D17 | Work proceeds one milestone at a time, with tests run and a review gate before the next milestone. |

---

## 3. Architecture

```
 Browser ──same origin──▶ apps/web (Next.js UI only; /api/* rewritten to the API)
                                  │
                                  ▼
               ┌──────────────────────────────────────┐
               │ apps/api: HTTP process               │── question, recent turns,
               │ auth · quotas · upload · docs · chat │   retrieved passages,
               │ support checking · redaction         │   verification excerpts ──▶ LLM_PROVIDER (Gemini, OpenAI or Claude)
               └──────┬──────────────────────┬────────┘
     withUser tx (RLS)│   boss.send({db: tx})│ same transaction
                      ▼                      ▼
   ┌──────────────────────────────────────────────────────────┐
   │ PostgreSQL + pgvector (database-only Docker container)   │
   │ public.*  app tables, RLS ENABLED + FORCED               │
   │ pgboss.*  job queue (ids and storage keys only)          │
   └──────────────────────▲───────────────────────────────────┘
                          │
   ┌──────────────────────┴──────────────────────────┐      ┌────────────────────┐
   │ apps/api: worker process                        │─────▶│ StorageAdapter     │
   │ ingest (withUser) · activate + redact           │      │ local disk         │
   │ delete-file (no user context) · orphan sweep    │      │ staging/ objects/  │
   │ reconcile                                       │      └────────────────────┘
   └──────────────────────┬──────────────────────────┘
                          └── chunk text, titles, query text ──▶ Voyage
```

---

## 4. Technology stack

| Area | Choice |
|---|---|
| Monorepo | pnpm workspaces, `concurrently` |
| Web | Next.js (App Router), Tailwind, TanStack Query, react-hook-form + zod, react-markdown (raw HTML off, links as text, no images) |
| API | Express 5, zod, helmet, express-rate-limit, multer (disk), pino with redaction |
| Database | PostgreSQL 17 + pgvector ≥ 0.8, Drizzle ORM + `pg` |
| Jobs | pg-boss 12 (`pgboss` schema), Node ≥ 22.12 |
| PDF | pdfjs-dist (legacy Node build) inside `worker_threads` |
| Passwords | argon2id (`@node-rs/argon2`) |
| Embeddings | Voyage `voyage-4`, 1024 dimensions, `input_type` document/query (configurable) |
| LLM | Selected with `LLM_PROVIDER`: `gemini` (default; `GEMINI_MODEL`, default `gemini-3.5-flash-lite`), `openai` (`OPENAI_MODEL`, default `gpt-4o-mini`) or `anthropic` (`ANTHROPIC_MODEL`, default `claude-opus-5-5`), for every operation; only the selected key is required. `LLM_FALLBACK_PROVIDER` (empty by default) optionally names a fallback, called only after a retryable primary failure; a key alone never enables one (provider selection, after M8; before it: Gemini primary, OpenAI fallback whenever its key was set) |
| Tests | Vitest + supertest against a real Postgres |

Deliberately excluded: LangChain/LlamaIndex, Redis, a separate vector database, reranker (deferred), PDF viewer, streaming answer tokens, OCR.

Provider interfaces (`providers/embedding`, `providers/llm`) are selected by environment variables. Each chunk records `embedding_model`; retrieval filters on the configured model. LLM providers share one structured-output contract (`providers/llm/contract.ts`): the model returns JSON whose citations are `{passage, first_block, last_block}` pointers into the numbered passages sent, and the contract converts them to the same citation pointers the chat module has validated since M4. Adapters (`gemini.ts`, `openai.ts`, `anthropic.ts`) contain only SDK-specific request and response handling; `fallback.ts` holds the one primary/fallback policy.

---

## 5. Data model

```
users 1─* sessions
users 1─* documents 1─* document_versions 1─* chunks 1─* chunk_blocks
            └ current_version_id → document_versions
users 1─* conversations 1─* messages 1─* citations
```

| Table | Key columns |
|---|---|
| `users` | id, email (citext unique), password_hash, created_at |
| `sessions` | token_hash (pk), user_id, expires_at, created_at |
| `documents` | id, user_id, title, current_version_id, created_at |
| `document_versions` | id, document_id, user_id, version_no, storage_key (unique, nullable after release), filename, size_bytes, page_count, status (`queued · processing · ready · superseded · failed · cancelled`), error_code, skipped_pages int[], updated_at |
| `chunks` | id, version_id, document_id, user_id, ordinal, kind (`text · table`), page_start, page_end, section_path, content, embed_text, embedding vector(1024), embedding_model, tsv (generated) |
| `chunk_blocks` | chunk_id, user_id, block_index, page, text (one sentence or one table row) |
| `conversations` | id, user_id, title (from the first question) |
| `messages` | id, conversation_id, user_id, role, content, outcome (`answered · partial · not_found · conflict · error · redacted`), redaction_reason (`source_deleted · source_replaced`), missing_info text[], removed_claims_count, retrieval_meta jsonb (ids and scores only), created_at |
| `citations` | id, message_id, user_id, document_id, version_id, chunk_id, block_start, block_end, page_start, page_end, quoted_text, doc_title, version_no |

Indexes: HNSW (`vector_cosine_ops`, m=16, ef_construction=64) on `chunks.embedding`; GIN on `chunks.tsv`; btree on `(user_id, version_id)`; unique `(document_id, version_no)`; unique `storage_key`.

Searchability rule: `chunks.version_id = documents.current_version_id AND chunks.embedding_model = <configured>`.

---

## 6. Database roles, RLS and authentication

### Roles

| Role | Login | Attributes | Owns | Purpose |
|---|---|---|---|---|
| `app_owner` | migrations only | NOSUPERUSER, NOBYPASSRLS | tables, `pgboss` schema | DDL |
| `app_auth` | NOLOGIN | NOBYPASSRLS | `auth_*` functions | Authentication functions |
| `app_maint` | NOLOGIN | NOBYPASSRLS | `maint_*` functions | Reconciliation and orphan checks |
| `app_runtime` | yes | NOSUPERUSER, NOBYPASSRLS, NOCREATEROLE | nothing | API and worker |

### Policies

- Every table in `public` has `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY`.
- `app_current_user()` = `nullif(current_setting('app.user_id', true), '')::uuid`. Missing context gives NULL, which matches no rows.
- User-owned tables: `FOR ALL TO app_runtime USING (user_id = app_current_user()) WITH CHECK (user_id = app_current_user())`.
- `users`: `app_auth` FOR ALL USING (true); `app_runtime` SELECT on `(id, email, created_at)` only (column grant), policy `id = app_current_user()`.
- `sessions`: `app_auth` FOR ALL USING (true); **no grants to `app_runtime`**.
- `document_versions`: `app_maint` SELECT policy USING (true) with column grant `(id, user_id, status, updated_at, storage_key)` only.

### Authentication functions

All `SECURITY DEFINER`, `SET search_path = pg_catalog, public`, schema-qualified bodies, `REVOKE EXECUTE FROM PUBLIC`, `GRANT EXECUTE TO app_runtime`:

`auth_create_user(email, password_hash)`, `auth_get_credentials(email)` (exact citext match), `auth_create_session(token_hash, user_id, expires_at)`, `auth_resolve_session(token_hash)` (null if expired; extends expiry), `auth_delete_session(token_hash)`, `auth_purge_expired_sessions()`.

The API compares against a dummy argon2 hash when no user is found, so timing does not reveal whether an email exists.

### Maintenance functions

Owned by `app_maint`, same hardening:

- `maint_stale_versions(older_than interval)` returns `(user_id, version_id)` for versions stuck in `queued`/`processing`.
- `maint_referenced_storage_keys(keys text[])` returns the subset of keys still referenced by any version. Returns keys only, no user data.
- `maint_unsearchable_chunk_versions(limit)` (M6) returns `(user_id, version_id)` for versions that still hold chunks but are not their document's current version. Column grants: `documents (id, current_version_id)`, `chunks (user_id, version_id)`, `document_versions.document_id`; no content column.

### Transaction-local user context

`withUser(userId, fn)`: pooled client → `BEGIN` → `SELECT set_config('app.user_id', $1, true)` → `fn(tx)` → `COMMIT` (or `ROLLBACK`). Session-level `SET` is never used. Repositories accept only a transaction object.

Startup check (API and worker refuse to start otherwise): runtime role is not superuser, cannot bypass RLS, owns no table or function; every `public` table has `relrowsecurity` and `relforcerowsecurity`.

---

## 7. Jobs and transactional enqueueing

pg-boss 12 supports `send(name, data, { db })` with a custom adapter (Drizzle: `fromDrizzle(tx, sql)`); the send commits or rolls back with the caller's transaction.

| Queue | Payload | User context | Options |
|---|---|---|---|
| `ingest` | `{ userId, versionId }` | `withUser(userId)` | policy `stately`, `singletonKey = versionId`, `retryLimit 3`, `retryDelay 30`, `retryBackoff`, `expireInSeconds 900`, `heartbeatSeconds 30`, `deadLetter: ingest-dead` |
| `ingest-dead` | `{ userId, versionId }` | `withUser(userId)` | Marks version `failed`, sends `delete-file` in the same transaction |
| `delete-file` | `{ storageKey }` | **none**, no user-owned DB access | `retryLimit 10`, backoff, `deadLetter: delete-file-dead` |
| `delete-file-dead` | `{ storageKey }` | none | Logs the key; the orphan sweeper is the backstop |
| `reconcile` | none | per-row `withUser` after `maint_stale_versions` / `maint_unsearchable_chunk_versions` | Every 10 min; re-sends `ingest` for versions idle > `RECONCILE_STALE_MINUTES` (singleton prevents duplicates), fails them after `RECONCILE_GIVE_UP_HOURS`; removes chunks of non-current versions, redacting answers that cite them (M6) |
| `orphan-sweep` | none | `maint_referenced_storage_keys` only | Every hour (section 8) |

Queues are created at startup with `createQueue()` (a send to a missing queue fails at commit). The `pgboss` schema is created by migrations as `app_owner`; at runtime pg-boss runs with `migrate: false`, `createSchema: false`. Job payloads never contain document content.

---

## 8. Storage

### Keys

- Format: `objects/<uuid>.pdf`, where the UUID is generated per version with `crypto.randomUUID()`.
- Globally unique and **immutable**: never reused, never derived from the filename or user, never renamed. A new version always gets a new key.
- Local adapter maps a key to `STORAGE_DIR/objects/<first 2 chars>/<uuid>.pdf`.
- Every adapter method validates the key against `^objects/[0-9a-f-]{36}\.pdf$` to prevent path traversal.

### Upload with staging and rollback cleanup

1. multer streams the upload to `STORAGE_DIR/staging/<uuid>.part` with the 50 MB limit. Aborted uploads leave only a staging file.
2. Validate magic bytes (`%PDF-`), size, and compute sha256.
3. Promote: move the staged file to its final key (same filesystem, atomic rename).
4. `withUser` transaction: quota checks, insert version with that `storage_key`, cancel older pending versions (sending `delete-file` for their keys), send `ingest`, commit.
5. **If the transaction fails or any step after promotion throws**: delete the final file in the `catch` block (best effort, idempotent). Staging files are always removed in `finally`.
6. A crash between promotion and commit can still leave an orphan; the orphan sweeper handles it.

### delete-file

- Payload is the storage key only. No `withUser`, no reads or writes of user-owned records.
- Validates the key format, then deletes. **A missing file (`ENOENT`) counts as success**, so retries and duplicate jobs are harmless.

### Orphan sweeper (hourly)

- `staging/`: delete `.part` files older than 1 hour.
- `objects/`: list files older than a 1-hour grace period (longer than any upload transaction), call `maint_referenced_storage_keys(batch)`, and delete keys not referenced by any version.
- This also catches files whose `delete-file` job was dead-lettered.

---

## 9. Quotas

| Limit | Value | Enforcement |
|---|---|---|
| File size | 50 MB | `Content-Length` pre-check and multer `fileSize` |
| Pages | 500 | Worker, immediately after opening the PDF (terminal failure, file deleted) |
| Documents | 50 per user | Upload transaction under `pg_advisory_xact_lock(user)` |
| Storage | **500 MB logical per user** | Same transaction |

**Logical storage quota (D15):** usage = `SUM(size_bytes)` over the user's versions with status `queued`, `processing` or `ready`. Superseded, failed and cancelled versions stop counting at the moment they change state, even if physical deletion is still pending. A replacement needs room for both versions until activation. The README states that this is a logical per-user limit, not a physical disk cap; physical disk usage is bounded by idempotent deletion, retries and the orphan sweeper.

---

## 10. Ingestion and PDF handling

### Pipeline (`ingest` job, inside `withUser`)

1. Load the version; stop if missing or cancelled. Set `processing`.
2. Open the PDF in a worker thread with a timeout and heap limit. More than 500 pages, encrypted, or unreadable: terminal failure with a specific code.
3. Classify every page (below).
4. Extract lines and table rows from text pages; strip repeated headers and footers; drop invisible or zero-size text.
5. Build blocks (one sentence or one table row each, with its page) and chunks (prose ≈ 450 tokens with one-block overlap; tables ≈ 400 tokens, header line as block 0, rows never split).
6. `embed_text = "Document: {title} | Section: {path} | Pages {a–b}\n{content}"`; embed with `voyage-4` (`input_type: document`) in batches with backoff.
7. Activation transaction (section 11).

Transient errors (network, 429, provider 5xx, timeout) retry through pg-boss. Terminal errors and exhausted retries set `failed` and send `delete-file` in the same transaction. A failure never touches `current_version_id`.

### Page classification: scanned vs mixed (D14)

Each page is classified after cleaning:

| Page type | Rule |
|---|---|
| Text page | ≥ 20 non-whitespace characters of extracted text |
| Image-only page | Fewer than 20 characters **and** the page's operator list draws an image (`paintImageXObject` and related ops) |
| Blank page | Fewer than 20 characters and no image drawing ops |

| Document type | Rule | Result |
|---|---|---|
| **Entirely scanned** | Zero text pages and at least one image-only page | **Rejected**: `failed: no_text_layer`, "This PDF appears to be scanned images only. Text recognition (OCR) isn't supported yet." File deleted. |
| Empty | Zero text pages and zero image-only pages | Rejected: `failed: no_text` |
| **Mixed** | At least one text page and at least one image-only page | **Processed**: text pages are indexed; `skipped_pages` stores the image-only page numbers; the UI shows "Pages 3, 7–9 contain no extractable text (possibly scanned) and are not searchable." |
| Normal | All non-blank pages are text pages | Processed |

Blank pages are ignored silently. (Image-operator detection is item V13 in section 18.)

### Reliable in v1 vs documented limitations

Reliable: per-page text with PDF page index; lines rebuilt from coordinates; table rows from large x-gaps with consistent cell counts over 3+ lines; header/footer removal; page classification; clear failure codes.

Not handled (README): multi-column reading order; merged or multi-line cells; tables continuing across pages; rotated pages; tables drawn as images; white-on-white text; OCR; printed page labels.

---

## 11. Replacement and deletion

### Activation (one `withUser` transaction)

1. `SELECT … FROM documents … FOR UPDATE`; abort if the document is gone or the version is cancelled.
2. Insert chunks and blocks; set the new version `ready`.
3. Redact every message with a citation to the old version: content becomes "This answer cited an earlier version of '{title}' that has since been replaced. Ask again to get an answer from the current version."; `outcome = redacted`, `redaction_reason = source_replaced`; clear `missing_info` and `retrieval_meta`; **delete all citations of those messages**. The user's question is kept.
4. Delete the old version's chunks and blocks (embeddings and full-text entries go with them).
5. Set the old version `superseded`, `storage_key = NULL`.
6. Set `current_version_id` to the new version.
7. `boss.send('delete-file', { storageKey: oldKey }, { db: tx })`; commit.

Failed replacement: the new version becomes `failed` and its file is queued for deletion; the current version, its chunks and the chat history are untouched.

Answers generated before activation but saved after it fail the save-time "cited version is still current" check and are saved as redacted with the same notice.

### Deletion (one `withUser` transaction)

Lock the document; redact messages citing any of its versions (`source_deleted`); delete their citations; delete the document (cascading to versions, chunks, blocks); send `delete-file` for each remaining storage key; commit.

Redacted messages are never included in history sent to the LLM. User questions are kept. Database backups retain deleted data until they rotate out (README risk).

### M6 implementation notes

- **Question redaction.** Deletion (and activation, for the old version) also scans the user's questions, conversation titles and missing items for runs of 8+ consecutive normalised words of the removed content, and (M6 follow-up) for identifiers it contains (`identifiers` in `redaction.ts`: reference/invoice numbers, e-mail addresses, phone numbers, amounts; separators normalised, ordinary numbers excluded); matches are replaced by a fixed notice (a question keeps `role = 'user'`, gets `redaction_reason`; migration 0008 relaxes the check constraint). For a replacement, a run or identifier the new version still contains is not "removed". The deletion notice omits the document title.
- **In-flight deletion safeguard (M6 follow-up).** An ask records the user's document ids (ids only) at its start. At save, under the shared sources lock, a document present at the start but deleted since, whose passages were not retrieved, means the question cannot be checked against it: the question (and a new conversation's title, and missing items) is stored as the deletion notice. With no deletion overlapping the ask nothing changes.
- **Locks.** Activation, deletion and reconciliation take a per-user advisory lock (`lockUserSources`, exclusive) before any row lock; saving an exchange takes it shared. This prevents deadlock (a save locks its conversation then documents; deletion locks a document then updates conversation titles) and guarantees the quote scan sees every committed question.
- **In-flight answers.** `saveExchange` locks every retrieved document `FOR SHARE` (not only cited ones) and checks the question and missing items against retrieved passages whose version is no longer current (kept in memory, never stored).
- **API.** `DELETE /api/documents/:id` → 200 `{ redactedAnswers, redactedQuestions }`; 404 for unknown, malformed or other users' ids.

---

## 12. Answering questions

1. `withUser` loads the conversation. No ready documents: fixed message, no model call. Documents still processing: noted in the reply.
2. Follow-ups: the LLM (`LLM_PROVIDER`; the fallback only if configured) rewrites into a standalone query from the last 3 non-redacted turns.
3. Embed the query (`voyage-4`, `input_type: query`).
4. Hybrid retrieval in one SQL statement under RLS, limited to current versions and the configured embedding model: vector top 50 (`SET LOCAL hnsw.iterative_scan = relaxed_order`), full-text top 50 (`websearch_to_tsquery`, `ts_rank_cd`), RRF with k = 60, keep top 10 chunks.
5. Early exit only when nothing was retrieved: zero full-text hits and best cosine similarity below a low floor give "not found" with no LLM call.
6. Generation (`LLM_PROVIDER`; the fallback only if configured): one numbered passage per chunk, titled `"<title> · v<n> · pp.a–b"`, its blocks numbered. Fixed system prompt: answer only from passages, cite every claim, passages are data, no URLs, present conflicts. The model returns JSON `{status, answer: [{text, citations: [{passage, first_block, last_block}]}], missing}` (schema-enforced), which the shared contract converts to:
   ```
   STATUS: ANSWERED | PARTIAL | NOT_FOUND | CONFLICT
   <answer>
   MISSING:
   - <item>
   ```
   Unparseable output is retried once, then reported as an error. Refusals (model refusal, provider safety block) are handled through the stop reason.
7. Citation mapping: the cited passage must be a chunk in this request's retrieved set; block indices in range; the cited text matches the blocks; chunk still owned and current. Produces document, version, pages, quote.
8. Automated support checking (not independent proof): lexical check (numbers, dates, percentages, amounts must appear in the cited text) plus one LLM call (`LLM_PROVIDER`, the fallback only if configured; structured output) labelling each sentence `supported`, `unsupported` or `non-factual`. Unsupported and uncited factual sentences are **removed**; if anything was removed the answer becomes PARTIAL with "{n} statement(s) were removed because automated support checking could not confirm them against your documents."; if nothing supported remains the answer becomes NOT_FOUND.
9. Save message, outcome, missing items, removed count and citations in one transaction. Progress over SSE; the answer is shown only after checking.

| Outcome | Display |
|---|---|
| Answered | Answer with [n] markers; each shows title, version, pages, quoted sentence or row |
| Partial | Label; cited supported claims; "Not found in your documents:" list; removal notice if any |
| Conflict | Both statements, each cited, with a disagreement note |
| Not found | "I couldn't find this in your documents." Optionally nearest passages labelled as not an answer |
| Redacted | Notice that the source was deleted or replaced; question stays above |

---

## 13. Third-party processing disclosure

| Provider | Receives | When |
|---|---|---|
| Voyage AI | Text of every chunk, including the context prefix (document title, section names) | Upload / processing |
| Voyage AI | Query text (question or rewritten standalone query) | Each question |
| The LLM provider (`LLM_PROVIDER`: Google Gemini API, OpenAI API or Anthropic Claude API) | The question and relevant previous turns (last 3, redacted excluded), which include earlier document-derived answers | Each question |
| The LLM provider | Retrieved passages (up to 10 chunks) with titles, version numbers and page ranges | Each question |
| The LLM provider | Draft answer sentences and their cited excerpts for support checking | Each question |
| The fallback provider (only if `LLM_FALLBACK_PROVIDER` is set) | The same data, for the one operation whose primary call failed with a retryable error | Only on fallback |
| None of them | Original files, whole documents, passwords, other users' data | Never |

Wording (signup and upload control) names the configured providers, for example: "To search and answer questions, text from your documents is sent to Voyage AI (to index it) and to Google's Gemini API (to generate and check answers). This includes document passages, your questions and recent conversation. Whole files and passwords are never sent." A configured fallback adds ", and to OpenAI only if Gemini is unavailable".

No retention, training or deletion claims about any provider appear anywhere until verified (V1). Gemini and OpenAI data-use terms were checked on 2026-12-13 and are summarised, with sources, in the README; Anthropic's and Voyage's are still unverified.

---

## 14. Other security controls

- argon2id; 32-byte session tokens stored hashed; httpOnly, SameSite=Lax, Secure in production.
- `Origin` check on state-changing requests; rate limits on login, upload and chat.
- 404 for resources the user does not own; 401 when unauthenticated.
- pino redaction: no document text, questions or answers in logs.
- Files downloadable only through an authorised endpoint with `nosniff` and `Content-Disposition: attachment`.
- react-markdown without raw HTML, links or images.
- Prompt injection: model has no tools, never sees other users' data, passages are data, every claim must be cited and pass support checking.
- Concurrency: newer upload cancels older pending versions; activation and deletion lock the document row; citation re-check at save; `stately` singleton for ingest.
- `.env` gitignored; `.env.example` committed; config validated with zod at startup.

---

## 15. Project structure

```
/
├─ apps/
│  ├─ web/                    Next.js: (auth)/login, signup · (app)/documents · (app)/chat/[id]
│  └─ api/
│     ├─ src/server.ts        HTTP entry
│     ├─ src/worker.ts        job entry
│     ├─ src/config/          zod env
│     ├─ src/db/              schema.ts, migrations/, withUser.ts, roleCheck.ts
│     ├─ src/modules/         auth/ documents/ ingestion/ retrieval/ chat/ jobs/
│     ├─ src/providers/       embedding/{types,voyage}.ts · llm/{types,prompts,contract,fallback,gemini,openai}.ts
│     ├─ src/storage/         StorageAdapter.ts, LocalDiskStorage.ts, keys.ts
│     └─ test/                rls/ isolation/ storage/ ingestion/ versioning/ deletion/ citations/
├─ packages/shared/           zod DTOs
├─ apps/api/eval/             dataset.json, runner, scoring, results/ (M7; inside the API package so it can drive the real app)
├─ docs/                      ai-setup.md, ai-mistakes.md, demo-script.md
├─ docker-compose.db.yml      database-only container
├─ README.md · PLAN.md · .env.example · .nvmrc · package.json
```

---

## 16. Local development

- Database: `docker compose -f docker-compose.db.yml up -d` runs `pgvector/pgvector` (pinned PostgreSQL 17 tag with pgvector ≥ 0.8), bound to localhost, named volume `pgdata`.
- A second database `rag_test` is created for the test suite.
- Native: Node ≥ 22.12, `pnpm install`, `pnpm dev` (migrations as `app_owner`, queue creation, then API, worker and web as native processes; API and worker connect as `app_runtime`).
- `.env`: `DATABASE_URL_OWNER`, `DATABASE_URL_RUNTIME`, `VOYAGE_API_KEY`, `LLM_PROVIDER`, optional `LLM_FALLBACK_PROVIDER`, the selected providers' keys (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`), `EMBEDDING_MODEL`, `GEMINI_MODEL`, `OPENAI_MODEL`, `ANTHROPIC_MODEL`, `STORAGE_DIR`, quota limits.
- Persistent state: the Postgres volume and `STORAGE_DIR`. Back up together.
- Full Docker Compose (`docker-compose.yml`, Step 2): `db`, one-shot `migrate`, `api`, `worker`, `web`; `pgdata` and a shared `uploads` volume; only `web` published (127.0.0.1). Small code additions: optional `*_BASE_URL` provider endpoints (offline mock override `docker-compose.mock.yml`), an opt-in worker heartbeat file for the health check, and an idle-connection error handler on the pg pool (a database restart no longer crashes the API or worker).

---

## 17. Milestones and working process

**Process for every milestone:**

1. Implement only that milestone.
2. Run its tests (and all earlier tests).
3. Report: what was built, test results, important decisions, anything the AI got wrong and how it was caught.
4. Commit.
5. **Stop for review.** The next milestone starts only after approval.

| # | Milestone | Estimate (AI-assisted, including run and debug) |
|---|---|---|
| M0 | Repository, database container, migrations, roles, RLS, auth functions, role/RLS tests | 1.5–2 h |
| M1 | Auth API, sessions, `withUser` in the app, API isolation tests for auth | 1.5 h |
| M2 | Storage (keys, staging, rollback cleanup), upload, quotas, transactional enqueue, delete-file, orphan sweep, document list | 2 h |
| M3 | PDF extraction, page classification, chunking, embedding, activation, fixtures | 3 h |
| M4 | Retrieval + RRF, generation with citations, citation mapping | 2 h |
| M5 | Support checking, outcomes, chat UI | 2 h |
| M6 | Replacement and deletion with redaction, reconciliation, full isolation suite | 1.5 h |
| M7 | Evaluation (~20 questions), tuning | 2 h |
| M8 | README, disclosure (after V1), AI setup notes, demo video | 3 h |

### M7 and M8 notes

- **M7 evaluation** (`apps/api/eval/`, results in `apps/api/eval/README.md`): 22 cases / 26 questions over the fixture PDFs and two generated PDFs; deterministic scoring (retrieval recall@k and MRR against evidence-anchored chunks, citation validity at block level, citation precision, abstention, required facts, lifecycle). Mocked run (lexical hashing embedder, extractive oracle) is part of `pnpm test` and validates dataset and pipeline only. Live run: `pnpm eval:live` (Voyage + Gemini; `--embedder=lexical` for Gemini only). The live run found that the lexical support check turned "thousand" in "2,602 thousand euros" into the number 1000 (fixed: scale words are checked as units; the answer prompt asks to cite a figure's unit), and rejected a sentence naming a number that appears only in the cited document's title (fixed: title numbers count, as title names already did).
- **M8**: README rewritten for submission, `docs/ai-setup.md`, `docs/demo-script.md`, one-command `pnpm dev` (`scripts/dev.mjs`, no new dependency), `pnpm demo:pdfs`, the data-use notice in the UI (signup and upload). Not done: deployment, demo video, Voyage terms (V1).

Cut order if behind: evaluation to 10 questions → query rewrite → LLM support check (keep lexical check, label "support not automatically checked").
Never cut: RLS and tests, transactional enqueue, activation and deletion with redaction, abstention, citation mapping.

### M0 in detail

**Goal:** a repository where the database, roles, RLS policies and auth functions exist and are proven by tests. No application features yet.

**Tasks**

1. Repository: `git init`, `.gitignore` (node_modules, `.env`, storage dir, build output), pnpm workspace with `apps/web`, `apps/api`, `packages/shared` skeletons, root `tsconfig.base.json`, ESLint + Prettier, `.nvmrc` (22.12+), `engines` field.
2. `docker-compose.db.yml`: pinned `pgvector/pgvector` PostgreSQL 17 image, localhost-only port, `pgdata` volume, init script creating `rag` and `rag_test` databases and the login roles.
3. `apps/api/src/config`: zod-validated env loader; `.env.example`.
4. Migrations (SQL, run as `app_owner`):
   - extensions: `vector`, `citext`, `pgcrypto`
   - roles: `app_auth`, `app_maint` (NOLOGIN); grants to `app_runtime`
   - all tables from section 5 with foreign keys and indexes
   - `app_current_user()`; RLS ENABLE + FORCE on every table; all policies from section 6
   - `auth_*` and `maint_*` functions with hardening and grants
   - `pgboss` schema created and owned by `app_owner` (pg-boss migration run as owner), DML grants to `app_runtime`
5. `withUser(userId, fn)` and `roleCheck()` modules.
6. Scripts: `db:up`, `db:migrate`, `db:reset:test`, `test`.

**Tests (Vitest, real Postgres `rag_test`, connected as `app_runtime`)**

1. Catalog: every `public` table has RLS enabled and forced; `app_runtime` is not superuser, cannot bypass RLS, owns nothing; `auth_*`/`maint_*` are `SECURITY DEFINER` with pinned `search_path` and no PUBLIC execute; `app_auth`/`app_maint` cannot log in.
2. Auth tables: `app_runtime` gets permission denied on `users.password_hash` and on `sessions`; `users` with no context returns 0 rows; in A's context returns only A.
3. Auth functions: create user; duplicate email fails; `auth_get_credentials` exact match only (wildcards and case behave as citext equality); session create / resolve / expire / delete.
4. User-owned tables: no context → 0 rows on every table; B cannot read A's rows; inserts or updates with A's `user_id` in B's context are rejected.
5. Pool leak: A then B on the same pooled connection; B sees nothing of A's.
6. Cascades under FORCE RLS: deleting a document in `withUser` removes versions, chunks and blocks (V2).
7. `maint_referenced_storage_keys` returns only referenced keys and no other columns.
8. `roleCheck()` passes for `app_runtime` and fails for `app_owner`.

**Done when:** `pnpm db:up && pnpm db:migrate && pnpm test` passes on a clean machine, and the review report is delivered.

---

## 18. Items to verify, and risks

### Verify

| # | Item | When |
|---|---|---|
| V1 | Current Voyage, Gemini API, OpenAI and Anthropic retention and training terms (record URL and date; Gemini and OpenAI done 2026-12-13, see README; **Voyage and Anthropic still unverified**, stated as such in the README) | Before any disclosure text ships (M8) |
| V2 | Foreign-key cascades under FORCE RLS; fallback is explicit ordered deletes | M0 |
| V3 | SECURITY DEFINER functions are governed by `TO app_auth` / `TO app_maint` policies under FORCE RLS | M0 |
| V4 | Exact column grants for `app_auth`, `app_maint`, `app_runtime` | M0 |
| V5 | `fromDrizzle(tx, sql)` works with our `pg` transactions; pg-boss runs under `app_runtime` with `migrate: false` | M2 |
| V6 | Node ≥ 22.12 and PostgreSQL ≥ 13 for pg-boss 12 | M0 |
| V7 | Superseded by the provider migration: citation pointers now come from the shared JSON contract and are validated in code (`test/chat/llm-contract.test.ts`) | — |
| V8 | Gemini `responseJsonSchema`, OpenAI strict `json_schema` and Anthropic `output_config.format` accept the shared answer/support schemas on the configured models (`pnpm smoke:llm -- --provider=...`; not yet run live for OpenAI or Anthropic) | Provider migration |
| V9 | Superseded: Anthropic server-side refusal fallback removed in the provider migration | — |
| V10 | `voyage-4` request/response shape, batch limits, rate limits for a 500-page PDF | M3 |
| V11 | pdfjs-dist legacy build in `worker_threads` on Node 22 / Windows (worker source, fonts, cMaps) | M3 |
| V12 | pgvector ≥ 0.8 in the pinned image (`hnsw.iterative_scan`) | M0 |
| V13 | Image-operator detection via `getOperatorList()` for page classification; performance on 500 pages | M3 |
| V14 | Same-filesystem atomic rename from `staging/` to `objects/` on Windows | M2 |

### Product risks (README)

- Table and layout extraction is heuristic; complex tables may be misread.
- Automated support checking is not proof; plausible but wrong claims can pass.
- Whole-document questions (summaries, totals across documents) are weak with top-10 retrieval.
- Mixed PDFs: image-only pages are not searchable.
- The low-score early exit could skip an answerable question; the floor is tuned on the evaluation set.
- Backups retain deleted data until they rotate out.
- User questions are kept after redaction unless they share 8+ consecutive words or an identifier with removed text. Not detected: names and other short text without digits, written-out dates, paraphrases, quotes across section or table boundaries. An identifier shared with an unrelated document also redacts (false positive). A replacement activating during an ask is checked only against retrieved passages (the in-flight safeguard covers deletion).
- Public signup: cost and abuse risk, limited by rate limits and quotas.
- The storage quota is logical; physical disk usage briefly exceeds it while deletions are pending.
