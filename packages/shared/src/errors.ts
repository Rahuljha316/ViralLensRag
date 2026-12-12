import { z } from 'zod';

export const API_ERROR_CODES = [
  'bad_request',
  'validation_failed',
  'unauthenticated',
  'invalid_credentials',
  'email_taken',
  'forbidden_origin',
  'not_found',
  'payload_too_large',
  'unsupported_media_type',
  'invalid_file',
  'document_limit_reached',
  'storage_quota_exceeded',
  'upload_timeout',
  'rate_limited',
  'provider_unavailable',
  'internal_error',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** Every API error response has this shape. Messages are fixed strings, never echoed input. */
export const apiErrorSchema = z.object({
  error: z.object({
    code: z.enum(API_ERROR_CODES),
    message: z.string(),
    fields: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
});

export type ApiError = z.infer<typeof apiErrorSchema>;
