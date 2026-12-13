import type { ChatModel, ChatRequest, ChatResponse } from '../src/providers/llm/contract.js';
import type { LlmCallOptions } from '../src/providers/llm/types.js';
import type { EmbeddingProvider } from '../src/providers/embedding/types.js';
import { charsToTokens } from '../scripts/eval-options.js';

/**
 * Request accounting for the live evaluation: wraps the real provider endpoints and counts what
 * is actually sent. Counts only (characters, not content); nothing is logged.
 */

interface OpStats {
  requests: number;
  failures: number;
  inputChars: number;
  outputChars: number;
}

export class CountingChatModel implements ChatModel {
  readonly provider: string;
  readonly model: string;
  readonly stats = new Map<string, OpStats>();

  constructor(private readonly inner: ChatModel) {
    this.provider = inner.provider;
    this.model = inner.model;
  }

  async complete(req: ChatRequest, opts?: LlmCallOptions): Promise<ChatResponse> {
    const s = this.stats.get(req.operation) ?? {
      requests: 0,
      failures: 0,
      inputChars: 0,
      outputChars: 0,
    };
    this.stats.set(req.operation, s);
    s.requests++;
    s.inputChars += req.system.length + req.user.length;
    try {
      const res = await this.inner.complete(req, opts);
      s.outputChars += res.text.length;
      return res;
    } catch (err) {
      s.failures++;
      throw err;
    }
  }

  lines(): string[] {
    return [...this.stats.entries()].map(
      ([op, s]) =>
        `${this.provider} ${op}: ${s.requests} requests (${s.failures} failed), ~${charsToTokens(s.inputChars)} input / ~${charsToTokens(s.outputChars)} visible output tokens`,
    );
  }
}

export class CountingEmbedder implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  documentCalls = 0;
  documentTexts = 0;
  documentChars = 0;
  queries = 0;
  queryChars = 0;

  constructor(private readonly inner: EmbeddingProvider) {
    this.model = inner.model;
    this.dimensions = inner.dimensions;
  }

  embedDocuments(
    texts: readonly string[],
    opts?: { signal?: AbortSignal | undefined },
  ): Promise<number[][]> {
    this.documentCalls++;
    this.documentTexts += texts.length;
    this.documentChars += texts.reduce((n, t) => n + t.length, 0);
    return this.inner.embedDocuments(texts, opts);
  }

  embedQuery(text: string, opts?: { signal?: AbortSignal | undefined }): Promise<number[]> {
    this.queries++;
    this.queryChars += text.length;
    return this.inner.embedQuery(text, opts);
  }

  lines(): string[] {
    return [
      `voyage documents: ${this.documentCalls} ingest calls, ${this.documentTexts} chunks, ~${charsToTokens(this.documentChars)} tokens`,
      `voyage queries: ${this.queries} requests, ~${charsToTokens(this.queryChars)} tokens`,
    ];
  }
}
