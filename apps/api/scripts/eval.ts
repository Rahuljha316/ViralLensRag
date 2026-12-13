// M7 evaluation runner.
//
//   pnpm eval                       MOCKED providers: lexical hashing embedder + extractive oracle.
//                                   Free and deterministic; validates the dataset and the pipeline.
//                                   NOT a measure of model accuracy.
//   pnpm eval:live -- --dry-run     Print the live request plan and token estimate; send nothing.
//   pnpm eval:live                  Voyage + the configured LLM_PROVIDER (default Gemini), real
//                                   requests. The fallback provider only with --allow-fallback
//                                   (and LLM_FALLBACK_PROVIDER set, with its key).
//
// Both run the real app, ingestion and chat pipeline against the rag_test database (migrate it
// once with `pnpm db:reset:test`; `pnpm test` resets it again) and write a Markdown and JSON
// report under eval/results/. The content is fictional fixture text. Keys are never printed.
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chatConfigFromEnv } from '../src/config/appConfig.js';
import {
  LLM_API_KEY_VARS,
  chatEnvFields,
  loadDotenv,
  parseEnv,
  testDbEnvSchema,
} from '../src/config/env.js';
import { createPool } from '../src/db/pool.js';
import { createLogger } from '../src/logger.js';
import { processDocument } from '../src/modules/ingestion/document.js';
import { extractPdf } from '../src/modules/ingestion/pdf/extract.js';
import { VoyageEmbeddingProvider } from '../src/providers/embedding/voyage.js';
import { ContractLlmProvider } from '../src/providers/llm/contract.js';
import { FallbackLlmProvider } from '../src/providers/llm/fallback.js';
import { createChatModel, llmSelection } from '../src/providers/llm/index.js';
import {
  ANSWER_SYSTEM_PROMPT,
  REWRITE_SYSTEM_PROMPT,
  SUPPORT_SYSTEM_PROMPT,
} from '../src/providers/llm/prompts.js';
import type { EmbeddingProvider } from '../src/providers/embedding/types.js';
import type { LlmProvider } from '../src/providers/llm/types.js';
import { documentBytes } from '../eval/corpus.js';
import { datasetCounts, loadDataset, type Dataset } from '../eval/dataset.js';
import { EvalEnv } from '../eval/harness.js';
import { LexicalHashEmbedder, OracleLlm } from '../eval/mocks.js';
import { renderMarkdown, summaryTable } from '../eval/report.js';
import { runEval } from '../eval/runner.js';
import { CountingChatModel, CountingEmbedder } from '../eval/usage.js';
import {
  EVAL_USAGE,
  EvalArgsError,
  charsToTokens,
  parseEvalArgs,
  planLlm,
  type EvalOptions,
} from './eval-options.js';

let options: EvalOptions;
try {
  options = parseEvalArgs(process.argv.slice(2));
} catch (err) {
  if (!(err instanceof EvalArgsError)) throw err;
  console.error(`${err.message}\n\n${EVAL_USAGE}`);
  process.exit(2);
}

loadDotenv();
const dataset = loadDataset();
if (options.only) {
  const known = new Set(dataset.scenarios.flatMap((s) => s.cases.map((c) => c.id)));
  const unknown = [...options.only].filter((id) => !known.has(id));
  if (unknown.length) {
    console.error(`unknown case ids: ${unknown.join(', ')}`);
    process.exit(2);
  }
}
const only = options.only ?? undefined;

// Live settings: the same retrieval and LLM configuration as the API. Keys are optional here
// so a dry run works without them; a real live run checks them below.
const chatEnv = parseEnv(chatEnvFields.partial({ VOYAGE_API_KEY: true }), process.env);
const selection = llmSelection(chatEnv);
const llmName = `${selection.provider} (${selection.model})`;
const fallbackName = selection.fallback
  ? `${selection.fallback.provider} (${selection.fallback.model})`
  : null;
const chatConfig = chatConfigFromEnv(chatEnv as Parameters<typeof chatConfigFromEnv>[0]);

/** Chunks each uploaded document produces (local extraction only; nothing is sent). */
async function corpusPlan(d: Dataset): Promise<{
  ingests: number;
  chunks: number;
  chars: number;
  passageChars: number;
}> {
  const cache = new Map<string, { chunks: number; chars: number }>();
  const measure = async (key: string): Promise<{ chunks: number; chars: number }> => {
    const hit = cache.get(key);
    if (hit) return hit;
    const doc = d.documents[key];
    if (!doc) throw new Error(`unknown document ${key}`);
    const raw = await extractPdf(new Uint8Array(await documentBytes(doc)), {
      maxPages: 500,
      timeoutMs: 120_000,
      maxHeapMb: 1024,
    });
    const processed = processDocument(raw, doc.title);
    const m = {
      chunks: processed.chunks.length,
      chars: processed.chunks.reduce((n, c) => n + c.embedText.length, 0),
    };
    cache.set(key, m);
    return m;
  };
  let ingests = 0;
  let chunks = 0;
  let chars = 0;
  let passageChars = 0;
  for (const s of d.scenarios) {
    if (only && !s.cases.some((c) => only.has(c.id))) continue;
    const keys = [
      ...s.documents,
      ...s.cases.flatMap((c) => c.steps.flatMap((st) => ('with' in st ? [st.with] : []))),
    ];
    let scenarioChunks = 0;
    let scenarioChars = 0;
    for (const k of keys) {
      const m = await measure(k);
      ingests++;
      chunks += m.chunks;
      chars += m.chars;
      scenarioChunks += m.chunks;
      scenarioChars += m.chars;
    }
    const perChunk = scenarioChunks ? scenarioChars / scenarioChunks : 0;
    passageChars = Math.max(passageChars, perChunk * Math.min(chatConfig.topK, scenarioChunks));
  }
  return { ingests, chunks, chars, passageChars: Math.round(passageChars) };
}

const counts = datasetCounts(dataset, options.only ?? undefined);

if (options.dryRun) {
  const corpus = await corpusPlan(dataset);
  console.log(`Evaluation plan (${options.live ? 'live' : 'mocked'}), nothing sent:`);
  console.log(`  cases ${counts.cases}, questions ${counts.asks}, follow-ups ${counts.followUps}`);
  if (!options.live) {
    console.log('  mocked providers: no external requests.');
    process.exit(0);
  }
  const plan = planLlm(
    {
      asks: counts.asks,
      followUps: counts.followUps,
      passageChars: corpus.passageChars,
      systemPromptChars: {
        answer: ANSWER_SYSTEM_PROMPT.length,
        support: SUPPORT_SYSTEM_PROMPT.length,
        rewrite: REWRITE_SYSTEM_PROMPT.length,
      },
    },
    options.retries,
  );
  if (options.embedder === 'voyage') {
    console.log(
      `  Voyage (${chatEnv.EMBEDDING_MODEL}): ${corpus.ingests} document ingests = ${corpus.chunks} chunks, ~${charsToTokens(corpus.chars)} tokens, about ${corpus.ingests} requests`,
    );
    console.log(`  Voyage queries: ${counts.asks} requests, under 50 tokens each`);
  } else {
    console.log('  Voyage: none (--embedder=lexical: mocked lexical embeddings, local)');
  }
  console.log(
    `  LLM ${llmName}: ${plan.requests.total} requests expected (${plan.requests.answer} answers, up to ${plan.requests.support} support checks, ${plan.requests.rewrite} rewrites); at most ${plan.maxRequests} with format and 503 retries`,
  );
  console.log(
    `  LLM tokens (upper estimate): ~${plan.inputTokens} input, ~${plan.outputTokens} visible output (plus any model thinking tokens)`,
  );
  console.log(
    `  Fallback: ${!fallbackName ? 'none (LLM_FALLBACK_PROVIDER not set)' : options.allowFallback ? `${fallbackName}, only after a retryable failure (--allow-fallback)` : `${fallbackName} is configured but never called (no --allow-fallback)`}`,
  );
  console.log(
    `  Pacing: ${options.delayMs} ms between questions; ${options.retries} retr${options.retries === 1 ? 'y' : 'ies'} after ${options.retryDelayMs} ms on 503`,
  );
  process.exit(0);
}

let embedder: EmbeddingProvider;
let llm: LlmProvider;
let oracle: OracleLlm | null = null;
let usage: { lines(): string[] }[] = [];
let llmLabel: string;
if (options.live) {
  const voyageKey = process.env.VOYAGE_API_KEY ?? '';
  const primaryKeyVar = LLM_API_KEY_VARS[selection.provider];
  const missing = [
    options.embedder === 'voyage' && !voyageKey && 'VOYAGE_API_KEY',
    !chatEnv[primaryKeyVar] && primaryKeyVar,
  ].filter(Boolean);
  if (missing.length) {
    console.error(`${missing.join(' and ')} not set. Nothing was sent.`);
    process.exit(2);
  }
  if (options.allowFallback && !selection.fallback) {
    console.error('--allow-fallback needs LLM_FALLBACK_PROVIDER. Nothing was sent.');
    process.exit(2);
  }
  if (selection.fallback && options.allowFallback) {
    const fallbackKeyVar = LLM_API_KEY_VARS[selection.fallback.provider];
    if (!chatEnv[fallbackKeyVar]) {
      console.error(`--allow-fallback needs ${fallbackKeyVar}. Nothing was sent.`);
      process.exit(2);
    }
  }
  const voyage =
    options.embedder === 'voyage'
      ? new CountingEmbedder(
          new VoyageEmbeddingProvider({
            apiKey: voyageKey,
            model: chatEnv.EMBEDDING_MODEL,
            dimensions: 1024,
          }),
        )
      : null;
  const timeoutMs = chatEnv.LLM_TIMEOUT_SECONDS * 1000;
  const limits = { maxOutputTokens: chatEnv.LLM_MAX_OUTPUT_TOKENS };
  const primary = new CountingChatModel(createChatModel(selection.provider, chatEnv, timeoutMs));
  const fallback =
    options.allowFallback && selection.fallback
      ? new CountingChatModel(createChatModel(selection.fallback.provider, chatEnv, timeoutMs))
      : null;
  embedder = voyage ?? new LexicalHashEmbedder();
  llm = new FallbackLlmProvider(
    new ContractLlmProvider(primary, limits),
    fallback ? new ContractLlmProvider(fallback, limits) : null,
    createLogger('silent'),
  );
  usage = [...(voyage ? [voyage] : []), primary, ...(fallback ? [fallback] : [])];
  llmLabel = `${llmName}${fallback ? `, fallback ${fallbackName}` : ', no fallback'}`;
} else {
  embedder = new LexicalHashEmbedder();
  oracle = new OracleLlm();
  llm = oracle;
  llmLabel = `${oracle.model} (mock)`;
}

const db = parseEnv(testDbEnvSchema);
const pool = createPool(db.TEST_DATABASE_URL_RUNTIME, { max: 4, applicationName: 'rag-eval' });
const startedAt = new Date().toISOString();
const env = await EvalEnv.start({
  pool,
  runtimeUrl: db.TEST_DATABASE_URL_RUNTIME,
  embedder,
  llm,
  logger: createLogger('silent'),
  chat: options.live ? chatConfig : {},
});
let exitCode = 0;
try {
  const run = await runEval(env, dataset, {
    ...(options.only ? { only: options.only } : {}),
    beforeAsk: (step) => {
      if (oracle) oracle.turn = step;
    },
    delayMs: options.delayMs,
    retries: options.retries,
    retryDelayMs: options.retryDelayMs,
    log: (line) => {
      console.log(line);
    },
  });
  const usageLines = usage.flatMap((u) => u.lines());
  console.log(`\n${summaryTable(run.summary)}`);
  for (const l of usageLines) console.log(l);

  if (options.write) {
    const dir = fileURLToPath(new URL('../eval/results/', import.meta.url));
    await mkdir(dir, { recursive: true });
    const stamp = startedAt.slice(0, 16).replace(/[:T]/g, '-');
    const name = !options.live
      ? 'mocked'
      : options.embedder === 'lexical'
        ? `live-llm-only-${stamp}`
        : `live-${stamp}`;
    const header = {
      mode: options.live ? ('live' as const) : ('mocked' as const),
      startedAt,
      embeddingModel: embedder.model,
      llmModel: llmLabel,
      ...(options.live ? { usage: usageLines } : {}),
      notes: options.live
        ? [
            ...(options.embedder === 'lexical'
              ? [
                  'LLM LIVE, embeddings MOCKED: retrieval used the lexical hashing embedder (eval/mocks.ts), not Voyage. Retrieval metrics are the lexical proxy; generation, citation, abstention and conflict metrics are real LLM behaviour on those passages.',
                ]
              : []),
            `Retrieval: top-k ${chatConfig.topK}, ${chatConfig.candidates} candidates per retriever, RRF k ${chatConfig.rrfK}, early-exit floor ${chatConfig.minSimilarity}`,
            ...(options.only ? [`Subset: ${[...options.only].join(', ')}`] : []),
          ]
        : [
            'MOCKED providers: lexical hashing embedder and extractive oracle (eval/mocks.ts). These numbers validate the dataset and the pipeline; they are NOT model accuracy.',
          ],
    };
    await writeFile(`${dir}${name}.md`, renderMarkdown(header, run));
    await writeFile(`${dir}${name}.json`, `${JSON.stringify({ ...header, ...run }, null, 2)}\n`);
    console.log(`\nReport: eval/results/${name}.md`);
  }
  if (run.summary.errors > 0) exitCode = 1;
} finally {
  await env.stop();
  await pool.end();
}
process.exit(exitCode);
