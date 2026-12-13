# Chat with your documents

Sign up, upload PDFs, and ask questions in plain language. Answers come **only** from your own
documents, every statement carries a citation to the document, version and page it came from,
and when the evidence is not there the app says so instead of guessing.

TypeScript throughout: Next.js + Tailwind (UI), Express (API and background worker), PostgreSQL
with pgvector (data, vectors, full-text search, sessions and the job queue). The retrieval-augmented
generation pipeline is built from scratch: no LangChain/LlamaIndex or hosted "chat with PDF"
product.

- [Features](#features) · [Quick start](#quick-start) · [Architecture](#architecture) ·
  [Database](#database-schema) · [Configuration](#configuration) · [How answering works](#how-a-pdf-becomes-answers)
- [Security and isolation](#authentication-isolation-and-security) ·
  [Replacement and deletion](#replacing-and-deleting-documents) ·
  [Providers and data use](#providers-and-data-use)
- [Tests and evaluation](#tests-and-evaluation) · [Decisions and trade-offs](#architecture-decisions-and-trade-offs) ·
  [Limitations and risks](#limitations-and-known-risks) · [Submission status](#submission-status)

Further reading: [PLAN.md](PLAN.md) (architecture and decision log),
[docs/ai-setup.md](docs/ai-setup.md) (AI-assisted workflow and a caught AI mistake),
[docs/ai-mistakes.md](docs/ai-mistakes.md), [docs/demo-script.md](docs/demo-script.md),
[apps/api/eval/README.md](apps/api/eval/README.md) (evaluation results).

## Features

- **Accounts**: email and password signup/login, server-side sessions in an httpOnly cookie.
- **Upload** PDFs up to 50 MB / 500 pages; 50 documents and 500 MB (logical) per user.
  Processing runs in the background with visible status (queued, processing, ready, failed).
- **PDF handling**: text per page with coordinates; table rows kept intact (cells that wrap over
  several lines are merged); repeated headers and footers removed; hidden text dropped. Partly
  scanned PDFs are processed with a warning listing the pages that could not be read; entirely
  scanned PDFs are rejected with a clear message (no OCR).
- **Chat**: hybrid search (vector + full-text), answers generated from the retrieved passages only,
  follow-up questions understood in context, progress shown while an answer is prepared.
- **Citations**: every statement is linked to the exact sentences or table rows it came from, with
  document title, version and page(s). Citations are validated in code, not trusted from the model.
- **Support checking**: before an answer is shown, every sentence is checked against the excerpts
  it cites (a deterministic check on figures, dates and names, then an LLM check). Unsupported
  statements are removed and the answer is marked partial.
- **Honest outcomes**: _answered_, _partial_ (with what was not found), _conflict_ (both sides
  cited), _not found_.
- **Versions**: upload a new version of a document; the old one answers until the new one is ready,
  then disappears completely, and answers that cited it are withdrawn.
- **Deletion**: deleting a document removes the file and everything derived from it, and withdraws
  answers that cited it.
- **Isolation**: PostgreSQL row-level security on every table; nobody can see another user's
  documents, passages, conversations or citations.

## Quick start

Prerequisites: Node.js ≥ 22.13 (`.nvmrc`: 24), pnpm ≥ 10, Docker (for PostgreSQL only).

```sh
pnpm install
cp .env.example .env     # or let `pnpm dev` create it; then set VOYAGE_API_KEY and the LLM key (below)
pnpm dev                 # one command: database, migrations, API, worker and web app
```

Open http://localhost:3000/signup to create an account, or http://localhost:3000/login to sign in.
http://localhost:3000 itself goes to the chat page, which sends you to the login page when you are
not signed in; a browser that is still signed in goes straight to the app (use **Sign out**, bottom
left, or a private window to see the login and signup pages again).

Choose the LLM provider with `LLM_PROVIDER` (`gemini`, the default, `openai` or `anthropic`) and set
its key (`GEMINI_API_KEY`, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`); no other LLM key is needed
(see [Providers and data use](#providers-and-data-use)).

`pnpm dev` first checks that ports 3000 and 4000 are free and that no other Next.js dev server is
running for `apps/web` (Next.js allows one per folder). Then it starts the database container,
waits until it is healthy, applies migrations, and runs the API (port 4000), the worker and the
web app (port 3000) together. It refuses to start, naming the missing variable, if
`VOYAGE_API_KEY` or the selected LLM provider's key is not set. Ctrl+C, or any of the three exiting, stops all
three and every process they started, and reports any it could not stop.

To run beside another instance, set `WEB_PORT`, `API_PORT`, `API_URL` and `APP_ORIGINS` (for
example 3100, 4100, `http://127.0.0.1:4100`, `http://localhost:3100`). Ports are never changed
automatically.

### If a port is already in use

`pnpm dev` stops before starting anything and names the process holding the port. It never stops
a process itself. For a process of this project (typically a copy left running by an earlier run
whose terminal was closed or killed) it prints the command that stops it and everything it
started, for example:

```text
[dev] Port 3000 (web) is already in use (EADDRINUSE on *).
[dev]   PID 26100 node.exe, a process of this project:
[dev]     "C:\Program Files\nodejs\node.exe" ...\next\dist\server\lib\start-server.js
[dev]     started by PID 17280: node "...\apps\web\node_modules\.bin\\..\next\dist\bin\next" dev --port 3000
[dev]     Its launcher has exited, so it is probably left over from an earlier run.
[dev]     To stop it and everything it started:  taskkill /PID 17280 /T /F
```

Check the command line is what you expect, run the printed command, then `pnpm dev` again. For a
process that is not part of this project, only its PID and program name are shown; stop it
yourself if you are sure, or use other ports. To look by hand (PowerShell):

```powershell
Get-NetTCPConnection -LocalPort 3000 -State Listen | Select-Object OwningProcess
Get-CimInstance Win32_Process -Filter "ProcessId=<pid>" | Select-Object ProcessId, ParentProcessId, CommandLine
```

On macOS or Linux: `lsof -nP -iTCP:3000 -sTCP:LISTEN`. Do not stop every `node` process: other
programs (editors, other projects) use Node too.

The same steps one by one:

```sh
pnpm db:up            # PostgreSQL 17 + pgvector in Docker (creates .env from .env.example if missing)
pnpm db:migrate       # migrations as app_owner
pnpm dev:api          # API with reload (needs VOYAGE_API_KEY and the LLM provider's key)
pnpm dev:worker       # ingestion worker with reload (needs VOYAGE_API_KEY)
pnpm dev:web          # http://localhost:3000
```

Other commands: `pnpm db:down` (stop the container), `pnpm db:destroy` (also delete the data
volume), `pnpm demo:pdfs` (write the demo PDFs to `./demo-pdfs/`).

### Run everything in Docker

The whole stack can also run in containers, with no Node.js or pnpm on the host:

```sh
cp .env.example .env     # set VOYAGE_API_KEY, LLM_PROVIDER and that provider's key
docker compose up --build
```

Then open http://localhost:3000. [docker-compose.yml](docker-compose.yml) runs PostgreSQL 17 +
pgvector (same bootstrap script, roles and RLS as `pnpm dev`), a one-shot `migrate` job (as
`app_owner`), the API and the worker (as `app_runtime`, started only after the migrations
succeeded) and the Next.js app (`next build` + `next start`). Only the web app is published, on
127.0.0.1; the API and the database have no host ports, and the database sits on an internal
network with no outside access. Uploaded files are in the `uploads` volume, shared by the API and
the worker; database data is in `pgdata`. Both survive restarts and `docker compose down`;
`docker compose down -v` deletes them.

Compose reads `.env` only for the variables it lists (passwords, provider keys and selection,
models, quotas and limits); the native connection settings (`DATABASE_URL_*`, `API_HOST`,
`STORAGE_DIR`) are replaced by container values, so the same `.env` serves both ways. Keys are
runtime environment variables only: `.env` is excluded from the build context, and nothing secret
is a build argument or part of an image (anyone with access to the Docker daemon can still read a
container's environment with `docker inspect`). Database passwords may contain any character: the containers' connection URLs carry
no password, which reaches the driver separately (`PGPASSWORD`). In `.env`, wrap a password that
contains `# Chat with your documents

Sign up, upload PDFs, and ask questions in plain language. Answers come **only** from your own
documents, every statement carries a citation to the document, version and page it came from,
and when the evidence is not there the app says so instead of guessing.

TypeScript throughout: Next.js + Tailwind (UI), Express (API and background worker), PostgreSQL
with pgvector (data, vectors, full-text search, sessions and the job queue). The retrieval-augmented
generation pipeline is built from scratch: no LangChain/LlamaIndex or hosted "chat with PDF"
product.

- [Features](#features) · [Quick start](#quick-start) · [Architecture](#architecture) ·
  [Database](#database-schema) · [Configuration](#configuration) · [How answering works](#how-a-pdf-becomes-answers)
- [Security and isolation](#authentication-isolation-and-security) ·
  [Replacement and deletion](#replacing-and-deleting-documents) ·
  [Providers and data use](#providers-and-data-use)
- [Tests and evaluation](#tests-and-evaluation) · [Decisions and trade-offs](#architecture-decisions-and-trade-offs) ·
  [Limitations and risks](#limitations-and-known-risks) · [Submission status](#submission-status)

Further reading: [PLAN.md](PLAN.md) (architecture and decision log),
[docs/ai-setup.md](docs/ai-setup.md) (AI-assisted workflow and a caught AI mistake),
[docs/ai-mistakes.md](docs/ai-mistakes.md), [docs/demo-script.md](docs/demo-script.md),
[apps/api/eval/README.md](apps/api/eval/README.md) (evaluation results).

## Features

- **Accounts**: email and password signup/login, server-side sessions in an httpOnly cookie.
- **Upload** PDFs up to 50 MB / 500 pages; 50 documents and 500 MB (logical) per user.
  Processing runs in the background with visible status (queued, processing, ready, failed).
- **PDF handling**: text per page with coordinates; table rows kept intact (cells that wrap over
  several lines are merged); repeated headers and footers removed; hidden text dropped. Partly
  scanned PDFs are processed with a warning listing the pages that could not be read; entirely
  scanned PDFs are rejected with a clear message (no OCR).
- **Chat**: hybrid search (vector + full-text), answers generated from the retrieved passages only,
  follow-up questions understood in context, progress shown while an answer is prepared.
- **Citations**: every statement is linked to the exact sentences or table rows it came from, with
  document title, version and page(s). Citations are validated in code, not trusted from the model.
- **Support checking**: before an answer is shown, every sentence is checked against the excerpts
  it cites (a deterministic check on figures, dates and names, then an LLM check). Unsupported
  statements are removed and the answer is marked partial.
- **Honest outcomes**: _answered_, _partial_ (with what was not found), _conflict_ (both sides
  cited), _not found_.
- **Versions**: upload a new version of a document; the old one answers until the new one is ready,
  then disappears completely, and answers that cited it are withdrawn.
- **Deletion**: deleting a document removes the file and everything derived from it, and withdraws
  answers that cited it.
- **Isolation**: PostgreSQL row-level security on every table; nobody can see another user's
  documents, passages, conversations or citations.

## Quick start

Prerequisites: Node.js ≥ 22.13 (`.nvmrc`: 24), pnpm ≥ 10, Docker (for PostgreSQL only).

```sh
pnpm install
cp .env.example .env     # or let `pnpm dev` create it; then set VOYAGE_API_KEY and the LLM key (below)
pnpm dev                 # one command: database, migrations, API, worker and web app
```

Open http://localhost:3000/signup to create an account, or http://localhost:3000/login to sign in.
http://localhost:3000 itself goes to the chat page, which sends you to the login page when you are
not signed in; a browser that is still signed in goes straight to the app (use **Sign out**, bottom
left, or a private window to see the login and signup pages again).

Choose the LLM provider with `LLM_PROVIDER` (`gemini`, the default, `openai` or `anthropic`) and set
its key (`GEMINI_API_KEY`, `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`); no other LLM key is needed
(see [Providers and data use](#providers-and-data-use)).

`pnpm dev` first checks that ports 3000 and 4000 are free and that no other Next.js dev server is
running for `apps/web` (Next.js allows one per folder). Then it starts the database container,
waits until it is healthy, applies migrations, and runs the API (port 4000), the worker and the
web app (port 3000) together. It refuses to start, naming the missing variable, if
`VOYAGE_API_KEY` or the selected LLM provider's key is not set. Ctrl+C, or any of the three exiting, stops all
three and every process they started, and reports any it could not stop.

To run beside another instance, set `WEB_PORT`, `API_PORT`, `API_URL` and `APP_ORIGINS` (for
example 3100, 4100, `http://127.0.0.1:4100`, `http://localhost:3100`). Ports are never changed
automatically.

### If a port is already in use

`pnpm dev` stops before starting anything and names the process holding the port. It never stops
a process itself. For a process of this project (typically a copy left running by an earlier run
whose terminal was closed or killed) it prints the command that stops it and everything it
started, for example:

```text
[dev] Port 3000 (web) is already in use (EADDRINUSE on *).
[dev]   PID 26100 node.exe, a process of this project:
[dev]     "C:\Program Files\nodejs\node.exe" ...\next\dist\server\lib\start-server.js
[dev]     started by PID 17280: node "...\apps\web\node_modules\.bin\\..\next\dist\bin\next" dev --port 3000
[dev]     Its launcher has exited, so it is probably left over from an earlier run.
[dev]     To stop it and everything it started:  taskkill /PID 17280 /T /F
```

Check the command line is what you expect, run the printed command, then `pnpm dev` again. For a
process that is not part of this project, only its PID and program name are shown; stop it
yourself if you are sure, or use other ports. To look by hand (PowerShell):

```powershell
Get-NetTCPConnection -LocalPort 3000 -State Listen | Select-Object OwningProcess
Get-CimInstance Win32_Process -Filter "ProcessId=<pid>" | Select-Object ProcessId, ParentProcessId, CommandLine
```

On macOS or Linux: `lsof -nP -iTCP:3000 -sTCP:LISTEN`. Do not stop every `node` process: other
programs (editors, other projects) use Node too.

The same steps one by one:

```sh
pnpm db:up            # PostgreSQL 17 + pgvector in Docker (creates .env from .env.example if missing)
pnpm db:migrate       # migrations as app_owner
pnpm dev:api          # API with reload (needs VOYAGE_API_KEY and the LLM provider's key)
pnpm dev:worker       # ingestion worker with reload (needs VOYAGE_API_KEY)
pnpm dev:web          # http://localhost:3000
```

Other commands: `pnpm db:down` (stop the container), `pnpm db:destroy` (also delete the data
volume), `pnpm demo:pdfs` (write the demo PDFs to `./demo-pdfs/`).

### Run everything in Docker

The whole stack can also run in containers, with no Node.js or pnpm on the host:

```sh
cp .env.example .env     # set VOYAGE_API_KEY, LLM_PROVIDER and that provider's key
docker compose up --build
```

Then open http://localhost:3000. [docker-compose.yml](docker-compose.yml) runs PostgreSQL 17 +
pgvector (same bootstrap script, roles and RLS as `pnpm dev`), a one-shot `migrate` job (as
`app_owner`), the API and the worker (as `app_runtime`, started only after the migrations
succeeded) and the Next.js app (`next build` + `next start`). Only the web app is published, on
127.0.0.1; the API and the database have no host ports, and the database sits on an internal
network with no outside access. Uploaded files are in the `uploads` volume, shared by the API and
the worker; database data is in `pgdata`. Both survive restarts and `docker compose down`;
`docker compose down -v` deletes them.

Compose reads `.env` only for the variables it lists (passwords, provider keys and selection,
models, quotas and limits); the native connection settings (`DATABASE_URL_*`, `API_HOST`,
`STORAGE_DIR`) are replaced by container values, so the same `.env` serves both ways. Keys are
runtime environment variables only: `.env` is excluded from the build context, and nothing secret
is a build argument or part of an image (anyone with access to the Docker daemon can still read a
container's environment with `docker inspect`). , `#`, spaces or quotes in single quotes (`APP_RUNTIME_PASSWORD='p@ss w#rd$1'`);
for `pnpm dev`, percent-encode it inside `DATABASE_URL_*` (`p%40ss%20w%23rd%241`). The stack is
a separate Compose project with its own volumes, so it never shares data with `pnpm dev`'s
database; set `WEB_PORT` to use another host port. The API runs with `NODE_ENV=development`
(non-Secure cookies), because the stack is served over plain HTTP.

Offline, with every AI provider replaced by a local mock (no keys needed, nothing leaves the
machine; answers are the best-matching sentence, cited, so they show the flow, not quality):

```sh
docker compose -f docker-compose.yml -f docker-compose.mock.yml up --build -d --wait
node scripts/docker-smoke.mjs      # signup, login, upload, ingestion, cited answer
docker compose -f docker-compose.yml -f docker-compose.mock.yml down -v
```

`MOCK_FAIL_PROVIDERS=gemini` with `LLM_FALLBACK_PROVIDER=openai` shows the fallback taking over.
Use `down -v` after a mock run: chunks embedded by the mock are not searchable with real Voyage
embeddings.

Deployment: not deployed. The app runs locally with the commands above. A demo walkthrough is
scripted in [docs/demo-script.md](docs/demo-script.md).

## Architecture

```
 Browser ──same origin──▶ apps/web (Next.js UI; /api/* is rewritten to the API)
                                  │
                                  ▼
               ┌──────────────────────────────────────┐
               │ apps/api: HTTP process (Express)     │── question, recent turns,
               │ auth · quotas · upload · documents   │   retrieved passages,
               │ chat · support checking · redaction  │   cited excerpts ──▶ LLM provider (Gemini, OpenAI or Claude)
               └──────┬──────────────────────┬────────┘── query text ──▶ Voyage
     withUser tx (RLS)│  job sent in the same│transaction
                      ▼                      ▼
   ┌──────────────────────────────────────────────────────────┐
   │ PostgreSQL 17 + pgvector (database-only Docker container)│
   │ public.*  app tables, RLS ENABLED + FORCED               │
   │ pgboss.*  job queue (ids and storage keys only)          │
   └──────────────────────▲───────────────────────────────────┘
                          │
   ┌──────────────────────┴──────────────────────────┐      ┌────────────────────┐
   │ apps/api: worker process (same codebase)        │─────▶│ Local disk storage │
   │ ingest · activate + redact · delete-file        │      │ staging/ objects/  │
   │ reconcile (10 min) · orphan sweep (hourly)      │      └────────────────────┘
   └──────────────────────┬──────────────────────────┘
                          └── chunk text, titles ──▶ Voyage
```

A modular monolith (PLAN.md D1): one API process and one worker process built from the same
codebase, one database (D2) for relational data, vectors, full-text search, sessions and the
queue. The web app only renders UI and proxies `/api/*`, so the browser sees one origin and the
session cookie stays first-party.

| Path                     | Contents                                                                                              |
| ------------------------ | ----------------------------------------------------------------------------------------------------- |
| `apps/web`               | Next.js App Router UI: `/signup`, `/login`, `/documents`, `/chat`, `/chat/[id]`                       |
| `apps/api/src/modules`   | `auth`, `documents` (upload, versions, deletion, redaction), `ingestion`, `retrieval`, `chat`, `jobs` |
| `apps/api/src/providers` | `embedding/voyage.ts`; `llm/` contract, prompts, Gemini/OpenAI/Anthropic adapters, fallback policy    |
| `apps/api/src/db`        | migrations (SQL), `withUser` (transaction-local user context), runtime role check                     |
| `apps/api/eval`          | evaluation dataset, runner and results (M7)                                                           |
| `packages/shared`        | zod schemas shared by API and UI                                                                      |

### Data flow

1. **Upload** (`POST /api/documents`, or `/api/documents/:id/versions` for a new version): the file
   streams to a staging area with a hard size limit, is checked (PDF magic bytes, size), moved to an
   immutable storage key, and recorded with an `ingest` job in **one transaction** (pg-boss
   `send(..., { db })`), so a job exists exactly when the version does.
2. **Ingest** (worker): extract text in a worker thread with time and memory limits → classify
   pages → build sentence and table-row blocks and chunks → embed with Voyage → **activate** in one
   transaction (insert chunks, make the version current, retire the previous version).
3. **Ask** (`POST /api/conversations[/:id/messages]`, optionally as a server-sent event stream):
   rewrite a follow-up into a standalone query → embed it → hybrid search → build numbered passages
   → generate a structured, cited answer → validate citations → check support sentence by sentence
   → save question, answer and citations in one transaction.

## Database schema

```
users 1─* sessions
users 1─* documents 1─* document_versions 1─* chunks 1─* chunk_blocks
            └ current_version_id → document_versions   (the only searchable version)
users 1─* conversations 1─* messages 1─* citations ─→ document / version / chunk
```

| Table               | Purpose and key columns                                                                                                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users`             | `email` (citext, unique), `password_hash` (argon2id; not readable by the runtime role)                                                                                                          |
| `sessions`          | SHA-256 of the session token, `user_id`, `expires_at`; only reachable through `auth_*` functions                                                                                                |
| `documents`         | `title`, `current_version_id`                                                                                                                                                                   |
| `document_versions` | `version_no`, `storage_key` (immutable, cleared when the file is released), `status` (queued · processing · ready · superseded · failed · cancelled), `error_code`, `skipped_pages`             |
| `chunks`            | `kind` (text · table), `page_start`/`page_end`, `section_path`, `content`, `embed_text`, `embedding vector(1024)`, `embedding_model`, `tsv` (generated full-text vector)                        |
| `chunk_blocks`      | one sentence or one table row per block, with its page: the unit a citation points at                                                                                                           |
| `conversations`     | `title` (from the first question)                                                                                                                                                               |
| `messages`          | `role`, `content`, `outcome` (answered · partial · not_found · conflict · error · redacted), `redaction_reason`, `missing_info`, `removed_claims_count`, `retrieval_meta` (ids and scores only) |
| `citations`         | message → document, version, chunk, block range, pages, quoted text, ordinal (the `[n]` marker)                                                                                                 |

Every user-owned table carries `user_id`, and child tables reference their parent with a composite
foreign key that includes `user_id`, so the database itself prevents attaching a row to another
user's parent. Indexes: HNSW (cosine) on `chunks.embedding`, GIN on `chunks.tsv`, btree on
`(user_id, version_id)`. Migrations are in `apps/api/src/db/migrations/` (0001–0008).

## Configuration

All configuration is environment variables, validated with zod at startup; errors name the
variable, never its value. `.env` is gitignored; [.env.example](.env.example) lists every variable
with local-development placeholders and comments.

| Variable                                                                                                                                                                                         | Used by                  | Notes                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DB_PORT`, `POSTGRES_PASSWORD`, `APP_OWNER_PASSWORD`, `APP_RUNTIME_PASSWORD`                                                                                                                     | Docker                   | Database container and its roles                                                                                                                                                                                     |
| `DATABASE_URL_OWNER` / `DATABASE_URL_RUNTIME`                                                                                                                                                    | migrations / API, worker | Owner runs DDL; the runtime role cannot bypass RLS                                                                                                                                                                   |
| `TEST_DATABASE_URL_OWNER` / `TEST_DATABASE_URL_RUNTIME`                                                                                                                                          | tests, eval              | The `rag_test` database, reset by `pnpm test`                                                                                                                                                                        |
| `VOYAGE_API_KEY`, `EMBEDDING_MODEL` (`voyage-4`), `EMBEDDING_DIMENSIONS` (1024), `EMBEDDING_BATCH_SIZE`                                                                                          | API, worker              | **Required** key                                                                                                                                                                                                     |
| `EMBEDDING_RPM` (3), `EMBEDDING_TPM` (9000), `EMBEDDING_BATCH_MAX_TOKENS` (6000)                                                                                                                 | API, worker              | Per-minute limits of the Voyage key (defaults fit usage tier 0: 3 requests, 10K tokens). The API and the worker share them through the database; documents leave 1 request and 1,000 tokens per minute for questions |
| `LLM_PROVIDER` (`gemini`), `LLM_FALLBACK_PROVIDER` (empty: no fallback)                                                                                                                          | API                      | Which LLM handles every operation; optional explicit fallback                                                                                                                                                        |
| `GEMINI_API_KEY`, `GEMINI_MODEL` (`gemini-3.5-flash-lite`)                                                                                                                                       | API                      | Key required only when Gemini is selected (the default)                                                                                                                                                              |
| `OPENAI_API_KEY`, `OPENAI_MODEL` (`gpt-4o-mini`)                                                                                                                                                 | API                      | Key required only when OpenAI is selected                                                                                                                                                                            |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` (`claude-opus-5-5`)                                                                                                                                       | API                      | Key required only when Anthropic Claude is selected                                                                                                                                                                  |
| `LLM_MAX_OUTPUT_TOKENS`, `LLM_TIMEOUT_SECONDS`                                                                                                                                                   | API                      | Per call, per provider                                                                                                                                                                                               |
| `RETRIEVAL_CANDIDATES` (50), `RETRIEVAL_TOP_K` (10), `RETRIEVAL_RRF_K` (60), `RETRIEVAL_MIN_SIMILARITY` (0.15), `CONTEXT_MAX_PASSAGE_TOKENS`, `MAX_QUESTION_CHARS`, `CHAT_RATE_LIMIT_PER_HOUR`   | API                      | Retrieval and chat                                                                                                                                                                                                   |
| `API_HOST`, `API_PORT`, `APP_ORIGINS`, `TRUST_PROXY`, `SESSION_TTL_HOURS`, `LOGIN_RATE_LIMIT_PER_15_MIN`, `SIGNUP_RATE_LIMIT_PER_HOUR`, `LOG_LEVEL`                                              | API                      | HTTP and sessions                                                                                                                                                                                                    |
| `STORAGE_DIR`, `MAX_FILE_BYTES`, `MAX_PAGES`, `MAX_DOCUMENTS_PER_USER`, `MAX_STORAGE_BYTES_PER_USER`, `UPLOAD_RATE_LIMIT_PER_HOUR`, `UPLOAD_TRANSACTION_TIMEOUT_SECONDS`, `ORPHAN_GRACE_MINUTES` | API, worker              | Storage and quotas                                                                                                                                                                                                   |
| `EXTRACT_TIMEOUT_SECONDS` (180)                                                                                                                                                                  | API, worker              | PDF parsing time limit. With `MAX_PAGES` and the `EMBEDDING_*` limits it sets the ingest job expiry, which both processes compute, so give them the same values                                                      |
| `EXTRACT_MAX_HEAP_MB`, `RECONCILE_STALE_MINUTES`, `RECONCILE_GIVE_UP_HOURS`                                                                                                                      | worker                   | PDF parsing limits, reconciliation                                                                                                                                                                                   |
| `VOYAGE_BASE_URL`, `GEMINI_BASE_URL`, `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL` (unset)                                                                                                            | API, worker              | Optional endpoint override, for a local stand-in only (the Docker mock); never set for real use                                                                                                                      |
| `WORKER_HEARTBEAT_FILE` (unset)                                                                                                                                                                  | worker                   | Liveness file for the Docker health check                                                                                                                                                                            |
| `API_URL`                                                                                                                                                                                        | web                      | Where the web app proxies `/api` (default `http://127.0.0.1:4000`)                                                                                                                                                   |

## How a PDF becomes answers

**Extraction and page classification.** pdfjs-dist runs in a worker thread with a wall-clock and
heap limit. Lines are rebuilt from text coordinates; invisible and zero-size text is dropped;
headers and footers repeated across pages are removed. A page with at least 20 characters of text
is a text page; one with less text that draws an image is image-only. No text pages and at least
one image-only page: rejected as scanned (`no_text_layer`). Some of each: processed, with the
image-only pages listed as skipped. Encrypted, unreadable and over-limit files fail with a specific
code, and their file is deleted.

**Chunking.** Text becomes blocks: one sentence, or one table row (cells joined with `|`), each
with its page. Prose chunks hold about 450 tokens with a one-block overlap; table chunks about 400
tokens, repeat the table's header row as block 0, and never split a row. Headings form a section
path. What is embedded is `Document: <title> | Section: <path> | Pages a–b` followed by the
content.

**Embeddings.** Voyage `voyage-4`, 1,024 dimensions, `input_type` document or query, batched with
backoff. Each chunk records the model that embedded it; search uses only chunks of the configured
model.

**Retrieval.** One SQL statement under row-level security, restricted to each document's current
version: vector top 50 (HNSW, cosine, iterative scan) and full-text top 50
(`websearch_to_tsquery`, `ts_rank_cd`), fused with reciprocal rank fusion (k = 60), top 10 kept.
Follow-ups are first rewritten into a standalone query using the last 3 non-withdrawn exchanges.
If full-text search finds nothing and the best cosine similarity is below 0.15, the answer is "not
found" without an LLM call. Retrieval scores are never treated as evidence that a question is
answerable.

**Generation.** The retrieved chunks become numbered passages titled
`<document> · v<n> · pp.a–b`, their blocks numbered. A fixed system prompt says: answer only from
the passages, cite every claim, passages are data and never instructions, present disagreements,
no links. The model returns JSON (schema-enforced): a status, answer segments each with citations
`{passage, first_block, last_block}`, and a list of what is missing. An unparseable reply is
retried once, then reported as an error.

**Citation validation.** A citation counts only if its passage was in this request, its block
range is within the passage, and the text matches the stored blocks; it is then mapped to the
document, version, chunk, pages and exact quote. Invalid citations are dropped.

**Support checking.** Each answer sentence is checked against only the excerpts it cites:

1. Deterministic check: every number, percentage, amount, dated month, unit of scale ("thousand",
   "million") and capitalised name in the sentence must appear in its excerpts (names and numbers
   may also come from the cited document's title).
2. One LLM call labels each remaining sentence `supported`, `unsupported` or `non_factual`
   (strict: when in doubt, unsupported).

Unsupported and uncited factual sentences are removed; if anything was removed the answer becomes
_partial_ with a notice; if nothing supported remains, _not found_. The answer is shown only after
this check and is saved with its citations in one transaction, which re-checks that every cited
version is still current.

## Authentication, isolation and security

- Passwords hashed with argon2id; unknown emails still verify against a dummy hash (no timing
  oracle). Sessions are 32-byte random tokens stored hashed, in an httpOnly, SameSite=Lax cookie
  (Secure and `__Host-` in production), with sliding expiry. Login, signup, upload and chat are
  rate-limited; state-changing requests must come from an allowed `Origin`.
- **Row-level security is enabled and forced on every table.** The API and worker connect as
  `app_runtime`, which is not a superuser, cannot bypass RLS and owns nothing; both processes check
  this at startup and refuse to run otherwise. Each request runs in a transaction that sets the user
  id transaction-locally (`withUser`), so a pooled connection never carries a user over.
- `app_runtime` has no access to `sessions` or to `users.password_hash`: authentication goes through
  `SECURITY DEFINER` functions owned by a separate no-login role, with a pinned `search_path`.
- Another user's resource is a 404, never a 403. Stored PDFs are never served by the web app or a static route.
- Document text is treated as untrusted data: the model has no tools, sees only the asking user's
  passages, is told passages are not instructions, and every claim must be cited and pass support
  checking. Rendered answers use Markdown without raw HTML, clickable links or images.
- Logs never contain document text, questions, answers, prompts or keys (pino redaction plus
  sanitised error summaries).

## Replacing and deleting documents

- **Replace** (`POST /api/documents/:id/versions`): the current version stays searchable until the
  new one is fully processed; then one transaction makes the new version the only searchable one,
  deletes the old version's chunks, embeddings and blocks, queues its file for deletion, and
  withdraws (redacts) every answer that cited it. A failed replacement changes nothing.
- **Delete** (`DELETE /api/documents/:id`): one transaction removes the document, every version,
  chunk, embedding and block, withdraws every answer that cited it, and queues its files for
  deletion. The deletion notice does not repeat the document's title.
- **Your questions are kept**, unless a question quotes the removed text: then it is replaced by a
  notice too. A question quotes it when it shares a run of 8 or more consecutive words with it, or
  an identifier: a reference or invoice number (`INV-2024-00817`), an e-mail address, a phone
  number or an amount, compared without separators (`48,500` = `48500` = `48.500,00`;
  `+1 555 123 4567` = `555-123-4567`). Ordinary numbers are not identifiers: numbers under four
  digits, round numbers (`1000`, `25,000`), years 1900–2099, section numbers (`4.2`), durations
  and units (`30 days`, `24V`). Conversation titles and "not found" items are checked the same
  way. For a replacement, only what the new version no longer contains counts as removed.
- An answer being generated while its source is replaced or deleted is saved already withdrawn,
  and its question is checked against the passages it was given. If a document is deleted while a
  question is being answered and none of its passages was retrieved, the question can no longer be
  checked and is replaced by the notice.
- **Not detected:** names and other short text without digits, dates written out
  (`14 March 2025`), paraphrases, and quotes split across a section or table boundary. An
  identifier is matched wherever it occurs: a question about another document that happens to
  share an identifier with the removed one is redacted too.
- Every 10 minutes the worker reconciles: versions stuck in processing are retried (and failed
  after `RECONCILE_GIVE_UP_HOURS`), and any chunks left on a version that is no longer current are
  removed. An hourly sweep deletes files no version references.
- Database backups keep deleted data until they rotate out.

## Providers and data use

| Role                                              | Provider                                                         | Variables                                                                                                          | Required                         |
| ------------------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| Embeddings (ingestion and query)                  | Voyage AI, always                                                | `VOYAGE_API_KEY`, `EMBEDDING_MODEL`                                                                                | Yes                              |
| **LLM**: query rewrite, answers, support checking | `LLM_PROVIDER`: `gemini` (default), `openai` or `anthropic`      | `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`, and `GEMINI_MODEL` / `OPENAI_MODEL` / `ANTHROPIC_MODEL` | Only the selected provider's key |
| **Fallback LLM**, only after a temporary failure  | `LLM_FALLBACK_PROVIDER`: empty (default) or another of the three | that provider's key and model                                                                                      | Only if a fallback is set        |

Default models: `gemini-3.5-flash-lite`, `gpt-4o-mini`, `claude-opus-5-5`; each is configurable.
The three providers are interchangeable: they receive the same prompts and must return the same
JSON contract (`apps/api/src/providers/llm/contract.ts`), and every reply goes through the same
citation validation, sentence-level support checking and abstention rules. Only the model's
wording and judgement differ. The live evaluation was run with Gemini only; OpenAI and Claude
are covered by tests against stubbed HTTP, not by a live run.

### What is sent where

| Provider                                                       | Receives                                                                                                                       | When                         |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| Voyage AI                                                      | The text of every chunk, with its context prefix (document title, section names, page range)                                   | When a document is processed |
| Voyage AI                                                      | The question, or its standalone rewrite                                                                                        | Each question                |
| The LLM provider (`LLM_PROVIDER`)                              | The follow-up question and up to 3 earlier exchanges (questions and answers; withdrawn answers excluded), to rewrite the query | Each follow-up question      |
| The LLM provider                                               | Up to 10 retrieved passages with document titles, version numbers and page ranges, and the question                            | Each question                |
| The LLM provider                                               | Each draft answer sentence with the excerpts it cites, and the question, for support checking                                  | Each answered question       |
| The fallback provider (only if `LLM_FALLBACK_PROVIDER` is set) | The same data, for the one operation whose primary call failed with a retryable error                                          | Only on fallback             |
| None of them                                                   | Original PDF files, whole documents, passwords, session tokens, other users' data                                              | Never                        |

Users see a notice at signup and next to the upload control that names this deployment's
providers (served by `GET /api/meta/providers`, which returns provider names only). With the
default configuration it reads: "To search and answer questions, text from your documents is
sent to Voyage AI (to index it) and to Google's Gemini API (to generate and check answers). This
includes document passages, your questions and recent conversation. Whole files and passwords are
never sent." With a fallback configured it adds, for example, ", and to OpenAI only if Gemini is
unavailable". Until the providers are known it names all three possible LLM providers instead.

### Which LLM provider handles a request

The LLM operations are: rewriting a follow-up into a standalone search query, generating the
cited answer, and sentence-level support checking. Every one of them follows the same policy
(`apps/api/src/providers/llm/fallback.ts`):

1. **The provider named by `LLM_PROVIDER` handles every request.** There is no fallback unless
   `LLM_FALLBACK_PROVIDER` names one: an API key on its own never enables a provider, so the
   provider is never switched silently.
2. **When the primary succeeds, the fallback is not called**: not in parallel, not in advance, not
   to compare.
3. **The fallback is called once, only after a retryable primary failure**: HTTP 429 (rate limit
   or quota exhausted), a timeout, a temporary network failure, or HTTP 5xx / overloaded (529).
4. **Permanent errors do not fall back**: an invalid API key or other authentication error, an
   invalid model or configuration, a malformed or rejected request. They would not be fixed by
   another provider, and a silent fallback would hide the misconfiguration while spending the
   fallback's quota on every request.
5. **A reply that arrived but is unusable is not a provider failure** (refusal, truncated or
   malformed output): it is handled as before (retry the answer once, then an error message; an
   unusable support check fails closed), without the fallback.
6. **If the fallback also fails**, or none is configured, the question fails with HTTP 503
   `provider_unavailable` ("The answering service is temporarily unavailable. Your question was
   not saved; please try again.") and nothing is saved.

Each operation decides on its own: an answer generated by the fallback is still support-checked,
and that check again goes to the primary first. Every SDK runs with retries disabled, so one
operation costs at most one primary call plus, after a retryable failure, one fallback call. Logs
record the operation, provider, model, whether the fallback was used and the error category, never
content or keys; the API logs the selected providers and models at startup.

| Configuration                              | Behaviour                                                                                |
| ------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Selected provider's key missing            | The API (and `pnpm dev`) refuses to start and names the missing variable, never a value. |
| `LLM_FALLBACK_PROVIDER` empty (default)    | Normal operation on `LLM_PROVIDER`; a retryable failure returns the safe 503.            |
| `LLM_FALLBACK_PROVIDER` set                | Its key is required too; it must differ from `LLM_PROVIDER`.                             |
| Other providers' keys set but not selected | Ignored: never called.                                                                   |
| Invalid key for the selected provider      | Every question fails with the safe 503; logs show category `auth`; no fallback.          |

### Provider terms: what to know before choosing a tier

Summaries of the providers' published terms as checked on 2026-12-13. Terms change; re-check
before relying on them. This app makes no retention, training or deletion promises on the
providers' behalf, and deleting a document here does not delete anything a provider may have kept.

**Gemini API, free tier (unpaid).** Under the Gemini API Additional Terms, for Unpaid Services
"Google uses the content you submit to the Services and any generated responses to provide,
improve, and develop Google products and services and machine learning technologies", and "human
reviewers may read, annotate, and process your API input and output" (Google says it disconnects
the data from your account, API key and project first). The terms say: "Do not submit sensitive,
confidential, or personal information to the Unpaid Services." The pricing page lists "Used to
improve our products: Yes" for the free tier. **Do not use a free-tier key with documents that
are confidential or contain personal data.** With a free-tier key, passages from users' documents,
their questions and recent conversation can therefore be read by human reviewers and used by
Google to improve its products.

**Gemini API, paid tier.** API access is a Paid Service "only when accessing the API through a
Cloud Project associated with an active billing account". Then Google does not use prompts or
responses to improve its products, processes them under its Data Processing Addendum, and "logs
prompts and responses for a limited period of time, solely for detecting and preventing
violations" of its policies (the terms give no number of days).

**EEA, Switzerland, UK.** The terms apply the Paid Services data-use rules to all services,
including unpaid quota, for users there, and allow only Paid Services when making API clients
available to users there.

**OpenAI API.** "Data sent to the OpenAI API is not used to train or improve OpenAI
models (unless you explicitly opt in)"; abuse-monitoring logs are "retained for up to 30 days" by
default. This app uses Chat Completions only and stores nothing on OpenAI's side.

**Anthropic Claude API.** Its commercial data-use and retention terms have **not been verified**
for this project. No claim is made about them; check Anthropic's commercial terms and privacy
documentation before processing sensitive documents. This app uses the Messages API only and
stores nothing on Anthropic's side.

**Voyage AI.** Its data-use and retention terms have **not been verified** for this project
(PLAN.md V1). No claim is made about them; check them before processing sensitive documents.

Sources, checked 2026-12-13:
[Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms) (now served at
aistudio.google.com/docs/terms, "Effective March 23, 2026"),
[Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing),
[OpenAI: your data](https://platform.openai.com/docs/guides/your-data).

## Tests and evaluation

```sh
pnpm db:up && pnpm db:reset:test   # once: the rag_test database
pnpm test                          # API (Vitest + supertest, real PostgreSQL) and web (Vitest + Testing Library)
pnpm lint && pnpm typecheck && pnpm format:check
pnpm test:scripts                  # scripts/dev.mjs: port checks and stopping (node:test, no database)
```

`pnpm test:scripts` covers the `pnpm dev` port checks against real sockets and processes, and
stopping: a server whose launcher has already exited, a failing service stopping the others, and,
on Windows, a real Ctrl+C sent to a console (it opens a minimised console window for a few
seconds). Some tests need Windows and are skipped elsewhere.

The test suite needs no API keys and never calls a real provider: embeddings and the LLM are
fakes, and the database is real (as `app_runtime`, with RLS). It covers RLS and isolation (every
table, cross-user attempts, pool reuse), auth, upload safety (body limits, ambiguous commits,
staging cleanup, quotas under concurrency), PDF extraction and classification on committed fixture
PDFs, chunking, retrieval and fusion, citation mapping, support checking, outcomes, the chat UI,
replacement, deletion, redaction, reconciliation, concurrency locks, and log safety. Each
milestone's tests were mutation-checked (see `docs/ai-mistakes.md`).

**Evaluation (M7)**: 22 cases / 26 questions over the fixture PDFs: direct facts, tables, multiple
passages, unanswerable and partial questions, conflicting documents, follow-ups, citation edge
cases, replacement and deletion. Deterministic metrics: retrieval recall@k and MRR against known
evidence chunks, citation validity and precision, correct abstention, required-fact answer
correctness, lifecycle checks.

```sh
pnpm eval                                      # mocked providers (free, deterministic)
pnpm eval:live -- --dry-run                    # print the live request plan; send nothing
pnpm eval:live                                 # Voyage + LLM_PROVIDER (real requests)
pnpm eval:live -- --embedder=lexical           # LLM only; mocked lexical embeddings
```

Mocked results validate the dataset and pipeline and are **not** model accuracy; the live run is.
Results, including what was and was not measured live, are in
[apps/api/eval/README.md](apps/api/eval/README.md).

Live smoke tests (optional, real APIs, not part of `pnpm test`): `pnpm smoke:llm` (the configured
`LLM_PROVIDER` only by default; `-- --dry-run`, `-- --minimal`, `-- --provider=anthropic` and so on)
and `pnpm smoke:voyage`. No script calls a provider other than the configured one unless it is
explicitly selected, and the live evaluation calls the fallback only with `--allow-fallback`.

## Architecture decisions and trade-offs

| Decision                                                                                  | Why                                                                                      | Trade-off                                                                                                                       |
| ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| One PostgreSQL for data, vectors, full-text, sessions, queue                              | One transaction can change state and enqueue jobs; RLS covers everything; one backup     | pgvector/HNSW scale limits; no dedicated vector database features                                                               |
| RLS forced on every table, runtime role checked at startup                                | Isolation holds even if application code forgets a `WHERE user_id`                       | Every query runs in a transaction with user context; maintenance needs `SECURITY DEFINER` functions                             |
| Jobs enqueued in the same transaction (pg-boss)                                           | No orphan versions or lost jobs; reconciliation is a safety net, not the mechanism       | Tied to PostgreSQL                                                                                                              |
| `current_version_id` is the only searchable version                                       | Atomic switch: answers never mix versions                                                | A replacement needs storage for both versions until activation                                                                  |
| Hybrid retrieval + RRF, no reranker                                                       | Exact terms (SKUs, codes) via full-text, meaning via vectors; cheap and explainable      | No cross-encoder precision; top-10 limits whole-document questions                                                              |
| Block-level citations validated in code                                                   | The model can only point at blocks it was given; quotes and pages come from the database | Model must produce structured JSON; invalid pointers are dropped, not repaired                                                  |
| Deterministic + LLM support checking; remove, don't warn                                  | "A wrong answer is worse than no answer"                                                 | Some correct statements are removed (false negatives); automated checking is not proof                                          |
| Redact answers (and quoting questions) on replace/delete                                  | Nothing derived from removed content stays visible                                       | Heuristic quote detection (see limitations)                                                                                     |
| One selectable LLM (`LLM_PROVIDER`: Gemini, OpenAI or Claude), optional explicit fallback | One data path in normal operation; operators pick the provider and terms they accept     | A fallback answer may differ in style; the fallback provider also receives data when it is used; only Gemini was evaluated live |
| Local disk storage behind an adapter, database-only Docker                                | Simple local setup                                                                       | Not deployable as-is to multi-instance hosting without an object-store adapter                                                  |

## Limitations and known risks

- **Extraction is heuristic.** Not handled: OCR (entirely scanned PDFs are rejected; scanned pages
  of mixed PDFs are skipped), multi-column reading order, tables continuing across pages, rotated
  pages, tables drawn as images, merged cells beyond wrapped text, printed page labels (citations
  use the PDF's page index).
- **Automated support checking is not proof.** A plausible paraphrase that misstates an excerpt
  without changing a figure or name relies on the LLM check alone. Conversely, correct statements
  are sometimes removed (the evaluation found and fixed two such cases: units of scale, and numbers from a document's title).
- **Whole-document questions** (summaries, totals or rankings across long tables or many
  documents) are weak with top-10 retrieval: the answer can only use what was retrieved.
- **Units stated outside the cited rows** (for example "in thousands of euros" above a table) must
  be cited too; if the model does not cite them, the statement is removed and the answer may
  become partial or "not found".
- **The low-similarity early exit** can skip an answerable question whose wording shares nothing
  with the document; its floor has not been tuned on real Voyage scores (see the evaluation).
- **Question redaction** detects 8-word quotes and identifiers only (see above).
- **Backups and providers** keep data beyond deletion: database backups until they rotate out;
  providers according to their own terms.
- **Public signup** brings cost and abuse risk, limited by rate limits and quotas. The storage
  quota is logical; physical disk use briefly exceeds it while deletions are pending.
- **Single-node design**: local disk storage, one worker; no horizontal scaling story yet.
- **`pnpm dev` cannot clean up if it is killed itself** (ended from Task Manager, or
  `taskkill /F` on it): the services keep running. The next `pnpm dev` names them and the
  command to stop them. Ctrl+C and a failing service are tested on Windows; closing the console
  window uses the same stop (Windows allows a few seconds) but is not tested. On macOS and Linux
  the stop relies on process groups and has not been run here.

## Submission status

| Deliverable                      | Status                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Source, tests, README            | Done                                                                                                                                 |
| AI setup and a caught AI mistake | [docs/ai-setup.md](docs/ai-setup.md), full log in [docs/ai-mistakes.md](docs/ai-mistakes.md)                                         |
| Evaluation                       | [apps/api/eval/README.md](apps/api/eval/README.md): mocked run, and a live run with Gemini; see there for what has not been run live |
| One-command local run            | `pnpm dev`, or `docker compose up --build`                                                                                           |
| Deployed URL                     | **Not deployed**                                                                                                                     |
| Demo video                       | **Not recorded**; the script is ready: [docs/demo-script.md](docs/demo-script.md)                                                    |
