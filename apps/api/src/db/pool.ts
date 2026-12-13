import pg from 'pg';

export interface PoolOptions {
  max?: number;
  applicationName?: string;
  /**
   * Called when an IDLE pooled connection fails (for example the database restarts or terminates
   * it). pg-pool drops that connection and the next query opens a new one. Without a listener the
   * error is unhandled and the process exits, dumping the raw driver error to the log.
   */
  onIdleError?: (err: Error) => void;
}

/** Creates a pg pool. Callers own its lifetime and must call `end()`. */
export function createPool(connectionString: string, options: PoolOptions = {}): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    application_name: options.applicationName ?? 'rag-api',
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  pool.on('error', options.onIdleError ?? (() => undefined));
  return pool;
}
