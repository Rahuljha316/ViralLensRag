// M6: detection of questions (and titles, missing items) that quote removed document text:
// runs of eight words, and identifiers (reference numbers, e-mails, phone numbers, amounts).
import { describe, expect, it } from 'vitest';
import {
  QUOTE_WORDS,
  QuoteMatcher,
  identifiers,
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
  return [...m.matches(still ? m.keysIn(still) : undefined)].sort();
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

describe('identifiers', () => {
  const same = (...forms: string[]) => {
    const keys = forms.map((f) => identifiers(f));
    for (const k of keys) expect(k.length, JSON.stringify(keys)).toBeGreaterThan(0);
    // Every form shares at least one key with the first.
    for (const k of keys.slice(1)) expect(k.some((x) => keys[0]?.includes(x))).toBe(true);
  };

  it('reference and invoice numbers, regardless of case and separators', () => {
    expect(identifiers('Who approved INV-2024-00817?')).toEqual(['inv202400817']);
    same('INV-2024-00817', 'inv_2024_00817', 'INV/2024/00817', 'inv202400817');
    same('PMP-3300', 'pmp3300');
    same('ISO 27001', '27001');
  });

  it('amounts: thousands separators and zero cents do not matter', () => {
    same('$48,500', '48500', '48.500,00 EUR', '48,500.00', 'EUR 48,500');
    same('214.50', '214.5');
    expect(identifiers('1,240 units')).toEqual(['1240']);
  });

  it('e-mail addresses', () => {
    expect(identifiers('Write to Jane.Doe@Acme.com.')).toEqual(['jane.doe@acme.com']);
    expect(identifiers('an @mention or a@b')).toEqual([]);
  });

  it('phone numbers, in national and international forms', () => {
    same('555-123-4567', '(555) 123-4567', '555.123.4567', '+1 555 123 4567', '5551234567');
    same('0161 496 0000', '+44 161 496 0000');
  });

  it('numeric dates', () => {
    same('14/03/2025', '14-03-2025');
  });

  it('ordinary numbers and wording are not identifiers', () => {
    for (const text of [
      'What is the notice period for a contractor?',
      'In 2024 and 1999, and from 2024-2025',
      'Within 30 days, 12 weeks or 365-day periods',
      'See section 4.2 and 4.2.1 of version 3.14',
      'Up to 1000, 1500, 10,000 or 25,000 euros',
      'A 24V pump, 100A fuse, 15kg box at 10:30',
      'COVID-19, Q3, W-2, 189.00 and 14.1%',
      'Between 1000 1500 25,000 and 10,000',
    ]) {
      expect(identifiers(text), text).toEqual([]);
    }
  });
});

describe('QuoteMatcher with identifiers', () => {
  const INVOICE =
    'Invoice INV-2024-00817 for 48,500.00 euros was approved by the finance office. Supplier hotline: +1 (555) 123-4567.';

  it('a short question naming an identifier of the source quotes it', () => {
    expect(
      hits(
        {
          invoice: 'Who approved inv-2024-00817?',
          amount: 'Was 48500 paid?',
          phone: 'Is 555 123 4567 still the hotline?',
          other: 'Who approved INV-2024-00999?',
          plain: 'Who approves invoices?',
        },
        INVOICE,
      ),
    ).toEqual(['amount', 'invoice', 'phone']);
  });

  it('an identifier the new version still contains does not count as removed', () => {
    const newVersion = ['Supplier hotline: 555-123-4567. Invoices are approved by finance.'];
    expect(
      hits(
        { invoice: 'Who approved INV-2024-00817?', phone: 'Call +1 555 123 4567?' },
        INVOICE,
        newVersion,
      ),
    ).toEqual(['invoice']);
  });

  it('a question with an identifier is a candidate even though it is shorter than a run', () => {
    expect(new QuoteMatcher([['q', 'PMP-3300?']]).empty).toBe(false);
  });
});
