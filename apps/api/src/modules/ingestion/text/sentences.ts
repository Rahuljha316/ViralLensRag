/**
 * Sentence splitting for prose blocks (PLAN.md §10 step 5: one block = one sentence). Heuristic:
 * a sentence ends at `.`, `!` or `?` (plus closing quotes/brackets) followed by whitespace and an
 * uppercase letter, digit, opening quote or bracket, except after common abbreviations and
 * single-letter initials. Decimals and version numbers never split (no whitespace after the dot).
 */

const ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'mt',
  'vs',
  'etc',
  'e.g',
  'i.e',
  'cf',
  'al',
  'fig',
  'figs',
  'no',
  'nos',
  'vol',
  'vols',
  'p',
  'pp',
  'para',
  'sec',
  'ch',
  'art',
  'ref',
  'eq',
  'approx',
  'est',
  'inc',
  'ltd',
  'co',
  'corp',
  'dept',
  'univ',
  'jan',
  'feb',
  'mar',
  'apr',
  'jun',
  'jul',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
  'u.s',
  'u.k',
  'e.u',
  'min',
  'max',
  'tel',
]);

/** Longest block, in characters. Longer sentences are split at word boundaries. */
export const MAX_BLOCK_CHARS = 800;
/** Fragments shorter than this are merged into the following sentence ("a)", "1."). */
const MIN_SENTENCE_CHARS = 12;

const BOUNDARY = /([.!?]+)(["'’”)\]]*)(\s+)(?=["'‘“([]?[\p{Lu}\p{N}])/gu;

export function splitSentences(text: string): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const parts: string[] = [];
  let start = 0;
  for (const m of clean.matchAll(BOUNDARY)) {
    const end = m.index + (m[1]?.length ?? 0) + (m[2]?.length ?? 0);
    if ((m[1] ?? '') === '.' && isAbbreviation(clean.slice(start, m.index))) continue;
    parts.push(clean.slice(start, end).trim());
    start = end + (m[3]?.length ?? 0);
  }
  parts.push(clean.slice(start).trim());

  const merged: string[] = [];
  let carry = '';
  for (const p of parts.filter(Boolean)) {
    const s = carry ? `${carry} ${p}` : p;
    if (s.length < MIN_SENTENCE_CHARS) carry = s;
    else {
      merged.push(s);
      carry = '';
    }
  }
  if (carry) {
    const last = merged.pop();
    merged.push(last === undefined ? carry : `${last} ${carry}`);
  }
  return merged.flatMap((s) => splitLong(s, MAX_BLOCK_CHARS));
}

function isAbbreviation(before: string): boolean {
  const word = /([\p{L}.]+)$/u.exec(before)?.[1] ?? '';
  if (!word) return false;
  if (/^\p{Lu}$/u.test(word)) return true; // an initial: "J. Smith"
  return ABBREVIATIONS.has(word.toLowerCase());
}

/** Splits at the last space before `max` characters; hard-splits words longer than `max`. */
export function splitLong(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf(' ', max);
    if (cut <= max / 2) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}
