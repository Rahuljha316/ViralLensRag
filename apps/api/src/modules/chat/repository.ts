import type { Citation, ConversationSummary, Message, MessageOutcome } from '@app/shared';
import type { UserTx } from '../../db/withUser.js';
import type { HistoryTurn } from '../../providers/llm/types.js';
import {
  QuoteMatcher,
  REDACTED_CONVERSATION_TITLE,
  questionRedactionNotice,
  redactionNotice,
  type RedactionReason,
} from '../documents/redaction.js';
import { lockUserSources } from '../documents/repository.js';
import type { MappedCitation } from './citations.js';

/**
 * Conversation persistence (PLAN.md §12 step 9). Every function runs in the caller's `withUser`
 * transaction, so RLS confines it to the caller; queries also filter on the user explicitly.
 */

/** Earlier exchanges sent to the query rewrite (PLAN.md §12 step 2). */
export const HISTORY_TURNS = 3;
/** Each earlier question/answer is cut to this many characters for the rewrite. */
export const HISTORY_TEXT_CHARS = 2000;

const VISIBLE_OUTCOMES: readonly MessageOutcome[] = ['answered', 'partial', 'conflict'];

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`;
}

/** Removes [n] citation markers: they mean nothing outside the original answer. */
export function stripMarkers(text: string): string {
  return text.replace(/ ?(\[\d+\])+/g, '');
}

export async function getConversation(
  tx: UserTx,
  conversationId: string,
): Promise<ConversationSummary | null> {
  const { rows } = await tx.client.query<{
    id: string;
    title: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT id, title, created_at, updated_at FROM public.conversations
      WHERE id = $1 AND user_id = $2`,
    [conversationId, tx.userId],
  );
  const r = rows[0];
  return r
    ? { id: r.id, title: r.title, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) }
    : null;
}

export async function listConversations(tx: UserTx): Promise<ConversationSummary[]> {
  const { rows } = await tx.client.query<{
    id: string;
    title: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `SELECT id, title, created_at, updated_at FROM public.conversations
      WHERE user_id = $1 ORDER BY updated_at DESC, id`,
    [tx.userId],
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  }));
}

/**
 * The last `HISTORY_TURNS` exchanges, oldest first. A question is always kept (it is the user's
 * own text); its answer is included only if it was a shown answer, so redacted, failed and
 * not-found answers never reach the model (PLAN.md §11). Exchanges whose answer or question was
 * redacted are skipped entirely: they are no longer part of the visible conversation's substance,
 * and a redacted question's notice is not something the user asked.
 */
export async function loadHistory(tx: UserTx, conversationId: string): Promise<HistoryTurn[]> {
  const { rows } = await tx.client.query<{
    role: 'user' | 'assistant';
    content: string;
    outcome: MessageOutcome | null;
    redaction_reason: string | null;
  }>(
    `SELECT role, content, outcome, redaction_reason FROM (
       SELECT role, content, outcome, redaction_reason, created_at, id,
              CASE role WHEN 'user' THEN 0 ELSE 1 END AS role_order
         FROM public.messages
        WHERE conversation_id = $1 AND user_id = $2
        ORDER BY created_at DESC, role_order DESC, id DESC
        LIMIT $3
     ) recent
     ORDER BY created_at, role_order, id`,
    [conversationId, tx.userId, HISTORY_TURNS * 4],
  );
  const turns: HistoryTurn[] = [];
  let pending: string | null = null;
  let pendingRedacted = false;
  for (const r of rows) {
    if (r.role === 'user') {
      if (pending !== null && !pendingRedacted) turns.push({ question: pending, answer: null });
      pending = r.content;
      pendingRedacted = r.redaction_reason !== null;
      continue;
    }
    if (pending === null) continue;
    if (r.outcome !== 'redacted' && !pendingRedacted) {
      const shown = r.outcome !== null && VISIBLE_OUTCOMES.includes(r.outcome);
      turns.push({
        question: cut(pending, HISTORY_TEXT_CHARS),
        answer: shown ? cut(stripMarkers(r.content), HISTORY_TEXT_CHARS) : null,
      });
    }
    pending = null;
  }
  return turns.slice(-HISTORY_TURNS);
}

export interface DocumentStatus {
  /** Documents with a searchable (current) version. */
  ready: number;
  /** Documents with a version still queued or processing. */
  pending: number;
}

export async function documentStatus(tx: UserTx): Promise<DocumentStatus> {
  const { rows } = await tx.client.query<{ ready: number; pending: number }>(
    `SELECT
       (SELECT count(*) FROM public.documents
         WHERE user_id = $1 AND current_version_id IS NOT NULL)::int AS ready,
       (SELECT count(DISTINCT document_id) FROM public.document_versions
         WHERE user_id = $1 AND status IN ('queued', 'processing'))::int AS pending`,
    [tx.userId],
  );
  return { ready: rows[0]?.ready ?? 0, pending: rows[0]?.pending ?? 0 };
}

/** What the answering pipeline decided; persisted by `saveExchange`. */
export interface AnswerDraft {
  outcome: Exclude<MessageOutcome, 'redacted'>;
  content: string;
  missing: string[];
  /** Statements removed by support checking (PLAN.md §12 step 8). */
  removedClaims: number;
  citations: MappedCitation[];
  /** Ids and scores only: never text (PLAN.md §5). */
  retrievalMeta: Record<string, unknown> | null;
}

export type StaleCheck = { stale: false } | { stale: true; reason: RedactionReason; title: string };

/**
 * Save-time check (PLAN.md §11): every cited document must still exist and the cited version must
 * still be its current version. The cited documents are locked FOR SHARE until COMMIT, so an
 * activation or deletion (which locks the document FOR UPDATE) either finished before this check
 * (and is seen here) or waits until the answer is saved (and then redacts it).
 */
export async function checkCitationsCurrent(
  tx: UserTx,
  citations: readonly MappedCitation[],
  locked?: ReadonlyMap<string, string | null>,
): Promise<StaleCheck> {
  if (citations.length === 0) return { stale: false };
  const current =
    locked ??
    (await lockCurrentVersions(
      tx,
      citations.map((c) => c.documentId),
    ));
  for (const c of citations) {
    if (!current.has(c.documentId)) {
      return { stale: true, reason: 'source_deleted', title: c.documentTitle };
    }
    if (current.get(c.documentId) !== c.versionId) {
      return { stale: true, reason: 'source_replaced', title: c.documentTitle };
    }
  }
  const chunkIds = [...new Set(citations.map((c) => c.chunkId))];
  const found = await tx.client.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM public.chunks WHERE user_id = $1 AND id = ANY ($2::uuid[])`,
    [tx.userId, chunkIds],
  );
  if ((found.rows[0]?.n ?? 0) !== chunkIds.length) {
    const first = citations[0] as MappedCitation;
    return { stale: true, reason: 'source_replaced', title: first.documentTitle };
  }
  return { stale: false };
}

/**
 * Locks the given documents FOR SHARE (in id order, so concurrent savers never deadlock) and
 * returns each one's current version. A document that is gone is absent from the map.
 */
export async function lockCurrentVersions(
  tx: UserTx,
  documentIds: readonly string[],
): Promise<Map<string, string | null>> {
  const ids = [...new Set(documentIds)].sort();
  if (ids.length === 0) return new Map();
  const { rows } = await tx.client.query<{ id: string; current_version_id: string | null }>(
    `SELECT id, current_version_id FROM public.documents
      WHERE user_id = $1 AND id = ANY ($2::uuid[])
      ORDER BY id
      FOR SHARE`,
    [tx.userId, ids],
  );
  return new Map(rows.map((r) => [r.id, r.current_version_id]));
}

/** Text of a passage the answer was generated from (in memory only; never stored). */
export interface SourceText {
  documentId: string;
  versionId: string;
  text: string;
}

/**
 * Save-time quote check (M6): an exchange generated from passages whose document was deleted, or
 * replaced, while it was being answered is saved AFTER that deletion or activation scanned the
 * user's questions, so it is checked here instead, against the passages it was given. Returns
 * the reason to redact the question (and drop missing items) with, or null when nothing quotes
 * text that is no longer in a current version.
 */
async function quotesRemovedSource(
  tx: UserTx,
  texts: { question: string; missing: readonly string[] },
  sources: readonly SourceText[],
  current: ReadonlyMap<string, string | null>,
): Promise<{ question: RedactionReason | null; missing: boolean }> {
  const none = { question: null, missing: false };
  const gone = sources.filter((s) => current.get(s.documentId) !== s.versionId);
  if (gone.length === 0) return none;
  const deleted = (s: SourceText): boolean => !current.has(s.documentId);

  const check = async (key: string, text: string): Promise<RedactionReason | null> => {
    for (const reason of ['source_deleted', 'source_replaced'] as const) {
      const group = gone.filter((s) => deleted(s) === (reason === 'source_deleted'));
      const matcher = new QuoteMatcher([[key, text]]);
      for (const s of group) matcher.scan(s.text);
      if (matcher.matches().size === 0) continue;
      if (reason === 'source_deleted') return reason;
      // Replaced: text the current versions still contain has not been removed.
      const versionIds = [...new Set(group.flatMap((s) => current.get(s.documentId) ?? []))];
      const { rows } = await tx.client.query<{ content: string }>(
        `SELECT content FROM public.chunks
          WHERE user_id = $1 AND version_id = ANY ($2::uuid[])`,
        [tx.userId, versionIds],
      );
      if (matcher.matches(matcher.keysIn(rows.map((r) => r.content))).size > 0) return reason;
    }
    return null;
  };
  return {
    question: await check('q', texts.question),
    missing: texts.missing.length > 0 && (await check('m', texts.missing.join('\n'))) !== null,
  };
}

/** The user's document ids (ids only), recorded when an ask starts for `saveExchange`. */
export async function listDocumentIds(tx: UserTx): Promise<string[]> {
  const { rows } = await tx.client.query<{ id: string }>(
    'SELECT id FROM public.documents WHERE user_id = $1',
    [tx.userId],
  );
  return rows.map((r) => r.id);
}

/**
 * In-flight deletion safeguard (M6 follow-up). A deletion that commits while a question is being
 * answered scans only the questions already saved, and the save-time quote check can only compare
 * the question with the passages that were retrieved. When a document present at the start of the
 * ask has been deleted and none of its passages was retrieved (it was deleted before retrieval, or
 * the question matched none of it), whether the question quoted it can no longer be checked, so
 * it is treated as if it did. Requires the shared sources lock: no deletion commits meanwhile.
 */
async function deletedOutsideSources(
  tx: UserTx,
  documentsAtStart: readonly string[],
  sources: readonly SourceText[],
): Promise<boolean> {
  if (documentsAtStart.length === 0) return false;
  const { rows } = await tx.client.query<{ id: string }>(
    'SELECT id FROM public.documents WHERE user_id = $1 AND id = ANY ($2::uuid[])',
    [tx.userId, [...new Set(documentsAtStart)]],
  );
  const present = new Set(rows.map((r) => r.id));
  const retrieved = new Set(sources.map((s) => s.documentId));
  return documentsAtStart.some((id) => !present.has(id) && !retrieved.has(id));
}

export interface SavedExchange {
  conversation: ConversationSummary;
  question: Message;
  answer: Message;
}

/** Conversation title from the first question: one line, at most 200 characters. */
export function titleFromQuestion(question: string): string {
  const oneLine = question.replace(/\s+/g, ' ').trim();
  const chars = Array.from(oneLine);
  return chars.length <= 200 ? oneLine : `${chars.slice(0, 199).join('')}…`;
}

/**
 * Saves the question and its answer together, in one transaction (PLAN.md §12 step 9): a
 * conversation never holds a question without its answer. With `conversationId` null a new
 * conversation is created. The user's sources lock is taken first (shared, M6): a deletion or
 * activation redacting answers and questions runs entirely before or entirely after this save.
 * Then the conversation row is locked, so concurrent questions in one conversation are saved one
 * exchange at a time and each exchange stays contiguous. Returns null when the conversation no
 * longer exists.
 *
 * The question is stored as a redaction notice when it quotes text removed while it was being
 * answered (`quotesRemovedSource`), or when a document deleted meanwhile cannot be checked
 * because none of its text was retrieved (`deletedOutsideSources`).
 */
export async function saveExchange(
  tx: UserTx,
  conversationId: string | null,
  question: string,
  draft: AnswerDraft,
  /** The passages the answer was generated from, for the save-time quote check. */
  sources: readonly SourceText[] = [],
  /** The user's document ids when the ask started (`listDocumentIds`). */
  documentsAtStart: readonly string[] = [],
): Promise<SavedExchange | null> {
  const { client, userId } = tx;
  // Lock order: sources lock, conversation row, document rows.
  await lockUserSources(tx, 'shared');
  if (conversationId !== null) {
    const locked = await client.query(
      `SELECT id FROM public.conversations WHERE id = $1 AND user_id = $2 FOR UPDATE`,
      [conversationId, userId],
    );
    if (locked.rowCount === 0) return null;
  }

  const current = await lockCurrentVersions(tx, [
    ...draft.citations.map((c) => c.documentId),
    ...sources.map((s) => s.documentId),
  ]);
  const stale = await checkCitationsCurrent(tx, draft.citations, current);
  const quoted = await quotesRemovedSource(
    tx,
    { question, missing: draft.missing },
    sources,
    current,
  );
  const unseenDeletion = await deletedOutsideSources(tx, documentsAtStart, sources);
  const questionReason = quoted.question ?? (unseenDeletion ? 'source_deleted' : null);
  const storedQuestion = questionReason ? questionRedactionNotice(questionReason) : question;

  let convId: string;
  if (conversationId === null) {
    const created = await client.query<{ id: string }>(
      `INSERT INTO public.conversations (user_id, title) VALUES ($1, $2) RETURNING id`,
      [userId, questionReason ? REDACTED_CONVERSATION_TITLE : titleFromQuestion(question)],
    );
    convId = (created.rows[0] as { id: string }).id;
  } else {
    convId = conversationId;
  }

  const final = stale.stale
    ? {
        outcome: 'redacted' as const,
        redactionReason: stale.reason,
        content: redactionNotice(stale.reason, stale.title),
        missing: [] as string[],
        removedClaims: 0,
        citations: [] as MappedCitation[],
        retrievalMeta: null,
      }
    : {
        ...draft,
        missing: quoted.missing || unseenDeletion ? [] : draft.missing,
        redactionReason: null,
      };

  // clock_timestamp(), not now(): both rows are in one transaction, and the question must sort
  // before its answer.
  const q = await client.query<{ id: string; created_at: Date }>(
    `INSERT INTO public.messages
       (conversation_id, user_id, role, content, redaction_reason, created_at)
     VALUES ($1, $2, 'user', $3, $4, clock_timestamp()) RETURNING id, created_at`,
    [convId, userId, storedQuestion, questionReason],
  );
  const a = await client.query<{ id: string; created_at: Date }>(
    `INSERT INTO public.messages
       (conversation_id, user_id, role, content, outcome, redaction_reason, missing_info,
        removed_claims_count, retrieval_meta, created_at)
     VALUES ($1, $2, 'assistant', $3, $4, $5, $6::text[], $7, $8::jsonb, clock_timestamp())
     RETURNING id, created_at`,
    [
      convId,
      userId,
      final.content,
      final.outcome,
      final.redactionReason,
      final.missing,
      final.removedClaims,
      final.retrievalMeta === null ? null : JSON.stringify(final.retrievalMeta),
    ],
  );
  const qRow = q.rows[0] as { id: string; created_at: Date };
  const aRow = a.rows[0] as { id: string; created_at: Date };

  if (final.citations.length > 0) {
    await client.query(
      `INSERT INTO public.citations
         (message_id, user_id, ordinal, document_id, version_id, chunk_id, block_start, block_end,
          page_start, page_end, quoted_text, doc_title, version_no)
       SELECT $1, $2, r.ordinal, r.document_id, r.version_id, r.chunk_id, r.block_start,
              r.block_end, r.page_start, r.page_end, r.quoted_text, r.doc_title, r.version_no
         FROM jsonb_to_recordset($3::jsonb) AS r(
           ordinal int, document_id uuid, version_id uuid, chunk_id uuid, block_start int,
           block_end int, page_start int, page_end int, quoted_text text, doc_title text,
           version_no int)`,
      [
        aRow.id,
        userId,
        JSON.stringify(
          final.citations.map((c, i) => ({
            ordinal: i + 1,
            document_id: c.documentId,
            version_id: c.versionId,
            chunk_id: c.chunkId,
            block_start: c.blockStart,
            block_end: c.blockEnd,
            page_start: c.pageStart,
            page_end: c.pageEnd,
            quoted_text: c.quotedText,
            doc_title: c.documentTitle,
            version_no: c.versionNo,
          })),
        ),
      ],
    );
  }

  await client.query(
    `UPDATE public.conversations SET updated_at = clock_timestamp() WHERE id = $1 AND user_id = $2`,
    [convId, userId],
  );
  const conversation = await getConversation(tx, convId);
  if (!conversation) throw new Error('saved conversation not visible');

  const citations: Citation[] = final.citations.map((c, i) => toCitationDto(c, i + 1));
  return {
    conversation,
    question: {
      id: qRow.id,
      role: 'user',
      content: storedQuestion,
      outcome: null,
      redactionReason: questionReason,
      missingInfo: [],
      removedClaimsCount: 0,
      citations: [],
      createdAt: iso(qRow.created_at),
    },
    answer: {
      id: aRow.id,
      role: 'assistant',
      content: final.content,
      outcome: final.outcome,
      redactionReason: final.redactionReason,
      missingInfo: final.missing,
      removedClaimsCount: final.removedClaims,
      citations,
      createdAt: iso(aRow.created_at),
    },
  };
}

function toCitationDto(c: MappedCitation, ordinal: number): Citation {
  return {
    ordinal,
    documentId: c.documentId,
    versionId: c.versionId,
    chunkId: c.chunkId,
    documentTitle: c.documentTitle,
    versionNo: c.versionNo,
    pageStart: c.pageStart,
    pageEnd: c.pageEnd,
    quotedText: c.quotedText,
  };
}

/** All messages of a conversation with their citations, in order. */
export async function listMessages(tx: UserTx, conversationId: string): Promise<Message[]> {
  const { rows } = await tx.client.query<{
    id: string;
    role: 'user' | 'assistant';
    content: string;
    outcome: MessageOutcome | null;
    redaction_reason: 'source_deleted' | 'source_replaced' | null;
    missing_info: string[];
    removed_claims_count: number;
    created_at: Date;
  }>(
    `SELECT id, role, content, outcome, redaction_reason, missing_info, removed_claims_count,
            created_at
       FROM public.messages
      WHERE conversation_id = $1 AND user_id = $2
      ORDER BY created_at, CASE role WHEN 'user' THEN 0 ELSE 1 END, id`,
    [conversationId, tx.userId],
  );
  const cites = await tx.client.query<{
    message_id: string;
    ordinal: number;
    document_id: string;
    version_id: string;
    chunk_id: string;
    doc_title: string;
    version_no: number;
    page_start: number;
    page_end: number;
    quoted_text: string;
  }>(
    `SELECT c.message_id, c.ordinal, c.document_id, c.version_id, c.chunk_id, c.doc_title,
            c.version_no, c.page_start, c.page_end, c.quoted_text
       FROM public.citations c
       JOIN public.messages m ON m.id = c.message_id AND m.user_id = c.user_id
      WHERE m.conversation_id = $1 AND c.user_id = $2
      ORDER BY c.message_id, c.ordinal`,
    [conversationId, tx.userId],
  );
  const byMessage = new Map<string, Citation[]>();
  for (const c of cites.rows) {
    const list = byMessage.get(c.message_id) ?? [];
    list.push({
      ordinal: c.ordinal,
      documentId: c.document_id,
      versionId: c.version_id,
      chunkId: c.chunk_id,
      documentTitle: c.doc_title,
      versionNo: c.version_no,
      pageStart: c.page_start,
      pageEnd: c.page_end,
      quotedText: c.quoted_text,
    });
    byMessage.set(c.message_id, list);
  }
  return rows.map((r) => ({
    id: r.id,
    role: r.role,
    content: r.content,
    outcome: r.outcome,
    redactionReason: r.redaction_reason,
    missingInfo: r.missing_info,
    removedClaimsCount: r.removed_claims_count,
    citations: byMessage.get(r.id) ?? [],
    createdAt: iso(r.created_at),
  }));
}
