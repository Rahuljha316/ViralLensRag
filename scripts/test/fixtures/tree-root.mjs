/* global console, process, setInterval */
// A service entry point shaped like pnpm running a script: this Node process starts a shell
// (cmd.exe on Windows), which starts the server (listen.mjs). Writes the shell's PID to
// middle.txt. When a Node process exits, Windows ends its direct children with it (libuv puts
// them in a kill-on-close job) but not their children, so if this process or the shell goes,
// the server is left running with an exited parent, exactly as pnpm → cmd → tsx left the API.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [dir] = process.argv.slice(2);
const here = path.dirname(fileURLToPath(import.meta.url));
const server = `node "${path.join(here, 'listen.mjs')}" "${path.join(dir, 'leaf.txt')}"`;
// "; exit 0" stops a POSIX shell from replacing itself with node, so the shell stays a layer.
const shell = spawn(process.platform === 'win32' ? server : `${server}; exit 0`, {
  shell: true,
  stdio: 'ignore',
});
writeFileSync(path.join(dir, 'middle.txt'), String(shell.pid));
console.log(`root ${process.pid}`);
setInterval(() => {}, 60_000);
