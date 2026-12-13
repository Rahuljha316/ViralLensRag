// Real LLM provider smoke test (live). Not part of the test suite: it calls the paid/free-tier
// APIs with a few small requests.
//
//   1. Put keys in the repository's .env:  GEMINI_API_KEY=...   (OPENAI_API_KEY=... optional)
//   2. Run:                                 pnpm smoke:llm
//
// Each configured provider is called DIRECTLY (not through the fallback policy, so OpenAI is
// exercised even though Gemini works) for every operation, with fixed fictional content:
// query rewrite, a cited answer through the shared structured-output contract, and a support
// check. A provider without a key is skipped. Checks that each reply satisfies the contract and
// that the answer's citation points at the right passage blocks.
//
// Prints provider, model, stop reasons and pass/fail only: never the keys.
// Exit code 0 only if every check passed; 2 if GEMINI_API_KEY is not configured.
import { DEFAULT_GEMINI_MODEL, DEFAULT_OPENAI_MODEL, loadDotenv } from '../src/config/env.js';
import { parseAnswer } from '../src/modules/chat/parse.js';
import { buildContext } from '../src/modules/retrieval/context.js';
import type { RetrievedChunk } from '../src/modules/retrieval/search.js';
import { ContractLlmProvider, type ChatModel } from '../src/providers/llm/contract.js';
import { GeminiChatModel } from '../src/providers/llm/gemini.js';
import { OpenAiChatModel } from '../src/providers/llm/openai.js';
import { LlmError } from '../src/providers/llm/types.js';

loadDotenv();
const geminiKey = process.env.GEMINI_API_KEY ?? '';
const openaiKey = process.env.OPENAI_API_KEY ?? '';
if (!geminiKey) {
  console.error('GEMINI_API_KEY is not set (repository .env or environment). Nothing was sent.');
  process.exit(2);
}
const timeoutMs = 60_000;

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const chunk: RetrievedChunk = {
  chunkId: 'smoke-1',
  documentId: 'doc-smoke',
  versionId: 'ver-smoke',
  versionNo: 1,
  documentTitle: 'Smoke Test Handbook',
  kind: 'text',
  pageStart: 1,
  pageEnd: 1,
  rrfScore: 1,
  vectorRank: 1,
  similarity: 1,
  ftsRank: 1,
  ftsScore: 1,
};
const { passages } = buildContext(
  [chunk],
  new Map([
    [
      'smoke-1',
      [
        { index: 0, page: 1, text: 'The Zorblat office opens at 9 a.m. on weekdays.' },
        { index: 1, page: 1, text: 'Refund requests at Zorblat are processed within 14 days.' },
      ],
    ],
  ]),
  100_000,
);

async function smoke(chat: ChatModel): Promise<void> {
  console.log(`\n${chat.provider}: model ${chat.model}`);
  const llm = new ContractLlmProvider(chat, { maxOutputTokens: 4000 });
  try {
    const rw = await llm.rewriteQuery({
      history: [{ question: 'What does the Zorblat handbook say about refunds?', answer: null }],
      question: 'How long do they take?',
    });
    check('rewrite: usable standalone query', rw.text !== null, `stop ${rw.stopReason}`);

    const ans = await llm.generateAnswer({
      passages,
      question: 'How long does Zorblat take to process refund requests?',
      standaloneQuery: null,
    });
    const parsed = parseAnswer(ans.segments, passages);
    check(
      'answer: satisfies the structured-output contract',
      parsed !== null,
      `stop ${ans.stopReason}`,
    );
    check(
      'answer: status answered',
      parsed?.status === 'answered',
      parsed ? parsed.status : 'unparsed',
    );
    const cited = parsed?.citations.some((c) => c.blockStart === 1 && c.blockEnd === 1) ?? false;
    check(
      'answer: cites the refund block, and every citation is valid',
      cited && parsed?.invalidCitations === 0,
      `${parsed?.citations.length ?? 0} valid, ${parsed?.invalidCitations ?? 0} invalid`,
    );

    const sup = await llm.checkSupport({
      question: 'How long does Zorblat take to process refund requests?',
      claims: [
        {
          id: 1,
          text: 'Refund requests are processed within 14 days.',
          evidence: [{ title: 'Smoke Test Handbook', text: passages[0]?.blocks[1] ?? '' }],
        },
        {
          id: 2,
          text: 'Refunds are paid in gold coins.',
          evidence: [{ title: 'Smoke Test Handbook', text: passages[0]?.blocks[1] ?? '' }],
        },
      ],
    });
    const labels = new Map(sup.verdicts?.map((v) => [v.id, v.label]));
    check('support: satisfies the structured-output contract', sup.verdicts !== null);
    check(
      'support: supported / unsupported as expected',
      labels.get(1) === 'supported' && labels.get(2) === 'unsupported',
      `1=${labels.get(1) ?? '-'} 2=${labels.get(2) ?? '-'}`,
    );
  } catch (err) {
    const info =
      err instanceof LlmError
        ? `${err.provider ?? '?'} ${err.category} ${err.status ?? ''}`.trim()
        : (err as Error).name;
    check('provider call', false, info);
  }
}

await smoke(
  new GeminiChatModel({
    apiKey: geminiKey,
    model: process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
    timeoutMs,
  }),
);
if (openaiKey) {
  await smoke(
    new OpenAiChatModel({
      apiKey: openaiKey,
      model: process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
      timeoutMs,
    }),
  );
} else {
  console.log('\nopenai: OPENAI_API_KEY not set, skipped (fallback disabled)');
}

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
