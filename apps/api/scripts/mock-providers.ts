// Local stand-in for the AI providers, for offline Docker and adapter tests. Nothing it receives
// leaves the machine, and it never calls a real provider. It speaks just enough of each API for
// this app's clients:
//
//   POST /voyage/v1/embeddings                          Voyage AI embeddings
//   POST /gemini/<version>/models/<model>:generateContent Google Gemini
//   POST /openai/v1/chat/completions                    OpenAI Chat Completions
//   POST /anthropic/v1/messages                         Anthropic Messages
//   GET  /health, GET /stats (request counts per provider)
//
// Point the app at it with VOYAGE_BASE_URL=http://<host>:<port>/voyage/v1,
// GEMINI_BASE_URL=http://<host>:<port>/gemini, OPENAI_BASE_URL=http://<host>:<port>/openai/v1,
// ANTHROPIC_BASE_URL=http://<host>:<port>/anthropic (see docker-compose.mock.yml).
//
// Embeddings are deterministic hashed bags of words, so a question shares dimensions with the
// passages that contain its words. The "model" answers with the single passage block that shares
// the most words with the question, cited exactly; the support check labels a claim supported
// when every word of it appears in its cited excerpts. Requests are recognised by the tags of the
// app's prompts (prompts.ts). MOCK_FAIL_PROVIDERS=gemini,openai makes those providers answer
// HTTP 503, to exercise LLM_FALLBACK_PROVIDER.
//
// Run: node --import tsx scripts/mock-providers.ts   (MOCK_PROVIDERS_PORT, default 8080)
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';

const DIMENSIONS = 1024;
const STOPWORDS = new Set(
  'the a an and or of to in on for is are was were be by with as at from that this it its what which who how when does did do'.split(
    ' ',
  ),
);

export function tokens(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (t) => t.length > 1 && !STOPWORDS.has(t),
  );
}

function hash(token: string): number {
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function embed(text: string, dimensions = DIMENSIONS): number[] {
  const v = new Array<number>(dimensions).fill(0);
  for (const t of tokens(text)) {
    const i = hash(t) % dimensions;
    v[i] = (v[i] ?? 0) + 1;
  }
  // A constant component keeps every vector non-zero (and every pair's similarity defined).
  v[0] = (v[0] ?? 0) + 0.01;
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map((x) => x / norm);
}

const unescape = (s: string): string => s.replace(/‹/g, '<').replace(/›/g, '>');

/** The answer JSON for an answer request (prompts.ts answerUserMessage). */
export function mockAnswer(user: string): string {
  const question = /^Question: (.*)$/m.exec(user)?.[1] ?? '';
  const standalone = /^\(This is a follow-up\. Standalone form: (.*)\)$/m.exec(user)?.[1] ?? '';
  const wanted = new Set(tokens(`${question} ${standalone}`));
  let best: { passage: number; block: number; text: string; score: number } | null = null;
  for (const p of user.matchAll(/<passage id="(\d+)"[^>]*>\n([\s\S]*?)\n<\/passage>/g)) {
    for (const b of (p[2] ?? '').matchAll(/<block n="(\d+)">([\s\S]*?)<\/block>/g)) {
      const text = b[2] ?? '';
      const words = new Set(tokens(text));
      const score = [...wanted].filter((w) => words.has(w)).length;
      if (score > 0 && (!best || score > best.score)) {
        best = { passage: Number(p[1]), block: Number(b[1]), text, score };
      }
    }
  }
  if (!best) {
    return JSON.stringify({ status: 'NOT_FOUND', answer: [], missing: [unescape(question)] });
  }
  return JSON.stringify({
    status: 'ANSWERED',
    answer: [
      {
        text: unescape(best.text),
        citations: [{ passage: best.passage, first_block: best.block, last_block: best.block }],
      },
    ],
    missing: [],
  });
}

/** The verdict JSON for a support-check request (prompts.ts supportUserMessage). */
export function mockSupport(user: string): string {
  const verdicts = [
    ...user.matchAll(/<claim id="(\d+)">\n<text>([\s\S]*?)<\/text>\n([\s\S]*?)\n<\/claim>/g),
  ].map((c) => {
    const excerpts = c[3] ?? '';
    const evidence = new Set(tokens(excerpts.replace(/<excerpt[^>]*>/g, ' ')));
    const words = tokens(c[2] ?? '');
    const label =
      words.length === 0 || excerpts === '<no_excerpts/>'
        ? 'non_factual'
        : words.every((w) => evidence.has(w))
          ? 'supported'
          : 'unsupported';
    return { id: Number(c[1]), label };
  });
  return JSON.stringify({ verdicts });
}

/** The reply text for any LLM request, by the prompt it carries. */
export function mockReply(user: string): string {
  if (user.includes('<passages>')) return mockAnswer(user);
  if (user.includes('<claims>')) return mockSupport(user);
  // Query rewrite: the follow-up question is already standalone here.
  return unescape(/<follow_up_question>\n([\s\S]*?)\n<\/follow_up_question>/.exec(user)?.[1] ?? '');
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

type Json = Record<string, unknown>;

function geminiUserText(body: Json): string {
  const contents = (body.contents ?? []) as { parts?: { text?: string }[] }[];
  return contents
    .flatMap((c) => c.parts ?? [])
    .map((p) => p.text ?? '')
    .join('\n');
}

function messagesUserText(body: Json): string {
  const messages = (body.messages ?? []) as { role: string; content: unknown }[];
  return messages
    .filter((m) => m.role === 'user')
    .map((m) =>
      typeof m.content === 'string'
        ? m.content
        : (m.content as { text?: string }[]).map((b) => b.text ?? '').join(''),
    )
    .join('\n');
}

export interface MockProviderStats {
  /** Requests answered, by provider. */
  calls: Record<'voyage' | 'gemini' | 'openai' | 'anthropic', number>;
}

/** The mock server (not listening yet). `failing`: providers that answer HTTP 503. */
export function createMockProviderServer(failing: ReadonlySet<string> = new Set()): {
  server: Server;
  stats: MockProviderStats;
} {
  const stats: MockProviderStats = { calls: { voyage: 0, gemini: 0, openai: 0, anthropic: 0 } };
  /** The response to one request: [HTTP status, JSON body]. */
  const handle = async (req: IncomingMessage): Promise<[number, unknown]> => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (req.method === 'GET' && path === '/health') return [200, { ok: true }];
    // Request counts only (never request content), so a test can see which provider answered.
    if (req.method === 'GET' && path === '/stats') return [200, stats];
    if (req.method !== 'POST') return [404, { error: 'not found' }];
    const provider = path.split('/')[1] ?? '';
    if (failing.has(provider)) return [503, { error: { message: 'mock outage' } }];
    const body = await readJson(req);

    if (path === '/voyage/v1/embeddings') {
      stats.calls.voyage++;
      const input = body.input as string[];
      const dims = Number(body.output_dimension ?? DIMENSIONS);
      return [
        200,
        {
          object: 'list',
          data: input.map((text, index) => ({
            object: 'embedding',
            embedding: embed(text, dims),
            index,
          })),
          model: body.model,
          usage: { total_tokens: input.join(' ').length },
        },
      ];
    }
    if (/^\/gemini\/v1(beta)?\/models\/[^/]+:generateContent$/.test(path)) {
      stats.calls.gemini++;
      return [
        200,
        {
          candidates: [
            {
              content: { role: 'model', parts: [{ text: mockReply(geminiUserText(body)) }] },
              finishReason: 'STOP',
              index: 0,
            },
          ],
          modelVersion: 'mock-gemini',
        },
      ];
    }
    if (path === '/openai/v1/chat/completions') {
      stats.calls.openai++;
      return [
        200,
        {
          id: 'chatcmpl-mock',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'mock-openai',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: mockReply(messagesUserText(body)),
                refusal: null,
              },
              finish_reason: 'stop',
            },
          ],
        },
      ];
    }
    if (path === '/anthropic/v1/messages') {
      stats.calls.anthropic++;
      return [
        200,
        {
          id: 'msg_mock',
          type: 'message',
          role: 'assistant',
          model: 'mock-anthropic',
          content: [{ type: 'text', text: mockReply(messagesUserText(body)) }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      ];
    }
    return [404, { error: 'not found' }];
  };
  const server = createServer((req, res) => {
    handle(req).then(
      ([status, body]) => {
        send(res, status, body);
      },
      () => {
        send(res, 400, { error: 'bad request' });
      },
    );
  });
  return { server, stats };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.MOCK_PROVIDERS_PORT ?? 8080);
  const failing = new Set(
    (process.env.MOCK_FAIL_PROVIDERS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const { server } = createMockProviderServer(failing);
  server.listen(port, '0.0.0.0', () => {
    console.log(
      `[mock-providers] listening on ${port}; failing: ${[...failing].join(',') || 'none'}`,
    );
  });
  const stop = (): void => {
    server.close(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
