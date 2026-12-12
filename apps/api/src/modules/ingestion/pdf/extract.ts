import { Worker } from 'node:worker_threads';
import { IngestError } from '../errors.js';

/** One text item: [str, a, b, c, d, e, f, width, height] (the text matrix and advance size). */
export type RawItem = [string, number, number, number, number, number, number, number, number];

/** Text drawn by the page's operators, as runs of [text, visible]. */
export type RawRun = [string, boolean];

export interface RawPage {
  /** 1-based PDF page index. */
  page: number;
  width: number;
  height: number;
  rotate: number;
  items: RawItem[];
  /** Null when no text on the page is drawn in an invisible rendering mode. */
  runs: RawRun[] | null;
  /** Number of image-drawing operators. */
  imageOps: number;
  /** The page could not be parsed. */
  error: boolean;
}

export interface RawDocument {
  numPages: number;
  pages: RawPage[];
}

export interface ExtractOptions {
  maxPages: number;
  /** Wall-clock limit for the whole extraction. */
  timeoutMs: number;
  /** V8 old-generation heap limit for the worker thread. */
  maxHeapMb: number;
  signal?: AbortSignal | undefined;
}

type WorkerReply =
  | { ok: true; numPages: number; pages: RawPage[] }
  | { ok: false; code: 'pdf_encrypted' | 'pdf_unreadable' | 'too_many_pages'; numPages?: number };

const WORKER_URL = new URL('./extractWorker.mjs', import.meta.url);

/**
 * Extracts raw page data from a PDF in a separate worker thread (PLAN.md §10 step 2), so a
 * malicious or pathological file cannot exhaust the job process: the thread has its own heap
 * limit and is terminated at the timeout. Terminal outcomes throw `IngestError`:
 *
 * - `pdf_encrypted`, `pdf_unreadable`, `too_many_pages` (reported by the worker);
 * - `pdf_too_complex` when the worker hits its heap limit or the timeout.
 *
 * An abort (the job lost its claim or the worker is stopping) rejects with the abort reason,
 * which is not an IngestError, so the job is retried rather than failed.
 */
export function extractPdf(data: Uint8Array, opts: ExtractOptions): Promise<RawDocument> {
  return new Promise<RawDocument>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(opts.signal.reason as Error);
      return;
    }
    const worker = new Worker(WORKER_URL, {
      resourceLimits: { maxOldGenerationSizeMb: opts.maxHeapMb, maxYoungGenerationSizeMb: 64 },
      stdout: true,
      stderr: true,
    });
    // pdfjs may print font warnings; they are discarded so document content never reaches logs.
    worker.stdout.resume();
    worker.stderr.resume();

    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => {
        reject(new IngestError('pdf_too_complex'));
      });
    }, opts.timeoutMs);
    const onAbort = (): void => {
      finish(() => {
        reject(opts.signal?.reason as Error);
      });
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    worker.once('message', (reply: WorkerReply) => {
      finish(() => {
        if (reply.ok) resolve({ numPages: reply.numPages, pages: reply.pages });
        else reject(new IngestError(reply.code, reply.numPages ?? null));
      });
    });
    worker.once('error', (err: Error & { code?: string }) => {
      finish(() => {
        reject(err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new IngestError('pdf_too_complex') : err);
      });
    });
    worker.once('exit', (code) => {
      finish(() => {
        reject(new Error(`PDF extraction worker exited with code ${code} before replying`));
      });
    });

    // Copy into a transferable buffer we own, so the caller's buffer stays valid.
    const copy = new Uint8Array(data);
    worker.postMessage({ data: copy, maxPages: opts.maxPages }, [copy.buffer]);
  });
}
