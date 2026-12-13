// Real Voyage smoke test (V10, live). Not part of the test suite: it calls the paid API.
//
//   1. Put a key in the repository's .env:   VOYAGE_API_KEY=...
//   2. Make sure rag_test is migrated:          pnpm db:up && pnpm db:reset:test
//   3. Run:                                     pnpm smoke:voyage
//
// Part A sends two short fixed strings straight to the API and checks the raw response shape:
// the returned model, one 1,024-dimension float vector per input, indices and token usage.
// Part B runs the real ingest job (real extractor, real VoyageEmbeddingProvider) on the small
// committed fixture test/fixtures/pdf/text-heavy.pdf (3 pages, fictional content) in the rag_test
// database, then checks persistence and activation, and deletes the document again.
//
// Prints ids, counts, the model name and dimensions only: never the key or any document text.
// Exit code 0 only if every check passed; 2 if no key is configured.
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PgBoss } from 'pg-boss';
import { loadDotenv, parseEnv, testDbEnvSchema } from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';
import { withUser } from '../src/db/withUser.js';
import { createLogger } from '../src/logger.js';
import { insertDocument, insertVersion } from '../src/modules/documents/repository.js';
import { handleIngest } from '../src/modules/ingestion/ingest.js';
import { JobSender, bossOptions, ensureQueues } from '../src/modules/jobs/boss.js';
import { DEFAULT_INGEST_EXPIRE_SECONDS } from '../src/modules/jobs/queues.js';
import { VoyageEmbeddingProvider } from '../src/providers/embedding/voyage.js';
import { newStorageKey } from '../src/storage/keys.js';
import { LocalDiskStorage } from '../src/storage/LocalDiskStorage.js';

loadDotenv();
const apiKey = process.env.VOYAGE_API_KEY ?? '';
if (!apiKey) {
  console.error('VOYAGE_API_KEY is not set (repository .env or environment). Nothing was sent.');
  process.exit(2);
}
const model = process.env.EMBEDDING_MODEL || 'voyage-4';
const DIMS = 1024;
// Only for checking this script against a local stub; a real smoke test leaves it unset.
const baseUrl = process.env.VOYAGE_SMOKE_BASE_URL || 'https://api.voyageai.com/v1';
if (process.env.VOYAGE_SMOKE_BASE_URL)
  console.log(`NOTE: using ${baseUrl}, NOT the real Voyage API`);

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

// ---------------------------------------------------------------------------------------------
// Part A: raw API response
// ---------------------------------------------------------------------------------------------
console.log(`Part A: raw request to Voyage, model ${model}`);
const res = await fetch(`${baseUrl}/embeddings`, {
  method: 'POST',
  headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    input: ['smoke test sentence one', 'smoke test sentence two'],
    model,
    input_type: 'document',
    output_dimension: DIMS,
    output_dtype: 'float',
    truncation: true,
  }),
});
check('HTTP 200', res.status === 200, `status ${res.status}`);
if (res.status === 200) {
  const json = (await res.json()) as {
    object?: unknown;
    model?: unknown;
    data?: Array<{ embedding?: unknown; index?: unknown }>;
    usage?: { total_tokens?: unknown };
  };
  check('object is "list"', json.object === 'list');
  check('model echoed', typeof json.model === 'string', `model ${String(json.model)}`);
  check('one item per input', json.data?.length === 2);
  check(
    'indices 0 and 1',
    JSON.stringify(json.data?.map((d) => d.index).sort()) === JSON.stringify([0, 1]),
  );
  for (const d of json.data ?? []) {
    const v = d.embedding;
    check(
      `item ${String(d.index)}: ${DIMS} finite floats`,
      Array.isArray(v) && v.length === DIMS && v.every((x) => Number.isFinite(x)),
      `length ${Array.isArray(v) ? v.length : 'n/a'}`,
    );
  }
  check('usage.total_tokens present', typeof json.usage?.total_tokens === 'number');
} else {
  await res.body?.cancel();
}

// ---------------------------------------------------------------------------------------------
// Part B: end-to-end ingestion in rag_test
// ---------------------------------------------------------------------------------------------
console.log('\nPart B: real ingest job on test/fixtures/pdf/text-heavy.pdf in rag_test');
const env = parseEnv(testDbEnvSchema);
const pool = createPool(env.TEST_DATABASE_URL_RUNTIME, { max: 4, applicationName: 'rag-smoke' });
const boss = new PgBoss({ ...bossOptions(env.TEST_DATABASE_URL_RUNTIME, 'api'), max: 2 });
const storage = new LocalDiskStorage(await mkdtemp(join(tmpdir(), 'rag-smoke-')));
try {
  await storage.init();
  await boss.start();
  await ensureQueues(boss, { ingestExpireInSeconds: DEFAULT_INGEST_EXPIRE_SECONDS });
  const jobs = new JobSender(boss);
  const embedder = new VoyageEmbeddingProvider({ apiKey, model, dimensions: DIMS, baseUrl });

  const pdf = await readFile(
    fileURLToPath(new URL('../test/fixtures/pdf/text-heavy.pdf', import.meta.url)),
  );
  const { rows } = await pool.query<{ id: string }>(
    'SELECT public.auth_create_user($1, $2) AS id',
    [
      `smoke-${Date.now()}@example.test`,
      '$argon2id$v=19$m=19456,t=2,p=1$c21va2VzYWx0$c21va2VoYXNo',
    ],
  );
  const userId = rows[0]?.id as string;
  const storageKey = newStorageKey();
  const staged = storage.newStagingFile();
  await writeFile(staged.path, pdf);
  await storage.promote(staged.path, storageKey);
  const { documentId, versionId } = await withUser(pool, userId, async (tx) => {
    const documentId = await insertDocument(tx, 'Smoke test handbook');
    const versionId = await insertVersion(tx, {
      documentId,
      storageKey,
      filename: 'text-heavy.pdf',
      sizeBytes: pdf.length,
    });
    return { documentId, versionId };
  });

  const started = Date.now();
  const outcome = await handleIngest(
    {
      pool,
      storage,
      jobs,
      embedder,
      logger: createLogger('warn'),
      limits: {
        maxPages: 500,
        maxFileBytes: 50 * 1024 * 1024,
        extractTimeoutMs: 60_000,
        extractMaxHeapMb: 512,
      },
    },
    { data: { userId, versionId } },
  );
  check('ingest outcome is ready', outcome === 'ready', `${outcome}, ${Date.now() - started} ms`);

  const state = await withUser(pool, userId, async ({ client }) => {
    const v = await client.query<{ status: string; page_count: number | null }>(
      'SELECT status, page_count FROM document_versions WHERE id = $1',
      [versionId],
    );
    const d = await client.query<{ current_version_id: string | null }>(
      'SELECT current_version_id FROM documents WHERE id = $1',
      [documentId],
    );
    const c = await client.query<{
      chunks: string;
      models: string[];
      min_dims: number;
      max_dims: number;
      min_norm: number;
      max_norm: number;
      distinct_vectors: string;
      blocks: string;
    }>(
      `SELECT count(*) AS chunks, array_agg(DISTINCT embedding_model) AS models,
              min(vector_dims(embedding)) AS min_dims, max(vector_dims(embedding)) AS max_dims,
              min(vector_norm(embedding)) AS min_norm, max(vector_norm(embedding)) AS max_norm,
              count(DISTINCT embedding::text) AS distinct_vectors,
              (SELECT count(*) FROM chunk_blocks b JOIN chunks x ON x.id = b.chunk_id
                WHERE x.version_id = $1) AS blocks
         FROM chunks WHERE version_id = $1`,
      [versionId],
    );
    return { v: v.rows[0], d: d.rows[0], c: c.rows[0] };
  });
  check('version ready', state.v?.status === 'ready', `page_count ${String(state.v?.page_count)}`);
  check('version activated (current_version_id)', state.d?.current_version_id === versionId);
  const chunks = Number(state.c?.chunks ?? 0);
  check('chunks persisted', chunks > 0, `${chunks} chunks, ${String(state.c?.blocks)} blocks`);
  check(
    'embedding_model recorded',
    JSON.stringify(state.c?.models) === JSON.stringify([model]),
    String(state.c?.models),
  );
  check(
    `every stored vector has ${DIMS} dimensions`,
    state.c?.min_dims === DIMS && state.c.max_dims === DIMS,
  );
  check(
    'vectors are unit length (Voyage normalises)',
    Math.abs((state.c?.min_norm ?? 0) - 1) < 0.01 && Math.abs((state.c?.max_norm ?? 0) - 1) < 0.01,
    `norms ${state.c?.min_norm.toFixed(4)}–${state.c?.max_norm.toFixed(4)}`,
  );
  check('vectors differ per chunk', Number(state.c?.distinct_vectors) === chunks);

  await withUser(pool, userId, ({ client }) =>
    client.query('DELETE FROM documents WHERE id = $1', [documentId]),
  );
} catch (err) {
  failures++;
  console.log(
    `FAIL  unexpected error: ${err instanceof Error ? `${err.name}: ${err.message}` : 'unknown'}`,
  );
} finally {
  await boss.stop({ graceful: false }).catch(() => undefined);
  await pool.end();
  await rm(storage.root, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
