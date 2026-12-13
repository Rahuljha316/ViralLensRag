import type { UserTx } from '../../db/withUser.js';

/**
 * Redaction (PLAN.md §11, D10). When a document is deleted, or a replacement makes another
 * version current, nothing derived from the removed content may stay visible:
 *
 * - assistant messages that cited it become a fixed notice (outcome `redacted`), lose their
 *   citations, missing items and retrieval metadata (`redactMessagesCitingVersions`);
 * - the user's questions are KEPT, unless a question quotes the removed content: then it is
 *   replaced by a notice too. Conversation titles (taken from the first question) and missing
 *   items (model restatements of the question) are checked the same way (`redactQuotes`).
 *
 * A deletion notice does not repeat the deleted document's title: the title is the user's own
 * label for content they asked to be gone.
 */

export type RedactionReason = 'source_deleted' | 'source_replaced';

export function redactionNotice(reason: RedactionReason, title: string): string {
  return reason === 'source_replaced'
    ? `This answer cited an earlier version of '${title}' that has since been replaced. Ask again to get an answer from the current version.`
    : 'This answer cited a document that has since been deleted.';
}

export function questionRedactionNotice(reason: RedactionReason): string {
  return reason === 'source_replaced'
    ? 'This question quoted text from an earlier version of a document that has since been replaced, so it was removed.'
    : 'This question quoted text from a document that has since been deleted, so it was removed.';
}

/** Title given to a conversation whose title quoted removed content. */
export const REDACTED_CONVERSATION_TITLE = 'Conversation (title removed)';

/**
 * Redacts every assistant message that cites any of `versionIds`: the content becomes the
 * notice, the outcome `redacted`, missing items and retrieval metadata are cleared, and ALL
 * citations of those messages are deleted. The user's questions are kept.
 *
 * Citations reference chunks and versions with NO ACTION, so this must run before the cited
 * chunks or versions are deleted; the database rejects the deletion otherwise.
 * Returns the number of messages redacted.
 */
export async function redactMessagesCitingVersions(
  tx: UserTx,
  versionIds: readonly string[],
  reason: RedactionReason,
  title: string,
): Promise<number> {
  if (versionIds.length === 0) return 0;
  const { rows } = await tx.client.query<{ id: string }>(
    `WITH citing AS (
       SELECT DISTINCT message_id FROM public.citations
        WHERE user_id = $1 AND version_id = ANY ($2::uuid[])
     ),
     redacted AS (
       UPDATE public.messages m
          SET content = $3, outcome = 'redacted', redaction_reason = $4,
              missing_info = '{}', retrieval_meta = NULL, removed_claims_count = 0
         FROM citing
        WHERE m.id = citing.message_id AND m.user_id = $1
       RETURNING m.id
     )
     SELECT id FROM redacted`,
    [tx.userId, versionIds, redactionNotice(reason, title), reason],
  );
  if (rows.length > 0) {
    await tx.client.query(
      'DELETE FROM public.citations WHERE user_id = $1 AND message_id = ANY ($2::uuid[])',
      [tx.userId, rows.map((r) => r.id)],
    );
  }
  return rows.length;
}

// ---------------------------------------------------------------------------------------------
// Quote detection
// ---------------------------------------------------------------------------------------------

/**
 * A text "quotes" a source when they share a run of this many consecutive words (after
 * normalisation). Eight words is long enough that ordinary question phrasing ("what does the
 * policy say about ...") does not match by accident, and short enough to catch a pasted
 * sentence or table row. A shorter quote is caught only through an identifier it contains
 * (`identifiers`); other short quotes are not detected (README: documented limitation).
 */
export const QUOTE_WORDS = 8;

/** Lower-cased words (letters and digits), Unicode-normalised. */
export function words(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  );
}

/** Every run of QUOTE_WORDS consecutive words, as a key. */
export function shingles(text: string): string[] {
  const w = words(text);
  const out: string[] = [];
  for (let i = 0; i + QUOTE_WORDS <= w.length; i++) out.push(w.slice(i, i + QUOTE_WORDS).join(' '));
  return out;
}

/** One token: letters and digits joined by single separators (INV-2024-00817, 48,500.00, a@b.com). */
const ID_TOKEN = /[\p{L}\p{N}]+(?:[-_./,@+][\p{L}\p{N}]+)*/gu;
/** A phone number written with spaces or parentheses (other forms are single tokens). */
const PHONE =
  /(?<![\p{L}\p{N}+]|\d[.,])(?:\+\d{1,3}[ .-]?)?(?:\(\d{1,5}\)[ .-]?)?\d{2,5}(?:[ .-]\d{2,5}){1,4}(?![\p{L}\p{N}]|[.,]\d)/gu;
/** Section references and small decimals: 4.2, 4.2.1, 3.14, 12.50. */
const SECTION_REF = /^\d{1,2}(?:\.\d{1,2})+$/;
const BARE_YEAR = /^(?:19|20)\d\d$/;
/** A number with a unit or duration: 365-day, 100a, 24v, 15kg. */
const UNIT_SUFFIX =
  /^\d+-?(?:days?|weeks?|months?|years?|yrs?|hours?|hrs?|h|minutes?|mins?|seconds?|secs?|s|percent|pct|kg|g|mg|t|km|m|cm|mm|in|ft|l|ml|v|a|ma|w|kw|kwh|hz|khz|mhz|ghz|kb|mb|gb|tb|x)$/;

/** The key of a plain number (digits with `.` / `,` separators), or null when it is ordinary. */
function numberKey(token: string): string | null {
  if (SECTION_REF.test(token) || BARE_YEAR.test(token)) return null;
  // The last separator is a decimal mark unless exactly three digits follow it (48,500; 1.240).
  const m = /^(.*?)(?:[.,](\d{1,2}|\d{4,}))?$/.exec(token);
  const integer = (m?.[1] ?? token).replace(/\D/g, '');
  const fraction = (m?.[2] ?? '').replace(/0+$/, '');
  // Under four digits (30, 189, 14.1) or round (1000, 1500, 25,000): ordinary numbers.
  if (integer.length + fraction.length < 4) return null;
  if (integer.replace(/0+$/, '').length + fraction.length < 3) return null;
  return fraction ? `${integer}.${fraction}` : integer;
}

/** The key of a token mixing letters, digits and separators, or null when it is no identifier. */
function codeKey(token: string): string | null {
  if (token.includes('@')) return /^[^@]+@[^@]+\.[^@]+$/.test(token) ? token : null;
  if (UNIT_SUFFIX.test(token)) return null;
  if (token.split(/[-_./,+]/).every((p) => BARE_YEAR.test(p))) return null; // 2024-2025
  const key = token.replace(/[^\p{L}\p{N}]/gu, '');
  return key.replace(/\D/g, '').length >= 3 && key.length >= 5 ? key : null;
}

/** A long all-digit key is compared on its last ten digits: +44 161 496 0000 is 0161 496 0000. */
function canonical(key: string): string {
  return /^\d{11,}$/.test(key) ? key.slice(-10) : key;
}

/**
 * Identifiers in a text: reference and invoice numbers, e-mail addresses, phone numbers and
 * amounts, normalised so that equivalent forms match (48,500 / 48500 / 48.500,00; 555-123-4567 /
 * (555) 123 4567). Ordinary numbers are left out: numbers under four digits (30 days, 189), round
 * numbers (1000, 1500, 25,000), bare years 1900–2099, section references (4.2, 4.2.1), numbers
 * with a unit (24V, 365-day), and anything without a digit except e-mail addresses.
 */
export function identifiers(text: string): string[] {
  const t = text.normalize('NFKC').toLowerCase();
  const out = new Set<string>();
  for (const [token] of t.matchAll(ID_TOKEN)) {
    if (!/\d/.test(token) && !token.includes('@')) continue;
    const key = /^[\d.,]+$/.test(token) ? numberKey(token) : codeKey(token);
    if (key) out.add(canonical(key));
  }
  for (const [phone] of t.matchAll(PHONE)) {
    const groups = phone.split(/[ .()+-]+/).filter(Boolean);
    const plausible = phone.startsWith('+') || phone.includes('(') || groups.length >= 3;
    if (!plausible || groups.every((g) => BARE_YEAR.test(g))) continue;
    const key = phone.replace(/\D/g, '');
    if (key.length >= 8) out.add(canonical(key));
  }
  return [...out];
}

/** Everything a text is matched on: its runs of QUOTE_WORDS words and its identifiers. */
export function matchKeys(text: string): string[] {
  return [...shingles(text), ...identifiers(text).map((k) => `id:${k}`)];
}

/**
 * Finds which candidate texts quote a body of source text: they share a run of QUOTE_WORDS
 * words, or an identifier, with it. Built from the (small) candidates, then fed the (possibly
 * large) source in pieces, so memory is bounded by the candidates.
 */
export class QuoteMatcher {
  /** match key -> candidate keys containing it */
  private readonly index = new Map<string, Set<string>>();
  /** match keys of the candidates that were seen in the source */
  private readonly seen = new Set<string>();

  constructor(candidates: Iterable<readonly [key: string, text: string]>) {
    for (const [key, text] of candidates) {
      for (const s of matchKeys(text)) {
        let keys = this.index.get(s);
        if (!keys) this.index.set(s, (keys = new Set()));
        keys.add(key);
      }
    }
  }

  get empty(): boolean {
    return this.index.size === 0;
  }

  /** Feeds one piece of source text (a chunk). Quotes spanning two pieces are not matched. */
  scan(text: string): void {
    if (this.empty) return;
    for (const s of matchKeys(text)) if (this.index.has(s)) this.seen.add(s);
  }

  /**
   * Candidate keys that quote the scanned source. With `stillPresent`, a run or identifier that
   * also occurs there does not count: for a replacement, only what the new version no longer
   * contains has been removed.
   */
  matches(stillPresent?: { has(key: string): boolean }): Set<string> {
    const out = new Set<string>();
    for (const s of this.seen) {
      if (stillPresent?.has(s)) continue;
      for (const key of this.index.get(s) ?? []) out.add(key);
    }
    return out;
  }

  /** The candidates' match keys found in `texts` (to build `stillPresent` from new content). */
  keysIn(texts: Iterable<string>): Set<string> {
    const out = new Set<string>();
    if (this.empty) return out;
    for (const text of texts) for (const s of matchKeys(text)) if (this.index.has(s)) out.add(s);
    return out;
  }
}

/** Chunks read per query while scanning a version's content. */
const SCAN_BATCH = 200;

export interface QuoteRedaction {
  questions: number;
  titles: number;
  missingItems: number;
}

/**
 * Redacts the user's questions, conversation titles and missing items that quote the content
 * of `versionIds` (read from their chunks, so call this BEFORE the chunks are deleted). With
 * `stillPresent` (a replacement's new content), text the new version still contains is not
 * treated as removed.
 *
 * Runs in the caller's transaction, which must hold `lockUserSources(tx, 'exclusive')`, so no
 * exchange can be saved between the scan and the commit (chat saves take the shared lock).
 */
export async function redactQuotes(
  tx: UserTx,
  versionIds: readonly string[],
  reason: RedactionReason,
  stillPresent: readonly string[] = [],
): Promise<QuoteRedaction> {
  const none = { questions: 0, titles: 0, missingItems: 0 };
  if (versionIds.length === 0) return none;
  const { client, userId } = tx;

  const questions = await client.query<{ id: string; content: string }>(
    `SELECT id, content FROM public.messages
      WHERE user_id = $1 AND role = 'user' AND redaction_reason IS NULL`,
    [userId],
  );
  const titles = await client.query<{ id: string; title: string }>(
    `SELECT id, title FROM public.conversations
      WHERE user_id = $1 AND title <> $2`,
    [userId, REDACTED_CONVERSATION_TITLE],
  );
  const missing = await client.query<{ id: string; missing_info: string[] }>(
    `SELECT id, missing_info FROM public.messages
      WHERE user_id = $1 AND role = 'assistant' AND outcome <> 'redacted'
        AND cardinality(missing_info) > 0`,
    [userId],
  );

  const candidates: [string, string][] = [
    ...questions.rows.map((r): [string, string] => [`q:${r.id}`, r.content]),
    ...titles.rows.map((r): [string, string] => [`t:${r.id}`, r.title]),
    ...missing.rows.map((r): [string, string] => [`m:${r.id}`, r.missing_info.join('\n')]),
  ];
  const matcher = new QuoteMatcher(candidates);
  if (matcher.empty) return none;

  // Keyset pagination over the removed versions' chunks.
  let after = -1;
  let afterId = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const { rows } = await client.query<{ id: string; ordinal: number; content: string }>(
      `SELECT id, ordinal, content FROM public.chunks
        WHERE user_id = $1 AND version_id = ANY ($2::uuid[])
          AND (ordinal, id) > ($3, $4::uuid)
        ORDER BY ordinal, id
        LIMIT $5`,
      [userId, versionIds, after, afterId, SCAN_BATCH],
    );
    for (const r of rows) matcher.scan(r.content);
    const last = rows.at(-1);
    if (!last || rows.length < SCAN_BATCH) break;
    after = last.ordinal;
    afterId = last.id;
  }

  const hits = matcher.matches(matcher.keysIn(stillPresent));
  const ids = (prefix: string): string[] =>
    [...hits].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
  const questionIds = ids('q:');
  const titleIds = ids('t:');
  const missingIds = ids('m:');

  if (questionIds.length > 0) {
    await client.query(
      `UPDATE public.messages SET content = $3, redaction_reason = $4
        WHERE user_id = $1 AND role = 'user' AND id = ANY ($2::uuid[])`,
      [userId, questionIds, questionRedactionNotice(reason), reason],
    );
  }
  if (titleIds.length > 0) {
    await client.query(
      `UPDATE public.conversations SET title = $3
        WHERE user_id = $1 AND id = ANY ($2::uuid[])`,
      [userId, titleIds, REDACTED_CONVERSATION_TITLE],
    );
  }
  if (missingIds.length > 0) {
    await client.query(
      `UPDATE public.messages SET missing_info = '{}'
        WHERE user_id = $1 AND role = 'assistant' AND id = ANY ($2::uuid[])`,
      [userId, missingIds],
    );
  }
  return {
    questions: questionIds.length,
    titles: titleIds.length,
    missingItems: missingIds.length,
  };
}
