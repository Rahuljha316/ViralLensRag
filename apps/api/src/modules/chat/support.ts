import type {
  LlmCallOptions,
  LlmProvider,
  SupportCheckResult,
  SupportClaim,
  SupportLabel,
} from '../../providers/llm/types.js';
import type { ContextPassage } from '../retrieval/context.js';
import { pageLabel } from '../retrieval/context.js';
import type { MappedCitation } from './citations.js';
import type { ModelStatus, ParsedAnswer } from './parse.js';

/**
 * Sentence-level support checking (PLAN.md §12 step 8, D9).
 *
 * A valid citation pointer proves only that the model pointed at a real passage, not that the
 * sentence says what the passage says. Every sentence of the answer is therefore checked on its
 * own, against ONLY the excerpts that sentence cites:
 *
 * 1. Lexical check (deterministic, cannot be argued with): every number, percentage, amount and
 *    dated month in the sentence must appear in its cited excerpts, and every capitalised name
 *    must appear in them or in the cited document's title. A sentence that fails is removed
 *    whatever the model checker says, so a passage that manipulates the checker still cannot
 *    get an invented figure through.
 * 2. Model check (one call, effort `low`, structured output): each remaining sentence is
 *    labelled `supported`, `unsupported` or `non_factual`. A missing or contradictory verdict
 *    counts as `unsupported`.
 *
 * Kept: cited sentences labelled `supported` (these are the answer's claims); cited sentences
 * labelled `non_factual` (for example "the documents disagree [1][2]"); uncited sentences
 * labelled `non_factual` that contain no number, percentage or date. Everything else is removed.
 * Citations used only by removed sentences are dropped and the markers renumbered.
 *
 * Outcome: no supported claim left -> `not_found`; anything removed -> `partial`; otherwise the
 * model's own status. Automated checking is not proof (README risk): a plausible paraphrase that
 * misstates the excerpt without changing any number or name relies on the model check alone.
 */

// --- splitting the answer into sentences -----------------------------------------------------

/** One sentence (or heading, list item, table row) of the answer body. */
export interface AnswerUnit {
  /** Index of the body line this unit is on. */
  line: number;
  /** Exactly as in the body, citation markers and trailing whitespace included. */
  raw: string;
  /** Without markers, trimmed: what is checked. */
  text: string;
  /** Citation ordinals in the unit, in order, without duplicates. */
  ordinals: number[];
  /** No letters or digits (a table rule, stray punctuation): kept, never checked. */
  structural: boolean;
}

export interface SplitBody {
  /** Per line: the list/heading prefix and the units after it. */
  lines: { prefix: string; units: AnswerUnit[] }[];
}

const LINE_PREFIX = /^(\s*(?:[-*•+]|\d{1,3}[.)]|#{1,6}|>)\s+)/;
const BOUNDARY = /[.!?]+["'’”)]*((?:\s*\[\d+\])*)(?=\s|$)/g;
const MARKER = /\[(\d+)\]/g;
const MARKER_WITH_SPACE = /\s?\[\d+\]/g;
const HAS_WORD = /[\p{L}\p{N}]/u;
/** Lower-case words that end with a period but do not end a sentence. */
const ABBREVIATIONS = new Set([
  'e.g',
  'i.e',
  'etc',
  'vs',
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'no',
  'nos',
  'approx',
  'inc',
  'ltd',
  'co',
  'corp',
  'fig',
  'sec',
  'art',
  'p',
  'pp',
  'para',
  'cf',
  'st',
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
]);

function ordinalsOf(raw: string, maxOrdinal: number): number[] {
  const out: number[] = [];
  for (const m of raw.matchAll(MARKER)) {
    const n = Number(m[1]);
    if (n >= 1 && n <= maxOrdinal && !out.includes(n)) out.push(n);
  }
  return out;
}

function unit(line: number, raw: string, maxOrdinal: number): AnswerUnit {
  const text = raw.replace(MARKER_WITH_SPACE, '').trim();
  return {
    line,
    raw,
    text,
    ordinals: ordinalsOf(raw, maxOrdinal),
    structural: !HAS_WORD.test(text),
  };
}

/** Splits one line (without its prefix) into sentences; their `raw` texts concatenate to it. */
function splitSentences(rest: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  for (const m of rest.matchAll(BOUNDARY)) {
    const markers = m[1] ?? '';
    if (markers.trim() === '' && m[0].startsWith('.') && m[0].length === 1) {
      // A single period: not a boundary after an abbreviation or an initial ("J. Smith").
      const before = /(\S+)$/.exec(rest.slice(start, m.index))?.[1] ?? '';
      const word = before.toLowerCase().replace(/^[("'“‘]+/, '');
      if (ABBREVIATIONS.has(word) || /^\p{Lu}$/u.test(before)) continue;
    }
    let end = m.index + m[0].length;
    while (end < rest.length && /\s/.test(rest[end] ?? '')) end++;
    pieces.push(rest.slice(start, end));
    start = end;
  }
  if (start < rest.length) pieces.push(rest.slice(start));
  return pieces.filter((p) => p.length > 0);
}

export function splitBody(body: string, maxOrdinal: number): SplitBody {
  return {
    lines: body.split('\n').map((lineText, line) => {
      const prefix = LINE_PREFIX.exec(lineText)?.[1] ?? '';
      const rest = lineText.slice(prefix.length);
      return { prefix, units: splitSentences(rest).map((raw) => unit(line, raw, maxOrdinal)) };
    }),
  };
}

// --- lexical check ---------------------------------------------------------------------------

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
];
const MONTH_WORD =
  '(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)';
/** A month next to a number ("March 3", "3 March", "May 2024"): "may" alone is a verb. */
const DATED_MONTH = new RegExp(
  `\\b${MONTH_WORD}\\.?,?\\s+\\d|\\d(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_WORD}\\b`,
  'gi',
);
const ANY_MONTH = new RegExp(`\\b${MONTH_WORD}\\b`, 'gi');

const NUMBER_WORDS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
  hundred: 100,
  thousand: 1000,
  million: 1_000_000,
  billion: 1_000_000_000,
};

/**
 * Number words become digits. In a CLAIM "one" is left alone ("no one", "one of the"); in the
 * EVIDENCE every number word counts, so "one day" in a passage supports "1 day" in an answer.
 */
function numberWordsToDigits(text: string, includeOne: boolean): string {
  return text.replace(/\b[a-z]+\b/gi, (w, offset: number) => {
    const lower = w.toLowerCase();
    if (lower === 'one' && !includeOne) return w;
    // "2,602 thousand": a scale word after a figure is that figure's unit, not the number 1000.
    // It is checked as a word instead (see `scaledFigures`).
    if (SCALE_WORDS.has(lower) && /\d\s*$/.test(text.slice(0, offset))) return w;
    const n = NUMBER_WORDS[lower];
    return n === undefined ? w : String(n);
  });
}

const SCALE_WORDS = new Set(['hundred', 'thousand', 'million', 'billion']);
const SCALED_FIGURE = /\d\s*(hundred|thousand|million|billion)\b/gi;

/** Scale words used as a figure's unit ("2,602 thousand" → "thousand"), lower-cased. */
function scaledFigures(text: string): string[] {
  return [...text.matchAll(SCALED_FIGURE)].map((m) => (m[1] ?? '').toLowerCase());
}

function canonicalNumber(token: string): string {
  // Thousands separators: "1,200" -> "1200"; a decimal comma ("1,5") stays a separator.
  const plain = token.replace(/,(?=\d{3}(?!\d))/g, '');
  const n = Number(plain.replace(',', '.'));
  return Number.isFinite(n) ? String(n) : plain;
}

const NUMBER_TOKEN = /\d+(?:[.,]\d+)*/g;
const PERCENT = /(\d+(?:[.,]\d+)*)\s*(?:%|percent\b|per cent\b)/gi;

function numbers(text: string): Set<string> {
  return new Set([...text.matchAll(NUMBER_TOKEN)].map((m) => canonicalNumber(m[0])));
}

function percents(text: string): Set<string> {
  return new Set([...text.matchAll(PERCENT)].map((m) => canonicalNumber(m[1] ?? '')));
}

function monthKey(word: string): string {
  const w = word.toLowerCase().replace(/\.$/, '');
  return MONTHS.find((m) => m.startsWith(w.slice(0, 3))) ?? w;
}

function datedMonths(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(DATED_MONTH)) out.add(monthKey(m[1] ?? m[2] ?? ''));
  return out;
}

function anyMonths(text: string): Set<string> {
  return new Set([...text.matchAll(ANY_MONTH)].map((m) => monthKey(m[1] ?? '')));
}

/** Capitalised words that are ordinary sentence words, not names. */
const NOT_NAMES = new Set(
  (
    'a an the this that these those it its i we you he she they there here then than and or ' +
    'but nor so yet if in on at by for of to from with without within under over after before ' +
    'during per according as also however therefore thus note yes no not all any each every ' +
    'both either neither some most many much more less only one two none other another such ' +
    'what which who whom whose when where why how while although though because since until ' +
    'unless whether answer answers summary status missing document documents source sources ' +
    'passage passages excerpt section table page pages total overall additionally finally ' +
    'first second third last next previous above below see refer is are was were be been'
  ).split(' '),
);

/** Words of a name candidate list: capitalised, not the sentence's first word. */
function nameCandidates(sentence: string): string[] {
  const words = [...sentence.matchAll(/[\p{L}\p{N}][\p{L}\p{N}'’&-]*/gu)];
  const out: string[] = [];
  words.forEach((m, i) => {
    if (i === 0) return;
    const w = m[0];
    if (!/^\p{Lu}/u.test(w) || !/^[\p{L}'’&-]+$/u.test(w) || w.length < 2) return;
    const base = w.replace(/['’]s$/u, '');
    const lower = base.toLowerCase();
    if (NOT_NAMES.has(lower) || MONTHS.includes(lower) || lower in NUMBER_WORDS) return;
    // After a colon or a quote a capital is ordinary sentence case.
    const before = sentence.slice(0, m.index).trimEnd();
    if (/[:;"“(]$/.test(before)) return;
    out.push(lower);
  });
  return out;
}

function wordSet(text: string): Set<string> {
  return new Set(
    [...text.toLowerCase().matchAll(/[\p{L}\p{N}][\p{L}\p{N}&-]*/gu)].map((m) => m[0]),
  );
}

function nameFound(name: string, words: ReadonlySet<string>): boolean {
  if (words.has(name)) return true;
  // Plural and possessive tolerance: "Nordics" vs "Nordic".
  if (name.endsWith('s') && words.has(name.slice(0, -1))) return true;
  return words.has(`${name}s`);
}

export interface LexicalResult {
  ok: boolean;
  /** What failed, for tests and counts only: never logged with values. */
  missing: { kind: 'number' | 'percent' | 'month' | 'name'; value: string }[];
}

/**
 * Deterministic check of a sentence against its evidence: numbers, percentages, dated months and
 * names in the sentence must occur in the evidence (`titles` also count for names).
 */
export function lexicalCheck(
  sentence: string,
  evidence: string,
  titles: readonly string[] = [],
): LexicalResult {
  const claim = numberWordsToDigits(sentence, false);
  const source = numberWordsToDigits(evidence, true);
  const missing: LexicalResult['missing'] = [];

  // A number in a cited document's title identifies that document ("Customer File 2291"), so a
  // sentence naming it is not unsupported for that reason alone (names are treated the same way).
  const sourceNumbers = numbers(`${source}\n${numberWordsToDigits(titles.join('\n'), true)}`);
  for (const n of numbers(claim)) {
    if (!sourceNumbers.has(n)) missing.push({ kind: 'number', value: n });
  }
  const sourcePercents = percents(source);
  for (const p of percents(claim)) {
    if (!sourcePercents.has(p)) missing.push({ kind: 'percent', value: p });
  }
  const sourceMonths = anyMonths(source);
  for (const m of datedMonths(claim)) {
    if (!sourceMonths.has(m)) missing.push({ kind: 'month', value: m });
  }
  const words = wordSet(`${evidence}\n${titles.join('\n')}`);
  for (const name of nameCandidates(sentence)) {
    if (!nameFound(name, words)) missing.push({ kind: 'name', value: name });
  }
  // The unit of a scaled figure must be stated too ("thousand" or "thousands", any case), so
  // "2,602 million" is not supported by an excerpt that says thousands.
  const evidenceWords = wordSet(evidence);
  for (const scale of new Set(scaledFigures(sentence))) {
    if (!nameFound(scale, evidenceWords)) missing.push({ kind: 'number', value: scale });
  }
  return { ok: missing.length === 0, missing };
}

/** True when a sentence states a number, percentage or date (never kept uncited). */
export function hasSpecifics(sentence: string): boolean {
  const claim = numberWordsToDigits(sentence, false);
  NUMBER_TOKEN.lastIndex = 0;
  return NUMBER_TOKEN.test(claim) || datedMonths(claim).size > 0;
}

// --- evidence --------------------------------------------------------------------------------

/**
 * The excerpts a sentence cites: the stored quoted text of each citation, with the table's
 * header row when the citation is of later rows (a row means little without its header).
 */
export function evidenceFor(
  ordinals: readonly number[],
  citations: readonly MappedCitation[],
  passages: readonly ContextPassage[],
): { title: string; text: string; documentTitle: string }[] {
  return ordinals.flatMap((n) => {
    const c = citations[n - 1];
    if (!c) return [];
    const passage = passages.find((p) => p.chunk.chunkId === c.chunkId);
    const header =
      passage && passage.chunk.kind === 'table' && c.blockStart > 0
        ? passage.blockList[0]?.text
        : undefined;
    return [
      {
        title: `${c.documentTitle} · v${c.versionNo} · ${pageLabel(c.pageStart, c.pageEnd)}`,
        text: header ? `${header}\n${c.quotedText}` : c.quotedText,
        documentTitle: c.documentTitle,
      },
    ];
  });
}

// --- the check -------------------------------------------------------------------------------

export type UnitDecision =
  'structural' | 'supported' | 'non_factual' | 'lexical_failed' | 'unsupported' | 'uncited';

export interface SupportStats {
  /** Units that were checked (not structural). */
  claims: number;
  cited: number;
  supported: number;
  nonFactualKept: number;
  lexicalFailed: number;
  checkerUnsupported: number;
  uncitedRemoved: number;
  checkerCalled: boolean;
  /** Verdicts for unknown ids, or conflicting duplicates: model output problems. */
  badVerdicts: number;
}

export type SupportOutcome =
  | {
      kind: 'checked';
      status: ModelStatus;
      /** Body rebuilt from the kept units, markers renumbered; empty when nothing remains. */
      body: string;
      citations: MappedCitation[];
      removed: number;
      stats: SupportStats;
      decisions: UnitDecision[];
    }
  /** The checker replied but unusably (refusal, truncation, malformed output twice). */
  | { kind: 'unusable'; stats: SupportStats; attempts: number };

export interface SupportDeps {
  llm: Pick<LlmProvider, 'checkSupport'>;
  /** Wraps provider calls (maps provider errors to 503 in the chat flow). */
  call?: <T>(fn: () => Promise<T>) => Promise<T>;
}

function mergeVerdicts(
  verdicts: readonly { id: number; label: SupportLabel }[],
  ids: ReadonlySet<number>,
): { labels: Map<number, SupportLabel>; bad: number } {
  const labels = new Map<number, SupportLabel>();
  let bad = 0;
  for (const v of verdicts) {
    if (!ids.has(v.id)) {
      bad++;
      continue;
    }
    const prev = labels.get(v.id);
    if (prev !== undefined && prev !== v.label) {
      // Contradictory duplicates: the conservative reading.
      bad++;
      labels.set(v.id, 'unsupported');
    } else {
      labels.set(v.id, v.label);
    }
  }
  return { labels, bad };
}

function rebuild(
  split: SplitBody,
  keep: ReadonlySet<AnswerUnit>,
  citations: readonly MappedCitation[],
): { body: string; citations: MappedCitation[] } {
  // New numbering in order of first use among the kept units.
  const renumber = new Map<number, number>();
  const kept: MappedCitation[] = [];
  for (const line of split.lines) {
    for (const u of line.units) {
      if (!keep.has(u)) continue;
      for (const n of u.ordinals) {
        if (renumber.has(n)) continue;
        const c = citations[n - 1];
        if (!c) continue;
        kept.push(c);
        renumber.set(n, kept.length);
      }
    }
  }
  const lines: string[] = [];
  for (const line of split.lines) {
    if (line.units.length === 0) {
      lines.push(line.prefix.trim() === '' ? '' : line.prefix);
      continue;
    }
    const units = line.units.filter((u) => keep.has(u));
    // A line whose every non-structural unit was removed is dropped with its prefix.
    if (!units.some((u) => !u.structural) && line.units.some((u) => !u.structural)) continue;
    const text = units
      .map((u) =>
        u.raw.replace(/(\s?)\[(\d+)\]/g, (_m, space: string, n: string) => {
          const next = renumber.get(Number(n));
          return next === undefined ? '' : `${space}[${next}]`;
        }),
      )
      .join('')
      .trimEnd();
    lines.push(line.prefix + text);
  }
  const body = lines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { body, citations: kept };
}

/** Runs the lexical and model checks over a parsed ANSWERED / PARTIAL / CONFLICT reply. */
export async function checkSupport(
  deps: SupportDeps,
  input: {
    question: string;
    parsed: ParsedAnswer;
    passages: readonly ContextPassage[];
  },
  opts: LlmCallOptions = {},
): Promise<SupportOutcome> {
  const { parsed, passages, question } = input;
  const call = deps.call ?? (<T>(fn: () => Promise<T>) => fn());
  const split = splitBody(parsed.body, parsed.citations.length);
  const units = split.lines.flatMap((l) => l.units);

  const stats: SupportStats = {
    claims: 0,
    cited: 0,
    supported: 0,
    nonFactualKept: 0,
    lexicalFailed: 0,
    checkerUnsupported: 0,
    uncitedRemoved: 0,
    checkerCalled: false,
    badVerdicts: 0,
  };
  const decisions = new Map<AnswerUnit, UnitDecision>();
  const toCheck: { unit: AnswerUnit; claim: SupportClaim }[] = [];

  for (const u of units) {
    if (u.structural) {
      decisions.set(u, 'structural');
      continue;
    }
    stats.claims++;
    if (u.ordinals.length === 0) {
      toCheck.push({ unit: u, claim: { id: toCheck.length + 1, text: u.text, evidence: [] } });
      continue;
    }
    stats.cited++;
    const evidence = evidenceFor(u.ordinals, parsed.citations, passages);
    const lexical = lexicalCheck(
      u.text,
      evidence.map((e) => e.text).join('\n'),
      evidence.map((e) => e.documentTitle),
    );
    if (!lexical.ok) {
      decisions.set(u, 'lexical_failed');
      stats.lexicalFailed++;
      continue;
    }
    toCheck.push({
      unit: u,
      claim: {
        id: toCheck.length + 1,
        text: u.text,
        evidence: evidence.map((e) => ({ title: e.title, text: e.text })),
      },
    });
  }

  // Only cited sentences can be supported. Without one, nothing can survive: no model call.
  const anyCited = toCheck.some((t) => t.claim.evidence.length > 0);
  let labels = new Map<number, SupportLabel>();
  if (anyCited) {
    stats.checkerCalled = true;
    const claims = toCheck.map((t) => t.claim);
    let result: SupportCheckResult | null = null;
    let attempts = 0;
    while (attempts < 2) {
      attempts++;
      result = await call(() => deps.llm.checkSupport({ question, claims }, opts));
      // A refusal is final; malformed or truncated output is retried once.
      if (result.verdicts !== null || result.stopReason === 'refusal') break;
    }
    if (!result?.verdicts) return { kind: 'unusable', stats, attempts };
    const merged = mergeVerdicts(result.verdicts, new Set(claims.map((c) => c.id)));
    labels = merged.labels;
    stats.badVerdicts = merged.bad;
  }

  for (const { unit: u, claim } of toCheck) {
    const label = labels.get(claim.id) ?? 'unsupported';
    if (claim.evidence.length > 0) {
      if (label === 'supported') {
        decisions.set(u, 'supported');
        stats.supported++;
      } else if (label === 'non_factual') {
        decisions.set(u, 'non_factual');
        stats.nonFactualKept++;
      } else {
        decisions.set(u, 'unsupported');
        stats.checkerUnsupported++;
      }
    } else if (label === 'non_factual' && !hasSpecifics(u.text)) {
      decisions.set(u, 'non_factual');
      stats.nonFactualKept++;
    } else {
      decisions.set(u, 'uncited');
      stats.uncitedRemoved++;
    }
  }

  const keep = new Set(
    units.filter((u) => {
      const d = decisions.get(u);
      return d === 'structural' || d === 'supported' || d === 'non_factual';
    }),
  );
  const removed = stats.lexicalFailed + stats.checkerUnsupported + stats.uncitedRemoved;
  const ordered = units.map((u) => decisions.get(u) ?? 'unsupported');

  if (stats.supported === 0) {
    return {
      kind: 'checked',
      status: 'not_found',
      body: '',
      citations: [],
      removed,
      stats,
      decisions: ordered,
    };
  }
  const rebuilt = rebuild(split, keep, parsed.citations);
  return {
    kind: 'checked',
    status: removed > 0 ? 'partial' : parsed.status,
    body: rebuilt.body,
    citations: rebuilt.citations,
    removed,
    stats,
    decisions: ordered,
  };
}
