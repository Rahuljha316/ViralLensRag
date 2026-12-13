// Writes the PDFs used in docs/demo-script.md to <repo>/demo-pdfs/ (gitignored): copies of the
// committed fixtures under readable names, plus the two synthetic documents the evaluation
// generates (a contradicting memo and version 2 of "Service Levels"). All content is fictional.
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { REPO_ROOT } from '../src/config/env.js';
import { syntheticPdf } from '../eval/corpus.js';
import { FIXTURES_DIR } from '../test/helpers/ingestion.js';

const out = join(REPO_ROOT, 'demo-pdfs');
await mkdir(out, { recursive: true });
const copies: [string, string][] = [
  ['text-heavy.pdf', 'Operations Handbook.pdf'],
  ['table-heavy.pdf', 'Price List Q3 2025.pdf'],
  ['wrapped-table.pdf', 'Service Levels.pdf'],
  ['mixed.pdf', 'Customer File 2291.pdf'],
  ['scanned.pdf', 'Scanned Letter.pdf'],
];
for (const [from, to] of copies) await copyFile(join(FIXTURES_DIR, from), join(out, to));
await writeFile(join(out, 'Returns Memo.pdf'), await syntheticPdf('returns-memo'));
await writeFile(join(out, 'Service Levels v2.pdf'), await syntheticPdf('service-levels-v2'));
console.log(`Wrote ${copies.length + 2} PDFs to ${out}`);
