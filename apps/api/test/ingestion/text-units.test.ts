// M3: unit tests for the pure text stages (PLAN.md §10 steps 3–6).
import { formatPageRanges, skippedPagesWarning } from '@app/shared';
import { describe, expect, it } from 'vitest';
import type { RawItem, RawPage } from '../../src/modules/ingestion/pdf/extract.js';
import {
  PROSE_CHUNK_TOKENS,
  TABLE_CHUNK_TOKENS,
  buildChunks,
  embedTextFor,
  estimateTokens,
} from '../../src/modules/ingestion/text/chunker.js';
import {
  buildPageLines,
  itemVisibility,
  normalizeText,
  type Line,
  type PageLines,
} from '../../src/modules/ingestion/text/layout.js';
import {
  classifyDocument,
  removeRepeatedEdges,
  repeatKey,
  type PageKind,
} from '../../src/modules/ingestion/text/pages.js';
import { MAX_BLOCK_CHARS, splitSentences } from '../../src/modules/ingestion/text/sentences.js';
import {
  buildElements,
  findTableRegions,
  findTables,
  groupRows,
  joinLines,
  type Element,
} from '../../src/modules/ingestion/text/structure.js';

/** A text item at (x, y), horizontal, `size` pt, width ≈ 0.5 em per character. */
function item(str: string, x: number, y: number, size = 10, width?: number): RawItem {
  return [str, size, 0, 0, size, x, y, width ?? str.length * size * 0.5, size];
}

function page(items: RawItem[], extra: Partial<RawPage> = {}): RawPage {
  return {
    page: 1,
    width: 612,
    height: 792,
    rotate: 0,
    items,
    runs: null,
    imageOps: 0,
    error: false,
    ...extra,
  };
}

function line(
  text: string,
  y: number,
  opts: { size?: number; cells?: string[]; page?: number } = {},
): Line {
  const size = opts.size ?? 10;
  const cells = (opts.cells ?? [text]).map((t, i) => ({
    text: t,
    x0: 72 + i * 120,
    x1: 72 + i * 120 + 60,
  }));
  return {
    page: opts.page ?? 1,
    y,
    fontSize: size,
    x0: 72,
    x1: 400,
    cells,
    text: cells.map((c) => c.text).join(' '),
  };
}

describe('normalizeText', () => {
  it('applies NFKC, strips controls, soft hyphens, zero-width characters and NUL', () => {
    expect(normalizeText('ﬁnal­ize​\u0000 Ｆｕｌｌ\ttab')).toBe('finalize Full tab');
  });
  it('replaces lone surrogates (PostgreSQL would reject them)', () => {
    expect(normalizeText('a\ud800b')).toBe('a�b');
    expect(normalizeText('😀')).toBe('😀');
  });
});

describe('itemVisibility (render modes 3/7)', () => {
  const items: RawItem[] = [
    item('Hello world', 72, 700),
    item('secret', 72, 680),
    item('Bye now', 72, 660),
  ];
  it('all visible when the page has no invisible runs', () => {
    expect(itemVisibility(items, null)).toEqual([true, true, true]);
  });
  it('aligns items with operator runs, ignoring whitespace differences', () => {
    expect(
      itemVisibility(items, [
        ['Hello  world', true],
        ['secret', false],
        ['Byenow', true],
      ]),
    ).toEqual([true, false, true]);
  });
  it('unmatched characters count as visible (alignment failure keeps text)', () => {
    expect(itemVisibility([item('zzz', 0, 0)], [['abc', false]])).toEqual([true]);
  });
});

describe('buildPageLines', () => {
  it('groups items on one baseline into a line and separates wide gaps into cells', () => {
    const lines = buildPageLines(
      page([
        item('Name', 72, 700),
        item('Quantity', 300, 700),
        item('Pump', 72, 685),
        item('4', 300, 685),
      ]),
    ).lines;
    expect(lines.map((l) => l.cells.map((c) => c.text))).toEqual([
      ['Name', 'Quantity'],
      ['Pump', '4'],
    ]);
  });

  it('joins word items with spaces from the gaps, without doubling spaces', () => {
    const lines = buildPageLines(
      page([
        item('Hello', 72, 700, 10, 25),
        item(' ', 97, 700, 10, 3),
        item('world', 100, 700, 10, 25),
      ]),
    ).lines;
    expect(lines[0]?.text).toBe('Hello world');
    expect(lines[0]?.cells).toHaveLength(1);
  });

  it('orders lines top to bottom regardless of item order', () => {
    const lines = buildPageLines(page([item('second', 72, 680), item('first', 72, 700)])).lines;
    expect(lines.map((l) => l.text)).toEqual(['first', 'second']);
  });

  it('drops zero-width, sub-1pt and oblique text, counting it', () => {
    const oblique: RawItem = ['tilted text', 7, 7, -7, 7, 72, 600, 50, 10];
    const result = buildPageLines(
      page([
        item('keep me', 72, 700),
        item('zero', 72, 690, 10, 0),
        item('tiny', 72, 680, 0.5),
        oblique,
      ]),
    );
    expect(result.lines.map((l) => l.text)).toEqual(['keep me']);
    expect(result.droppedChars).toBe('zerotinytiltedtext'.length);
  });
});

describe('header and footer removal', () => {
  const pageWith = (n: number, body: string[]): PageLines => ({
    page: n,
    width: 612,
    height: 792,
    droppedChars: 0,
    lines: [
      line('ACME Corp · Confidential', 760, { page: n }),
      ...body.map((t, i) => line(t, 700 - i * 14, { page: n })),
      line(`Page ${n} of 4`, 30, { page: n }),
    ],
  });

  it('removes lines repeated at the page edges, ignoring digits', () => {
    const bodies = [
      ['Receiving starts at six.', 'Pallets are counted.'],
      ['Storage is by velocity.', 'Fast movers sit near packing.'],
      ['Returns need a receipt.', 'Refunds take five days.'],
      ['Warranty is two years.', 'Claims need the invoice.'],
    ];
    const pages = [1, 2, 3, 4].map((n) => pageWith(n, bodies[n - 1] ?? []));
    const { pages: cleaned, removedKeys } = removeRepeatedEdges(pages);
    expect(removedKeys.sort()).toEqual(['acme corp · confidential', 'page # of #']);
    for (const p of cleaned) expect(p.lines.map((l) => l.text)).toHaveLength(2);
  });

  it('keeps a repeated table header that is followed by a row with the same cells', () => {
    const tablePage = (n: number): PageLines => ({
      page: n,
      width: 612,
      height: 792,
      droppedChars: 0,
      lines: [
        line('SKU Price', 760, { cells: ['SKU', 'Price'], page: n }),
        line(`A${n} 1.00`, 745, { cells: [`A${n}`, '1.00'], page: n }),
        line(`B${n} 2.00`, 730, { cells: [`B${n}`, '2.00'], page: n }),
      ],
    });
    const { pages } = removeRepeatedEdges([1, 2, 3].map(tablePage));
    for (const p of pages) expect(p.lines[0]?.text).toBe('SKU Price');
  });

  it('never treats the content of a one- or two-line page as a header', () => {
    const short = (n: number): PageLines => ({
      page: n,
      width: 612,
      height: 792,
      droppedChars: 0,
      lines: [line('Same short notice', 700, { page: n })],
    });
    const { pages } = removeRepeatedEdges([short(1), short(2)]);
    expect(pages.every((p) => p.lines.length === 1)).toBe(true);
  });

  it('repeatKey ignores case, digits and spacing', () => {
    expect(repeatKey('  Page 12   OF 30 ')).toBe('page # of #');
  });
});

describe('document classification (D14)', () => {
  const kinds = (entries: Array<[number, PageKind]>) => classifyDocument(new Map(entries));
  it.each([
    [
      [
        [1, 'text'],
        [2, 'text'],
      ],
      'normal',
      [1, 2],
      [],
    ],
    [
      [
        [1, 'text'],
        [2, 'blank'],
      ],
      'normal',
      [1],
      [],
    ],
    [
      [
        [1, 'text'],
        [2, 'image'],
        [3, 'image'],
        [4, 'text'],
      ],
      'mixed',
      [1, 4],
      [2, 3],
    ],
    [
      [
        [1, 'text'],
        [2, 'unreadable'],
      ],
      'mixed',
      [1],
      [2],
    ],
    [
      [
        [1, 'image'],
        [2, 'blank'],
      ],
      'scanned',
      [],
      [1],
    ],
    [
      [
        [1, 'blank'],
        [2, 'blank'],
      ],
      'empty',
      [],
      [],
    ],
    [
      [
        [1, 'unreadable'],
        [2, 'blank'],
      ],
      'unreadable',
      [],
      [1],
    ],
  ] as Array<[Array<[number, PageKind]>, string, number[], number[]]>)(
    '%j → %s',
    (entries, kind, textPages, skippedPages) => {
      expect(kinds(entries)).toEqual({ kind, textPages, skippedPages });
    },
  );
});

describe('sentences', () => {
  it('splits on sentence ends, not on abbreviations, initials or decimals', () => {
    expect(
      splitSentences(
        'Dr. Smith approved v2.5 of the plan, e.g. the budget section. J. R. Jones signed it on 3 Jan. 2025! Was it late? No.',
      ),
    ).toEqual([
      'Dr. Smith approved v2.5 of the plan, e.g. the budget section.',
      'J. R. Jones signed it on 3 Jan. 2025!',
      'Was it late? No.',
    ]);
  });

  it('splits over-long sentences at word boundaries', () => {
    const long = Array.from({ length: 400 }, (_, i) => `word${i}`).join(' ');
    const parts = splitSentences(long);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(MAX_BLOCK_CHARS);
    expect(parts.join(' ')).toBe(long);
  });

  it('joinLines removes end-of-line hyphenation only before a lowercase continuation', () => {
    expect(joinLines(['infor-', 'mation and', 'self-', 'Service'])).toBe(
      'information and self- Service',
    );
  });
});

describe('structure', () => {
  const textPage = (lines: Line[], n = 1): PageLines => ({
    page: n,
    width: 612,
    height: 792,
    droppedChars: 0,
    lines,
  });

  it('finds a table of 3+ lines with the same number of aligned cells', () => {
    const rows = [
      line('h', 700, { cells: ['Item', 'Price'] }),
      line('a', 685, { cells: ['Pump', '10'] }),
      line('b', 670, { cells: ['Valve', '20'] }),
      line('prose', 655),
    ];
    expect(findTables(rows)).toEqual([[0, 3]]);
    expect(findTables(rows.slice(0, 2))).toEqual([]); // two lines are not a table
  });

  it('headings by size give levels and section paths; paragraphs break on gaps', () => {
    const els = buildElements([
      textPage([
        line('Handbook', 760, { size: 20 }),
        line('Returns', 730, { size: 14 }),
        line('Unused items can be returned within 30 days.', 710),
        line('Refunds are paid to the original card.', 697),
        line('Special orders cannot be returned at all.', 670),
        line('Returns again', 640, { size: 14 }),
      ]),
    ]);
    expect(els).toEqual<Element[]>([
      { type: 'heading', level: 0, text: 'Handbook', page: 1 },
      { type: 'heading', level: 1, text: 'Returns', page: 1 },
      {
        type: 'paragraph',
        text: 'Unused items can be returned within 30 days. Refunds are paid to the original card.',
        page: 1,
      },
      { type: 'paragraph', text: 'Special orders cannot be returned at all.', page: 1 },
      { type: 'heading', level: 1, text: 'Returns again', page: 1 },
    ]);
  });
});

describe('chunking', () => {
  const sentence = (i: number) =>
    `Sentence number ${i} describes one fact about the warehouse in some detail.`;

  it('prose chunks stay near 450 tokens with a one-block overlap', () => {
    const paragraph = Array.from({ length: 120 }, (_, i) => sentence(i)).join(' ');
    const chunks = buildChunks([{ type: 'paragraph', text: paragraph, page: 1 }], 'Doc');
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks)
      expect(estimateTokens(c.content)).toBeLessThanOrEqual(PROSE_CHUNK_TOKENS);
    for (let i = 1; i < chunks.length; i++) {
      const prev = chunks[i - 1]?.blocks;
      expect(chunks[i]?.blocks[0]).toEqual(prev?.[prev.length - 1]);
    }
    // Every sentence is in some chunk.
    const texts = new Set(chunks.flatMap((c) => c.blocks.map((b) => b.text)));
    for (let i = 0; i < 120; i++) expect(texts.has(sentence(i))).toBe(true);
  });

  it('a heading starts a new chunk without overlap, and sets the section path', () => {
    const chunks = buildChunks(
      [
        { type: 'heading', level: 0, text: 'Intro', page: 1 },
        { type: 'paragraph', text: sentence(1), page: 1 },
        { type: 'heading', level: 1, text: 'Details', page: 2 },
        { type: 'paragraph', text: sentence(2), page: 2 },
      ],
      'Doc',
    );
    expect(chunks.map((c) => [c.sectionPath, c.blocks.map((b) => b.text)])).toEqual([
      [['Intro'], ['Intro', sentence(1)]],
      [
        ['Intro', 'Details'],
        ['Details', sentence(2)],
      ],
    ]);
  });

  it('tables: header is block 0 of every chunk, rows are whole and never split', () => {
    const header = { text: 'Code | Description | Price', page: 3 };
    const rows = Array.from({ length: 60 }, (_, i) => ({
      text: `C-${i} | A long description of item ${i} with several words | ${i}.00`,
      page: 3,
    }));
    const chunks = buildChunks([{ type: 'table', page: 3, header, rows }], 'Doc');
    expect(chunks.length).toBeGreaterThan(1);
    const seen: string[] = [];
    for (const c of chunks) {
      expect(c.kind).toBe('table');
      expect(c.blocks[0]).toEqual(header);
      expect(estimateTokens(c.content)).toBeLessThanOrEqual(TABLE_CHUNK_TOKENS + 5);
      seen.push(...c.blocks.slice(1).map((b) => b.text));
    }
    expect(seen).toEqual(rows.map((r) => r.text));
  });

  it('a single row larger than the budget gets a chunk of its own, unsplit', () => {
    const big = { text: 'X | ' + 'y'.repeat(3000), page: 1 };
    const chunks = buildChunks(
      [
        {
          type: 'table',
          page: 1,
          header: { text: 'A | B', page: 1 },
          rows: [{ text: 'a | b', page: 1 }, big],
        },
      ],
      'Doc',
    );
    expect(chunks.map((c) => c.blocks.map((b) => b.text))).toEqual([
      ['A | B', 'a | b'],
      ['A | B', big.text],
    ]);
  });

  it('embed text carries title, section and pages', () => {
    expect(embedTextFor('T', ['A', 'B'], 2, 3, 'body')).toBe(
      'Document: T | Section: A > B | Pages 2–3\nbody',
    );
    expect(embedTextFor('T', [], 4, 4, 'body')).toBe('Document: T | Page 4\nbody');
  });
});

describe('skipped-page warning (shared)', () => {
  it('formats page ranges as in PLAN.md', () => {
    expect(formatPageRanges([9, 3, 7, 8])).toBe('3, 7–9');
    expect(skippedPagesWarning([3, 7, 8, 9])).toBe(
      'Pages 3, 7–9 contain no extractable text (possibly scanned) and are not searchable.',
    );
    expect(skippedPagesWarning([2])).toBe(
      'Page 2 contains no extractable text (possibly scanned) and is not searchable.',
    );
    expect(skippedPagesWarning([])).toBeNull();
  });
});

describe('tables with wrapped cells (brief "Item | Details" layout)', () => {
  /** A line with explicit cells: [text, x0, x1]. */
  const at = (y: number, cells: Array<[string, number, number]>, size = 11): Line => ({
    page: 1,
    y,
    fontSize: size,
    x0: cells[0]?.[1] ?? 0,
    x1: cells[cells.length - 1]?.[2] ?? 0,
    cells: cells.map(([text, x0, x1]) => ({ text, x0, x1 })),
    text: cells.map((c) => c[0]).join(' '),
  });

  // The brief's table, coordinates as extracted: centred headers, 41 pt row padding, and the
  // "Stack" label vertically centred between the two lines of its cell.
  const brief = [
    at(557.5, [
      ['Item', 94, 117],
      ['Details', 313, 350],
    ]),
    at(516, [
      ['Deadline', 73, 116],
      ['48 hours from receiving this brief', 143, 302],
    ]),
    at(474.4, [
      ['TypeScript throughout: a Next.js and Tailwind CSS frontend, an Express', 143, 493],
    ]),
    at(467.1, [['Stack', 73, 100]]),
    at(459.9, [['backend. Everything else is your choice', 140, 333]]),
    at(418.3, [
      ['AI tools', 73, 109],
      ['Expected. Use Claude Code, Cursor or anything else', 143, 401],
    ]),
    at(365.9, [['The problem', 72, 174]], 17),
  ];

  it('merges the lines of a row whose label is centred beside a wrapped cell', () => {
    expect(groupRows(brief).map((g) => [g.start, g.end, g.cells.map((c) => c.text)])).toEqual([
      [0, 1, ['Item', 'Details']],
      [1, 2, ['Deadline', '48 hours from receiving this brief']],
      [
        2,
        5,
        [
          'Stack',
          'TypeScript throughout: a Next.js and Tailwind CSS frontend, an Express backend. Everything else is your choice',
        ],
      ],
      [5, 6, ['AI tools', 'Expected. Use Claude Code, Cursor or anything else']],
      [6, 7, ['The problem']],
    ]);
  });

  it('finds the table with its header and four rows, and stops before the heading', () => {
    const [region, ...rest] = findTableRegions(brief);
    expect(rest).toEqual([]);
    expect(region?.start).toBe(0);
    expect(region?.end).toBe(6);
    expect(region?.rows.map((r) => r[0])).toEqual(['Item', 'Deadline', 'Stack', 'AI tools']);
  });

  it('a cell whose first line is above its label, and a wrapping label, stay in their row', () => {
    const lines = [
      at(640, [
        ['Service', 84, 121],
        ['Commitment', 251, 320],
      ]),
      at(599.3, [['Order cut-', 70, 121]]),
      at(591, [['Orders placed before 14:00 ship the same', 151, 415]]),
      at(582.8, [['off', 70, 84]]),
      at(538.5, [['Mainland deliveries arrive within two', 151, 408]]),
      at(522.8, [
        ['Delivery', 70, 109],
        ['dispatch; island deliveries', 151, 399],
      ]),
      at(506.3, [['weather permitting', 151, 244]]),
    ];
    const rows = findTableRegions(lines)[0]?.rows;
    expect(rows).toEqual([
      ['Service', 'Commitment'],
      // A hyphen at a line end is read as hyphenation, as in prose: "cut-off" becomes "cutoff".
      ['Order cutoff', 'Orders placed before 14:00 ship the same'],
      [
        'Delivery',
        'Mainland deliveries arrive within two dispatch; island deliveries weather permitting',
      ],
    ]);
  });

  it('prose lines never merge: they all start at the margin', () => {
    const prose = [0, 1, 2, 3].map((i) =>
      at(700 - i * 14, [[`Prose line ${i} of a paragraph`, 72, 500]]),
    );
    expect(groupRows(prose).map((g) => g.end - g.start)).toEqual([1, 1, 1, 1]);
  });

  it('rows of a tight table that each fill the first column are not merged', () => {
    const tight = [
      at(700, [
        ['Item', 72, 100],
        ['Price', 300, 330],
      ]),
      at(688, [
        ['Pump', 72, 100],
        ['10', 300, 310],
      ]),
      at(676, [
        ['Valve', 72, 100],
        ['20', 300, 310],
      ]),
    ];
    expect(groupRows(tight).map((g) => g.end - g.start)).toEqual([1, 1, 1]);
    expect(findTables(tight)).toEqual([[0, 3]]);
  });

  it('an indented line after prose does not create a table', () => {
    const lines = [
      at(700, [
        ['Key terms', 72, 130],
        ['apply to every order', 300, 420],
      ]),
      at(686, [['continued text indented under the second column', 300, 520]]),
      at(672, [['Next paragraph starts at the margin again', 72, 500]]),
      at(658, [['and continues here', 72, 200]]),
    ];
    expect(findTables(lines)).toEqual([]);
  });

  it('a short first-column line far below a table is not pulled into the last row', () => {
    const lines = [
      ...brief.slice(0, 6),
      at(380, [['Notes', 72, 100]]), // 38 pt below the last row
    ];
    expect(findTableRegions(lines)[0]?.end).toBe(6);
  });
});
