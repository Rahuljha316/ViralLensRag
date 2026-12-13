import type { AskStage } from '@app/shared';
import type { Logger } from 'pino';
import type { ChatConfig } from '../../config/appConfig.js';
import type { UserTx } from '../../db/withUser.js';
import { EmbeddingError, type EmbeddingProvider } from '../../providers/embedding/types.js';
import { LlmError, type LlmProvider, type GeneratedAnswer } from '../../providers/llm/types.js';
import { buildContext, type ContextPassage } from '../retrieval/context.js';
import { hybridSearch, loadBlocks, type HybridSearchResult } from '../retrieval/search.js';
import { parseAnswer, type ParsedAnswer } from './parse.js';
import { checkSupport } from './support.js';
import {
  documentStatus,
  listDocumentIds,
  getConversation,
  loadHistory,
  saveExchange,
  type SourceText,
  type AnswerDraft,
  type SavedExchange,
} from './repository.js';

/**
 * Answering one question (PLAN.md §12, steps 1–9).
 *
 * Retrieval and generation are separate stages: retrieval picks passages by rank only, and only
 * the generation stage, constrained to those passages, decides whether there is an answer.
 *
 * Consistency: nothing is written until every provider call has finished. The question and its
 * answer are then saved in ONE transaction. If a provider fails (network, timeout, rate limit,
 * overload) the request fails with 503 and the conversation is exactly as it was before: no
 * orphan question, no half-written answer. When the model replied but unusably (refusal, or the
 * format was wrong twice), the exchange is saved with outcome `error`, which is a consistent
 * state the user can see.
 */

export const NOT_FOUND_MESSAGE = "I couldn't find this in your documents.";
export const NO_DOCUMENTS_MESSAGE =
  "You don't have any searchable documents yet. Upload a PDF, and ask again once it has been processed.";
export const ERROR_MESSAGE =
  "Sorry, I couldn't produce a reliable answer to this question. Please try rephrasing it.";
export const REFUSAL_MESSAGE = "Sorry, I can't help with this request.";

export function pendingNote(pending: number): string {
  return pending === 1
    ? '1 document is still being processed and was not searched.'
    : `${pending} documents are still being processed and were not searched.`;
}

/** A provider failure surfaced to the route as 503; nothing was saved. */
export class ProviderUnavailableError extends Error {
  override readonly name = 'ProviderUnavailableError';
  constructor(
    readonly stage: 'rewrite' | 'embedding' | 'generation' | 'support',
    /** The provider's LlmError / EmbeddingError: fixed message and safe metadata only. */
    readonly providerError: LlmError | EmbeddingError,
  ) {
    super(`${stage} provider unavailable`);
  }
}

export class ConversationNotFoundError extends Error {
  override readonly name = 'ConversationNotFoundError';
}

export interface AnswerDeps {
  embedder: EmbeddingProvider;
  llm: LlmProvider;
  config: ChatConfig;
  logger: Logger;
  /** Runs `fn` in a withUser transaction for the caller. */
  withUser<T>(fn: (tx: UserTx) => Promise<T>): Promise<T>;
}

function providerError(
  stage: ProviderUnavailableError['stage'],
  err: unknown,
): ProviderUnavailableError | null {
  if (err instanceof LlmError || err instanceof EmbeddingError) {
    return new ProviderUnavailableError(stage, err);
  }
  return null;
}

async function call<T>(
  stage: ProviderUnavailableError['stage'],
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (signal?.aborted) throw err;
    throw providerError(stage, err) ?? err;
  }
}

type Rewrite = 'none' | 'rewritten' | 'unchanged' | 'unusable';

interface GenerationResult {
  parsed: ParsedAnswer | null;
  last: GeneratedAnswer;
  attempts: number;
}

/** Generates, retrying once when the reply does not follow the format (PLAN.md §12 step 6). */
async function generate(
  deps: AnswerDeps,
  passages: readonly ContextPassage[],
  question: string,
  standaloneQuery: string | null,
  signal?: AbortSignal,
): Promise<GenerationResult> {
  let attempts = 0;
  for (;;) {
    attempts++;
    const last = await call(
      'generation',
      () =>
        deps.llm.generateAnswer({ passages, question, standaloneQuery }, signal ? { signal } : {}),
      signal,
    );
    // A refusal is final: retrying the same request would be refused again.
    if (last.stopReason === 'refusal') return { parsed: null, last, attempts };
    const parsed = last.stopReason === 'max_tokens' ? null : parseAnswer(last.segments, passages);
    if (parsed || attempts >= 2) return { parsed, last, attempts };
  }
}

function chunkMeta(search: HybridSearchResult): Record<string, unknown>[] {
  const round = (x: number | null): number | null =>
    x === null ? null : Math.round(x * 1e6) / 1e6;
  return search.chunks.map((c) => ({
    chunkId: c.chunkId,
    documentId: c.documentId,
    versionId: c.versionId,
    rrf: round(c.rrfScore),
    vectorRank: c.vectorRank,
    similarity: round(c.similarity),
    ftsRank: c.ftsRank,
    ftsScore: round(c.ftsScore),
  }));
}

/**
 * Progress callback: called when a stage starts. Stage names only; no answer text is ever
 * reported before support checking has finished and the exchange has been saved.
 */
export type ProgressListener = (stage: AskStage) => void;

export async function answerQuestion(
  deps: AnswerDeps,
  input: { conversationId: string | null; question: string },
  signal?: AbortSignal,
  onProgress?: ProgressListener,
): Promise<SavedExchange> {
  const started = Date.now();
  const { config, llm, embedder } = deps;
  const { question, conversationId } = input;

  // Step 1: conversation, history and document state.
  const pre = await deps.withUser(async (tx) => {
    if (conversationId !== null && !(await getConversation(tx, conversationId))) return null;
    return {
      history: conversationId === null ? [] : await loadHistory(tx, conversationId),
      docs: await documentStatus(tx),
      // Ids only: lets the save notice a document deleted while this question is answered.
      documentIds: await listDocumentIds(tx),
    };
  });
  if (!pre) throw new ConversationNotFoundError();
  const progress = (stage: AskStage): void => {
    if (!signal?.aborted) onProgress?.(stage);
  };

  const meta: Record<string, unknown> = {
    v: 1,
    embeddingModel: embedder.model,
    llmModel: llm.model,
    pendingDocuments: pre.docs.pending,
  };
  const withNote = (text: string): string =>
    pre.docs.pending > 0 ? `${text}\n\n${pendingNote(pre.docs.pending)}` : text;

  let draft: AnswerDraft;
  /** Retrieved passages' text, kept in memory for the save-time quote check (never stored). */
  let sources: SourceText[] = [];
  if (pre.docs.ready === 0) {
    // No searchable documents: fixed reply, no provider call.
    draft = {
      outcome: 'not_found',
      content: withNote(NO_DOCUMENTS_MESSAGE),
      missing: [],
      removedClaims: 0,
      citations: [],
      retrievalMeta: { ...meta, earlyExit: 'no_documents' },
    };
  } else {
    // Step 2: follow-ups become standalone queries.
    let standalone: string | null = null;
    let rewrite: Rewrite = 'none';
    if (pre.history.length > 0) {
      progress('rewriting');
      const res = await call(
        'rewrite',
        () => llm.rewriteQuery({ history: pre.history, question }, signal ? { signal } : {}),
        signal,
      );
      if (res.provider !== undefined) meta.rewriteProvider = res.provider;
      if (res.fallbackUsed) meta.rewriteFallback = true;
      if (res.text === null) rewrite = 'unusable';
      else if (res.text === question) rewrite = 'unchanged';
      else {
        rewrite = 'rewritten';
        standalone = res.text;
      }
    }
    const searchText = standalone ?? question;
    meta.rewrite = rewrite;
    meta.historyTurns = pre.history.length;

    // Step 3: query embedding.
    progress('searching');
    const vector = await call(
      'embedding',
      () => embedder.embedQuery(searchText, signal ? { signal } : {}),
      signal,
    );

    // Step 4: hybrid retrieval, and the blocks of the selected chunks, in one transaction.
    const { search, blocks } = await deps.withUser(async (tx) => {
      const s = await hybridSearch(tx, {
        queryVector: vector,
        queryText: searchText,
        embeddingModel: embedder.model,
        candidates: config.candidates,
        topK: config.topK,
        rrfK: config.rrfK,
      });
      return {
        search: s,
        blocks: await loadBlocks(
          tx,
          s.chunks.map((c) => c.chunkId),
        ),
      };
    });
    sources = search.chunks.map((c) => ({
      documentId: c.documentId,
      versionId: c.versionId,
      text: (blocks.get(c.chunkId) ?? []).map((b) => b.text).join('\n'),
    }));
    meta.candidates = { vector: search.vectorCandidates, fts: search.ftsCandidates };
    meta.bestSimilarity =
      search.bestSimilarity === null ? null : Math.round(search.bestSimilarity * 1e6) / 1e6;
    meta.chunks = chunkMeta(search);

    // Step 5: early exit only when nothing was retrieved.
    const nothing =
      search.chunks.length === 0 ||
      (search.ftsCandidates === 0 && (search.bestSimilarity ?? -1) < config.minSimilarity);
    const context = nothing ? null : buildContext(search.chunks, blocks, config.maxPassageTokens);

    if (!context || context.passages.length === 0) {
      draft = {
        outcome: 'not_found',
        content: withNote(NOT_FOUND_MESSAGE),
        missing: [],
        removedClaims: 0,
        citations: [],
        retrievalMeta: { ...meta, earlyExit: nothing ? 'low_scores' : 'no_context' },
      };
    } else {
      meta.context = context.passages.map((p) => p.chunk.chunkId);
      meta.contextDropped = context.dropped;
      meta.contextTokensEstimate = context.estimatedTokens;

      // Step 6: generation; the model cites passage blocks (structured output).
      progress('generating');
      const gen = await generate(deps, context.passages, question, standalone, signal);
      meta.answeredBy = gen.last.model;
      if (gen.last.provider !== undefined) meta.answeredByProvider = gen.last.provider;
      if (gen.last.fallbackUsed) meta.answerFallback = true;
      meta.stopReason = gen.last.stopReason;
      meta.attempts = gen.attempts;

      if (gen.last.stopReason === 'refusal') {
        draft = {
          outcome: 'error',
          content: REFUSAL_MESSAGE,
          missing: [],
          removedClaims: 0,
          citations: [],
          retrievalMeta: meta,
        };
      } else if (!gen.parsed) {
        draft = {
          outcome: 'error',
          content: ERROR_MESSAGE,
          missing: [],
          removedClaims: 0,
          citations: [],
          retrievalMeta: meta,
        };
      } else {
        // Step 7 happened in parsing: only validated citations survive.
        const p = gen.parsed;
        meta.invalidCitations = p.invalidCitations;
        if (p.status === 'not_found') {
          draft = {
            outcome: 'not_found',
            content: withNote(NOT_FOUND_MESSAGE),
            missing: p.missing,
            removedClaims: 0,
            citations: [],
            retrievalMeta: meta,
          };
        } else {
          // Step 8: every sentence is checked against the excerpts it cites.
          progress('checking');
          const checked = await checkSupport(
            {
              llm,
              call: (fn) => call('support', fn, signal),
            },
            { question, parsed: p, passages: context.passages },
            signal ? { signal } : {},
          );
          meta.support = { ...checked.stats };
          // No valid citation anywhere: nothing in the draft could be traced to the documents.
          if (p.citations.length === 0) meta.uncitedAnswerSuppressed = true;
          if (checked.kind === 'unusable') {
            // The answer could not be checked: it is not shown (fail closed).
            meta.supportCheck = 'unusable';
            meta.supportAttempts = checked.attempts;
            draft = {
              outcome: 'error',
              content: ERROR_MESSAGE,
              missing: [],
              removedClaims: 0,
              citations: [],
              retrievalMeta: meta,
            };
          } else if (checked.status === 'not_found') {
            // Nothing the documents support is left: "not found", never the unchecked draft.
            draft = {
              outcome: 'not_found',
              content: withNote(NOT_FOUND_MESSAGE),
              missing: p.missing,
              removedClaims: checked.removed,
              citations: [],
              retrievalMeta: meta,
            };
          } else {
            draft = {
              outcome: checked.status,
              content: withNote(checked.body),
              missing: p.missing,
              removedClaims: checked.removed,
              citations: checked.citations,
              retrievalMeta: meta,
            };
          }
        }
      }
    }
  }

  signal?.throwIfAborted();
  // Step 9: question, answer and citations in one transaction, with the save-time check.
  progress('saving');
  const saved = await deps.withUser((tx) =>
    saveExchange(tx, conversationId, question, draft, sources, pre.documentIds),
  );
  if (!saved) throw new ConversationNotFoundError();

  deps.logger.info(
    {
      conversationId: saved.conversation.id,
      messageId: saved.answer.id,
      outcome: saved.answer.outcome,
      citations: saved.answer.citations.length,
      removedClaims: saved.answer.removedClaimsCount,
      ms: Date.now() - started,
    },
    'question answered',
  );
  return saved;
}
