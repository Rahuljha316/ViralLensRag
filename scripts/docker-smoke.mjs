/* global console, process, fetch, FormData, Blob, URL, setTimeout */
// End-to-end check of a running Docker Compose stack, through the web app's /api proxy, the way
// a browser uses it. Intended for the offline mock-provider stack:
//
//   docker compose -f docker-compose.yml -f docker-compose.mock.yml up --build -d --wait
//   node scripts/docker-smoke.mjs
//
// Fresh run: sign up a throwaway account, log out, log in, upload a fixture PDF, wait until the
// worker has ingested it (the worker reads the file the API stored: shared volume), ask a
// question and check the answer and its citation. Prints the account it used.
//
// Re-check after a restart or `docker compose down` / `up` (persistence):
//   SMOKE_EMAIL=... SMOKE_PASSWORD=... node scripts/docker-smoke.mjs
// logs in to that account, expects its document to be ready still, and asks again.
//
// SMOKE_URL (default http://localhost:${WEB_PORT:-3000}). Prints no keys; it sends nothing to a
// provider itself (the stack decides where its requests go).
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = (
  process.env.SMOKE_URL ?? `http://localhost:${process.env.WEB_PORT ?? '3000'}`
).replace(/\/$/, '');
const ORIGIN = new URL(BASE).origin;
const FIXTURE = path.join(ROOT, 'apps/api/test/fixtures/pdf/text-heavy.pdf');
const QUESTION =
  'How far in advance must inbound deliveries be booked in the dock scheduling system?';
const EXPECTED = '24 hours';

let cookie = '';

function fail(message) {
  console.error(`[smoke] FAIL: ${message}`);
  process.exit(1);
}

function ok(message) {
  console.log(`[smoke] ok: ${message}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, route, body) {
  const headers = { origin: ORIGIN };
  if (cookie) headers.cookie = cookie;
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(`${BASE}${route}`, { method, headers, body: payload });
  const set = res.headers.getSetCookie().find((c) => /^(__Host-)?session=/.test(c));
  if (set) cookie = set.split(';')[0];
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

async function waitForHealth() {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const { status } = await api('GET', '/api/health');
      if (status === 200) return;
    } catch {
      // not up yet
    }
    await sleep(2000);
  }
  fail(`${BASE}/api/health did not answer 200 within 2 minutes`);
}

async function waitForReady(documentId) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const { status, json } = await api('GET', '/api/documents');
    if (status !== 200) fail(`GET /api/documents returned ${status}`);
    const doc = json.documents.find((d) => d.id === documentId);
    const v = doc?.latestVersion;
    if (v?.status === 'ready') return v;
    if (v && ['failed', 'cancelled'].includes(v.status)) {
      fail(`ingestion ended with status ${v.status} (${v.errorCode ?? 'no code'})`);
    }
    await sleep(2000);
  }
  fail('the document was not ready within 3 minutes (is the worker running?)');
}

async function askAndCheck() {
  const { status, json } = await api('POST', '/api/conversations', { question: QUESTION });
  if (status !== 201) fail(`POST /api/conversations returned ${status} ${json?.error?.code ?? ''}`);
  const answer = json.answer;
  if (answer.outcome !== 'answered') fail(`answer outcome is ${answer.outcome}`);
  if (!answer.content.includes(EXPECTED)) fail(`answer does not mention "${EXPECTED}"`);
  const citation = answer.citations[0];
  if (!citation) fail('answer has no citation');
  if (!citation.quotedText.includes(EXPECTED)) fail('citation does not quote the answer');
  ok(
    `chat answered with ${answer.citations.length} citation(s): "${citation.documentTitle}" p.${citation.pageStart}`,
  );
  const conv = await api('GET', `/api/conversations/${json.conversation.id}`);
  if (conv.status !== 200 || conv.json.messages.length < 2) fail('conversation not saved');
  ok('conversation saved with its citations');
}

await waitForHealth();
ok(`web proxy and API healthy at ${BASE}`);

const reuse = process.env.SMOKE_EMAIL && process.env.SMOKE_PASSWORD;
const email =
  process.env.SMOKE_EMAIL ?? `docker-smoke-${randomBytes(4).toString('hex')}@example.test`;
const password = process.env.SMOKE_PASSWORD ?? randomBytes(12).toString('base64url');

if (reuse) {
  const login = await api('POST', '/api/auth/login', { email, password });
  if (login.status !== 200) fail(`login returned ${login.status}`);
  ok(`logged in as ${email}`);
  const { json } = await api('GET', '/api/documents');
  const doc = json.documents[0];
  if (doc?.latestVersion?.status !== 'ready')
    fail('expected a ready document from the earlier run');
  ok(`document "${doc.title}" is still ready`);
  await askAndCheck();
} else {
  const signup = await api('POST', '/api/auth/signup', { email, password });
  if (signup.status !== 201)
    fail(`signup returned ${signup.status} ${signup.json?.error?.code ?? ''}`);
  ok(`signed up ${email}`);
  if ((await api('POST', '/api/auth/logout')).status >= 300) fail('logout failed');
  if ((await api('GET', '/api/auth/me')).status !== 401) fail('session still valid after logout');
  const login = await api('POST', '/api/auth/login', { email, password });
  if (login.status !== 200) fail(`login returned ${login.status}`);
  if ((await api('GET', '/api/auth/me')).status !== 200) fail('/api/auth/me after login failed');
  ok('logout and login');

  const form = new FormData();
  form.append(
    'file',
    new Blob([readFileSync(FIXTURE)], { type: 'application/pdf' }),
    'text-heavy.pdf',
  );
  const upload = await api('POST', '/api/documents', form);
  if (upload.status !== 201 && upload.status !== 202) {
    fail(`upload returned ${upload.status} ${upload.json?.error?.code ?? ''}`);
  }
  ok(`uploaded text-heavy.pdf (status ${upload.json.version.status})`);
  const version = await waitForReady(upload.json.document.id);
  ok(`worker ingested it: ready, ${version.pageCount} page(s)`);
  await askAndCheck();
  console.log(`[smoke] re-check later with: SMOKE_EMAIL=${email} SMOKE_PASSWORD=${password}`);
}
console.log('[smoke] PASS');
