// M7: the evaluation dataset run end to end with MOCKED providers (eval/mocks.ts): real upload,
// PDF extraction, chunking, hybrid retrieval, context building, citation mapping, support
// checking, saving, replacement and deletion; a lexical hashing embedder instead of Voyage and an
// extractive oracle instead of Gemini. These results validate the dataset and the pipeline. They
// are NOT a measure of model accuracy: see `pnpm eval:live` for that.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/logger.js';
import { loadDataset, isAsk, type Dataset } from '../../eval/dataset.js';
import { EvalEnv } from '../../eval/harness.js';
import { LexicalHashEmbedder, OracleLlm } from '../../eval/mocks.js';
import { summaryTable } from '../../eval/report.js';
import { runEval, type EvalRun } from '../../eval/runner.js';
import { runtimePool, testEnv } from '../helpers/db.js';

const pool = runtimePool(6);
let env: EvalEnv;
let dataset: Dataset;
let run: EvalRun;

beforeAll(async () => {
  dataset = loadDataset();
  const llm = new OracleLlm();
  env = await EvalEnv.start({
    pool,
    runtimeUrl: testEnv.TEST_DATABASE_URL_RUNTIME,
    embedder: new LexicalHashEmbedder(),
    llm,
    logger: createLogger('silent'),
  });
  run = await runEval(env, dataset, {
    beforeAsk: (step) => {
      llm.turn = step;
    },
  });
  console.log(
    `Mocked evaluation (lexical embedder, extractive oracle):\n${summaryTable(run.summary)}`,
  );
}, 240_000);

afterAll(async () => {
  await env.stop();
  await pool.end();
});

describe('evaluation dataset (mocked providers)', () => {
  it('covers every required category with about 20 cases', () => {
    const cases = dataset.scenarios.flatMap((s) => s.cases);
    expect(cases.length).toBeGreaterThanOrEqual(18);
    expect(new Set(cases.map((c) => c.category))).toEqual(
      new Set([
        'direct',
        'table',
        'multi-passage',
        'unanswerable',
        'partial',
        'conflict',
        'follow-up',
        'citation',
        'lifecycle',
      ]),
    );
  });

  it('runs every ask without an error', () => {
    const asks = dataset.scenarios.flatMap((s) => s.cases.flatMap((c) => c.steps.filter(isAsk)));
    expect(run.turns).toHaveLength(asks.length);
    expect(run.turns.filter((t) => t.error)).toEqual([]);
  });

  it('anchors every expected evidence string in a stored chunk of the expected document', () => {
    const unanchored = run.turns.filter(
      (t) => t.score && t.score.retrieval.anchored !== t.score.retrieval.evidence,
    );
    expect(unanchored.map((t) => `${t.caseId}#${t.step}`)).toEqual([]);
  });

  it('never retrieves or cites a chunk that is not part of a current version', () => {
    expect(run.summary.retrieval.staleRetrieved).toBe(0);
    expect(run.summary.citations.problems.not_current ?? 0).toBe(0);
  });

  it('maps every citation to a real, current, retrieved chunk with matching quote and pages', () => {
    expect(run.summary.citations.validity.rate).toBe(1);
    expect(run.summary.citations.problems).toEqual({});
  });

  it('passes every replacement and deletion check', () => {
    expect(run.lifecycle.filter((l) => !l.ok)).toEqual([]);
    expect(run.lifecycle.length).toBeGreaterThanOrEqual(6);
  });

  it('abstains on every unanswerable question (oracle: no evidence, no answer)', () => {
    expect(run.summary.abstention.correct.rate).toBe(1);
  });
});
