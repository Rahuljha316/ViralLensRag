# Evaluation (M7)

A practical evaluation suite for the question-answering pipeline: a hand-written dataset whose
ground truth is anchored to the text the ingestion pipeline actually extracts, a runner that drives
the **real** app (signup, upload, PDF extraction, chunking, hybrid retrieval, generation, citation
mapping, support checking, saving, replacement, deletion) against the `rag_test` database, and
deterministic scoring.

| File                      | Contents                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------ |
| `dataset.json`            | 22 cases, 26 questions, expected outcomes, sources, evidence and required/forbidden facts  |
| `dataset.ts`              | Schema (zod) and loader; rejects unknown documents and invalid lifecycle references        |
| `corpus.ts`               | Fixture PDFs plus two synthetic PDFs (a contradicting memo, version 2 of "Service Levels") |
| `harness.ts`, `runner.ts` | The app, ingestion and observation of database state at the moment of each answer          |
| `scoring.ts`              | Pure, unit-tested metrics (`test/eval/scoring.test.ts`)                                    |
| `mocks.ts`                | Mocked providers: lexical hashing embedder, extractive oracle LLM                          |
| `usage.ts`                | Live request accounting (counts and characters only)                                       |
| `results/`                | Reports of each run (Markdown for reading, JSON for tooling)                               |

## Dataset

Documents (all fictional): the committed fixtures `text-heavy.pdf` (Operations Handbook, 3 pages of
prose), `table-heavy.pdf` (Price List, 4 pages, a 90-row table and a regional sales table),
`wrapped-table.pdf` (Service Levels, cells wrapping over several lines) and `mixed.pdf` (Customer
File, pages 2 and 4 scanned), plus two generated PDFs. Three scenarios, each a separate user:

| Category      | Cases | What it probes                                                                                     |
| ------------- | ----: | -------------------------------------------------------------------------------------------------- |
| direct        |     3 | Single facts in prose                                                                              |
| table         |     4 | A wrapped-cell table, a row by product name, a percentage change, a row deep inside a 90-row table |
| multi-passage |     3 | Two chunks of one document, two documents, a current value plus its history                        |
| unanswerable  |     3 | Facts not in the documents, content only on scanned pages, a value the documents mention but omit  |
| partial       |     1 | Half answerable: the answer must say what is missing                                               |
| citation      |     2 | A sentence crossing a page break, a precise definition                                             |
| follow-up     |     2 | Two-turn conversations whose second question needs the first ("it", "its figure")                  |
| conflict      |     2 | Handbook vs memo disagreeing (fee 15 vs 20 percent, 30 vs 14 days)                                 |
| lifecycle     |     2 | Replace a document (14:00 → 15:30) and delete one; then ask again                                  |

Each question defines acceptable **outcomes**, expected **sources** (document, pages, optionally
version), **evidence** (verbatim text of the answering blocks, which identifies the expected chunks),
**mustInclude** facts (alternatives allowed), **mustNotInclude/mustNotMatch** facts, and a human
**reference** answer for subjective review. Lifecycle steps list the earlier answers that must be
redacted and text that must be gone from the user's data afterwards.

## Metrics

Deterministic (computed by `scoring.ts`):

- **Evidence anchored**: each evidence string is found in a stored chunk of the expected document
  (validates the dataset against real extraction).
- **Retrieval recall@1/@3/@k and MRR**: rank, in the fused ranking, of the best chunk holding each
  evidence string; **evidence sent to the model** (after the context budget); **stale chunks
  retrieved** (chunks not of a current version; must be 0).
- **Citation validity**: the cited chunk exists, belongs to the cited document and version, is
  current, was sent to the model, the quote is exactly whole stored blocks, and the pages shown are
  those blocks' pages. **Citation precision**: citations on an expected document and page (and
  version). **Expected sources cited**.
- **Correct abstention**: unanswerable questions get an acceptable outcome, no forbidden content,
  and no citations when "not found". **False abstention**: answerable questions answered "not found".
- **Answer correctness (required facts)**: acceptable outcome, every required fact present as a
  whole word or number (thousands separators normalised), no forbidden fact. This is a narrow,
  checkable notion of correctness, not a judgement of quality.
- **Lifecycle checks**: replacement activates; earlier answers are redacted with no citations left;
  removed text no longer exists in chunks, blocks, answers or citations.

Subjective (not automated): each report prints every answer next to the reference answer for a
human reader. No LLM judge is used, to avoid paying for and trusting a second model's opinion.

## How to run

```sh
pnpm db:up && pnpm db:reset:test               # once
pnpm eval                                      # mocked; writes results/mocked.md
pnpm eval:live -- --dry-run                    # live plan: requests and token estimate; sends nothing
pnpm eval:live                                 # Voyage + Gemini
pnpm eval:live -- --embedder=lexical           # Gemini only, mocked lexical embeddings
pnpm eval:live -- --only=followup-region       # a subset
```

The mocked run is also part of `pnpm test` (`test/eval/eval-mocked.test.ts`), which asserts the
dataset anchors, citation validity, zero stale retrieval, every lifecycle check and abstention.
Live runs pace questions 6 s apart, retry a 503 once after 30 s, never call the configured
fallback provider unless `--allow-fallback` is given, and print request counts and estimated tokens at the end.

## Results

Three kinds of run, never to be mixed up:

| Run                                            | Embeddings             | LLM                                | What it measures                                                                                               |
| ---------------------------------------------- | ---------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Mocked** (`results/mocked.md`)               | Lexical hashing (mock) | Extractive oracle (mock)           | That the dataset is anchored, the pipeline (citations, saving, lifecycle) is correct. **Not model accuracy.**  |
| **Live, LLM only** (`results/live-llm-only-*`) | Lexical hashing (mock) | **Gemini `gemini-3.5-flash-lite`** | Real answering, citing, abstention, conflict handling and support checking, on passages from a proxy retriever |
| **Live, full** (`pnpm eval:live`)              | **Voyage `voyage-4`**  | **Gemini**                         | **Not run**: no Voyage key was available during M7. Retrieval quality with real embeddings is unmeasured.      |

No run used OpenAI. 26 questions in each run; 0 errors.

| Metric                                         | Mocked            | Live LLM-only, run 1 (07:58, before fixes) | Live LLM-only, run 2 (09:55, after fix 1) |
| ---------------------------------------------- | ----------------- | ------------------------------------------ | ----------------------------------------- |
| Outcome accuracy                               | 88.5% (23/26)     | 96.2% (25/26)                              | 96.2% (25/26)                             |
| Evidence anchored in stored chunks             | 100% (27/27)      | 100% (27/27)                               | 100% (27/27)                              |
| Retrieval recall@1 / @3 / @10 (proxy embedder) | 70.4 / 100 / 100% | same                                       | same                                      |
| MRR                                            | 0.840             | 0.840                                      | 0.840                                     |
| Stale chunks retrieved                         | 0                 | 0                                          | 0                                         |
| Citation validity                              | 100% (27/27)      | 100%                                       | 100% (33/33)                              |
| Citation precision (document and page)         | 100% (27/27)      | 100%                                       | 100% (33/33)                              |
| Expected sources cited                         | 100% (25/25)      | 96% (24/25)                                | 100% (25/25)                              |
| Correct abstention (unanswerable)              | 100% (4/4)        | 100% (4/4)                                 | 100% (4/4)                                |
| False abstention (answerable)                  | 0/22              | 1/22                                       | 0/22                                      |
| Answer correctness (required facts)            | 86.4% (19/22)     | 95.5% (21/22)                              | 95.5% (21/22)                             |
| Lifecycle checks                               | 6/6               | 6/6                                        | 6/6                                       |

Retrieval is identical across runs because the same deterministic proxy embedder was used; it
says nothing about Voyage. The mocked run misses the partial and both conflict questions by design:
the oracle can only quote or abstain.

Live usage, run 2: 52 Gemini requests (answer 27, support 23, rewrite 2), about 66.6k input and 3.1k
visible output tokens (estimated from characters); 3 requests failed with HTTP 503 and were retried
once each after 30 s, successfully. Run 1 was similar (48 requests, 1 failed).

### Weaknesses found, and what was done

Both are false negatives of the deterministic support check: a correct, cited sentence was removed,
so the user got less than the documents support. Both were reproduced in isolation before fixing.

1. **"thousand" read as the number 1000** (run 1, `followup-region` step 0: _not found_ for a figure
   in a table captioned "in thousands of euros"; reproduced in 3 of 3 drafts). The check turned the
   word "thousand" in "2,602 thousand euros" into 1000 and looked for it in the excerpt. Fixed in
   `support.ts`: a scale word after a digit is a unit, and the unit must itself appear in the cited
   excerpts (so "2,602 million" against "in thousands" is still caught); the answer prompt now asks
   for the block stating a unit to be cited too. Unit tests added; mutation-checked. Run 2 answers
   that question correctly.
2. **A document's own number treated as unsupported** (run 2, `multi-credit-limit`: _partial_, the
   starting limit removed; reproduced in 2 of 2 runs). "Customer account 2291 started with … 25,000
   euros" was removed because 2291 appears only in the cited document's title, "Customer File 2291".
   Names were already accepted from the cited title; numbers now are too (the LLM check still runs).
   Unit test added; mutation-checked. Re-checked live on that case only (2 runs, about 6 Gemini
   requests): both _answered_ with both figures. The full live suite was **not** re-run after this
   fix, to avoid about 55 more requests; run 2's table therefore still shows the failure.

Observed but not changed (no reproducible defect, or out of scope for M7):

- **Full-text search rarely contributes.** `websearch_to_tsquery` requires all terms, so natural
  questions matched no chunk in 22 of 26 questions; retrieval leaned on the vector side. A looser
  query (OR of key terms) may help, but this needs measuring with Voyage before changing.
- **The corpus is small** (about 60 chunks per user), so top-10 often holds most of a document and
  recall@10 is close to trivially 100%. recall@1/@3 and MRR are the informative numbers.
- **The early-exit similarity floor (0.15)** fired on 2 unanswerable questions with the proxy
  embedder. Its behaviour with real Voyage scores is untested.
- **Strict support verdicts.** In one diagnostic run Gemini judged "the limit is currently 40,000
  euros, having been raised in October 2024" unsupported (the excerpt does not say "currently").
  This is the intended strictness, at the cost of occasional partial answers.

### Subjective review

Each report lists every answer with its reference answer. Reading run 2: answers are short, quote
the documents' wording, and cite the right row or sentence; conflicts present both values with
both sources; the partial answer states what is missing (shipping costs); unanswerable questions
get "not found" without speculation. Some answers include an extra, correct, cited detail beyond
the reference. One flaw: in run 2 one conflict answer placed its transition "The documents disagree:" after both statements instead of before them (seen once; the outcome and citations were right). This is one reader's assessment, not a metric.
