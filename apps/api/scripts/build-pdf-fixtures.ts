// Rebuilds the committed real-world PDF fixtures in test/fixtures/pdf from the HTML sources in
// test/fixtures/pdf/src, by printing them with headless Chrome or Edge. The PDFs are committed, so
// the test suite never needs a browser; run this only after changing a source:
//
//   pnpm --filter @app/api fixtures:pdf [name ...]   (CHROME_PATH=... to pick a browser)
//
// With names (e.g. `wrapped-table`), only those PDFs are rebuilt: every rebuild changes a PDF's
// bytes (timestamps), so untouched fixtures should not be rebuilt.
//
// Chrome's PDFs are realistic: subset-embedded TrueType fonts with ToUnicode maps, tagged
// structure, repeated table headers, images as XObjects. The "scanned" pages are a PNG screenshot
// of rendered text, so they hold an image of text and no text layer.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FIXTURES = fileURLToPath(new URL('../test/fixtures/pdf/', import.meta.url));
const SRC = join(FIXTURES, 'src');

const CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

const ALL = ['text-heavy', 'table-heavy', 'mixed', 'scanned', 'wrapped-table'];
const selected = process.argv.slice(2);
for (const name of selected) if (!ALL.includes(name)) throw new Error(`unknown fixture: ${name}`);
const targets = selected.length ? selected : ALL;
const needsScan = targets.some((n) => n === 'mixed' || n === 'scanned');

const browser = CANDIDATES.find((p): p is string => !!p && existsSync(p));
if (!browser) throw new Error('No Chrome/Edge found; set CHROME_PATH');

const profile = await mkdtemp(join(tmpdir(), 'rag-fixture-chrome-'));
const common = [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--allow-file-access-from-files',
  `--user-data-dir=${profile}`,
];

function run(args: string[]): void {
  execFileSync(browser as string, [...common, ...args], { stdio: 'inherit', timeout: 120_000 });
}

try {
  // 1. The "scan": a screenshot of rendered text (no text layer survives into the PNG).
  if (needsScan)
    run([
      `--screenshot=${join(SRC, 'scan-page.png')}`,
      '--window-size=850,1100',
      '--hide-scrollbars',
      pathToFileURL(join(SRC, 'scan-page.html')).href,
    ]);
  // 2. The PDFs. No browser header/footer: it would embed the local file path.
  for (const name of targets) {
    run([
      `--print-to-pdf=${join(FIXTURES, `${name}.pdf`)}`,
      '--no-pdf-header-footer',
      '--virtual-time-budget=5000',
      pathToFileURL(join(SRC, `${name}.html`)).href,
    ]);
  }
} finally {
  await rm(profile, { recursive: true, force: true });
}
