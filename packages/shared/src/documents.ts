import { z } from 'zod';

export const VERSION_STATUSES = [
  'queued',
  'processing',
  'ready',
  'superseded',
  'failed',
  'cancelled',
] as const;
export type VersionStatus = (typeof VERSION_STATUSES)[number];

/** Optional title sent with an upload. Matches the `documents.title` CHECK (1..500). */
export const documentTitleSchema = z.string().trim().min(1).max(500);

/** Multipart text fields accepted with an upload (the file itself is the `file` part). */
export const uploadFieldsSchema = z.strictObject({
  title: documentTitleSchema.optional(),
});

export const documentVersionSchema = z.object({
  id: z.uuid(),
  versionNo: z.number().int().positive(),
  filename: z.string(),
  sizeBytes: z.number().int().positive(),
  pageCount: z.number().int().nonnegative().nullable(),
  status: z.enum(VERSION_STATUSES),
  errorCode: z.string().nullable(),
  skippedPages: z.array(z.number().int()),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const documentSummarySchema = z.object({
  id: z.uuid(),
  title: z.string(),
  createdAt: z.string(),
  /** The searchable version (null until the first version has been processed). */
  currentVersion: documentVersionSchema.nullable(),
  /** The newest version, whatever its status: shows processing progress and failures. */
  latestVersion: documentVersionSchema.nullable(),
});

export const storageUsageSchema = z.object({
  documentCount: z.number().int().nonnegative(),
  maxDocuments: z.number().int().positive(),
  /** Logical usage: sizes of queued, processing and ready versions (PLAN.md §9). */
  storageBytes: z.number().int().nonnegative(),
  maxStorageBytes: z.number().int().positive(),
});

export const documentListResponseSchema = z.object({
  documents: z.array(documentSummarySchema),
  usage: storageUsageSchema,
});

export const uploadResponseSchema = z.object({
  document: documentSummarySchema,
  version: documentVersionSchema,
});

/** DELETE /api/documents/:id (M6): how many messages were redacted. */
export const deleteDocumentResponseSchema = z.object({
  redactedAnswers: z.number().int().min(0),
  redactedQuestions: z.number().int().min(0),
});

export type DeleteDocumentResponse = z.infer<typeof deleteDocumentResponseSchema>;
export type DocumentVersion = z.infer<typeof documentVersionSchema>;
export type DocumentSummary = z.infer<typeof documentSummarySchema>;
export type StorageUsage = z.infer<typeof storageUsageSchema>;
export type DocumentListResponse = z.infer<typeof documentListResponseSchema>;
export type UploadResponse = z.infer<typeof uploadResponseSchema>;

/**
 * Why a version failed (`document_versions.error_code`, PLAN.md §10). Every code is terminal for
 * that version: the file is deleted and a new upload is needed.
 */
export const INGEST_ERROR_CODES = [
  /** The stored original is gone. */
  'file_missing',
  /** The stored original cannot be read or does not match the upload. */
  'file_unreadable',
  'pdf_encrypted',
  'pdf_unreadable',
  'too_many_pages',
  /** Extraction exceeded its time or memory limit. */
  'pdf_too_complex',
  /** Entirely scanned: image-only pages and no text pages (D14). */
  'no_text_layer',
  /** No text pages and no image pages. */
  'no_text',
  /** The embedding provider rejected the content. */
  'embedding_rejected',
  /** Processing kept failing after every retry. */
  'processing_failed',
] as const;
export type IngestErrorCode = (typeof INGEST_ERROR_CODES)[number];

export const INGEST_ERROR_MESSAGES: Record<IngestErrorCode, string> = {
  file_missing: 'The uploaded file could not be found. Please upload it again.',
  file_unreadable: 'The uploaded file could not be read. Please upload it again.',
  pdf_encrypted: 'This PDF is password-protected. Remove the password and upload it again.',
  pdf_unreadable: 'This file could not be read as a PDF. It may be damaged.',
  too_many_pages: 'This PDF has more pages than the limit allows.',
  pdf_too_complex: 'This PDF took too long or too much memory to process.',
  no_text_layer:
    "This PDF appears to be scanned images only. Text recognition (OCR) isn't supported yet.",
  no_text: 'This PDF contains no text.',
  embedding_rejected: 'This document could not be indexed.',
  processing_failed: 'Processing failed repeatedly. Please try uploading again later.',
};

/** Collapses sorted page numbers into ranges: [3, 7, 8, 9] -> "3, 7–9". */
export function formatPageRanges(pages: readonly number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === (sorted[j] ?? 0) + 1) j++;
    parts.push(i === j ? `${sorted[i]}` : `${sorted[i]}–${sorted[j]}`);
    i = j + 1;
  }
  return parts.join(', ');
}

/** The mixed-PDF warning (D14), or null when no page was skipped. */
export function skippedPagesWarning(pages: readonly number[]): string | null {
  if (pages.length === 0) return null;
  const noun = pages.length === 1 ? 'Page' : 'Pages';
  const verb = pages.length === 1 ? 'contains' : 'contain';
  return `${noun} ${formatPageRanges(pages)} ${verb} no extractable text (possibly scanned) and ${pages.length === 1 ? 'is' : 'are'} not searchable.`;
}
