import type { AskResponse } from '@app/shared';
import { documentBytes } from './corpus.js';
import { isAsk, type AskStep, type Category, type Dataset } from './dataset.js';
import { HttpError, type EvalEnv, type EvalUser } from './harness.js';
import {
  containsText,
  scoreTurn,
  summarize,
  type LifecycleCheck,
  type ObservedCitation,
  type ScoredTurn,
  type Summary,
  type TurnScore,
} from './scoring.js';

/** Everything recorded about one ask, for the report. */
export interface TurnRecord extends ScoredTurn {
  step: number;
  question: string;
  expectedOutcomes: string[];
  reference: string;
  outcome: string | null;
  answer: string;
  missing: string[];
  removedClaims: number;
  citations: {
    document: string | null;
    versionNo: number;
    pages: string;
    quote: string;
  }[];
  retrieval: {
    earlyExit: string | null;
    ftsCandidates: number | null;
    bestSimilarity: number | null;
    rewrite: string | null;
    contextChunks: number;
  };
  /** Attempts used (more than 1 when a provider failure was retried). */
  attempts: number;
}

export interface EvalRun {
  turns: TurnRecord[];
  lifecycle: LifecycleCheck[];
  summary: Summary;
}

export interface RunOptions {
  /** Only these case ids (their scenario's documents are still uploaded). */
  only?: ReadonlySet<string>;
  /** Called before each ask, with the step (the mocked oracle reads it). */
  beforeAsk?: (step: AskStep) => void;
  /** Pause before each ask after the first (live rate limits). */
  delayMs?: number;
  /** Retries of an ask that failed with HTTP 503 (provider unavailable). */
  retries?: number;
  retryDelayMs?: number;
  log?: (line: string) => void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function runEval(
  env: EvalEnv,
  dataset: Dataset,
  opts: RunOptions = {},
): Promise<EvalRun> {
  const log = opts.log ?? (() => undefined);
  const turns: TurnRecord[] = [];
  const lifecycle: LifecycleCheck[] = [];
  let asked = 0;

  for (const scenario of dataset.scenarios) {
    const cases = scenario.cases.filter((c) => !opts.only || opts.only.has(c.id));
    if (cases.length === 0) continue;
    log(`scenario ${scenario.id}: uploading ${scenario.documents.join(', ')}`);
    const user = await env.signup(scenario.id);
    /** Dataset document key → document id, for this user. */
    const ids = new Map<string, string>();
    for (const key of scenario.documents) {
      const doc = dataset.documents[key];
      if (!doc) throw new Error(`unknown document ${key}`);
      const up = await env.upload(user, await documentBytes(doc), `${doc.title}.pdf`);
      const outcome = await env.ingest(user.id, up.version.id);
      if (outcome !== 'ready') throw new Error(`ingesting ${key} ended ${outcome}`);
      ids.set(key, up.document.id);
    }
    const keyOf = (documentId: string): string | null =>
      [...ids.entries()].find(([, id]) => id === documentId)?.[0] ?? null;

    for (const c of cases) {
      log(`  case ${c.id}`);
      let conversationId: string | null = null;
      /** Answer message id of each ask step, by step index. */
      const answers = new Map<number, string>();

      for (const [i, step] of c.steps.entries()) {
        if (isAsk(step)) {
          if (step.conversation === 'new') conversationId = null;
          if (asked > 0 && opts.delayMs) await sleep(opts.delayMs);
          asked++;
          opts.beforeAsk?.(step);
          let res: AskResponse | null = null;
          let error: string | null = null;
          let attempts = 0;
          for (;;) {
            attempts++;
            try {
              res = await env.ask(user, step.ask, conversationId);
              break;
            } catch (err) {
              if (!(err instanceof HttpError)) throw err;
              error = err.message;
              if (err.status !== 503 || attempts > (opts.retries ?? 0)) break;
              log(`    ${err.message}; retrying`);
              await sleep(opts.retryDelayMs ?? 30_000);
            }
          }
          if (!res) {
            turns.push(errorTurn(c.id, c.category, i, step, error ?? 'failed', attempts));
            continue;
          }
          error = null;
          conversationId = res.conversation.id;
          answers.set(i, res.answer.id);
          const record = await observe(env, user, step, res, ids, keyOf);
          turns.push({ ...record, caseId: c.id, category: c.category, step: i, attempts, error });
          log(
            `    ${res.answer.outcome ?? '?'}: ${record.score?.answerCorrect ?? record.score?.abstentionCorrect ?? '-'}`,
          );
          continue;
        }

        // Replacement or deletion.
        const key = 'replace' in step ? step.replace : step.delete;
        const documentId = ids.get(key);
        if (!documentId) throw new Error(`document ${key} not uploaded`);
        if ('replace' in step) {
          const doc = dataset.documents[step.with];
          if (!doc) throw new Error(`unknown document ${step.with}`);
          const up = await env.upload(
            user,
            await documentBytes(doc),
            `${doc.title}.pdf`,
            documentId,
          );
          const outcome = await env.ingest(user.id, up.version.id);
          lifecycle.push({
            caseId: c.id,
            name: `replacement of ${key} activated`,
            ok: outcome === 'ready',
            detail: outcome,
          });
        } else {
          await env.deleteDocument(user, documentId);
          ids.delete(key);
          lifecycle.push({
            caseId: c.id,
            name: `deletion of ${key}`,
            ok: true,
            detail: 'HTTP 200',
          });
        }
        const targets = step.expectRedacted.flatMap((s) => answers.get(s) ?? []);
        const states = await env.messageStates(user.id, targets);
        for (const s of step.expectRedacted) {
          const id = answers.get(s);
          const state = id ? states.get(id) : undefined;
          lifecycle.push({
            caseId: c.id,
            name: `answer to step ${s} redacted`,
            ok: state?.outcome === 'redacted' && state.citations === 0,
            detail: state
              ? `${state.outcome ?? 'null'}, ${state.citations} citations`
              : 'not asked',
          });
        }
        for (const text of step.expectGone) {
          const places = await env.placesContaining(user.id, text);
          lifecycle.push({
            caseId: c.id,
            name: `"${text}" gone`,
            ok: places.length === 0,
            detail: places.length === 0 ? 'nowhere' : `still in ${places.join(', ')}`,
          });
        }
      }
    }
  }

  return { turns, lifecycle, summary: summarize(turns, lifecycle, env.chat.topK) };
}

function errorTurn(
  caseId: string,
  category: Category,
  step: number,
  s: AskStep,
  error: string,
  attempts: number,
): TurnRecord {
  return {
    caseId,
    category,
    step,
    question: s.ask,
    expectedOutcomes: s.expect.outcomes,
    reference: s.expect.reference,
    outcome: null,
    answer: '',
    missing: [],
    removedClaims: 0,
    citations: [],
    retrieval: {
      earlyExit: null,
      ftsCandidates: null,
      bestSimilarity: null,
      rewrite: null,
      contextChunks: 0,
    },
    attempts,
    score: null,
    error,
  };
}

const ids = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

async function observe(
  env: EvalEnv,
  user: EvalUser,
  step: AskStep,
  res: AskResponse,
  docIds: ReadonlyMap<string, string>,
  keyOf: (documentId: string) => string | null,
): Promise<Omit<TurnRecord, 'caseId' | 'category' | 'step' | 'attempts' | 'error'>> {
  const meta = (await env.retrievalMeta(user.id, res.answer.id)) ?? {};
  const ranked = Array.isArray(meta.chunks)
    ? (meta.chunks as { chunkId?: unknown }[]).flatMap((c) =>
        typeof c.chunkId === 'string' ? [c.chunkId] : [],
      )
    : [];
  const context = ids(meta.context);
  const cited = res.answer.citations.map((c) => c.chunkId);
  const chunks = await env.chunkFacts(user.id, [...new Set([...ranked, ...cited])]);

  const expected = (step.expect.sources ?? []).flatMap((s) => docIds.get(s.document) ?? []);
  const evidenceDocs = expected.length > 0 ? expected : [...docIds.values()];
  const evidenceChunks = await env.evidenceChunks(
    user.id,
    evidenceDocs,
    step.expect.evidence ?? [],
    containsText,
  );

  const citations: ObservedCitation[] = res.answer.citations.map((c) => ({
    documentKey: keyOf(c.documentId),
    documentId: c.documentId,
    versionId: c.versionId,
    versionNo: c.versionNo,
    chunkId: c.chunkId,
    pageStart: c.pageStart,
    pageEnd: c.pageEnd,
    quotedText: c.quotedText,
  }));
  const score: TurnScore = scoreTurn(step.expect, {
    outcome: res.answer.outcome,
    content: res.answer.content,
    citations,
    rankedChunkIds: ranked,
    contextChunkIds: context,
    chunks,
    evidenceChunks,
  });

  const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);
  const candidates = meta.candidates as { fts?: unknown } | undefined;
  return {
    question: step.ask,
    expectedOutcomes: step.expect.outcomes,
    reference: step.expect.reference,
    outcome: res.answer.outcome,
    answer: res.answer.content,
    missing: res.answer.missingInfo,
    removedClaims: res.answer.removedClaimsCount,
    citations: citations.map((c) => ({
      document: c.documentKey,
      versionNo: c.versionNo,
      pages: c.pageStart === c.pageEnd ? `${c.pageStart}` : `${c.pageStart}-${c.pageEnd}`,
      quote: c.quotedText,
    })),
    retrieval: {
      earlyExit: typeof meta.earlyExit === 'string' ? meta.earlyExit : null,
      ftsCandidates: num(candidates?.fts),
      bestSimilarity: num(meta.bestSimilarity),
      rewrite: typeof meta.rewrite === 'string' ? meta.rewrite : null,
      contextChunks: context.length,
    },
    score,
  };
}
