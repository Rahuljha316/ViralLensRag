/**
 * Command-line options of `pnpm smoke:llm` (scripts/llm-smoke.ts), kept free of SDK imports so
 * they can be unit-tested without any provider call.
 *
 * Only the configured provider (LLM_PROVIDER, default Gemini) is called by default. Any other
 * provider is called only when explicitly named with `--provider=...`: a key in .env (or a
 * configured fallback) is not, on its own, a reason for the smoke test to spend that provider's
 * quota.
 */

export const SMOKE_PROVIDERS = ['gemini', 'openai', 'anthropic'] as const;
export type SmokeProvider = (typeof SMOKE_PROVIDERS)[number];
export type SmokeOperation = 'rewrite' | 'answer' | 'support';

export interface SmokeOptions {
  providers: readonly SmokeProvider[];
  operations: readonly SmokeOperation[];
  /** Print the request plan and exit: no SDK client is built, nothing is sent. */
  dryRun: boolean;
}

export const SMOKE_USAGE = `Usage: pnpm smoke:llm [-- options]

  (no options)             The configured LLM_PROVIDER (default gemini): rewrite, answer and
                           support check (3 requests).
  --minimal                One structured-JSON answer request per provider (1 request).
  --provider=NAME[,NAME]   gemini, openai and/or anthropic instead (explicit opt-in; each needs
                           its key: GEMINI_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY).
  --provider=both          gemini, then openai (kept for compatibility).
  --provider=all           gemini, openai, then anthropic.
  --dry-run                Print the request plan and estimated tokens; send nothing.`;

export class SmokeArgsError extends Error {
  override readonly name = 'SmokeArgsError';
}

const ALIASES: Record<string, readonly SmokeProvider[]> = {
  both: ['gemini', 'openai'],
  all: SMOKE_PROVIDERS,
};

function isSmokeProvider(value: string): value is SmokeProvider {
  return (SMOKE_PROVIDERS as readonly string[]).includes(value);
}

function parseProviders(value: string, arg: string): readonly SmokeProvider[] {
  const alias = ALIASES[value];
  if (alias) return alias;
  const names = value.split(',').filter(Boolean);
  if (names.length === 0) throw new SmokeArgsError(`no provider in ${arg}`);
  const out: SmokeProvider[] = [];
  for (const name of names) {
    if (!isSmokeProvider(name)) throw new SmokeArgsError(`unknown provider in ${arg}`);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * `defaultProvider` is the configured LLM_PROVIDER (gemini when unset or not a known provider,
 * matching the API's default).
 */
export function parseSmokeArgs(
  argv: readonly string[],
  defaultProvider: string | undefined = 'gemini',
): SmokeOptions {
  let providers: readonly SmokeProvider[] = [
    defaultProvider && isSmokeProvider(defaultProvider) ? defaultProvider : 'gemini',
  ];
  let minimal = false;
  let dryRun = false;
  for (const arg of argv) {
    if (arg === '--') continue;
    if (arg === '--minimal') minimal = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('--provider=')) {
      providers = parseProviders(arg.slice('--provider='.length), arg);
    } else throw new SmokeArgsError(`unknown option ${arg}`);
  }
  const operations: readonly SmokeOperation[] = minimal
    ? ['answer']
    : ['rewrite', 'answer', 'support'];
  return { providers, operations, dryRun };
}

/** Output-token caps the contract sets for each operation (smoke builds the answer with 4000). */
export const SMOKE_OUTPUT_CAPS: Record<SmokeOperation, number> = {
  rewrite: 4000,
  answer: 4000,
  support: 16_000,
};

/** Rough visible output size of each fixed smoke request (excludes any model "thinking"). */
export const SMOKE_EXPECTED_OUTPUT_TOKENS: Record<SmokeOperation, number> = {
  rewrite: 20,
  answer: 120,
  support: 40,
};

/** Estimated tokens from characters (~4 characters per token for English text and JSON). */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}
