import { z } from 'zod';
import {
  ANSWER_OUTPUT_SCHEMA,
  ANSWER_SYSTEM_PROMPT,
  REWRITE_SYSTEM_PROMPT,
  SUPPORT_OUTPUT_SCHEMA,
  SUPPORT_SYSTEM_PROMPT,
  answerUserMessage,
  rewriteUserMessage,
  supportUserMessage,
} from './prompts.js';
import {
  SUPPORT_LABELS,
  type AnswerSegment,
  type GeneratedAnswer,
  type HistoryTurn,
  type LlmCallOptions,
  type LlmProvider,
  type LlmStopReason,
  type Passage,
  type RawCitation,
  type RewriteResult,
  type SupportCheckResult,
  type SupportClaim,
} from './types.js';

/**
 * The provider-neutral contract (PLAN.md §4, §12). Every LLM operation is one system prompt, one
 * user message and, for answers and support checks, a JSON schema the reply must satisfy. The
 * prompts, schemas and response parsing live HERE, once, so every provider is held to
 * identical contracts; an adapter (gemini.ts, openai.ts, anthropic.ts) only sends a `ChatRequest` with its SDK
 * and reports the reply's text, stop reason and model. SDK-specific response handling never
 * leaves the adapter, and a fallback reply is parsed by exactly the same code as a primary one.
 */

/** Which operation a request belongs to (for logs and per-operation limits). */
export type LlmOperation = 'rewrite' | 'answer' | 'support';

export interface ChatRequest {
  operation: LlmOperation;
  system: string;
  user: string;
  /** Structured output: the reply must be one JSON object matching this schema. */
  jsonSchema?: { name: string; schema: Record<string, unknown> };
  maxOutputTokens: number;
}

export interface ChatResponse {
  /** The reply's text (for structured output, the JSON). Empty when nothing usable came back. */
  text: string;
  /**
   * `end_turn`: finished normally; `max_tokens`: truncated; `refusal`: the model or the
   * provider's safety system declined; `other`: anything else (not usable).
   */
  stopReason: LlmStopReason;
  /** The model that produced the reply, as the provider reports it. */
  model: string;
}

/**
 * One provider's chat endpoint. Implementations throw `LlmError` (fixed messages, safe metadata)
 * for every failure to get a reply, and rethrow the caller's abort reason when `opts.signal`
 * aborts. They must not retry on their own (no quota spent on automatic retries).
 */
export interface ChatModel {
  /** `gemini`, `openai`, `anthropic`. */
  readonly provider: string;
  readonly model: string;
  complete(req: ChatRequest, opts?: LlmCallOptions): Promise<ChatResponse>;
}

const REWRITE_MAX_TOKENS = 4000;
const SUPPORT_MAX_TOKENS = 16_000;
/** Longest standalone query accepted from the rewrite. */
export const MAX_REWRITE_CHARS = 1000;
const MAX_ANSWER_SEGMENTS = 400;
const MAX_SEGMENT_CITATIONS = 20;

const supportOutput = z.object({
  verdicts: z.array(z.object({ id: z.number().int(), label: z.enum(SUPPORT_LABELS) })),
});

function parseJson(text: string): unknown {
  // Tolerate a Markdown code fence around the JSON (some models add one despite the schema).
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?```\s*$/, '');
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** Parses the checker's JSON; null when it is not valid JSON of the expected shape. */
export function parseSupportOutput(text: string): SupportCheckResult['verdicts'] {
  const parsed = supportOutput.safeParse(parseJson(text));
  return parsed.success ? parsed.data.verdicts : null;
}

const answerOutput = z.object({
  status: z.enum(['ANSWERED', 'PARTIAL', 'NOT_FOUND', 'CONFLICT']),
  answer: z
    .array(
      z.object({
        text: z.string(),
        citations: z
          .array(
            z.object({
              passage: z.number().int(),
              first_block: z.number().int(),
              last_block: z.number().int(),
            }),
          )
          .max(MAX_SEGMENT_CITATIONS),
      }),
    )
    .max(MAX_ANSWER_SEGMENTS),
  missing: z.array(z.string()),
});

/** Citation markers the model wrote itself; only validated citations become markers. */
const MODEL_MARKER = /\s?\[\d+\]/g;

/**
 * Turns the answer JSON into the reply shape the chat module parses (chat/parse.ts):
 * a `STATUS:` line, the answer text as segments each carrying ITS OWN citations, then `MISSING:`
 * lines. Returns null when the JSON does not satisfy the contract.
 *
 * A citation `{passage, first_block, last_block}` becomes a RawCitation for passage
 * `passage - 1` with the exclusive end `last_block + 1`. `citedText` is the cited blocks' text
 * taken from the passages sent (as Anthropic's API computed it server-side), and is empty for an
 * out-of-range pointer. Nothing is accepted here: chat/citations.ts validates every pointer
 * against the request's passages (source, index, range, text) and the support checker then
 * checks every sentence, so a fallback reply goes through exactly the same validation.
 */
export function parseAnswerOutput(
  text: string,
  passages: readonly Passage[],
): AnswerSegment[] | null {
  const parsed = answerOutput.safeParse(parseJson(text));
  if (!parsed.success) return null;
  const out = parsed.data;
  const segments: AnswerSegment[] = [{ text: `STATUS: ${out.status}\n`, citations: [] }];
  let previous = '\n';
  for (const seg of out.answer) {
    let body = seg.text.replace(MODEL_MARKER, '');
    if (body.trim().length === 0) continue;
    // Segments are sentences: keep the model's own whitespace, else separate them with a space.
    if (!/\s$/.test(previous) && !/^\s/.test(body)) body = ` ${body}`;
    previous = body;
    const citations: RawCitation[] = seg.citations.map((c) => {
      const index = c.passage - 1;
      const passage = index >= 0 ? passages[index] : undefined;
      const inRange =
        passage !== undefined &&
        c.first_block >= 0 &&
        c.last_block >= c.first_block &&
        c.last_block < passage.blocks.length;
      return {
        source: passage?.source ?? '',
        searchResultIndex: index,
        startBlockIndex: c.first_block,
        endBlockIndex: c.last_block + 1,
        citedText: inRange ? passage.blocks.slice(c.first_block, c.last_block + 1).join('') : '',
      };
    });
    segments.push({ text: body, citations });
  }
  const missing = out.missing
    .map((m) => m.replace(/\s+/g, ' ').trim())
    .filter((m) => m.length > 0)
    .map((m) => `- ${m}\n`)
    .join('');
  segments.push({ text: `\nMISSING:\n${missing}`, citations: [] });
  return segments;
}

/**
 * The LlmProvider every adapter shares: builds the requests from the shared prompts and parses
 * the replies with the shared parsers. Unusable replies are reported the same way for every
 * provider (null rewrite text, empty answer segments, null verdicts), and the chat module's
 * existing handling (retry once, refusal message, fail closed) applies unchanged.
 */
export class ContractLlmProvider implements LlmProvider {
  readonly provider: string;
  readonly model: string;

  constructor(
    private readonly chat: ChatModel,
    private readonly limits: { maxOutputTokens: number },
  ) {
    this.provider = chat.provider;
    this.model = chat.model;
  }

  async rewriteQuery(
    input: { history: readonly HistoryTurn[]; question: string },
    opts: LlmCallOptions = {},
  ): Promise<RewriteResult> {
    const res = await this.chat.complete(
      {
        operation: 'rewrite',
        system: REWRITE_SYSTEM_PROMPT,
        user: rewriteUserMessage(input.history, input.question),
        maxOutputTokens: REWRITE_MAX_TOKENS,
      },
      opts,
    );
    const text = res.text.trim().replace(/\s+/g, ' ');
    const usable =
      res.stopReason === 'end_turn' && text.length > 0 && text.length <= MAX_REWRITE_CHARS;
    return { text: usable ? text : null, stopReason: res.stopReason, provider: this.provider };
  }

  async generateAnswer(
    input: { passages: readonly Passage[]; question: string; standaloneQuery: string | null },
    opts: LlmCallOptions = {},
  ): Promise<GeneratedAnswer> {
    const res = await this.chat.complete(
      {
        operation: 'answer',
        system: ANSWER_SYSTEM_PROMPT,
        user: answerUserMessage(input.passages, input.question, input.standaloneQuery),
        jsonSchema: { name: 'answer', schema: ANSWER_OUTPUT_SCHEMA },
        maxOutputTokens: this.limits.maxOutputTokens,
      },
      opts,
    );
    // Only a complete reply is parsed; anything else leaves no segments (unusable reply).
    const segments =
      res.stopReason === 'end_turn' ? (parseAnswerOutput(res.text, input.passages) ?? []) : [];
    return { segments, stopReason: res.stopReason, model: res.model, provider: this.provider };
  }

  async checkSupport(
    input: { question: string; claims: readonly SupportClaim[] },
    opts: LlmCallOptions = {},
  ): Promise<SupportCheckResult> {
    const res = await this.chat.complete(
      {
        operation: 'support',
        system: SUPPORT_SYSTEM_PROMPT,
        user: supportUserMessage(input.question, input.claims),
        jsonSchema: { name: 'support_verdicts', schema: SUPPORT_OUTPUT_SCHEMA },
        maxOutputTokens: SUPPORT_MAX_TOKENS,
      },
      opts,
    );
    if (res.stopReason !== 'end_turn') {
      return { verdicts: null, stopReason: res.stopReason, provider: this.provider };
    }
    return {
      verdicts: parseSupportOutput(res.text),
      stopReason: res.stopReason,
      provider: this.provider,
    };
  }
}
