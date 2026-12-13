import { EnvError } from '../config/env.js';
import { UnsafeRuntimeRoleError } from '../db/roleCheck.js';
import { HttpError } from '../http/errors.js';
import { IngestError } from '../modules/ingestion/errors.js';
import { EmbeddingError } from '../providers/embedding/types.js';
import type { ProviderErrorCategory } from '../providers/errors.js';
import { LlmError } from '../providers/llm/types.js';
import { ObjectTooLargeError } from '../storage/StorageAdapter.js';

/**
 * Error summaries that are safe to log (PLAN.md §13: no prompts, passages, answers, questions,
 * request bodies or keys in logs).
 *
 * An error's message is untrusted by default: provider SDK errors embed response bodies (which can
 * quote the prompt), PostgreSQL messages quote input values ("invalid input syntax for type uuid:
 * "…""), JSON parse errors quote the text they failed on, and `cause` chains carry all of that
 * along. So a summary keeps only structured metadata (class name, category, codes, HTTP status,
 * schema identifiers, stack frames) and includes the message solely for the application's own
 * error classes, whose messages are fixed strings by contract. Arbitrary enumerable properties
 * (SDK `error` bodies, `headers`, pg `detail`/`where`/`hint`/`parameters`, request objects) are
 * never copied.
 */
export type ErrorCategory =
  | 'provider'
  | 'database'
  | 'system'
  | 'aborted'
  | 'http'
  | 'ingest'
  | 'storage'
  | 'config'
  | 'internal';

export interface SafeErrorInfo {
  /** Constructor name (`Error`, `TypeError`, `LlmError`, `DatabaseError`, …). */
  type: string;
  category: ErrorCategory;
  /** Only for application errors with fixed messages. */
  message?: string;
  /** SQLSTATE, errno code (`ENOENT`) or ingestion failure code. */
  code?: string;
  status?: number;
  provider?: string;
  providerCategory?: ProviderErrorCategory;
  transient?: boolean;
  /** Provider request id, for support tickets. */
  requestId?: string;
  syscall?: string;
  /** PostgreSQL schema identifiers (never row values). */
  db?: { routine?: string; schema?: string; table?: string; column?: string; constraint?: string };
  /** Stack frames only: the first line of `err.stack` repeats the message and is dropped. */
  stack?: string;
  cause?: SafeErrorInfo;
  aggregateCount?: number;
}

/** Application errors whose messages are fixed strings or built from non-user data. */
const FIXED_MESSAGE_ERRORS: readonly (abstract new (...args: never[]) => Error)[] = [
  HttpError,
  LlmError,
  EmbeddingError,
  IngestError,
  ObjectTooLargeError,
  EnvError,
  UnsafeRuntimeRoleError,
];

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;
const ERRNO_CODE = /^E[A-Z0-9_]{1,40}$/;
const MAX_FRAMES = 15;
const MAX_CAUSE_DEPTH = 3;

/** Objects this module produced, so serializing twice is harmless. */
const produced = new WeakSet<object>();

function str(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

function frames(stack: unknown): string | undefined {
  if (typeof stack !== 'string') return undefined;
  const lines = stack
    .split('\n')
    .filter((l) => /^\s+at /.test(l))
    .slice(0, MAX_FRAMES)
    .map((l) => l.trim());
  return lines.length ? lines.join('\n') : undefined;
}

function typeName(err: Error): string {
  const ctor = (err as { constructor?: { name?: unknown } }).constructor;
  const name = typeof ctor?.name === 'string' && ctor.name ? ctor.name : err.name;
  return str(name, SAFE_ID) ?? 'Error';
}

function isPgError(e: Record<string, unknown>): boolean {
  return (
    typeof e.code === 'string' &&
    SQLSTATE.test(e.code) &&
    (typeof e.severity === 'string' || typeof e.routine === 'string')
  );
}

function summarize(err: unknown, depth: number): SafeErrorInfo {
  if (!(err instanceof Error)) {
    // Thrown non-errors are never stringified: they could be anything, including request data.
    const info: SafeErrorInfo = {
      type: err === null ? 'null' : typeof err,
      category: 'internal',
    };
    return info;
  }
  const e = err as unknown as Record<string, unknown>;
  const info: SafeErrorInfo = { type: typeName(err), category: 'internal' };
  const fixed = FIXED_MESSAGE_ERRORS.some((cls) => err instanceof cls);
  if (fixed) info.message = err.message;

  if (err instanceof LlmError || err instanceof EmbeddingError) {
    info.category = 'provider';
    info.provider = err.provider ?? (err instanceof LlmError ? 'llm' : 'embedding');
    info.providerCategory = err.category;
    info.transient = err.transient;
    if (err.status !== undefined) info.status = err.status;
    const requestId = err instanceof LlmError ? str(err.requestId, SAFE_ID) : undefined;
    if (requestId) info.requestId = requestId;
  } else if (err instanceof HttpError) {
    info.category = 'http';
    info.status = err.status;
    info.code = err.code;
  } else if (err instanceof IngestError) {
    info.category = 'ingest';
    info.code = err.code;
  } else if (err instanceof ObjectTooLargeError) {
    info.category = 'storage';
  } else if (err instanceof EnvError || err instanceof UnsafeRuntimeRoleError) {
    info.category = 'config';
  } else if (err.name === 'AbortError' || err.name === 'TimeoutError') {
    info.category = 'aborted';
  } else if (isPgError(e)) {
    info.category = 'database';
    info.code = e.code as string;
    const db: NonNullable<SafeErrorInfo['db']> = {};
    for (const k of ['routine', 'schema', 'table', 'column', 'constraint'] as const) {
      const v = str(e[k], SAFE_ID);
      if (v) db[k] = v;
    }
    if (Object.keys(db).length) info.db = db;
  } else if (str(e.code, ERRNO_CODE) && (typeof e.syscall === 'string' || 'errno' in e)) {
    info.category = 'system';
    info.code = e.code as string;
    const syscall = str(e.syscall, SAFE_ID);
    if (syscall) info.syscall = syscall;
  } else {
    // Unknown errors, including raw SDK errors if one ever escapes its adapter: the HTTP status
    // and a code are kept when they look like identifiers, never the message or body.
    if (typeof e.status === 'number' && Number.isInteger(e.status)) info.status = e.status;
    const code = str(e.code, SAFE_ID);
    if (code) info.code = code;
  }

  const stack = frames(err.stack);
  if (stack) info.stack = stack;
  if (Array.isArray(e.errors)) info.aggregateCount = e.errors.length;
  if (err.cause !== undefined && depth < MAX_CAUSE_DEPTH) {
    info.cause = summarize(err.cause, depth + 1);
  }
  return info;
}

/**
 * A log-safe summary of any thrown value. Accepts what pino-http passes to an `err` serializer
 * (a std-serialized object whose `raw` holds the original) and is idempotent.
 */
export function safeError(err: unknown): SafeErrorInfo {
  if (typeof err === 'object' && err !== null && produced.has(err)) return err as SafeErrorInfo;
  let target = err;
  if (!(err instanceof Error) && typeof err === 'object' && err !== null) {
    const raw = (err as { raw?: unknown }).raw;
    if (raw instanceof Error) target = raw;
  }
  const info = summarize(target, 0);
  produced.add(info);
  return info;
}

/**
 * The message of a startup failure written for operators (environment validation lists variable
 * names and problems, never values; the role check names roles and catalog objects), or null.
 */
export function startupErrorMessage(err: unknown): string | null {
  return err instanceof EnvError || err instanceof UnsafeRuntimeRoleError ? err.message : null;
}
