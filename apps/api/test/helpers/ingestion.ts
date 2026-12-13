import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  PDFDocument,
  PDFHexString,
  PDFName,
  StandardFonts,
  TextRenderingMode,
  degrees,
  popGraphicsState,
  pushGraphicsState,
  setTextRenderingMode,
  type PDFFont,
  type PDFPage,
} from 'pdf-lib';
import { EmbeddingError, type EmbeddingProvider } from '../../src/providers/embedding/types.js';

export const FIXTURES_DIR = fileURLToPath(new URL('../fixtures/pdf/', import.meta.url));
export const BRIEF_PDF = fileURLToPath(
  new URL('../../../../ViralLens_Take-Home__Chat_With_Your_Documents.pdf', import.meta.url),
);

export function readFixture(name: string): Promise<Buffer> {
  return readFile(`${FIXTURES_DIR}${name}`);
}

export const SCAN_PNG = (): Promise<Buffer> => readFile(`${FIXTURES_DIR}src/scan-page.png`);

/** A deterministic unit vector derived from the text. */
export function fakeVector(text: string, dimensions = 1024): number[] {
  const out: number[] = [];
  let block = createHash('sha256').update(text).digest();
  while (out.length < dimensions) {
    for (const byte of block) out.push(byte / 255 - 0.5);
    block = createHash('sha256').update(block).digest();
  }
  const v = out.slice(0, dimensions);
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

/**
 * Test embedding provider: deterministic vectors, call log, and hooks to inject failures or to
 * pause between the call and its result (to observe the database mid-ingestion).
 */
export class FakeEmbedder implements EmbeddingProvider {
  readonly dimensions = 1024;
  calls: string[][] = [];
  /** Throw a transient error on the next N calls. */
  transientFailures = 0;
  /** Throw a non-transient (rejected) error on every call. */
  reject = false;
  /**
   * Throw the error a provider gives once its rate limit did not clear in time (HTTP 429, with
   * Retry-After `rateLimitRetryAfterMs`) on the next N calls.
   */
  rateLimitFailures = 0;
  rateLimitRetryAfterMs: number | undefined = undefined;
  /** Runs before each call returns. */
  beforeReturn: (() => Promise<void>) | null = null;

  constructor(readonly model = 'fake-embed-1') {}

  async embedDocuments(
    texts: readonly string[],
    opts: { signal?: AbortSignal | undefined; onBatch?: (() => void) | undefined } = {},
  ): Promise<number[][]> {
    opts.signal?.throwIfAborted();
    this.calls.push([...texts]);
    if (this.reject) throw new EmbeddingError('embedding provider returned HTTP 400', false, 400);
    if (this.transientFailures > 0) {
      this.transientFailures--;
      throw new EmbeddingError('embedding provider returned HTTP 503', true, 503);
    }
    if (this.rateLimitFailures > 0) {
      this.rateLimitFailures--;
      throw new EmbeddingError(
        'embedding provider returned HTTP 429',
        true,
        429,
        this.rateLimitRetryAfterMs,
      );
    }
    if (this.beforeReturn) await this.beforeReturn();
    return texts.map((t) => fakeVector(t));
  }

  /** Queries embedded so far. */
  queries: string[] = [];
  /** Vector to return for a query (by exact text); otherwise fakeVector(query). */
  queryVectors = new Map<string, number[]>();
  /** Vector for any query not in queryVectors (instead of fakeVector(query)). */
  defaultQueryVector: number[] | null = null;
  /** Throw a transient error on the next N query calls. */
  queryFailures = 0;

  embedQuery(text: string, opts: { signal?: AbortSignal | undefined } = {}): Promise<number[]> {
    opts.signal?.throwIfAborted();
    this.queries.push(text);
    if (this.queryFailures > 0) {
      this.queryFailures--;
      return Promise.reject(new EmbeddingError('embedding provider returned HTTP 503', true, 503));
    }
    return Promise.resolve(
      this.queryVectors.get(text) ?? this.defaultQueryVector ?? fakeVector(text),
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Synthetic PDFs (pdf-lib) for edge cases the Chrome fixtures cannot express.
// ---------------------------------------------------------------------------------------------

export interface TextSpec {
  text: string;
  x?: number;
  y: number;
  size?: number;
  rotate?: number;
  invisible?: boolean;
  bold?: boolean;
}

export interface PageSpec {
  texts?: TextSpec[];
  image?: boolean;
  size?: [number, number];
  rotate?: number;
}

export async function buildPdf(pages: PageSpec[]): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setProducer('rag-test');
  doc.setCreationDate(new Date(0));
  doc.setModificationDate(new Date(0));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const png = pages.some((p) => p.image) ? await doc.embedPng(await SCAN_PNG()) : null;
  for (const spec of pages) {
    const page = doc.addPage(spec.size ?? [612, 792]);
    if (spec.rotate) page.setRotation(degrees(spec.rotate));
    if (spec.image && png) page.drawImage(png, { x: 0, y: 0, width: 612, height: 792 });
    for (const t of spec.texts ?? []) drawText(page, t.bold ? bold : font, t);
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

function drawText(page: PDFPage, font: PDFFont, t: TextSpec): void {
  if (t.invisible)
    page.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible));
  page.drawText(t.text, {
    x: t.x ?? 72,
    y: t.y,
    size: t.size ?? 11,
    font,
    ...(t.rotate ? { rotate: degrees(t.rotate) } : {}),
  });
  if (t.invisible) page.pushOperators(popGraphicsState());
}

/** Lines of body text, top to bottom, 15 pt apart. */
export function lines(texts: string[], startY = 700, size = 11): TextSpec[] {
  return texts.map((text, i) => ({ text, y: startY - i * 15, size }));
}

/**
 * A PDF with a Standard security handler whose (random) user password is not empty, so a reader
 * cannot open it without a password.
 */
export async function buildEncryptedPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.addPage().drawText('secret', { x: 72, y: 700 });
  const ctx = doc.context;
  const hex = (n: number): PDFHexString => PDFHexString.of('ab'.repeat(n));
  const encrypt = ctx.obj({ Filter: 'Standard', V: 1, R: 2, Length: 40, P: -44 });
  encrypt.set(PDFName.of('O'), hex(32));
  encrypt.set(PDFName.of('U'), hex(32));
  ctx.trailerInfo.Encrypt = ctx.register(encrypt);
  ctx.trailerInfo.ID = ctx.obj([hex(16), hex(16)]);
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

export const PARAGRAPH =
  'The quarterly maintenance check covers the hull, the rigging and the engine. Technicians record every finding in the service log before the vessel is released.';
