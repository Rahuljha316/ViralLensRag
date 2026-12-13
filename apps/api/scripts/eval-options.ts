/**
 * Command-line options of `pnpm eval` / `pnpm eval:live` (scripts/eval.ts), kept free of
 * provider imports so they can be unit-tested.
 *
 * Live mode is opt-in (`--live`). It uses the configured LLM_PROVIDER (default Gemini). The
 * fallback provider is never called unless `--allow-fallback` is given AND LLM_FALLBACK_PROVIDER
 * is set: a configured fallback is not, on its own, a reason for the evaluation to spend its
 * quota.
 */

export interface EvalOptions {
  live: boolean;
  /** Print the request plan and estimates; send nothing, touch no database. */
  dryRun: boolean;
  only: ReadonlySet<string> | null;
  /** Pause between asks (live default 6 s, for free-tier rate limits). */
  delayMs: number;
  /** Retries of an ask that failed with 503 (live default 1, after retryDelayMs). */
  retries: number;
  retryDelayMs: number;
  allowFallback: boolean;
  /**
   * Live embeddings: `voyage` (default) or `lexical` (the mocked hashing embedder, so only the
   * LLM is live; for measuring the LLM when no Voyage key is available).
   */
  embedder: 'voyage' | 'lexical';
  /** Write the report under eval/results/. */
  write: boolean;
}

export const EVAL_USAGE = `Usage: pnpm eval [-- options]        mocked providers (free, deterministic)
       pnpm eval:live [-- options]   Voyage + LLM_PROVIDER (real requests)

  --dry-run           Print the request plan and estimated tokens; send nothing.
  --only=a,b          Only these case ids.
  --delay-ms=N        Pause between questions (live default 6000).
  --retries=N         Retry a question that failed with 503 (live default 1).
  --retry-delay-ms=N  Pause before such a retry (default 30000).
  --allow-fallback    Live: allow LLM_FALLBACK_PROVIDER after a retryable failure. Off by default.
  --embedder=lexical  Live: keep the mocked lexical embedder; only the LLM is live.
  --no-write          Do not write the report to eval/results/.`;

export class EvalArgsError extends Error {
  override readonly name = 'EvalArgsError';
}

function int(arg: string, name: string): number {
  const v = Number(arg.slice(name.length + 1));
  if (!Number.isInteger(v) || v < 0) throw new EvalArgsError(`${name} must be a whole number`);
  return v;
}

export function parseEvalArgs(argv: readonly string[]): EvalOptions {
  const live = argv.includes('--live');
  const opts: EvalOptions = {
    live,
    dryRun: false,
    only: null,
    delayMs: live ? 6000 : 0,
    retries: live ? 1 : 0,
    retryDelayMs: 30_000,
    allowFallback: false,
    embedder: 'voyage',
    write: true,
  };
  for (const arg of argv) {
    if (arg === '--' || arg === '--live') continue;
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--allow-fallback') opts.allowFallback = true;
    else if (arg === '--no-write') opts.write = false;
    else if (arg === '--embedder=lexical') opts.embedder = 'lexical';
    else if (arg === '--embedder=voyage') opts.embedder = 'voyage';
    else if (arg.startsWith('--only=')) {
      const ids = arg.slice('--only='.length).split(',').filter(Boolean);
      if (ids.length === 0) throw new EvalArgsError('--only needs case ids');
      opts.only = new Set(ids);
    } else if (arg.startsWith('--delay-ms=')) opts.delayMs = int(arg, '--delay-ms');
    else if (arg.startsWith('--retries=')) opts.retries = int(arg, '--retries');
    else if (arg.startsWith('--retry-delay-ms=')) opts.retryDelayMs = int(arg, '--retry-delay-ms');
    else throw new EvalArgsError(`unknown option ${arg}`);
  }
  if (opts.allowFallback && !opts.live) {
    throw new EvalArgsError('--allow-fallback only applies to --live');
  }
  if (!opts.live && argv.some((a) => a.startsWith('--embedder='))) {
    throw new EvalArgsError('--embedder only applies to --live');
  }
  return opts;
}

/** ~4 characters per token for English text and JSON. */
export const charsToTokens = (chars: number): number => Math.ceil(chars / 4);

export interface LlmPlanInput {
  asks: number;
  followUps: number;
  /** Characters of the passages one answer request is expected to carry (top-k chunks). */
  passageChars: number;
  systemPromptChars: { answer: number; support: number; rewrite: number };
}

export interface LlmPlan {
  requests: { rewrite: number; answer: number; support: number; total: number };
  /** Upper bound including one format retry per answer and one 503 retry per ask. */
  maxRequests: number;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Expected LLM requests: one rewrite per follow-up, one answer per ask (none after an early
 * "not found" exit), one support check per answer that is not NOT_FOUND. Estimates assume every
 * ask reaches generation and support checking (an upper bound for those two).
 */
export function planLlm(p: LlmPlanInput, retries: number): LlmPlan {
  const rewrite = p.followUps;
  const answer = p.asks;
  const support = p.asks;
  const total = rewrite + answer + support;
  const answerIn = charsToTokens(p.systemPromptChars.answer + p.passageChars + 300);
  const supportIn = charsToTokens(p.systemPromptChars.support + 1500);
  const rewriteIn = charsToTokens(p.systemPromptChars.rewrite + 1200);
  return {
    requests: { rewrite, answer, support, total },
    maxRequests: total + answer + total * retries,
    inputTokens: rewrite * rewriteIn + answer * answerIn + support * supportIn,
    outputTokens: rewrite * 30 + answer * 300 + support * 80,
  };
}
