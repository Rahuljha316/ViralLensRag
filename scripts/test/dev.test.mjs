/* global Buffer, console, process, setTimeout */
// Tests for scripts/dev.mjs: port checks before startup, and stopping every process a service
// started. Run with `pnpm test:scripts`. Tests marked (Windows) need Windows and are skipped
// elsewhere; the Ctrl+C test opens a minimised console window for a few seconds.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  REPO_ROOT,
  bindError,
  createSupervisor,
  describeProcesses,
  findBusyPorts,
  findListeningPids,
  formatConflicts,
  isInRepo,
  missingProviderKeys,
  parseProcessTable,
  preflight,
  runningTracked,
  stopTarget,
  trackTree,
} from '../dev.mjs';

const isWindows = process.platform === 'win32';
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const windowsOnly = { skip: !isWindows && 'Windows only' };
const quiet = { write() {} };

// ---- helpers --------------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, timeoutMs = 20_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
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

function canConnect(port) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' });
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
}

/** "pid port" written by listen.mjs, once complete. */
function readLeaf(dir) {
  try {
    const [pid, port] = readFileSync(path.join(dir, 'leaf.txt'), 'utf8').split(' ').map(Number);
    return pid > 0 && port > 0 ? { pid, port } : null;
  } catch {
    return null;
  }
}

function readPid(file) {
  try {
    const pid = Number(readFileSync(file, 'utf8'));
    return pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

// Every process a test starts is recorded and force-stopped at the end, whatever happened.
const started = new Set();
const tempDirs = [];
function tempDir() {
  const d = mkdtempSync(path.join(os.tmpdir(), 'devmjs-'));
  tempDirs.push(d);
  return d;
}
after(() => {
  for (const pid of started) {
    if (isAlive(pid)) {
      if (isWindows) spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      else {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // gone
        }
      }
    }
  }
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function listen(host) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen({ port: 0, host }, () => resolve(s));
  });
}
const closeServer = (s) => new Promise((r) => s.close(() => r()));

async function freePort() {
  const s = await listen('127.0.0.1');
  const { port } = s.address();
  await closeServer(s);
  return port;
}

/** Start the tree fixture directly: root → middle → leaf server. */
async function startTree() {
  const dir = tempDir();
  const root = spawn(process.execPath, [path.join(fixtures, 'tree-root.mjs'), dir], {
    stdio: 'ignore',
  });
  started.add(root.pid);
  const leaf = await waitFor(() => readLeaf(dir), 'the leaf server');
  const middle = await waitFor(() => readPid(path.join(dir, 'middle.txt')), 'the middle pid');
  started.add(leaf.pid);
  started.add(middle);
  return { dir, root: root.pid, middle, leaf };
}

/** End the shell between root and server (only it), leaving the server with an exited parent. */
async function releaseMiddle(middle) {
  if (isWindows) spawnSync('taskkill', ['/PID', String(middle), '/F'], { stdio: 'ignore' });
  else process.kill(middle, 'SIGKILL');
  await waitFor(() => !isAlive(middle), 'the middle shell to exit');
}

// ---- pure logic -----------------------------------------------------------------------------

describe('process tracking (pure)', () => {
  test('parseProcessTable reads "pid ppid created" lines and skips junk', () => {
    const t = parseProcessTable('10 1 1000\r\n  11 10 1001 \n\nnot a line\n12 11 x\n');
    assert.deepEqual(
      [...t.entries()],
      [
        [10, { ppid: 1, created: 1000 }],
        [11, { ppid: 10, created: 1001 }],
      ],
    );
  });

  test('a server whose wrapper has exited is still tracked if the wrapper was seen', () => {
    const known = new Map([[100, { created: 900, latest: 1500, goneAt: null, approx: true }]]);
    // First snapshot: root 100 → wrapper 200 → server 300.
    trackTree(known, parseProcessTable('100 1 1000\n200 100 1010\n300 200 1020\n999 1 1030'), 2000);
    assert.deepEqual([...known.keys()].sort(), [100, 200, 300]);
    assert.equal(known.get(100).created, 1000, 'root start time becomes exact');
    // Later the wrapper exits; the server keeps its (now dangling) parent PID.
    const later = parseProcessTable('100 1 1000\n300 200 1020\n999 1 1030');
    trackTree(known, later, 5000);
    assert.equal(known.get(200).goneAt, 5000);
    assert.deepEqual(runningTracked(known, later).sort(), [100, 300]);
  });

  test('PID reuse: a spawned service that exits before the first snapshot is never matched again', () => {
    const k = { created: 1000, latest: 5000, goneAt: null, approx: true };
    const known = new Map([[100, k]]);
    trackTree(known, parseProcessTable('1 0 1'), 1500); // already gone at the first snapshot
    assert.equal(k.goneAt, 1500);
    // PID 100 reused, even within the spawn window: not ours, and its children are not either.
    const t = parseProcessTable('100 1 1600\n101 100 1650');
    trackTree(known, t, 2000);
    assert.deepEqual(runningTracked(known, t), []);
    assert.ok(!known.has(101));
    // A process started after the spawn window is not the service either.
    const late = new Map([[100, { created: 1000, latest: 5000, goneAt: null, approx: true }]]);
    assert.deepEqual(runningTracked(late, parseProcessTable('100 1 9000')), []);
  });

  test('a child of an exited wrapper is adopted even if first seen after the exit', () => {
    const known = new Map([[200, { created: 1010, goneAt: null, approx: false }]]);
    // Server 300 started (at 1020) before the wrapper was seen gone (at 5000).
    trackTree(known, parseProcessTable('300 200 1020'), 5000);
    assert.ok(known.has(300));
  });

  test('PID reuse: a process older than its "parent" is not adopted', () => {
    const known = new Map([[200, { created: 5000, goneAt: null, approx: false }]]);
    trackTree(known, parseProcessTable('200 1 5000\n300 200 4000'), 6000);
    assert.ok(!known.has(300));
  });

  test('PID reuse: a child started after its known parent was gone is not adopted', () => {
    const known = new Map([[200, { created: 1000, goneAt: null, approx: false }]]);
    trackTree(known, parseProcessTable('1 0 1'), 2000); // 200 gone at 2000
    // PID 200 is reused by an unrelated program (started 3000), which starts 300.
    const t = parseProcessTable('200 1 3000\n300 200 3100');
    trackTree(known, t, 4000);
    assert.ok(!known.has(300));
    assert.deepEqual(runningTracked(known, t), [], 'the reused PID 200 is not ours either');
  });
});

describe('required provider keys (pure)', () => {
  test('default: Voyage and Gemini', () => {
    assert.deepEqual(missingProviderKeys({}), ['VOYAGE_API_KEY', 'GEMINI_API_KEY']);
    assert.deepEqual(missingProviderKeys({ VOYAGE_API_KEY: 'v', GEMINI_API_KEY: 'g' }), []);
  });

  test('only the key of the selected provider is required', () => {
    assert.deepEqual(missingProviderKeys({ VOYAGE_API_KEY: 'v', LLM_PROVIDER: 'anthropic' }), [
      'ANTHROPIC_API_KEY',
    ]);
    assert.deepEqual(
      missingProviderKeys({ VOYAGE_API_KEY: 'v', LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'o' }),
      [],
    );
  });

  test('a fallback key is required only when a fallback is named', () => {
    const base = { VOYAGE_API_KEY: 'v', GEMINI_API_KEY: 'g' };
    assert.deepEqual(missingProviderKeys({ ...base, LLM_FALLBACK_PROVIDER: 'openai' }), [
      'OPENAI_API_KEY',
    ]);
    assert.deepEqual(missingProviderKeys({ ...base, LLM_FALLBACK_PROVIDER: '' }), []);
  });

  test('an empty value counts as missing', () => {
    assert.deepEqual(missingProviderKeys({ VOYAGE_API_KEY: '', GEMINI_API_KEY: 'g' }), [
      'VOYAGE_API_KEY',
    ]);
  });
});

describe('ownership and messages (pure)', () => {
  const root = isWindows ? 'C:\\work\\rag' : '/work/rag';
  const inside = isWindows ? 'C:\\work\\rag\\apps\\web\\x.js' : '/work/rag/apps/web/x.js';

  test('isInRepo matches paths inside the checkout only', () => {
    assert.ok(isInRepo(`node "${inside}" dev`, root));
    assert.ok(isInRepo('node --import file:///C:/WORK/RAG/node_modules/x.mjs', 'C:\\work\\rag'));
    assert.ok(!isInRepo('node C:\\work\\rag2\\x.js', 'C:\\work\\rag'), 'a sibling folder');
    assert.ok(!isInRepo(null, root));
  });

  test('stopTarget: the top-most running process of this checkout', () => {
    const p = (pid, inRepo, exited = false) => ({
      pid,
      name: 'node.exe',
      commandLine: exited ? null : `node ${inRepo ? path.join(REPO_ROOT, 'a.js') : 'other.js'}`,
      exited,
    });
    assert.equal(stopTarget([p(3, true), p(2, true), p(1, false)]).pid, 2);
    assert.equal(stopTarget([p(3, true), p(2, true, true)]).pid, 3, 'stops at an exited parent');
    assert.equal(stopTarget([p(3, false), p(2, true)]), null, 'not ours');
    assert.equal(stopTarget([]), null);
  });

  test('formatConflicts: names our leftover process and how to stop it', () => {
    const chain = [
      { pid: 26, name: 'node.exe', commandLine: `node ${path.join(REPO_ROOT, 'srv.js')}` },
      { pid: 17, name: 'node.exe', commandLine: `node ${path.join(REPO_ROOT, 'next')} dev` },
      { pid: 10, name: null, commandLine: null, exited: true },
    ];
    const text = formatConflicts([
      { what: 'Port 3000 (web) is in use.', owners: [{ pid: 26, chain }] },
    ]).join('\n');
    assert.match(text, /Port 3000 \(web\) is in use/);
    assert.match(text, /PID 26 node\.exe/);
    assert.match(text, /started by PID 17/);
    assert.match(text, /left over from an earlier run/);
    assert.match(text, isWindows ? /taskkill \/PID 17 \/T \/F/ : /kill 17/);
    assert.match(text, /no process was stopped/);
  });

  test('formatConflicts: never prints another program’s command line', () => {
    const chain = [{ pid: 5, name: 'other.exe', commandLine: 'other.exe --token=SECRET123' }];
    const text = formatConflicts([
      { what: 'Port 4000 (api) is in use.', owners: [{ pid: 5, chain }] },
    ]).join('\n');
    assert.match(text, /PID 5 other\.exe: not part of this project/);
    assert.doesNotMatch(text, /SECRET123/);
    assert.doesNotMatch(text, /taskkill|kill 5/);
  });

  test('formatConflicts: says so when the owner cannot be identified', () => {
    const text = formatConflicts([{ what: 'Port 1 (web) is in use.', owners: [] }]).join('\n');
    assert.match(text, /could not identify/);
  });
});

// ---- port checks (real sockets) -------------------------------------------------------------

describe('port checks', () => {
  test('a free port is reported free', async () => {
    const port = await freePort();
    assert.equal(await bindError(port, '127.0.0.1'), null);
    assert.deepEqual(
      await findBusyPorts([{ name: 'web', port, hosts: [undefined, '127.0.0.1'] }]),
      [],
    );
  });

  test('a port held on 127.0.0.1 is busy for the web check (localhost must be ours)', async () => {
    const s = await listen('127.0.0.1');
    const { port } = s.address();
    try {
      const busy = await findBusyPorts([{ name: 'web', port, hosts: [undefined, '127.0.0.1'] }]);
      assert.equal(busy.length, 1);
      assert.equal(busy[0].name, 'web');
      assert.equal(busy[0].code, 'EADDRINUSE');
    } finally {
      await closeServer(s);
    }
  });

  test('a port held on all interfaces (like next dev) is busy for the web check', async () => {
    // (On Windows a listener on [::] does not stop another program binding 127.0.0.1 on the same
    // port, which is why the web check tries both.)
    const s = await listen(undefined);
    const { port } = s.address();
    try {
      const busy = await findBusyPorts([{ name: 'web', port, hosts: [undefined, '127.0.0.1'] }]);
      assert.deepEqual(
        busy.map((b) => b.name),
        ['web'],
      );
    } finally {
      await closeServer(s);
    }
  });

  test('checking a port never disturbs the process holding it', async () => {
    const tree = await startTree();
    await findBusyPorts([{ name: 'api', port: tree.leaf.port, hosts: ['127.0.0.1'] }]);
    assert.ok(isAlive(tree.leaf.pid));
    assert.ok(await canConnect(tree.leaf.port));
  });
});

describe(
  'preflight: identifying the process on a port',
  { skip: !isWindows && !hasLsof() && 'needs lsof' },
  () => {
    test('names the listening process and its ancestors, all in this checkout', async () => {
      const tree = await startTree();
      assert.deepEqual(findListeningPids(tree.leaf.port), [tree.leaf.pid]);
      const [owner] = describeProcesses([tree.leaf.pid]);
      assert.deepEqual(
        owner.chain.slice(0, 3).map((p) => p.pid),
        [tree.leaf.pid, tree.middle, tree.root],
      );
      assert.ok(owner.chain.slice(0, 3).every((p) => isInRepo(p.commandLine)));
    });

    test('a leftover server (exited launcher): reported, and the printed command frees the port', async () => {
      const tree = await startTree();
      await releaseMiddle(tree.middle);
      const webDir = tempDir(); // no Next.js lock here
      const conflicts = await preflight({
        webPort: await freePort(),
        apiPort: tree.leaf.port,
        apiHost: '127.0.0.1',
        webDir,
      });
      assert.equal(conflicts.length, 1);
      assert.match(conflicts[0].what, new RegExp(`Port ${tree.leaf.port} \\(api\\)`));
      const text = formatConflicts(conflicts).join('\n');
      assert.match(text, new RegExp(`PID ${tree.leaf.pid} `));
      assert.match(text, /left over from an earlier run/);
      assert.ok(isAlive(tree.leaf.pid), 'preflight stops nothing');

      // Run exactly what the message says.
      const cmd = /To stop it and everything it started:\s+(.+)/.exec(text)[1].trim();
      assert.equal(
        cmd,
        isWindows ? `taskkill /PID ${tree.leaf.pid} /T /F` : `kill ${tree.leaf.pid}`,
      );
      const [exe, ...args] = cmd.split(' ');
      spawnSync(exe, args, { stdio: 'ignore' });
      await waitFor(async () => !(await canConnect(tree.leaf.port)), 'the port to be freed');
    });

    test('another Next.js dev server for apps/web (lock file) is reported, whatever its port', async () => {
      const tree = await startTree();
      const webDir = tempDir();
      mkdirSync(path.join(webDir, '.next', 'dev'), { recursive: true });
      const lockFile = path.join(webDir, '.next', 'dev', 'lock');
      const ports = { webPort: await freePort(), apiPort: await freePort(), apiHost: '127.0.0.1' };

      writeFileSync(lockFile, JSON.stringify({ pid: tree.leaf.pid, port: 3999 }));
      let conflicts = await preflight({ ...ports, webDir });
      assert.equal(conflicts.length, 1);
      assert.match(conflicts[0].what, /Next\.js dev server for apps\/web .*port 3999/);

      // A stale lock (process gone) or a PID now used by another program is not a conflict.
      writeFileSync(lockFile, JSON.stringify({ pid: 2_000_000_000, port: 3999 }));
      assert.deepEqual(await preflight({ ...ports, webDir }), []);
      const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      started.add(other.pid);
      writeFileSync(lockFile, JSON.stringify({ pid: other.pid, port: 3999 }));
      assert.deepEqual(await preflight({ ...ports, webDir }), []);
      other.kill();
    });
  },
);

function hasLsof() {
  return spawnSync('lsof', ['-v'], { stdio: 'ignore' }).error === undefined;
}

const CONSOLE_API = `
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class DevMjsCtl {
  [DllImport("kernel32.dll")] public static extern bool FreeConsole();
  [DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
  [DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr h, bool add);
  [DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);
}
'@`;

// -EncodedCommand: a multi-line script does not survive -Command's argument quoting.
const encodePs = (script) => Buffer.from(script, 'utf16le').toString('base64');

// ---- stopping services ----------------------------------------------------------------------

function treeService(dir) {
  return { name: 'tree', command: 'node', args: [path.join(fixtures, 'tree-root.mjs'), dir] };
}

describe('supervisor: stopping everything', () => {
  test(
    'control (Windows): taskkill /T on the service alone leaves a server whose wrapper exited',
    windowsOnly,
    async () => {
      // Reproduces how the old dev.mjs left servers running.
      const tree = await startTree();
      await releaseMiddle(tree.middle);
      spawnSync('taskkill', ['/PID', String(tree.root), '/T', '/F'], { stdio: 'ignore' });
      await sleep(500);
      assert.ok(isAlive(tree.leaf.pid), 'the leaf survives the old approach');
      assert.ok(await canConnect(tree.leaf.port));
    },
  );

  test('stop() also stops a server whose wrapper has already exited', async () => {
    const dir = tempDir();
    const sup = createSupervisor({
      services: [treeService(dir)],
      stdout: quiet,
      stderr: quiet,
      log: () => {},
    });
    sup.start();
    started.add(sup.children[0].pid);
    const leaf = await waitFor(() => readLeaf(dir), 'the leaf server');
    started.add(leaf.pid);
    const middle = await waitFor(() => readPid(path.join(dir, 'middle.txt')), 'the middle pid');
    await sup.snapshot(); // what the scheduled snapshots do while the app runs
    await releaseMiddle(middle);

    const { code, survivors } = await sup.stop(0);
    assert.equal(code, 0);
    assert.deepEqual(survivors, []);
    assert.ok(!isAlive(leaf.pid), 'the leaf server was stopped');
    assert.equal(await canConnect(leaf.port), false);
  });

  test('scheduled snapshots catch the tree without being asked', windowsOnly, async () => {
    const dir = tempDir();
    const sup = createSupervisor({
      services: [treeService(dir)],
      stdout: quiet,
      stderr: quiet,
      log: () => {},
    });
    sup.start();
    started.add(sup.children[0].pid);
    const leaf = await waitFor(() => readLeaf(dir), 'the leaf server');
    started.add(leaf.pid);
    await waitFor(() => sup.known.has(leaf.pid), 'a scheduled snapshot to see the leaf', 15_000);
    await releaseMiddle(await waitFor(() => readPid(path.join(dir, 'middle.txt')), 'middle'));
    const { survivors } = await sup.stop(0);
    assert.deepEqual(survivors, []);
    assert.ok(!isAlive(leaf.pid));
  });

  test('one service failing stops the others, with its exit code', async () => {
    const dir = tempDir();
    const lines = [];
    const sup = createSupervisor({
      services: [
        treeService(dir),
        {
          name: 'failing',
          command: 'node',
          args: [path.join(fixtures, 'exit-after.mjs'), '4000', '7'],
        },
      ],
      stdout: quiet,
      stderr: quiet,
      log: (m) => lines.push(m),
    });
    sup.start();
    for (const c of sup.children) started.add(c.pid);
    const leaf = await waitFor(() => readLeaf(dir), 'the leaf server');
    started.add(leaf.pid);
    await sup.snapshot();
    // The hard case: the server's own wrapper has exited too.
    await releaseMiddle(await waitFor(() => readPid(path.join(dir, 'middle.txt')), 'middle'));

    const { code, survivors } = await sup.done;
    assert.equal(code, 7);
    assert.deepEqual(survivors, []);
    assert.match(lines.join('\n'), /failing exited \(7\); stopping the others/);
    assert.ok(!isAlive(leaf.pid));
    assert.equal(await canConnect(leaf.port), false);
  });

  test('a service that cannot start at all stops the others', async () => {
    const dir = tempDir();
    const sup = createSupervisor({
      services: [treeService(dir), { name: 'missing', command: 'no-such-command-xyz', args: [] }],
      stdout: quiet,
      stderr: quiet,
      log: () => {},
    });
    sup.start();
    for (const c of sup.children) if (c.pid) started.add(c.pid);
    const { code, survivors } = await sup.done;
    assert.notEqual(code, 0);
    assert.deepEqual(survivors, []);
    const leaf = readLeaf(dir);
    if (leaf) {
      started.add(leaf.pid);
      assert.ok(!isAlive(leaf.pid));
    }
  });

  test('real Ctrl+C in a console (Windows): nothing is left running', windowsOnly, async () => {
    const dir = tempDir();
    // In a new, minimised console of its own, as when `pnpm dev` runs in a terminal. Windows
    // passes "ignore Ctrl+C" down to child processes, and some launchers (IDEs, agents) set it,
    // so the launcher first turns Ctrl+C handling back on, as a normal terminal has it.
    const harnessFile = path.join(fixtures, 'ctrlc-harness.mjs');
    const launch = `${CONSOLE_API}
[DevMjsCtl]::SetConsoleCtrlHandler([IntPtr]::Zero, $false) | Out-Null
& node "${harnessFile}" "${dir}"`;
    spawnSync(
      'cmd.exe',
      [
        '/d',
        '/c',
        `start "devmjs-ctrlc-test" /min powershell.exe -NoProfile -EncodedCommand ${encodePs(launch)}`,
      ],
      { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true },
    );
    const harness = await waitFor(() => readPid(path.join(dir, 'harness.txt')), 'the harness');
    started.add(harness);
    const leaf = await waitFor(() => readLeaf(dir), 'the leaf server');
    started.add(leaf.pid);
    const middle = await waitFor(() => readPid(path.join(dir, 'middle.txt')), 'the middle pid');
    started.add(middle);
    await sleep(5000); // let the scheduled snapshots (1.5 s, 4 s) run, as in real use

    // Send CTRL_C_EVENT to every process in the harness's console, like pressing Ctrl+C there.
    const sendCtrlC = `${CONSOLE_API}
[DevMjsCtl]::FreeConsole() | Out-Null
if (-not [DevMjsCtl]::AttachConsole(${harness})) { exit 2 }
[DevMjsCtl]::SetConsoleCtrlHandler([IntPtr]::Zero, $true) | Out-Null
if (-not [DevMjsCtl]::GenerateConsoleCtrlEvent(0, 0)) { exit 3 }
Start-Sleep -Milliseconds 300
exit 0`;
    const sent = await new Promise((resolve) => {
      // Not detached (a detached PowerShell does not run); FreeConsole() leaves our console.
      const ps = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePs(sendCtrlC)],
        { windowsHide: true, stdio: 'ignore' },
      );
      ps.on('close', resolve);
    });
    assert.equal(sent, 0, 'Ctrl+C was delivered');

    const resultFile = path.join(dir, 'result.json');
    await waitFor(() => existsSync(resultFile), 'the harness to stop everything', 30_000);
    const result = JSON.parse(readFileSync(resultFile, 'utf8'));
    assert.equal(result.signalled, true, 'the harness handled SIGINT');
    assert.deepEqual(result.survivors, []);
    await waitFor(() => !isAlive(harness), 'the harness to exit');
    assert.ok(!isAlive(middle), 'the wrapper exited');
    assert.ok(!isAlive(leaf.pid), 'the server that ignores Ctrl+C was stopped');
    assert.equal(await canConnect(leaf.port), false);
  });
});

if (!isWindows) console.log('Windows-only tests are skipped on this platform.');
