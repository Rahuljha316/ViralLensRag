// An idle pooled connection that fails (database restart, `docker compose restart`) must not
// crash the API or the worker with an unhandled 'error' event.
import { describe, expect, it, vi } from 'vitest';
import { createPool } from '../../src/db/pool.js';

const URL = 'postgres://nobody:unused@127.0.0.1:1/none';

describe('createPool idle-connection errors', () => {
  it('reports them to onIdleError instead of throwing', async () => {
    const onIdleError = vi.fn();
    const pool = createPool(URL, { onIdleError });
    const err = new Error('terminating connection due to administrator command');
    expect(() => pool.emit('error', err)).not.toThrow();
    expect(onIdleError).toHaveBeenCalledWith(err);
    await pool.end();
  });

  it('ignores them when no handler is given', async () => {
    const pool = createPool(URL);
    expect(() => pool.emit('error', new Error('connection lost'))).not.toThrow();
    await pool.end();
  });
});
