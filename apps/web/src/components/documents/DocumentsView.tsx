'use client';

import {
  INGEST_ERROR_CODES,
  INGEST_ERROR_MESSAGES,
  deleteDocumentResponseSchema,
  documentListResponseSchema,
  skippedPagesWarning,
  uploadResponseSchema,
  type DocumentSummary,
  type IngestErrorCode,
} from '@app/shared';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useRef, useState, type ReactNode, type SubmitEvent } from 'react';
import { apiFetch, errorMessage } from '../../lib/api';
import { DataUseNotice } from '../DataUseNotice';

/**
 * Document list, upload, replacement and deletion (M2/M3/M6 API): what is searchable, what is
 * still processing, and why a version failed.
 *
 * - Replace uploads a new version of a document. The current version stays searchable until the
 *   new one is ready; then answers that cited the old version are withdrawn.
 * - Delete removes the document, every version, its file and everything derived from it, and
 *   withdraws the answers that cited it. It asks for confirmation first.
 */

const STATUS_TEXT: Record<string, string> = {
  queued: 'Waiting to be processed',
  processing: 'Processing',
  ready: 'Ready',
  failed: 'Failed',
  cancelled: 'Cancelled',
  superseded: 'Replaced',
};

function failureText(code: string | null): string {
  return code && (INGEST_ERROR_CODES as readonly string[]).includes(code)
    ? INGEST_ERROR_MESSAGES[code as IngestErrorCode]
    : 'Processing failed.';
}

function formatBytes(n: number): string {
  return n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`;
}

/** After a deletion or replacement, document lists and conversations may have changed. */
async function refreshAfterChange(queryClient: QueryClient): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ['documents'] }),
    queryClient.invalidateQueries({ queryKey: ['conversations'] }),
    queryClient.invalidateQueries({ queryKey: ['conversation'] }),
  ]);
}

function DocumentRow({ doc }: { doc: DocumentSummary }): ReactNode {
  const queryClient = useQueryClient();
  const replaceRef = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState<'replacing' | 'deleting' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = doc.latestVersion;
  const current = doc.currentVersion;
  const skipped = current ? skippedPagesWarning(current.skippedPages) : null;

  async function onReplace(file: File | undefined): Promise<void> {
    if (!file) return;
    setError(null);
    setBusy('replacing');
    try {
      const form = new FormData();
      form.append('file', file);
      await apiFetch(
        `/api/documents/${encodeURIComponent(doc.id)}/versions`,
        uploadResponseSchema,
        {
          method: 'POST',
          body: form,
        },
      );
      await refreshAfterChange(queryClient);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      if (replaceRef.current) replaceRef.current.value = '';
      setBusy(null);
    }
  }

  async function onDelete(): Promise<void> {
    setError(null);
    setBusy('deleting');
    try {
      await apiFetch(`/api/documents/${encodeURIComponent(doc.id)}`, deleteDocumentResponseSchema, {
        method: 'DELETE',
      });
      await refreshAfterChange(queryClient);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(null);
    } finally {
      setConfirming(false);
    }
  }

  return (
    <li className="rounded-md border border-slate-200 bg-white p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium">{doc.title}</span>
        {latest && (
          <span className="text-sm text-slate-500">
            version {latest.versionNo} · {STATUS_TEXT[latest.status] ?? latest.status}
          </span>
        )}
      </div>
      {current && latest && current.id !== latest.id && (
        <p className="mt-1 text-sm text-slate-500">Version {current.versionNo} is searchable.</p>
      )}
      {latest?.status === 'failed' && (
        <p className="mt-1 text-sm text-rose-700">{failureText(latest.errorCode)}</p>
      )}
      {skipped && <p className="mt-1 text-sm text-amber-800">{skipped}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
        <input
          ref={replaceRef}
          type="file"
          accept="application/pdf,.pdf"
          className="hidden"
          aria-label={`New version of ${doc.title}`}
          onChange={(e) => void onReplace(e.target.files?.[0])}
        />
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => replaceRef.current?.click()}
          className="rounded-md border border-slate-300 px-2 py-1 hover:bg-slate-50 disabled:text-slate-400"
        >
          {busy === 'replacing' ? 'Uploading…' : 'Replace'}
        </button>
        {!confirming ? (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => {
              setConfirming(true);
            }}
            className="rounded-md border border-rose-300 px-2 py-1 text-rose-700 hover:bg-rose-50 disabled:text-slate-400"
          >
            {busy === 'deleting' ? 'Deleting…' : 'Delete'}
          </button>
        ) : (
          <span
            role="group"
            aria-label="Confirm deletion"
            className="flex flex-wrap items-center gap-2"
          >
            <span className="text-slate-700">
              Delete this document and every version? Answers that cited it will be withdrawn.
            </span>
            <button
              type="button"
              onClick={() => void onDelete()}
              className="rounded-md bg-rose-600 px-2 py-1 font-medium text-white hover:bg-rose-700"
            >
              Delete permanently
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirming(false);
              }}
              className="rounded-md border border-slate-300 px-2 py-1 hover:bg-slate-50"
            >
              Cancel
            </button>
          </span>
        )}
      </div>
      {error && (
        <p role="alert" className="mt-1 text-sm text-rose-700">
          {error}
        </p>
      )}
    </li>
  );
}

export function DocumentsView(): ReactNode {
  const queryClient = useQueryClient();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const list = useQuery({
    queryKey: ['documents'],
    queryFn: ({ signal }) => apiFetch('/api/documents', documentListResponseSchema, { signal }),
    // Poll while anything is still being processed.
    refetchInterval: (q) =>
      q.state.data?.documents.some(
        (d) => d.latestVersion?.status === 'queued' || d.latestVersion?.status === 'processing',
      )
        ? 3000
        : false,
  });

  async function onUpload(e: SubmitEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    const file = fileRef.current?.files?.[0];
    if (!file) {
      setUploadError('Choose a PDF file first.');
      return;
    }
    setUploadError(null);
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file);
      await apiFetch('/api/documents', uploadResponseSchema, { method: 'POST', body: form });
      if (fileRef.current) fileRef.current.value = '';
      await queryClient.invalidateQueries({ queryKey: ['documents'] });
    } catch (err) {
      setUploadError(errorMessage(err));
    } finally {
      setUploading(false);
    }
  }

  const usage = list.data?.usage;
  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6">
      <h1 className="text-xl font-semibold">Documents</h1>
      <form
        onSubmit={(e) => void onUpload(e)}
        className="flex flex-wrap items-center gap-3 rounded-md border border-slate-200 bg-white p-3"
      >
        <label htmlFor="file" className="text-sm font-medium">
          Upload a PDF
        </label>
        <input
          id="file"
          ref={fileRef}
          type="file"
          accept="application/pdf,.pdf"
          className="cursor-pointer text-sm text-slate-600 file:mr-3 file:cursor-pointer file:rounded-md file:border file:border-slate-300 file:bg-slate-50 file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-slate-700 hover:file:bg-slate-100"
        />
        <button
          type="submit"
          disabled={uploading}
          className="rounded-md bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-700 disabled:bg-slate-300"
        >
          {uploading ? 'Uploading…' : 'Upload'}
        </button>
        {uploadError && (
          <p role="alert" className="w-full text-sm text-rose-700">
            {uploadError}
          </p>
        )}
        <DataUseNotice className="w-full" />
      </form>
      {list.isPending && <p role="status">Loading documents…</p>}
      {list.isError && (
        <p role="alert" className="text-sm text-rose-700">
          {errorMessage(list.error)}
        </p>
      )}
      {usage && (
        <p className="text-sm text-slate-500">
          {usage.documentCount} of {usage.maxDocuments} documents ·{' '}
          {formatBytes(usage.storageBytes)} of {formatBytes(usage.maxStorageBytes)}
        </p>
      )}
      {list.data?.documents.length === 0 && (
        <p className="text-slate-500">No documents yet. Upload a PDF to start asking questions.</p>
      )}
      <ul className="space-y-2">
        {list.data?.documents.map((d) => (
          <DocumentRow key={d.id} doc={d} />
        ))}
      </ul>
    </div>
  );
}
