/* global console, process, setTimeout, clearTimeout, setInterval, clearInterval */
// One-command local startup (`pnpm dev`):
//   1. create .env from .env.example if it is missing;
//   2. check that the web and API ports are free (and that no other Next.js dev server is running
//      for apps/web) BEFORE anything is started; if not, name the process and stop;
//   3. start the database container and wait until it is healthy;
//   4. apply migrations (as app_owner);
//   5. run the API, the worker and the web app together, with prefixed output.
// Ctrl+C (or any service exiting) stops all three, including every process they started.
// Reports missing provider keys by NAME only. Never stops a process it did not start.
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const isWindows = process.platform === 'win32';
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------------------------
// Port checks (run before Docker; they only look, they never stop anything)
// ---------------------------------------------------------------------------------------------

/**
 * Try to bind `port` on `host` the way a server would, then release it at once.
 * `host` undefined means Node's default (all interfaces, IPv6 dual-stack), which is what
 * `next dev` uses. Resolves to null when the port is free, or to the error code.
 */
export function bindError(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err) => resolve(err.code ?? 'ERROR'));
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(null)));
  });
}

/** checks: [{ name, port, hosts: [host|undefined, ...] }] → the ones that cannot be bound. */
export async function findBusyPorts(checks) {
  const busy = [];
  for (const c of checks) {
    for (const host of c.hosts) {
      const code = await bindError(c.port, host);
      // EAFNOSUPPORT/EADDRNOTAVAIL: this machine has no such interface (e.g. IPv6 disabled);
      // the service would fall back the same way, so that is not a conflict.
      if (code && code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL') {
        busy.push({ name: c.name, port: c.port, host: host ?? '*', code });
        break;
      }
    }
  }
  return busy;
}

function normalizePath(s) {
  return s.replaceAll('\\', '/').toLowerCase();
}

/** Whether a command line refers to a file inside this checkout. */
export function isInRepo(commandLine, root = REPO_ROOT) {
  if (!commandLine) return false;
  return normalizePath(commandLine).includes(`${normalizePath(root).replace(/\/$/, '')}/`);
}

const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];

/**
 * For each PID: the process and its ancestors (stopping at an exited parent, or at a "parent"
 * that started after its child, i.e. a reused PID). Windows: PowerShell/CIM; elsewhere: ps.
 * Returns [{ pid, chain: [{ pid, name, commandLine, exited }] }]. Best effort: [] on failure.
 */
export function describeProcesses(pids) {
  if (!pids.length) return [];
  if (isWindows) {
    const script = `
$ErrorActionPreference = 'SilentlyContinue'
$out = foreach ($id in @(${pids.map(Number).join(',')})) {
  $chain = @(); $cur = $id; $childStart = $null
  while ($cur -and $cur -ne 0 -and $chain.Count -lt 12) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$cur"
    if (-not $p -or ($childStart -and $p.CreationDate -gt $childStart)) {
      $chain += [pscustomobject]@{ pid = [int]$cur; name = $null; commandLine = $null; exited = $true }
      break
    }
    $chain += [pscustomobject]@{ pid = [int]$p.ProcessId; name = $p.Name; commandLine = $p.CommandLine; exited = $false }
    $childStart = $p.CreationDate; $cur = $p.ParentProcessId
  }
  [pscustomobject]@{ pid = [int]$id; chain = @($chain) }
}
ConvertTo-Json -InputObject @($out) -Depth 5 -Compress`;
    const r = spawnSync('powershell.exe', [...PS_ARGS, script], {
      encoding: 'utf8',
      windowsHide: true,
    });
    try {
      const parsed = JSON.parse(r.stdout.trim() || '[]');
      return (Array.isArray(parsed) ? parsed : [parsed]).map((o) => ({
        pid: o.pid,
        chain: Array.isArray(o.chain) ? o.chain : [o.chain],
      }));
    } catch {
      return [];
    }
  }
  return pids.map((pid) => {
    const chain = [];
    let cur = pid;
    while (cur > 1 && chain.length < 12) {
      const r = spawnSync('ps', ['-o', 'ppid=,comm=,args=', '-p', String(cur)], {
        encoding: 'utf8',
      });
      const line = (r.stdout ?? '').trim();
      if (r.status !== 0 || !line) {
        chain.push({ pid: cur, name: null, commandLine: null, exited: true });
        break;
      }
      const m = /^(\d+)\s+(\S+)\s+(.*)$/.exec(line);
      if (!m) break;
      chain.push({ pid: cur, name: path.basename(m[2]), commandLine: m[3], exited: false });
      cur = Number(m[1]);
    }
    return { pid, chain };
  });
}

/** PIDs listening on a TCP port. Best effort: [] if the OS tools are unavailable. */
export function findListeningPids(port) {
  if (isWindows) {
    const r = spawnSync(
      'powershell.exe',
      [
        ...PS_ARGS,
        `Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique`,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    return parsePidList(r.stdout);
  }
  const r = spawnSync('lsof', ['-nP', `-iTCP:${Number(port)}`, '-sTCP:LISTEN', '-t'], {
    encoding: 'utf8',
  });
  return parsePidList(r.stdout);
}

function parsePidList(text) {
  return [
    ...new Set(
      (text ?? '')
        .split(/\s+/)
        .map(Number)
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  ];
}

/**
 * The process to stop so the whole leftover tree goes: the top-most running ancestor that is
 * still part of this checkout. Null when the owner is not part of this project.
 */
export function stopTarget(chain) {
  if (!chain[0] || chain[0].exited || !isInRepo(chain[0].commandLine)) return null;
  let target = chain[0];
  for (const p of chain.slice(1)) {
    if (p.exited || !isInRepo(p.commandLine)) break;
    target = p;
  }
  return target;
}

function stopCommand(pid) {
  return isWindows ? `taskkill /PID ${pid} /T /F` : `kill ${pid}`;
}

function shorten(s, max = 240) {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * The text shown when startup is refused. Only processes that belong to this checkout have their
 * command line printed (another program's command line could contain anything).
 * conflicts: [{ what, owners: [{ pid, chain }] }]
 */
export function formatConflicts(conflicts) {
  const lines = [];
  for (const c of conflicts) {
    lines.push(`[dev] ${c.what}`);
    if (!c.owners.length) {
      lines.push('[dev]   (could not identify the process holding it)');
      continue;
    }
    for (const o of c.owners) {
      const self = o.chain[0];
      const target = stopTarget(o.chain);
      if (!target) {
        lines.push(
          `[dev]   PID ${o.pid} ${self?.name ?? '(unknown program)'}: not part of this project.` +
            ' Stop it yourself if you are sure, or run this app on other ports.',
        );
        continue;
      }
      lines.push(`[dev]   PID ${o.pid} ${self.name ?? ''}, a process of this project:`);
      lines.push(`[dev]     ${shorten(self.commandLine)}`);
      if (target.pid !== o.pid) {
        lines.push(`[dev]     started by PID ${target.pid}: ${shorten(target.commandLine)}`);
      }
      const top = o.chain[o.chain.indexOf(target) + 1];
      if (!top || top.exited) {
        lines.push(
          '[dev]     Its launcher has exited, so it is probably left over from an earlier run.',
        );
      }
      lines.push(`[dev]     To stop it and everything it started:  ${stopCommand(target.pid)}`);
    }
  }
  lines.push(
    '[dev] Nothing was started, and no process was stopped. Free the port(s) above, or run on',
    '[dev] other ports (WEB_PORT, API_PORT, API_URL, APP_ORIGINS: see the README).',
  );
  return lines;
}

/** Next.js 16 records the dev server that holds apps/web/.next/dev/lock. */
export function readNextDevLock(webDir = path.join(REPO_ROOT, 'apps', 'web')) {
  try {
    const info = JSON.parse(readFileSync(path.join(webDir, '.next', 'dev', 'lock'), 'utf8'));
    return Number.isInteger(info.pid) ? { pid: info.pid, port: info.port } : null;
  } catch {
    return null;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/** Every reason the app cannot start, with the processes responsible. [] means go ahead. */
const LLM_KEY_VARS = {
  gemini: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
};

/**
 * Keys the API and worker need for this configuration, as apps/api/src/config/env.ts requires
 * them: VOYAGE_API_KEY always, the key of LLM_PROVIDER (default gemini), and the key of
 * LLM_FALLBACK_PROVIDER only when one is set. An unknown provider name is left for the API to
 * report. Returns the missing variable names, never values.
 */
export function missingProviderKeys(env) {
  const needed = ['VOYAGE_API_KEY'];
  const primary = env.LLM_PROVIDER || 'gemini';
  if (LLM_KEY_VARS[primary]) needed.push(LLM_KEY_VARS[primary]);
  const fallback = env.LLM_FALLBACK_PROVIDER;
  if (fallback && fallback !== primary && LLM_KEY_VARS[fallback]) {
    needed.push(LLM_KEY_VARS[fallback]);
  }
  return needed.filter((k) => !env[k]);
}

export async function preflight({ webPort, apiPort, apiHost, webDir }) {
  const busy = await findBusyPorts([
    // `next dev` listens on all interfaces; the browser uses localhost, so 127.0.0.1 must be free too.
    { name: 'web', port: webPort, hosts: [undefined, '127.0.0.1'] },
    { name: 'api', port: apiPort, hosts: [apiHost] },
  ]);
  const conflicts = busy.map((b) => ({
    what: `Port ${b.port} (${b.name}) is already in use (${b.code} on ${b.host}).`,
    owners: describeProcesses(findListeningPids(b.port)),
  }));

  // Next.js allows one dev server per directory, whatever its port.
  const lock = readNextDevLock(webDir);
  const shown = new Set(conflicts.flatMap((c) => c.owners.map((o) => o.pid)));
  if (lock && !shown.has(lock.pid) && isAlive(lock.pid)) {
    const owners = describeProcesses([lock.pid]);
    // Only a live Next.js process of this checkout holds the lock; a reused PID does not.
    if (owners[0] && stopTarget(owners[0].chain)) {
      conflicts.push({
        what: `Another Next.js dev server for apps/web is running (port ${lock.port ?? '?'}); Next.js allows one per folder.`,
        owners,
      });
    }
  }
  return conflicts;
}

// ---------------------------------------------------------------------------------------------
// Process supervision
// ---------------------------------------------------------------------------------------------
// On Windows each service is a chain: cmd.exe → pnpm → cmd.exe → tsx/next → the server. Ctrl+C
// reaches every process in the console at once; the wrappers exit immediately while a server
// doing a graceful shutdown (closing keep-alive connections, draining a queue) can linger.
// `taskkill /T` walks the tree from a live root only, so once a wrapper has exited, the server
// below it is unreachable and is left running. Windows keeps each process's parent PID even
// after the parent exits, so we take snapshots of the process table while everything runs,
// remember every descendant (PID + start time, to guard against PID reuse), and on stop kill
// each one that is still running. Elsewhere each service runs in its own process group.

/** "pid ppid createdMs" lines → Map<pid, { ppid, created }>. */
export function parseProcessTable(text) {
  const table = new Map();
  for (const line of text.split(/\r?\n/)) {
    const [pid, ppid, created] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isFinite(created)) {
      table.set(pid, { ppid, created });
    }
  }
  return table;
}

const TABLE_SCRIPT = `Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } }`;

/** Snapshot of every process (Windows only). Resolves to null if it could not be taken. */
export function readProcessTable() {
  return new Promise((resolve) => {
    let out = '';
    // (Not detached: PowerShell without a console does not finish. A snapshot cut short by
    // Ctrl+C just resolves to null; stop() takes a fresh one after the Ctrl+C.)
    const ps = spawn('powershell.exe', [...PS_ARGS, TABLE_SCRIPT], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const timer = setTimeout(() => ps.kill(), 20_000);
    ps.stdout.on('data', (d) => (out += d));
    ps.on('error', () => resolve(null));
    ps.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && out ? parseProcessTable(out) : null);
    });
  });
}

/** Whether table entry `p` is still the process recorded as `k` (and not a reused PID). */
function isSameProcess(k, p) {
  if (!p) return false;
  // A root we spawned has a start time known only to within a window until first seen; once
  // seen gone, its PID is never trusted again.
  if (k.approx) return k.goneAt === null && p.created >= k.created && p.created <= k.latest;
  return p.created === k.created;
}

/**
 * Add to `known` (Map<pid, { created, goneAt, approx, latest }>) every process in `table`
 * descended from a known one. A child must have started after its parent and, if the parent has
 * since exited, before we saw it gone; anything else has a reused PID as its parent.
 */
export function trackTree(known, table, now) {
  for (const [pid, k] of known) {
    const p = table.get(pid);
    if (isSameProcess(k, p)) {
      if (k.approx) {
        k.created = p.created; // now we know its exact start time
        k.approx = false;
      }
    } else if (k.goneAt === null) {
      k.goneAt = now;
    }
  }
  for (let added = true; added;) {
    added = false;
    for (const [pid, p] of table) {
      if (known.has(pid)) continue;
      const parent = known.get(p.ppid);
      if (!parent || p.created < parent.created) continue;
      if (parent.goneAt !== null && p.created > parent.goneAt) continue;
      known.set(pid, { created: p.created, goneAt: null, approx: false });
      added = true;
    }
  }
}

/** Known processes that are still the same process (not a reused PID). */
export function runningTracked(known, table) {
  const pids = [];
  for (const [pid, k] of known) {
    if (isSameProcess(k, table.get(pid))) pids.push(pid);
  }
  return pids;
}

function pipeLines(stream, name, out) {
  let buffered = '';
  stream.on('data', (chunk) => {
    buffered += chunk.toString();
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) out.write(`[${name}] ${line}\n`);
  });
  stream.on('end', () => {
    if (buffered) out.write(`[${name}] ${buffered}\n`);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs services ({ name, command, args }) together. When one exits, or stop() is called, all of
 * them and everything they started are stopped. `done` resolves to { code, survivors } once that
 * has finished; survivors lists PIDs that could not be stopped.
 */
export function createSupervisor({
  services,
  cwd = REPO_ROOT,
  log = (m) => console.log(m),
  stdout = process.stdout,
  stderr = process.stderr,
  snapshotEveryMs = 30_000,
}) {
  const children = [];
  const known = new Map();
  let stopping = null;
  let snapshotting = null;
  let interval = null;
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));

  async function snapshot() {
    if (!isWindows) return null;
    // One at a time; a caller during a snapshot waits for it, then takes a fresh one.
    while (snapshotting) await snapshotting;
    snapshotting = (async () => {
      const table = await readProcessTable();
      if (table) trackTree(known, table, Date.now());
      return table;
    })();
    try {
      return await snapshotting;
    } finally {
      snapshotting = null;
    }
  }

  function start() {
    for (const s of services) {
      const spawnedAt = Date.now();
      const child = spawn(s.command, s.args, {
        cwd,
        shell: isWindows, // pnpm is pnpm.cmd on Windows
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !isWindows, // own process group, so the whole group can be signalled
        windowsHide: true,
      });
      if (child.pid !== undefined) {
        // Exact start time not known until the first snapshot; it is within this window.
        known.set(child.pid, {
          created: spawnedAt - 2000,
          latest: Date.now() + 2000,
          goneAt: null,
          approx: true,
        });
      }
      pipeLines(child.stdout, s.name, stdout);
      pipeLines(child.stderr, s.name, stderr);
      child.on('error', (err) => {
        if (!stopping) {
          log(`[dev] ${s.name} could not start (${err.code ?? err.message}); stopping the others.`);
          void stop(1);
        }
      });
      child.on('exit', (code, signal) => {
        // A Ctrl+C reaches the services as well as this script; give our own SIGINT handler a
        // moment so a normal stop is not reported as a service failure.
        setTimeout(() => {
          if (!stopping) {
            log(`[dev] ${s.name} exited (${code ?? signal}); stopping the others.`);
            void stop(code || 1);
          }
        }, 500);
      });
      children.push(child);
    }
    if (isWindows) {
      // The wrappers start their servers within seconds; catch them early, then keep up with
      // anything restarted later (e.g. Next.js restarting its server after a config change).
      for (const ms of [1500, 4000, 10_000]) setTimeout(() => void snapshot(), ms).unref();
      interval = setInterval(() => void snapshot(), snapshotEveryMs);
      interval.unref();
    }
  }

  async function stopWindows() {
    for (let attempt = 0; ; attempt++) {
      const table = await snapshot();
      if (!table) {
        // No process list: fall back to the tree under each wrapper that is still running.
        log('[dev] could not list processes; stopping the service trees that are still running.');
        for (const c of children) {
          if (c.exitCode === null && c.signalCode === null) {
            spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            });
          }
        }
        return [];
      }
      const running = runningTracked(known, table);
      if (!running.length || attempt === 3) return running;
      // /T also takes anything started since the last snapshot.
      spawnSync('taskkill', ['/F', '/T', ...running.flatMap((p) => ['/PID', String(p)])], {
        stdio: 'ignore',
        windowsHide: true,
      });
      await sleep(300);
    }
  }

  async function stopPosix() {
    const groups = children.map((c) => c.pid).filter((p) => p !== undefined);
    const signalAll = (sig) => {
      for (const g of groups) {
        try {
          process.kill(-g, sig);
        } catch {
          // the group is already gone
        }
      }
    };
    const anyAlive = () =>
      groups.some((g) => {
        try {
          process.kill(-g, 0);
          return true;
        } catch {
          return false;
        }
      });
    signalAll('SIGTERM');
    for (let i = 0; i < 50 && anyAlive(); i++) await sleep(100);
    if (anyAlive()) signalAll('SIGKILL');
    await sleep(100);
    return anyAlive() ? groups : [];
  }

  function stop(code = 0) {
    if (stopping) return stopping;
    stopping = (async () => {
      if (interval) clearInterval(interval);
      const survivors = isWindows ? await stopWindows() : await stopPosix();
      const result = { code, survivors };
      resolveDone(result);
      return result;
    })();
    return stopping;
  }

  return { start, stop, snapshot, done, children, known };
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

function step(label, command, args) {
  console.log(`[dev] ${label}`);
  const r = spawnSync(command, args, { stdio: 'inherit', shell: isWindows });
  if (r.status !== 0) {
    console.error(`[dev] ${label} failed (exit ${r.status ?? 'signal'}).`);
    process.exit(r.status ?? 1);
  }
}

function portFrom(name, fallback) {
  const raw = process.env[name] ?? fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[dev] ${name} must be a port number (1-65535).`);
    process.exit(1);
  }
  return port;
}

async function main() {
  process.chdir(REPO_ROOT);
  if (!existsSync('.env')) {
    copyFileSync('.env.example', '.env');
    console.log('[dev] Created .env from .env.example (local development defaults).');
  }

  // Read .env only to check which keys are present; values are never printed.
  const env = { ...process.env };
  process.loadEnvFile('.env');
  const missing = missingProviderKeys(process.env);
  Object.assign(process.env, env);
  if (missing.length) {
    console.error(
      `[dev] Set ${missing.join(' and ')} in .env first (the API and worker refuse to start without them).`,
    );
    process.exit(1);
  }

  // Same defaults as apps/api (API_PORT, API_HOST) and as this script always used (WEB_PORT).
  const webPort = portFrom('WEB_PORT', '3000');
  const apiPort = portFrom('API_PORT', '4000');
  const apiHost = process.env.API_HOST || '127.0.0.1';

  console.log(`[dev] checking ports ${webPort} (web) and ${apiPort} (api)`);
  const conflicts = await preflight({ webPort, apiPort, apiHost });
  if (conflicts.length) {
    for (const line of formatConflicts(conflicts)) console.error(line);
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

  const supervisor = createSupervisor({
    services: [
      { name: 'api', command: 'pnpm', args: ['--filter', '@app/api', 'start'] },
      { name: 'worker', command: 'pnpm', args: ['--filter', '@app/api', 'start:worker'] },
      // WEB_PORT (default 3000) lets the app run beside another instance; then also set
      // API_PORT, API_URL and APP_ORIGINS to match (see README).
      {
        name: 'web',
        command: 'pnpm',
        args: ['--filter', '@app/web', 'exec', 'next', 'dev', '--port', String(webPort)],
      },
    ],
    log: (m) => console.error(m),
  });

  const onSignal = () => {
    console.log('[dev] stopping the API, worker and web app…');
    void supervisor.stop(0);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  if (isWindows) {
    process.on('SIGBREAK', onSignal); // Ctrl+Break
    process.on('SIGHUP', onSignal); // console window closed (Windows allows a few seconds)
  }

  supervisor.start();
  console.log(`[dev] web app: http://localhost:${webPort}   (Ctrl+C stops everything)`);

  const { code, survivors } = await supervisor.done;
  if (survivors.length) {
    console.error(
      `[dev] Could not stop PID(s) ${survivors.join(', ')}. Stop them with: ${survivors.map(stopCommand).join(' ; ')}`,
    );
  } else {
    console.log('[dev] stopped.');
  }
  process.exit(survivors.length ? code || 1 : code);
}

if (
  process.argv[1] &&
  normalizePath(fileURLToPath(import.meta.url)) === normalizePath(path.resolve(process.argv[1]))
) {
  await main();
}
