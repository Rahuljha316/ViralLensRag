# Chat with your documents

Upload PDFs, then ask questions answered only from your own documents, with citations to the
document, version and page. Every answer sentence is checked against the excerpts it cites before
it is shown. See [PLAN.md](PLAN.md) for the architecture and milestones. (The full README,
including the end-user disclosure, is milestone M8.)

## Quick start

```sh
pnpm install
pnpm db:up            # PostgreSQL + pgvector in Docker; creates .env from .env.example if missing
pnpm db:migrate
pnpm dev:api          # API (needs VOYAGE_API_KEY and GEMINI_API_KEY)
pnpm dev:worker       # ingestion worker (needs VOYAGE_API_KEY)
pnpm dev:web          # web app on http://localhost:3000
```

Checks: `pnpm test` (needs the database: `pnpm db:reset:test` once), `pnpm lint`,
`pnpm typecheck`, `pnpm format:check`. The test suite never calls a real provider and needs no
API keys.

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

## LLM providers and data use

| Role                                     | Provider          | Variables                           | Required |
| ---------------------------------------- | ----------------- | ----------------------------------- | -------- |
| Embeddings (ingestion and query)         | Voyage AI         | `VOYAGE_API_KEY`, `EMBEDDING_MODEL` | Yes      |
| **Primary LLM**, for every LLM operation | Google Gemini API | `GEMINI_API_KEY`, `GEMINI_MODEL`    | Yes      |
| **Fallback LLM**, only when Gemini fails | OpenAI            | `OPENAI_API_KEY`, `OPENAI_MODEL`    | No       |

Defaults: `GEMINI_MODEL=gemini-3.5-flash-lite`, `OPENAI_MODEL=gpt-4o-mini`,
`EMBEDDING_MODEL=voyage-4`. The models are configured independently of each other. Embeddings
are entirely separate from the LLM providers: changing LLM providers never touches stored vectors
or ingestion.

### Which provider handles a request

The LLM operations are: rewriting a follow-up into a standalone search query, generating the
cited answer, and sentence-level support checking. Every one of them follows the same policy
(`apps/api/src/providers/llm/fallback.ts`):

1. **Gemini handles every request.** When Gemini succeeds, **OpenAI is not called**: not in
   parallel, not in advance, not to compare.
2. **OpenAI is called once, only after a retryable Gemini failure**: HTTP 429 (rate limit or quota
   exhausted), a timeout, a temporary network failure, or HTTP 5xx / temporary unavailability.
3. **Permanent Gemini errors do not fall back**: an invalid API key or other authentication error,
   an invalid model or configuration, a malformed or rejected request. They would not be fixed by
   another provider, and a silent fallback would hide the misconfiguration while spending OpenAI
   quota on every request. The question fails with the safe 503 below and the error category is
   logged.
4. **A reply that arrived but is unusable is not a provider failure** (refusal, truncated or
   malformed output): it is handled exactly as before (retry the answer once, then an error
   message; an unusable support check fails closed), without OpenAI.
5. **If OpenAI also fails**, or OpenAI is not configured, the question fails with HTTP 503
   `provider_unavailable` ("The answering service is temporarily unavailable. Your question was
   not saved; please try again.") and nothing is saved.

Each operation decides on its own: an answer generated by OpenAI after a Gemini failure is still
support-checked, and that check again goes to Gemini first.

No automatic retries: both SDKs are configured with retries disabled, so one operation costs at
most one Gemini call plus, after a retryable failure, one OpenAI call.

Both providers receive the same prompts and must satisfy the same structured output contract
(`apps/api/src/providers/llm/contract.ts`): JSON validated against a schema, with citations as
pointers into the passages sent. A fallback reply goes through exactly the same parsing, citation
validation, sentence-level support checking, refusal handling and outcome rules as a Gemini
reply.

Logs record, for each LLM call, the operation, which provider and model handled it, whether the
fallback was used and, after a failure, the error category and HTTP status. They never contain
keys, prompts, passages, questions or answers. A saved answer's `retrieval_meta` also records the
provider and model that produced it.

### Missing keys

| Configuration                         | Behaviour                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------- |
| `GEMINI_API_KEY` missing              | The API refuses to start and names the missing variable (never a value).        |
| `OPENAI_API_KEY` missing or empty     | Normal operation on Gemini; a retryable Gemini failure returns the safe 503.    |
| Both set                              | Gemini for everything; OpenAI only after a retryable Gemini failure.            |
| Invalid Gemini key (set but rejected) | Every question fails with the safe 503; logs show category `auth`; no fallback. |

### Data use: what to know before choosing a tier

What is sent: for each question, the question, up to 3 earlier exchanges, up to 10 retrieved
document passages (with titles and page ranges), and the draft answer's sentences with their cited
excerpts for support checking. It goes to Gemini, and to OpenAI only for an operation that fell
back. Whole files are never sent.

**Gemini API, free tier (unpaid).** Under the Gemini API Additional Terms, for Unpaid Services
"Google uses the content you submit to the Services and any generated responses to provide,
improve, and develop Google products and services and machine learning technologies", and "human
reviewers may read, annotate, and process your API input and output" (Google says it disconnects
the data from your account, API key and project first). The terms say: "Do not submit sensitive,
confidential, or personal information to the Unpaid Services." The pricing page lists "Used to
improve our products: Yes" for the free tier. **Do not use a free-tier key with documents that
are confidential or contain personal data.**

**Gemini API, paid tier.** API access is a Paid Service "only when accessing the API through a
Cloud Project associated with an active billing account". Then Google does not use prompts or
responses to improve its products, processes them under its Data Processing Addendum, and "logs
prompts and responses for a limited period of time, solely for detecting and preventing
violations" of its policies (the terms give no number of days).

**EEA, Switzerland, UK.** The terms apply the Paid Services data-use rules to all services,
including unpaid quota, for users there, and allow only Paid Services when making API clients
available to users there.

**OpenAI API (fallback).** "Data sent to the OpenAI API is not used to train or improve OpenAI
models (unless you explicitly opt in)"; abuse-monitoring logs are "retained for up to 30 days" by
default. This app uses Chat Completions only and stores nothing on OpenAI's side.

Sources, checked 2026-12-13 (terms change; re-check before relying on them):
[Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms) (now served at
aistudio.google.com/docs/terms, "Effective March 23, 2026"),
[Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing),
[OpenAI: your data](https://platform.openai.com/docs/guides/your-data). Voyage AI's terms have
not been verified yet (PLAN.md V1).

### Live smoke tests (optional, real APIs)

Not part of `pnpm test`. They send a few small requests with fictional content:

```sh
pnpm smoke:llm                     # Gemini only: rewrite, cited answer, support check (3 requests)
pnpm smoke:llm -- --minimal        # Gemini only: one structured-JSON cited answer (1 request)
pnpm smoke:llm -- --dry-run        # print the request plan and token estimate; send nothing
pnpm smoke:llm -- --provider=both  # also OpenAI (explicit opt-in; needs OPENAI_API_KEY)
pnpm smoke:voyage                  # Voyage embeddings and a real ingest of a small fixture PDF
```

`smoke:llm` calls the selected provider directly (not through the fallback policy) and verifies
that its replies satisfy the shared contract. **OpenAI is never called unless selected with
`--provider=openai` or `--provider=both`**, even when `OPENAI_API_KEY` is set. SDK retries are
disabled, so each operation is exactly one request; the default run is about 1,550 input and
200 visible output tokens (plus any model thinking tokens). It prints pass/fail, models and stop
reasons only, and exits with 2 without sending anything when a selected provider has no key.
