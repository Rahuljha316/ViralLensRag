import {
  askQuestionSchema,
  type ApiError,
  type AskProgressEvent,
  type AskStage,
  type AskResponse,
  type Conversation,
  type ConversationListResponse,
} from '@app/shared';
import { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { Pool } from 'pg';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { AppConfig } from '../../config/appConfig.js';
import { HttpError, sendError } from '../../http/errors.js';
import { safeError } from '../../logging/safeError.js';
import type { EmbeddingProvider } from '../../providers/embedding/types.js';
import type { LlmProvider } from '../../providers/llm/types.js';
import { getAuth, requireAuth } from '../auth/middleware.js';
import { ConversationNotFoundError, ProviderUnavailableError, answerQuestion } from './answer.js';
import { getConversation, listConversations, listMessages } from './repository.js';

export interface ChatRouterDeps {
  pool: Pool;
  config: AppConfig;
  embedder: EmbeddingProvider;
  llm: LlmProvider;
  logger: Logger;
}

const idSchema = z.uuid();
const HEARTBEAT_MS = 15_000;

function wantsEventStream(req: Request): boolean {
  return (req.get('accept') ?? '').toLowerCase().includes('text/event-stream');
}

/**
 * Server-sent events for one question (PLAN.md §12 step 9). Opened lazily on the first progress
 * event, which comes after the conversation was found, so a 404 (and any validation or rate-limit
 * error) is still an ordinary JSON response. Events:
 *   progress  { stage }                      stage names only, never answer text
 *   answer    AskResponse                    once, after support checking and saving
 *   error     { error: { code, message } }   once, fixed messages; nothing was saved
 */
class AskEventStream {
  started = false;
  private heartbeat: NodeJS.Timeout | null = null;

  constructor(private readonly res: Response) {}

  private open(): void {
    if (this.started) return;
    this.started = true;
    this.res.status(200);
    this.res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      // no-transform: compression middleware (in a proxy) must not buffer the stream.
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
    });
    this.res.flushHeaders();
    this.heartbeat = setInterval(() => {
      this.res.write(': keep-alive\n\n');
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private send(event: string, data: unknown): void {
    this.open();
    // JSON never contains a raw newline, so one data line is always enough.
    this.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  progress(stage: AskStage): void {
    const body: AskProgressEvent = { stage };
    this.send('progress', body);
  }

  answer(body: AskResponse): void {
    this.send('answer', body);
    this.close();
  }

  error(err: HttpError): void {
    const body: ApiError = { error: { code: err.code, message: err.message } };
    this.send('error', body);
    this.close();
  }

  stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  close(): void {
    this.stopHeartbeat();
    if (this.started && !this.res.writableEnded) this.res.end();
  }
}
const notFound = (): HttpError => new HttpError(404, 'not_found', 'Not found.');

/**
 * Conversations and questions (PLAN.md §12). An answer is returned only once it has been
 * support-checked and saved: as one JSON body (201), or, with `Accept: text/event-stream`, as
 * progress events followed by the same body (AskEventStream).
 *
 * POST /api/conversations                  { question } → new conversation with its first answer
 * POST /api/conversations/:id/messages     { question } → next answer in a conversation
 * GET  /api/conversations                  → the caller's conversations
 * GET  /api/conversations/:id              → one conversation with messages and citations
 */
export function chatRouter({ pool, config, embedder, llm, logger }: ChatRouterDeps): Router {
  const router = Router();
  const auth = requireAuth(pool, config);
  const limits = config.chat;

  const askLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: limits.rateLimitPerHour,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    // Behind requireAuth: counted per user.
    keyGenerator: (req) => getAuth(req).userId,
    handler: (_req, res) => {
      sendError(res, 429, 'rate_limited', 'Too many questions. Please try again later.');
    },
  });

  function parseQuestion(req: Request): string {
    const parsed = askQuestionSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new HttpError(
        400,
        'validation_failed',
        'The request is invalid.',
        parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      );
    }
    if (Array.from(parsed.data.question).length > limits.maxQuestionChars) {
      throw new HttpError(400, 'validation_failed', 'The request is invalid.', [
        { path: 'question', message: `Too long: at most ${limits.maxQuestionChars} characters.` },
      ]);
    }
    return parsed.data.question;
  }

  async function ask(req: Request, res: Response, conversationId: string | null): Promise<void> {
    const ctx = getAuth(req);
    const question = parseQuestion(req);
    const stream = wantsEventStream(req) ? new AskEventStream(res) : null;
    // Stop paying for provider calls when the client has gone; nothing is saved then.
    const abort = new AbortController();
    const onClose = (): void => {
      if (!res.writableFinished) abort.abort(new Error('client disconnected'));
    };
    res.once('close', onClose);
    try {
      const saved = await answerQuestion(
        { embedder, llm, config: limits, logger, withUser: (fn) => ctx.withUser(fn) },
        { conversationId, question },
        abort.signal,
        stream
          ? (stage) => {
              stream.progress(stage);
            }
          : undefined,
      );
      const body: AskResponse = saved;
      if (stream) stream.answer(body);
      else res.status(201).json(body);
    } catch (err) {
      if (abort.signal.aborted) {
        logger.info('question abandoned by the client; nothing saved');
        stream?.close();
        return;
      }
      let httpError: HttpError;
      if (err instanceof ConversationNotFoundError) {
        httpError = notFound();
      } else if (err instanceof ProviderUnavailableError) {
        // Stage plus safe provider metadata (provider, status, category, request id): never the
        // question, passages or provider response text.
        logger.warn(
          { stage: err.stage, err: safeError(err.providerError) },
          'provider unavailable; nothing saved',
        );
        if (!stream?.started) res.set('Retry-After', '30');
        httpError = new HttpError(
          503,
          'provider_unavailable',
          'The answering service is temporarily unavailable. Your question was not saved; please try again.',
        );
      } else if (stream?.started) {
        // Too late for an HTTP error: the error handler's job (a safe log) is done here and the
        // stream ends with a fixed error event.
        logger.error({ err: safeError(err) }, 'unhandled error while answering');
        httpError = new HttpError(500, 'internal_error', 'Something went wrong.');
      } else {
        throw err;
      }
      if (stream?.started) stream.error(httpError);
      else throw httpError;
    } finally {
      stream?.stopHeartbeat();
      res.off('close', onClose);
    }
  }

  router.get('/', auth, async (req: Request, res: Response) => {
    const body: ConversationListResponse = {
      conversations: await getAuth(req).withUser((tx) => listConversations(tx)),
    };
    res.status(200).json(body);
  });

  router.post('/', auth, askLimiter, async (req: Request, res: Response) => {
    await ask(req, res, null);
  });

  router.get('/:conversationId', auth, async (req: Request, res: Response) => {
    const id = idSchema.safeParse(req.params.conversationId);
    if (!id.success) throw notFound();
    const body = await getAuth(req).withUser(async (tx): Promise<Conversation | null> => {
      const conv = await getConversation(tx, id.data);
      return conv ? { ...conv, messages: await listMessages(tx, id.data) } : null;
    });
    if (!body) throw notFound();
    res.status(200).json(body);
  });

  router.post(
    '/:conversationId/messages',
    auth,
    askLimiter,
    async (req: Request, res: Response) => {
      const id = idSchema.safeParse(req.params.conversationId);
      // A malformed id names no conversation the user has: 404, same as someone else's.
      if (!id.success) throw notFound();
      await ask(req, res, id.data);
    },
  );

  return router;
}
