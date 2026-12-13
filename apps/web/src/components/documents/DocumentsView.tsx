'use client';

import {
  INGEST_ERROR_CODES,
  INGEST_ERROR_MESSAGES,
  documentListResponseSchema,
  skippedPagesWarning,
  uploadResponseSchema,
  type DocumentSummary,
  type IngestErrorCode,
} from '@app/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type ReactNode, type SubmitEvent } from 'react';
import { apiFetch, errorMessage } from '../../lib/api';

/**
 * Document list and upload (M2/M3 API): what is searchable, what is still processing, and why a
 * version failed. Replacement and deletion are M6.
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

function DocumentRow({ doc }: { doc: DocumentSummary }): ReactNode {
  const latest = doc.latestVersion;
  const current = doc.currentVersion;
  const skipped = current ? skippedPagesWarning(current.skippedPages) : null;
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
    if (!file) return;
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
          className="text-sm"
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
