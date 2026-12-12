import { z } from 'zod';

/** Upper bound of the question schema; the API also applies its configured (lower) limit. */
export const MAX_QUESTION_CHARS = 8000;

export const askQuestionSchema = z.strictObject({
  question: z.string().trim().min(1).max(MAX_QUESTION_CHARS),
});
export type AskQuestionRequest = z.infer<typeof askQuestionSchema>;

export const MESSAGE_OUTCOMES = [
  'answered',
  'partial',
  'not_found',
  'conflict',
  'error',
  'redacted',
] as const;
export type MessageOutcome = (typeof MESSAGE_OUTCOMES)[number];

/** One source of an answer: citation `ordinal` is the `[n]` marker in the message content. */
export const citationSchema = z.object({
  ordinal: z.number().int().positive(),
  documentId: z.uuid(),
  versionId: z.uuid(),
  chunkId: z.uuid(),
  documentTitle: z.string(),
  versionNo: z.number().int().positive(),
  pageStart: z.number().int().positive(),
  pageEnd: z.number().int().positive(),
  /** The cited sentences or table rows, exactly as stored for the chunk. */
  quotedText: z.string(),
});

export const messageSchema = z.object({
  id: z.uuid(),
  role: z.enum(['user', 'assistant']),
  content: z.string(),
  outcome: z.enum(MESSAGE_OUTCOMES).nullable(),
  redactionReason: z.enum(['source_deleted', 'source_replaced']).nullable(),
  missingInfo: z.array(z.string()),
  citations: z.array(citationSchema),
  createdAt: z.string(),
});

export const conversationSummarySchema = z.object({
  id: z.uuid(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const conversationSchema = conversationSummarySchema.extend({
  messages: z.array(messageSchema),
});

/** Response to a question: the saved question and the saved answer. */
export const askResponseSchema = z.object({
  conversation: conversationSummarySchema,
  question: messageSchema,
  answer: messageSchema,
});

export const conversationListResponseSchema = z.object({
  conversations: z.array(conversationSummarySchema),
});

export type Citation = z.infer<typeof citationSchema>;
export type Message = z.infer<typeof messageSchema>;
export type ConversationSummary = z.infer<typeof conversationSummarySchema>;
export type Conversation = z.infer<typeof conversationSchema>;
export type AskResponse = z.infer<typeof askResponseSchema>;
export type ConversationListResponse = z.infer<typeof conversationListResponseSchema>;
