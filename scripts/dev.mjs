/* global console, process */
// One-command local startup (`pnpm dev`):
//   1. create .env from .env.example if it is missing;
//   2. start the database container and wait until it is healthy;
//   3. apply migrations (as app_owner);
//   4. run the API, the worker and the web app together, with prefixed output.
// Ctrl+C (or any process exiting) stops all three. Reports missing provider keys by NAME only.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';

const isWindows = process.platform === 'win32';

function step(label, command, args) {
  console.log(`[dev] ${label}`);
  const r = spawnSync(command, args, { stdio: 'inherit', shell: isWindows });
  if (r.status !== 0) {
    console.error(`[dev] ${label} failed (exit ${r.status ?? 'signal'}).`);
    process.exit(r.status ?? 1);
  }
}

if (!existsSync('.env')) {
  copyFileSync('.env.example', '.env');
  console.log('[dev] Created .env from .env.example (local development defaults).');
}

// Read .env only to check which keys are present; values are never printed.
const env = { ...process.env };
process.loadEnvFile('.env');
const missing = ['VOYAGE_API_KEY', 'GEMINI_API_KEY'].filter((k) => !process.env[k]);
Object.assign(process.env, env);
if (missing.length) {
  console.error(
    `[dev] Set ${missing.join(' and ')} in .env first (the API and worker refuse to start without them).`,
  );
  process.exit(1);
}

step('starting PostgreSQL (docker compose)', 'docker', [
  'compose',
  '-f',
  'docker-compose.db.yml',
  'up',
  '-d',
  '--wait',
]);
step('applying migrations', 'pnpm', ['--filter', '@app/api', 'db:migrate']);

const webPort = process.env.WEB_PORT ?? '3000';
const services = [
  { name: 'api', args: ['--filter', '@app/api', 'start'] },
  { name: 'worker', args: ['--filter', '@app/api', 'start:worker'] },
  // WEB_PORT (default 3000) lets the app run beside another instance; then also set API_PORT,
  // API_URL and APP_ORIGINS to match (see README).
  { name: 'web', args: ['--filter', '@app/web', 'exec', 'next', 'dev', '--port', webPort] },
];

const children = [];
let stopping = false;

function stopAll(code) {
  if (stopping) return;
  stopping = true;
  for (const c of children) {
    if (c.exitCode !== null) continue;
    if (isWindows) spawnSync('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' });
    else {
      try {
        process.kill(-c.pid, 'SIGTERM'); // the whole process group (pnpm and its child)
      } catch {
        c.kill('SIGTERM');
      }
    }
  }
  process.exitCode = code;
}

function pipe(stream, name, out) {
  let buffered = '';
  stream.on('data', (chunk) => {
    buffered += chunk.toString();
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) out.write(`[${name}] ${line}\n`);
  });
}

for (const s of services) {
  const child = spawn('pnpm', s.args, {
    shell: isWindows,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !isWindows,
  });
  pipe(child.stdout, s.name, process.stdout);
  pipe(child.stderr, s.name, process.stderr);
  child.on('exit', (code) => {
    if (!stopping) {
      console.error(`[dev] ${s.name} exited (${code ?? 'signal'}); stopping the others.`);
      stopAll(code ?? 1);
    }
  });
  children.push(child);
}

console.log(`[dev] web app: http://localhost:${webPort}   (Ctrl+C stops everything)`);
process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));
