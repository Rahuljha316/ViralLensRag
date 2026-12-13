/**
 * Command-line options of `pnpm smoke:llm` (scripts/llm-smoke.ts), kept free of SDK imports so
 * they can be unit-tested without any provider call.
 *
 * OpenAI is NEVER called unless it is explicitly selected with `--provider=openai` or
 * `--provider=both`: an OPENAI_API_KEY in .env (which enables the runtime fallback) is not, on
 * its own, a reason for the smoke test to spend OpenAI quota.
 */

export type SmokeProvider = 'gemini' | 'openai';
export type SmokeOperation = 'rewrite' | 'answer' | 'support';

export interface SmokeOptions {
  providers: readonly SmokeProvider[];
  operations: readonly SmokeOperation[];
  /** Print the request plan and exit: no SDK client is built, nothing is sent. */
  dryRun: boolean;
}

export const SMOKE_USAGE = `Usage: pnpm smoke:llm [-- options]

  (no options)          Gemini only: rewrite, answer and support check (3 requests).
  --minimal             Gemini only: one structured-JSON answer request (1 request).
  --provider=gemini     Default.
  --provider=openai     OpenAI only (explicit opt-in; needs OPENAI_API_KEY).
  --provider=both       Gemini, then OpenAI.
  --dry-run             Print the request plan and estimated tokens; send nothing.`;

export class SmokeArgsError extends Error {
  override readonly name = 'SmokeArgsError';
}

const PROVIDER_CHOICES: Record<string, readonly SmokeProvider[]> = {
  gemini: ['gemini'],
  openai: ['openai'],
  both: ['gemini', 'openai'],
};

export function parseSmokeArgs(argv: readonly string[]): SmokeOptions {
  let providers: readonly SmokeProvider[] = ['gemini'];
  let minimal = false;
  let dryRun = false;
  for (const arg of argv) {
    if (arg === '--') continue;
    if (arg === '--minimal') minimal = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('--provider=')) {
      const choice = PROVIDER_CHOICES[arg.slice('--provider='.length)];
      if (!choice) throw new SmokeArgsError(`unknown provider in ${arg}`);
      providers = choice;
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
