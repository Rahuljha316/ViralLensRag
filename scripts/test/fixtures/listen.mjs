/* global process, setInterval */
// A "server": listens on 127.0.0.1 (any free port), writes "<pid> <port>" to the file given, and
// ignores Ctrl+C/SIGINT, like a server stuck in a graceful shutdown. Only a kill stops it.
import { writeFileSync } from 'node:fs';
import net from 'node:net';

const [infoFile] = process.argv.slice(2);
process.on('SIGINT', () => {});
process.on('SIGBREAK', () => {});
const server = net.createServer((socket) => socket.end());
server.listen(0, '127.0.0.1', () => {
  writeFileSync(infoFile, `${process.pid} ${server.address().port}`);
});
setInterval(() => {}, 60_000);
