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

export type DocumentVersion = z.infer<typeof documentVersionSchema>;
export type DocumentSummary = z.infer<typeof documentSummarySchema>;
export type StorageUsage = z.infer<typeof storageUsageSchema>;
export type DocumentListResponse = z.infer<typeof documentListResponseSchema>;
export type UploadResponse = z.infer<typeof uploadResponseSchema>;
