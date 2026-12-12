import pg from 'pg';

export interface PoolOptions {
  max?: number;
  applicationName?: string;
}

/** Creates a pg pool. Callers own its lifetime and must call `end()`. */
export function createPool(connectionString: string, options: PoolOptions = {}): pg.Pool {
  return new pg.Pool({
    connectionString,
    max: options.max ?? 10,
    application_name: options.applicationName ?? 'rag-api',
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
}
