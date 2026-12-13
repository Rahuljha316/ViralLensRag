import {
  askQuestionSchema,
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
const notFound = (): HttpError => new HttpError(404, 'not_found', 'Not found.');

/**
 * Conversations and questions (PLAN.md §12). Answers are returned whole once saved; progress
 * events (SSE) belong with the chat UI (M5).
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
      );
      const body: AskResponse = saved;
      res.status(201).json(body);
    } catch (err) {
      if (err instanceof ConversationNotFoundError) throw notFound();
      if (err instanceof ProviderUnavailableError) {
        // Stage plus safe provider metadata (provider, status, category, request id): never the
        // question, passages or provider response text.
        logger.warn(
          { stage: err.stage, err: safeError(err.providerError) },
          'provider unavailable; nothing saved',
        );
        res.set('Retry-After', '30');
        throw new HttpError(
          503,
          'provider_unavailable',
          'The answering service is temporarily unavailable. Your question was not saved; please try again.',
        );
      }
      if (abort.signal.aborted) {
        logger.info('question abandoned by the client; nothing saved');
        return;
      }
      throw err;
    } finally {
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
