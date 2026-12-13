# Demo script (about 6 minutes)

A walkthrough of every behaviour the brief asks for, using only fictional documents. Not recorded
yet: this is the script for the recording.

## Before you start

```sh
pnpm install
pnpm demo:pdfs        # writes the demo PDFs to ./demo-pdfs/ (fictional content)
pnpm dev              # database, migrations, API, worker and web app; http://localhost:3000
```

`.env` needs `VOYAGE_API_KEY` and `GEMINI_API_KEY` (see the README). Use a paid-tier Gemini key, or
remember that free-tier inputs may be used by Google (README, "Providers and data use"). The demo
files are fictional, so either is fine for the demo itself.

`demo-pdfs/` contains:

| File                      | Shows                                                           |
| ------------------------- | --------------------------------------------------------------- |
| `Operations Handbook.pdf` | 3 pages of prose with numbered sections                         |
| `Price List Q3 2025.pdf`  | 4 pages of tables (90-row price table, regional sales table)    |
| `Service Levels.pdf`      | a table whose cells wrap over several lines                     |
| `Service Levels v2.pdf`   | the replacement: order cut-off 15:30 instead of 14:00           |
| `Customer File 2291.pdf`  | mixed PDF: pages 2 and 4 are scanned images                     |
| `Scanned Letter.pdf`      | scanned only: rejected with a clear message                     |
| `Returns Memo.pdf`        | contradicts the handbook (14 days / 20 percent vs 30 days / 15) |

## 1. Sign up (30 s)

1. Open http://localhost:3000 and choose **Sign up**. Email `demo@example.test`, any password of
   8 or more characters.
2. Point out the data-use notice: it names the providers this deployment is configured with:
   Voyage AI, and the LLM provider (`LLM_PROVIDER`: Gemini by default, or OpenAI or Claude), plus a
   fallback only if one is configured.
3. Optional: sign up a second user in a private window later and show that their document list and
   conversations are empty (per-user isolation, enforced by PostgreSQL row-level security).

## 2. Upload and processing (1 min)

1. **Documents** → upload `Operations Handbook.pdf`, `Price List Q3 2025.pdf`,
   `Service Levels.pdf` and `Customer File 2291.pdf`.
2. Show the status moving from _queued_ to _processing_ to _ready_ (the worker extracts text,
   chunks it, embeds it and activates the version in one transaction).
3. `Customer File 2291`: point out the warning that pages 2 and 4 have no extractable text
   (possibly scanned) and are not searchable.
4. Upload `Scanned Letter.pdf`: it fails with "This PDF appears to be scanned images only. Text
   recognition (OCR) isn't supported yet."

## 3. Chat with citations (1.5 min)

Open **New chat** and ask:

1. "Within how many days of delivery can unused items be returned for a full refund?"
   Expect: 30 days, with a citation marker. Open the citation: _Operations Handbook · v1 · p.2_ and
   the exact quoted sentence.
2. "What is the unit price of the Series 7 bilge pump 24V, and how many are in stock?"
   Expect: 214.50 and 17, citing the table row (page 1 of the price list).
3. Follow-up in the same conversation: "Which region had the highest net sales in Q2 2025?" then
   "And what was its figure in Q1?" Expect: Export, then 2,310 (the follow-up is rewritten into a
   standalone question before searching).
4. Point out the progress stages (searching, drafting, checking every statement): the answer is only
   shown after each sentence has been checked against the passage it cites.

## 4. Unsupported questions (45 s)

1. "Who is the chief executive officer of Halvorsen Marine Supply?" Expect: "I couldn't find this
   in your documents." No citations, no guess.
2. "What restocking fee applies to returned items, and who pays the return shipping cost?" Expect: a
   partial answer (15 percent, cited) plus "Not found in your documents: who pays return shipping".
3. Optional conflict: upload `Returns Memo.pdf`, then ask "How many days do customers have to
   return unused items for a full refund?" Expect both 30 days (handbook) and 14 days (memo), each
   cited, and a note that the documents disagree.

## 5. Replacement (1 min)

1. Ask: "What is the order cut-off time for same-day shipping?" Expect 14:00, citing
   _Service Levels · v1_.
2. **Documents** → _Service Levels_ → **Replace** → choose `Service Levels v2.pdf`. While v2 is
   processing, v1 still answers.
3. When v2 is ready, return to the conversation: the earlier answer is now replaced by the notice
   "This answer cited an earlier version of 'Service Levels' that has since been replaced. Ask again
   to get an answer from the current version." The question above it is kept.
4. Ask the same question again: expect 15:30, citing _Service Levels · v2_. 14:00 can no longer
   appear: v1's chunks, embeddings and file were deleted when v2 was activated.

## 6. Deletion (45 s)

1. Ask: "What is the unit price of the Series 7 bilge pump 24V?" (214.50, cited).
2. **Documents** → _Price List Q3 2025_ → **Delete** → **Delete permanently**.
3. The answer is withdrawn ("This answer cited a document that has since been deleted.") and its
   citations are gone. This question contains no identifier from the deleted document, so it stays.
   A question that quoted one (for example "What does PMP-7024 cost?") would be replaced by a notice
   too.
4. Ask again: "I couldn't find this in your documents." Nothing from the price list remains:
   chunks, embeddings, blocks, citations and the stored file are deleted.

## Closing (15 s)

Mention what is not covered: OCR, multi-column layouts and tables across pages, whole-document
summaries, and that automated support checking reduces but does not eliminate wrong answers (README,
"Limitations").
