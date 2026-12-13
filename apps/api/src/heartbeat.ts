import { rm, writeFile } from 'node:fs/promises';
import type { Logger } from 'pino';

export const HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * Liveness signal for a container health check: rewrites `file` with the current time every
 * 15 seconds while the process's event loop is running. The health check treats a file older
 * than a minute (or a missing one) as unhealthy. `stop` removes the file.
 */
export function startHeartbeat(
  file: string,
  logger: Logger,
  intervalMs: number = HEARTBEAT_INTERVAL_MS,
): { stop(): void } {
  const beat = (): void => {
    writeFile(file, new Date().toISOString()).catch(() => {
      logger.warn('worker heartbeat file could not be written');
    });
  };
  beat();
  const timer = setInterval(beat, intervalMs);
  timer.unref();
  return {
    stop() {
      clearInterval(timer);
      void rm(file, { force: true });
    },
  };
}
