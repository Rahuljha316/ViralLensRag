# @app/web

Next.js (App Router) + Tailwind UI (PLAN.md §4, §15). It is UI only: every `/api/*` request is
rewritten to the Express API (`API_URL`, default `http://127.0.0.1:4000`), so the browser sees one
origin and the session cookie stays first-party.

- `pnpm --filter @app/web dev`: http://localhost:3000 (the API must be running: `pnpm dev:api`)
- `pnpm --filter @app/web test`: component and streaming tests (Vitest + Testing Library, jsdom)
- `pnpm --filter @app/web typecheck`: route types (`next typegen`) and `tsc`

Routes: `/login`, `/signup`, `/documents` (list and upload), `/chat` (new conversation) and
`/chat/[id]`.
