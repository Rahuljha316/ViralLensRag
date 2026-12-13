import { readFile } from 'node:fs/promises';
import { FIXTURES_DIR, buildPdf, type TextSpec } from '../test/helpers/ingestion.js';
import type { DatasetDocument } from './dataset.js';

/**
 * The bytes of each evaluation document. Fixtures are the committed PDFs in
 * test/fixtures/pdf/ (fictional content). The two synthetic documents are built here with
 * pdf-lib, deterministically, because no fixture contradicts the handbook or is a second version
 * of another fixture.
 */

/** Paragraphs of a synthetic document: the first is the bold heading. */
export const SYNTHETIC_TEXT: Record<'returns-memo' | 'service-levels-v2', string[]> = {
  // Contradicts the handbook (3.1 Returns policy, 3.2 Restocking fee) without claiming precedence.
  'returns-memo': [
    'Returns Memo',
    'This memo describes how the customer service desk handles returned goods.',
    'Unused items in their original packaging can be returned within 14 days of delivery for a full refund.',
    'A restocking fee of 20 percent applies to returned items with a list price above 1,000 euros.',
    'Special-order items cannot be returned.',
  ],
  // Version 2 of wrapped-table.pdf ("Service Levels"): a later cut-off time.
  'service-levels-v2': [
    'Service Levels',
    'The service levels below apply to every trade account from 1 October 2025.',
    'Orders placed before 15:30 ship the same working day.',
    'Mainland deliveries arrive within two working days of dispatch.',
    'Returns are collected within five working days of the return being authorised.',
  ],
};

const LINE_CHARS = 80;

function wrap(text: string): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > LINE_CHARS) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}

export function syntheticPdf(kind: keyof typeof SYNTHETIC_TEXT): Promise<Buffer> {
  const [heading = '', ...paragraphs] = SYNTHETIC_TEXT[kind];
  const texts: TextSpec[] = [{ text: heading, y: 720, size: 16, bold: true }];
  let y = 685;
  for (const p of paragraphs) {
    for (const l of wrap(p)) {
      texts.push({ text: l, y, size: 11 });
      y -= 15;
    }
    y -= 14; // paragraph gap
  }
  return buildPdf([{ texts }]);
}

export async function documentBytes(doc: DatasetDocument): Promise<Buffer> {
  if ('fixture' in doc) return readFile(`${FIXTURES_DIR}${doc.fixture}`);
  return syntheticPdf(doc.synthetic);
}
