// Unit tests for the error pg-boss is given to store when a job handler throws.
import { describe, expect, it } from 'vitest';
import { IngestError } from '../../src/modules/ingestion/errors.js';
import { JobFailure, persistSafely, toJobFailure } from '../../src/modules/jobs/failures.js';
import { EmbeddingError } from '../../src/providers/embedding/types.js';

const MARK = 'SENTINEL-JOB-FAILURE-unit-0f3c';

/** Own enumerable properties plus the ones serialize-error always reads. */
function stored(err: Error): string {
  return JSON.stringify({
    ...Object.fromEntries(Object.entries(err)),
    name: err.name,
    message: err.message,
    stack: err.stack,
    cause: err.cause,
  });
}

describe('JobFailure', () => {
  it('carries a safe headline, frames, code and summary, and no cause', () => {
    const original = Object.assign(new Error(MARK, { cause: new Error(MARK) }), {
      code: '22P02',
      severity: 'ERROR',
      detail: MARK,
      where: MARK,
    });
    const f = new JobFailure(original);
    expect(f.message).toBe('Error (database)');
    expect(f.code).toBe('22P02');
    expect(f.cause).toBeUndefined();
    expect(f.stack).toMatch(/^JobFailure: Error \(database\)\n {4}at /);
    expect(f.error).toMatchObject({ category: 'database', code: '22P02' });
    expect(f.error).not.toHaveProperty('stack');
    expect(stored(f)).not.toContain(MARK);
  });

  it('keeps fixed application messages and provider metadata', () => {
    const p = new JobFailure(
      Object.assign(new EmbeddingError('embedding provider returned HTTP 503', true, 503), {
        provider: 'voyage',
      }),
    );
    expect(p.message).toBe('embedding provider returned HTTP 503');
    expect(p.error).toMatchObject({
      provider: 'voyage',
      status: 503,
      providerCategory: 'server_error',
      transient: true,
    });
    const i = new JobFailure(new IngestError('pdf_too_complex'));
    expect(i).toMatchObject({ message: 'pdf_too_complex', code: 'pdf_too_complex' });
  });

  it('summarises thrown non-errors without stringifying them', () => {
    const f = toJobFailure({ body: MARK });
    expect(f.message).toBe('object (internal)');
    expect(stored(f)).not.toContain(MARK);
    expect(toJobFailure(f)).toBe(f);
  });

  it('persistSafely passes results through and converts throws', async () => {
    const ok = persistSafely<unknown>(() => Promise.resolve('done'));
    expect(await (ok([]) as Promise<unknown>)).toBe('done');
    const bad = persistSafely<unknown>(() => Promise.reject(new Error(MARK)));
    const err = await (bad([]) as Promise<unknown>).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JobFailure);
    expect(stored(err as Error)).not.toContain(MARK);
  });
});
