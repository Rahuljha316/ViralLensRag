/* global process */
// Runs the real supervisor (from scripts/dev.mjs) over the tree fixture, wired to Ctrl+C the same
// way `pnpm dev` is. The test starts this in a console of its own and sends it a real Ctrl+C.
// Writes harness.txt (its PID), then result.json when it has stopped everything.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSupervisor } from '../../dev.mjs';

const [dir] = process.argv.slice(2);
const here = path.dirname(fileURLToPath(import.meta.url));
const quiet = { write() {} };
const supervisor = createSupervisor({
  services: [{ name: 'tree', command: 'node', args: [path.join(here, 'tree-root.mjs'), dir] }],
  stdout: quiet,
  stderr: quiet,
  log: () => {},
});
let signalled = false;
process.on('SIGINT', () => {
  signalled = true;
  void supervisor.stop(0);
});
supervisor.start();
writeFileSync(path.join(dir, 'harness.txt'), String(process.pid));
const result = await supervisor.done;
writeFileSync(path.join(dir, 'result.json'), JSON.stringify({ ...result, signalled }));
process.exit(0);
