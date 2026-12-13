# AI-assisted development: setup, workflow and a caught mistake

This project was built with **Claude Code** (Anthropic's CLI agent, model Claude Opus 5.5; every
commit carries a `Co-Authored-By: Claude Opus 5.5` trailer) working in this repository, with a
human reviewer approving each milestone. No AI service is part of the _runtime_ beyond the
providers described in the README (Voyage, and the selected LLM provider: Gemini, OpenAI or
Anthropic Claude).

## Setup

| Piece                          | What it is and how it was used                                                                                                                                                                                                                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLAN.md`                      | The agreed architecture, decision log (D1–D17), data model, security model and milestone plan, written and approved **before any code**. Every milestone prompt says "follow PLAN.md"; when a decision changed (for example the LLM provider migration) PLAN.md was updated in the same commit.           |
| Milestone prompts              | One prompt per milestone (M0–M8), each with scope, explicit non-goals ("do not revisit completed milestones"), working rules (no new dependencies or providers, no unnecessary paid calls, state request counts before live calls, separate commits) and a required final report.                         |
| `docs/ai-mistakes.md`          | A running log, per milestone, of what the AI got wrong, how it was caught, and the fix. Kept honest: it includes mistakes found by tests, by tools, by reading output, and by the human reviewer.                                                                                                         |
| Persistent memory              | Claude Code's per-project memory (outside the repository) holds short notes that survive between sessions, for example "Gemini primary, OpenAI fallback; smoke:llm is Gemini-only by default" and the approved M6 redaction rules. Never keys.                                                            |
| `apps/web/AGENTS.md`           | Instructions written by `next dev` for agents: this Next.js version differs from training data, so read its bundled docs before writing Next.js code. (The log shows Next.js assumptions still slipped through and were caught by `next build`: M5 mistake 1.)                                            |
| Review gate (PLAN.md §17, D17) | After each milestone the agent stops: tests, lint, typecheck and format are run, a report lists decisions and mistakes, the work is committed, and the next milestone starts only after human approval. Review findings became follow-up commits (`8d021d5`, `a81004b`, `d2d21a8`, `504688c`, `1c16ee0`). |

## Working rules that mattered

1. **Plan first, then one milestone at a time.** The architecture and security model (RLS forced on
   every table, `SECURITY DEFINER` auth functions, transactional job enqueueing, atomic version
   switch) were argued out in PLAN.md before code, so later milestones could not quietly weaken
   them.
2. **Tests against a real PostgreSQL**, never mocks of the database, because most of the risk is in
   RLS, locks and transactions. Providers are faked in the suite; live provider checks are separate
   opt-in scripts (`pnpm smoke:voyage`, `pnpm smoke:llm`, `pnpm eval:live`) that print their request
   plan first and never print keys.
3. **Mutation checks.** A first-time green run proves nothing about whether a test can fail
   (M1 mistake 3). For each milestone, the agent temporarily broke the code under test (remove a
   lock, skip a redaction, mis-map a citation page) and recorded which tests caught it; survivors
   led to new or stronger tests. M7 repeated this for the evaluation suite.
4. **Read the actual output.** Several bugs were found by reading chunk dumps of real fixture PDFs
   rather than trusting assertions (M3 mistakes 1, 4 and follow-up 3).
5. **Privacy and cost rules for the agent itself.** Never read or print `.env` or keys; never send
   user data to outside services; state the number of provider requests and tokens before any live
   run; no script calls an LLM provider other than the configured one unless it is explicitly
   selected.

## Prompt shape

Each milestone prompt followed the same structure (abridged from the M7/M8 prompt):

```text
Read PLAN.md, README.md and the relevant source before making changes. Use the commit history to
understand completed work and decisions. Do not modify completed milestones unless you find a
concrete defect.

Task: <milestone scope, as a numbered list of deliverables>

Working rules:
- Follow the existing architecture and decisions in PLAN.md; use the existing stack.
- Do not introduce unnecessary dependencies, paid services or providers.
- Before any live provider call, state the expected number of requests and tokens.
- Do not claim mocked tests demonstrate real model accuracy.
- Run tests, lint, typecheck and formatting checks. Commit each milestone separately.

Final report: commit hashes, results, what was mocked vs live, remaining limitations.
```

## A mistake the AI made, and how it was caught

**The mistake (M2, commit `40b6d80`).** An upload first moves the file into permanent storage, then
commits a database transaction that references it. The AI wrote the error handling so that _any_
error after the file was moved deleted the file, including a connection error raised during
`COMMIT`. But a connection can drop after PostgreSQL has committed: the app sees an error while the
database now references the file. Deleting it would leave a committed document version pointing at
a file that no longer exists: data loss presented as a failed upload. The AI's M2 report even
listed this as a "risk" instead of fixing it.

**How it was caught.** The human reviewer of `40b6d80` rejected the risk note: an ambiguous commit
outcome must not lead to deleting data that may be referenced. (The same review also caught three
other issues; all are in `docs/ai-mistakes.md`, "M2 review fixes".)

**The fix (commit `8d021d5`).** Once `COMMIT` has been attempted, the request never deletes the
file; if the transaction in fact rolled back, the file is unreferenced and the hourly orphan sweeper
removes it after its grace period. Failures before `COMMIT` still delete the file immediately.
Regression tests in `apps/api/test/documents/upload-safety.test.ts` break the `COMMIT` both ways:

- "commit succeeded but the app saw a connection error: the referenced file is NOT deleted"
- "commit never reached the server: the file is kept for the sweeper, which removes it once
  unreferenced"
- "a failure before COMMIT is still a definite rollback: the file is deleted at once"

A mutation that restores the old behaviour (delete the file on any error, ignoring whether
`COMMIT` was attempted; `apps/api/src/modules/documents/routes.ts`) makes exactly the first two
fail; re-verified on 2026-12-13.

**What it taught the workflow:** a risk the agent can describe precisely is usually a bug it should
fix, and review time is best spent on failure paths (partial commits, retries, concurrent requests)
where plausible-looking code is most often wrong. Later milestones applied the same scrutiny to
in-flight answers during deletion (M6 follow-up `1c16ee0`).

More examples, one table per milestone, are in [ai-mistakes.md](ai-mistakes.md), including the
evaluation milestone (M7).
