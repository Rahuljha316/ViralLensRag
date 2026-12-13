// Real LLM provider smoke test (live). Not part of the test suite: it calls the provider APIs
// with a few tiny, fixed, fictional requests.
//
//   1. Put the key of the provider to test in the repository's .env (GEMINI_API_KEY,
//      OPENAI_API_KEY or ANTHROPIC_API_KEY).
//   2. Run:  pnpm smoke:llm                            (LLM_PROVIDER, default Gemini; 3 requests)
//            pnpm smoke:llm -- --minimal               (1 request)
//            pnpm smoke:llm -- --dry-run               (no requests)
//            pnpm smoke:llm -- --provider=anthropic    (another provider, explicitly)
//
// ONLY THE CONFIGURED PROVIDER BY DEFAULT. Any other provider is called only when named with
// --provider=..., even if its key is set or it is the configured fallback (llm-smoke-options.ts).
//
// A selected provider is called DIRECTLY (not through the fallback policy) for each operation:
// query rewrite, a cited answer through the shared structured-output contract, and a support
// check (--minimal: the answer only, which is enough to validate the real SDK, the JSON response
// schema and citation mapping). Checks that each reply satisfies the contract and that the
// answer's citation points at the right passage block. The adapters disable SDK retries, so each
// operation is exactly one HTTP request.
//
// Prints provider, model, stop reasons and pass/fail only: never the keys.
// Exit code 0 only if every check passed; 2 if a selected provider has no key or the options
// are invalid.
import {
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_OPENAI_MODEL,
  LLM_API_KEY_VARS,
  loadDotenv,
} from '../src/config/env.js';
import { parseAnswer } from '../src/modules/chat/parse.js';
import { buildContext } from '../src/modules/retrieval/context.js';
import type { RetrievedChunk } from '../src/modules/retrieval/search.js';
import type { ChatModel } from '../src/providers/llm/contract.js';
import {
  ANSWER_OUTPUT_SCHEMA,
  ANSWER_SYSTEM_PROMPT,
  REWRITE_SYSTEM_PROMPT,
  SUPPORT_OUTPUT_SCHEMA,
  SUPPORT_SYSTEM_PROMPT,
  answerUserMessage,
  rewriteUserMessage,
  supportUserMessage,
} from '../src/providers/llm/prompts.js';
import type { HistoryTurn, SupportClaim } from '../src/providers/llm/types.js';
import {
  SMOKE_EXPECTED_OUTPUT_TOKENS,
  SMOKE_OUTPUT_CAPS,
  SMOKE_PROVIDERS,
  SMOKE_USAGE,
  SmokeArgsError,
  estimateTokens,
  parseSmokeArgs,
  type SmokeOperation,
  type SmokeOptions,
  type SmokeProvider,
} from './llm-smoke-options.js';

loadDotenv();
let options: SmokeOptions;
try {
  options = parseSmokeArgs(process.argv.slice(2), process.env.LLM_PROVIDER);
} catch (err) {
  if (!(err instanceof SmokeArgsError)) throw err;
  console.error(`${err.message}\n\n${SMOKE_USAGE}`);
  process.exit(2);
}

// --- fixed, fictional inputs -----------------------------------------------------------------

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
const QUESTION = 'How long does Zorblat take to process refund requests?';
const REWRITE_HISTORY: HistoryTurn[] = [
  { question: 'What does the Zorblat handbook say about refunds?', answer: null },
];
const REWRITE_QUESTION = 'How long do they take?';
const evidence = [{ title: 'Smoke Test Handbook', text: passages[0]?.blocks[1] ?? '' }];
const CLAIMS: SupportClaim[] = [
  { id: 1, text: 'Refund requests are processed within 14 days.', evidence },
  { id: 2, text: 'Refunds are paid in gold coins.', evidence },
];

/** Characters of each request's input as sent: system prompt, user message, JSON schema. */
const INPUT_CHARS: Record<SmokeOperation, number> = {
  rewrite:
    REWRITE_SYSTEM_PROMPT.length + rewriteUserMessage(REWRITE_HISTORY, REWRITE_QUESTION).length,
  answer:
    ANSWER_SYSTEM_PROMPT.length +
    answerUserMessage(passages, QUESTION, null).length +
    JSON.stringify(ANSWER_OUTPUT_SCHEMA).length,
  support:
    SUPPORT_SYSTEM_PROMPT.length +
    supportUserMessage(QUESTION, CLAIMS).length +
    JSON.stringify(SUPPORT_OUTPUT_SCHEMA).length,
};

// --- plan ------------------------------------------------------------------------------------

const keys: Record<SmokeProvider, string> = {
  gemini: process.env.GEMINI_API_KEY ?? '',
  openai: process.env.OPENAI_API_KEY ?? '',
  anthropic: process.env.ANTHROPIC_API_KEY ?? '',
};
const models: Record<SmokeProvider, string> = {
  gemini: process.env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
  openai: process.env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
  anthropic: process.env.ANTHROPIC_MODEL || DEFAULT_ANTHROPIC_MODEL,
};

console.log('Request plan (one HTTP request per operation; SDK retries are disabled):');
let totalIn = 0;
let totalOut = 0;
for (const provider of options.providers) {
  for (const op of options.operations) {
    const inTok = estimateTokens(INPUT_CHARS[op]);
    const outTok = SMOKE_EXPECTED_OUTPUT_TOKENS[op];
    totalIn += inTok;
    totalOut += outTok;
    console.log(
      `  ${provider}/${models[provider]}  ${op.padEnd(7)}  ~${inTok} input tokens, ` +
        `~${outTok} output tokens (cap ${SMOKE_OUTPUT_CAPS[op]})`,
    );
  }
}
const requests = options.providers.length * options.operations.length;
console.log(
  `  total: ${requests} request(s), ~${totalIn} input + ~${totalOut} output tokens` +
    ' (plus any model thinking tokens)',
);
for (const other of SMOKE_PROVIDERS) {
  if (!options.providers.includes(other)) {
    console.log(`  ${other}: not selected, never called (use --provider=${other})`);
  }
}

if (options.dryRun) {
  console.log('\nDry run: nothing was sent.');
  process.exit(0);
}

for (const provider of options.providers) {
  if (!keys[provider]) {
    const name = LLM_API_KEY_VARS[provider];
    console.error(`${name} is not set (repository .env or environment). Nothing was sent.`);
    process.exit(2);
  }
}

// --- live checks (SDK modules load only past this point) -------------------------------------

const { ContractLlmProvider } = await import('../src/providers/llm/contract.js');
const { GeminiChatModel } = await import('../src/providers/llm/gemini.js');
const { OpenAiChatModel } = await import('../src/providers/llm/openai.js');
const { AnthropicChatModel } = await import('../src/providers/llm/anthropic.js');
const { LlmError } = await import('../src/providers/llm/types.js');
const timeoutMs = 60_000;

let failures = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

async function smoke(chat: ChatModel, operations: readonly SmokeOperation[]): Promise<void> {
  console.log(`\n${chat.provider}: model ${chat.model}`);
  const llm = new ContractLlmProvider(chat, { maxOutputTokens: SMOKE_OUTPUT_CAPS.answer });
  try {
    if (operations.includes('rewrite')) {
      const rw = await llm.rewriteQuery({ history: REWRITE_HISTORY, question: REWRITE_QUESTION });
      check('rewrite: usable standalone query', rw.text !== null, `stop ${rw.stopReason}`);
    }

    if (operations.includes('answer')) {
      const ans = await llm.generateAnswer({ passages, question: QUESTION, standaloneQuery: null });
      const parsed = parseAnswer(ans.segments, passages);
      check(
        'answer: satisfies the structured-output contract',
        parsed !== null,
        `stop ${ans.stopReason}, model ${ans.model}`,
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
    }

    if (operations.includes('support')) {
      const sup = await llm.checkSupport({ question: QUESTION, claims: CLAIMS });
      const labels = new Map(sup.verdicts?.map((v) => [v.id, v.label]));
      check('support: satisfies the structured-output contract', sup.verdicts !== null);
      check(
        'support: supported / unsupported as expected',
        labels.get(1) === 'supported' && labels.get(2) === 'unsupported',
        `1=${labels.get(1) ?? '-'} 2=${labels.get(2) ?? '-'}`,
      );
    }
  } catch (err) {
    const info =
      err instanceof LlmError
        ? `${err.provider ?? '?'} ${err.category} ${err.status ?? ''}`.trim()
        : (err as Error).name;
    check('provider call', false, info);
  }
}

for (const provider of options.providers) {
  const settings = { apiKey: keys[provider], model: models[provider], timeoutMs };
  const chat: ChatModel =
    provider === 'gemini'
      ? new GeminiChatModel(settings)
      : provider === 'openai'
        ? new OpenAiChatModel(settings)
        : new AnthropicChatModel(settings);
  await smoke(chat, options.operations);
}

console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
