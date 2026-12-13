import {
  providerErrorCategory,
  type ProviderErrorCategory,
  type ProviderErrorMeta,
} from '../errors.js';

/**
 * LLM provider (PLAN.md §4, §12). The interface is in domain terms so the chat flow can be
 * tested with a fake. The Gemini, OpenAI and Anthropic adapters all implement it through the shared
 * structured-output contract in contract.ts; fallback.ts applies the primary/fallback policy.
 */

/** One retrieved chunk, sent as one numbered passage of numbered blocks. */
export interface Passage {
  /** `chunk:<uuid>`; echoed back in citations. */
  source: string;
  /** `<document title> · v<n> · pp.a–b`. */
  title: string;
  /** The chunk's blocks (one sentence or one table row each), in order. */
  blocks: readonly string[];
}

/** An earlier exchange, for rewriting a follow-up question. */
export interface HistoryTurn {
  question: string;
  /** Null when the answer is not shown to the model (redacted or failed). */
  answer: string | null;
}

/** A citation exactly as the provider returned it; validated by the chat module, not here. */
export interface RawCitation {
  source: string;
  searchResultIndex: number;
  /** Inclusive. */
  startBlockIndex: number;
  /** Exclusive. */
  endBlockIndex: number;
  citedText: string;
}

/** A run of answer text and the citations attached to exactly that run. */
export interface AnswerSegment {
  text: string;
  citations: RawCitation[];
}

export type LlmStopReason = 'end_turn' | 'max_tokens' | 'refusal' | 'other';

export interface GeneratedAnswer {
  segments: AnswerSegment[];
  stopReason: LlmStopReason;
  /** The model that produced the returned text (differs from the primary one after a fallback). */
  model: string;
  /** Safe metadata: the provider that produced the reply (`gemini`, `openai`, `anthropic`). */
  provider?: string;
  /** Safe metadata: true when the primary provider failed and the fallback answered. */
  fallbackUsed?: boolean;
}

export interface RewriteResult {
  /** The standalone query, or null when the model gave nothing usable. */
  text: string | null;
  stopReason: LlmStopReason;
  provider?: string;
  fallbackUsed?: boolean;
}

/** One excerpt a claim cites, as stored for the chunk (never the model's own quotation). */
export interface SupportEvidence {
  /** `<document title> · v<n> · pp.a–b`. */
  title: string;
  text: string;
}

/** One answer sentence to be labelled by the support checker. */
export interface SupportClaim {
  id: number;
  /** The sentence without citation markers. */
  text: string;
  /** The excerpts the sentence cites; empty for an uncited sentence. */
  evidence: SupportEvidence[];
}

export const SUPPORT_LABELS = ['supported', 'unsupported', 'non_factual'] as const;
export type SupportLabel = (typeof SUPPORT_LABELS)[number];

export interface SupportVerdict {
  id: number;
  label: SupportLabel;
}

export interface SupportCheckResult {
  /** Null when the model gave nothing usable (refusal, truncation, malformed JSON). */
  verdicts: SupportVerdict[] | null;
  stopReason: LlmStopReason;
  provider?: string;
  fallbackUsed?: boolean;
}

export interface LlmCallOptions {
  signal?: AbortSignal | undefined;
}

export interface LlmProvider {
  readonly model: string;
  /** Rewrites a follow-up into a standalone search query. */
  rewriteQuery(
    input: { history: readonly HistoryTurn[]; question: string },
    opts?: LlmCallOptions,
  ): Promise<RewriteResult>;
  /** Answers from the passages only, citing passage blocks (structured output). */
  generateAnswer(
    input: { passages: readonly Passage[]; question: string; standaloneQuery: string | null },
    opts?: LlmCallOptions,
  ): Promise<GeneratedAnswer>;
  /**
   * Labels each claim `supported`, `unsupported` or `non_factual` against its own evidence only
   * (PLAN.md §12 step 8, structured output). Automated, not proof: the chat module
   * combines it with a deterministic lexical check and never trusts it alone.
   */
  checkSupport(
    input: { question: string; claims: readonly SupportClaim[] },
    opts?: LlmCallOptions,
  ): Promise<SupportCheckResult>;
}

/**
 * The provider could not produce a response (network, timeout, rate limit, overload, server or
 * configuration error). Messages are fixed strings: never the request, the response body or the
 * provider's error text, which can quote input.
 */
export class LlmError extends Error {
  override readonly name = 'LlmError';
  /** `gemini`, `openai`, `anthropic`; undefined for errors raised outside an adapter (test fakes). */
  readonly provider: string | undefined;
  readonly category: ProviderErrorCategory;
  /** The provider's request id, for support; never request or response content. */
  readonly requestId: string | undefined;
  constructor(
    message: string,
    /** Worth retrying later (network, timeout, 429, 5xx/overloaded). */
    readonly transient: boolean,
    readonly status?: number,
    meta: ProviderErrorMeta = {},
  ) {
    super(message);
    this.provider = meta.provider;
    this.category = meta.category ?? providerErrorCategory(status);
    this.requestId = meta.requestId;
  }
}
