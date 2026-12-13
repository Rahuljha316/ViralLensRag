/* global process, setTimeout */
// A service that fails: exits with the given code after the given delay.
const [ms, code] = process.argv.slice(2).map(Number);
setTimeout(() => process.exit(code), ms);
