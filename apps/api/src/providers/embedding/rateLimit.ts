import type { Pool } from 'pg';

/**
 * Embedding rate limits shared by every process that uses the provider key (migration 0009).
 *
 * The API embeds queries and the worker embeds documents, with the same Voyage key. Voyage
 * usage tier 0 allows 3 requests and 10,000 tokens per minute for the key, so the budget is kept
 * in the database: one sliding window, on the database clock, for both processes.
 *
 * Queries get priority: document embedding may use at most `rpm - 1` requests and
 * `tpm - QUERY_RESERVED_TOKENS` tokens of the window, so a question asked while a large PDF is
 * being indexed still gets a slot.
 */

/** `query`: one search query (API). `document`: a batch of chunks (worker). */
export type EmbeddingPriority = 'query' | 'document';

export interface EmbeddingRateLimits {
  /** Requests per window, for every caller of the key together. */
  rpm: number;
  /** Tokens per window, for every caller of the key together. */
  tpm: number;
}

/** Tokens per window that document embedding leaves for queries (when the budget allows). */
export const QUERY_RESERVED_TOKENS = 1000;

/**
 * The sliding window: a minute, plus a second of margin for the network and for the provider's
 * clock not matching the database's.
 */
export const RATE_WINDOW_MS = 61_000;

/** The share of the limits a caller of this priority may use. */
export function limitsFor(
  limits: EmbeddingRateLimits,
  priority: EmbeddingPriority,
): EmbeddingRateLimits {
  if (priority === 'query') return limits;
  return {
    rpm: limits.rpm > 1 ? limits.rpm - 1 : limits.rpm,
    tpm: limits.tpm > 2 * QUERY_RESERVED_TOKENS ? limits.tpm - QUERY_RESERVED_TOKENS : limits.tpm,
  };
}

export type RateReservation = { id: string; waitMs: 0 } | { id: null; waitMs: number };

export interface EmbeddingRateLimiter {
  /** Reserves one request of `tokens` (estimated), or says how long to wait before asking again. */
  reserve(tokens: number, priority: EmbeddingPriority): Promise<RateReservation>;
  /** Replaces a reservation's estimate with the provider's reported token usage. */
  settle(id: string, tokens: number): Promise<void>;
  /** After an HTTP 429: no caller is granted a request for `ms`. */
  block(ms: number): Promise<void>;
}

/** The database-backed limiter used by the API and the worker. */
export class PgEmbeddingRateLimiter implements EmbeddingRateLimiter {
  constructor(
    /** app_runtime pool: it may only call the maint_embedding_rate_* functions. */
    private readonly pool: Pick<Pool, 'query'>,
    private readonly provider: string,
    private readonly limits: EmbeddingRateLimits,
    private readonly windowMs: number = RATE_WINDOW_MS,
  ) {}

  async reserve(tokens: number, priority: EmbeddingPriority): Promise<RateReservation> {
    const { rpm, tpm } = limitsFor(this.limits, priority);
    const { rows } = await this.pool.query<{ reservation_id: string | null; wait_ms: number }>(
      'SELECT reservation_id::text, wait_ms FROM public.maint_embedding_rate_reserve($1, $2, $3, $4, $5)',
      [this.provider, rpm, tpm, Math.max(0, Math.ceil(tokens)), this.windowMs],
    );
    const row = rows[0];
    if (!row) throw new Error('rate limiter returned no row');
    return row.reservation_id !== null
      ? { id: row.reservation_id, waitMs: 0 }
      : { id: null, waitMs: row.wait_ms };
  }

  async settle(id: string, tokens: number): Promise<void> {
    await this.pool.query('SELECT public.maint_embedding_rate_settle($1::bigint, $2)', [
      id,
      Math.max(0, Math.ceil(tokens)),
    ]);
  }

  async block(ms: number): Promise<void> {
    await this.pool.query('SELECT public.maint_embedding_rate_block($1, $2)', [
      this.provider,
      Math.max(0, Math.ceil(ms)),
    ]);
  }
}

/**
 * Reads an HTTP Retry-After value (delay in seconds, or an HTTP date) as milliseconds. Returns
 * undefined when it is absent or unusable. Capped at one hour so a hostile or broken value cannot
 * stall ingestion indefinitely.
 */
export function parseRetryAfter(
  value: string | null,
  now: number = Date.now(),
): number | undefined {
  if (value === null) return undefined;
  const text = value.trim();
  if (text === '') return undefined;
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(text)) {
    ms = Number(text) * 1000;
  } else {
    const at = Date.parse(text);
    if (!Number.isFinite(at)) return undefined;
    ms = at - now;
  }
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return Math.min(ms, 3_600_000);
}
