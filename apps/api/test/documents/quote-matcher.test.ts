// M6: detection of questions (and titles, missing items) that quote removed document text.
import { describe, expect, it } from 'vitest';
import {
  QUOTE_WORDS,
  QuoteMatcher,
  questionRedactionNotice,
  redactionNotice,
  shingles,
  words,
} from '../../src/modules/documents/redaction.js';

const SOURCE =
  'Section 4. Employees may carry over at most five unused vacation days into the next calendar year, subject to approval.';

function hits(candidates: Record<string, string>, source = SOURCE, still?: string[]): string[] {
  const m = new QuoteMatcher(Object.entries(candidates));
  m.scan(source);
  return [...m.matches(still ? m.shinglesIn(still) : undefined)].sort();
}

describe('words and shingles', () => {
  it('normalises case, punctuation and Unicode compatibility forms', () => {
    expect(words('Ｆｉｖｅ  UNUSED—vacation, days!')).toEqual([
      'five',
      'unused',
      'vacation',
      'days',
    ]);
    expect(words('naïve café 3.5%')).toEqual(['naïve', 'café', '3', '5']);
  });

  it(`a run of ${QUOTE_WORDS} words is one shingle; shorter text has none`, () => {
    expect(QUOTE_WORDS).toBe(8);
    expect(shingles('one two three four five six seven')).toEqual([]);
    expect(shingles('one two three four five six seven eight nine')).toEqual([
      'one two three four five six seven eight',
      'two three four five six seven eight nine',
    ]);
  });
});

describe('QuoteMatcher', () => {
  it('finds a pasted sentence regardless of case, punctuation and surrounding words', () => {
    expect(
      hits({
        pasted:
          'My manager says "employees may carry over at most FIVE unused vacation days" — true?',
        plain: 'How many vacation days can I carry over?',
      }),
    ).toEqual(['pasted']);
  });

  it('does not match seven shared words, or common phrasing', () => {
    expect(
      hits({
        seven: 'employees may carry over at most five', // 7 words
        phrasing: 'what does the policy say about carrying over vacation days into next year',
      }),
    ).toEqual([]);
  });

  it('text still present in the new version does not count as removed', () => {
    const newVersion = [
      'Employees may carry over at most ten unused vacation days into the next calendar year.',
    ];
    expect(
      hits(
        {
          // Quotes the changed part ("five"): removed text.
          changed: 'carry over at most five unused vacation days into',
          // Quotes only words both versions share.
          shared: 'unused vacation days into the next calendar year',
        },
        SOURCE,
        newVersion,
      ),
    ).toEqual(['changed']);
  });

  it('reports every candidate sharing a matched run', () => {
    expect(
      hits({
        a: 'at most five unused vacation days into the next',
        b: 'x at most five unused vacation days into the next y',
      }),
    ).toEqual(['a', 'b']);
  });

  it('with no candidates long enough to quote anything, it scans nothing', () => {
    const m = new QuoteMatcher([['q', 'short question?']]);
    expect(m.empty).toBe(true);
    m.scan(SOURCE);
    expect(m.matches().size).toBe(0);
  });
});

describe('notices', () => {
  it('a deletion notice never names the deleted document; a replacement notice names the current one', () => {
    expect(redactionNotice('source_deleted', 'Secret plan')).not.toContain('Secret plan');
    expect(redactionNotice('source_replaced', 'Handbook')).toContain("'Handbook'");
    expect(questionRedactionNotice('source_deleted')).toContain('deleted');
    expect(questionRedactionNotice('source_replaced')).toContain('replaced');
  });
});
