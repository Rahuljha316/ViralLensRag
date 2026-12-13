import type { EvalRun, TurnRecord } from './runner.js';
import type { Ratio, Summary } from './scoring.js';

/** Markdown rendering of an evaluation run. */

const pct = (r: Ratio): string =>
  r.rate === null ? 'n/a' : `${(r.rate * 100).toFixed(1)}% (${r.n}/${r.of})`;

export interface RunHeader {
  mode: 'mocked' | 'live';
  startedAt: string;
  embeddingModel: string;
  llmModel: string;
  /** Provider request counts and estimated tokens (live only). */
  usage?: string[];
  notes?: string[];
}

export function summaryTable(s: Summary): string {
  const rows: [string, string][] = [
    ['Turns (errors)', `${s.turns} (${s.errors})`],
    ['Outcome accuracy', pct(s.outcomeAccuracy)],
    ['Evidence anchored in stored chunks', pct(s.retrieval.anchored)],
    ['Retrieval recall@1', pct(s.retrieval.recallAt1)],
    ['Retrieval recall@3', pct(s.retrieval.recallAt3)],
    ['Retrieval recall@k (fused top-k)', pct(s.retrieval.recallAtK)],
    ['Evidence sent to the model', pct(s.retrieval.inContext)],
    ['MRR', s.retrieval.mrr === null ? 'n/a' : s.retrieval.mrr.toFixed(3)],
    ['Stale chunks retrieved', String(s.retrieval.staleRetrieved)],
    ['Citation validity', pct(s.citations.validity)],
    ['Citation precision (expected document and page)', pct(s.citations.precision)],
    ['Expected sources cited', pct(s.citations.sourceRecall)],
    ['Correct abstention (unanswerable)', pct(s.abstention.correct)],
    ['False abstention (answerable)', pct(s.abstention.falseAbstention)],
    ['Answer correctness (required facts)', pct(s.answerCorrectness)],
    ['Lifecycle checks', pct(s.lifecycle)],
  ];
  const problems = Object.entries(s.citations.problems);
  if (problems.length)
    rows.push(['Citation problems', problems.map(([k, v]) => `${k}: ${v}`).join(', ')]);
  return ['| Metric | Value |', '| --- | --- |', ...rows.map(([k, v]) => `| ${k} | ${v} |`)].join(
    '\n',
  );
}

function categoryTable(s: Summary): string {
  const rows = Object.entries(s.byCategory).map(
    ([cat, c]) => `| ${cat} | ${c.turns} | ${c.outcomeOk}/${c.turns} | ${pct(c.answerCorrect)} |`,
  );
  return [
    '| Category | Turns | Outcome as expected | Correct (facts or abstention) |',
    '| --- | --- | --- | --- |',
    ...rows,
  ].join('\n');
}

const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');

function verdict(t: TurnRecord): string {
  if (t.error) return `ERROR ${t.error}`;
  const s = t.score;
  if (!s) return '?';
  const correct = s.answerCorrect ?? s.abstentionCorrect;
  const parts = [s.outcomeOk ? 'outcome ok' : `outcome ${t.outcome ?? '?'}`];
  if (correct !== null) parts.push(correct ? 'correct' : 'INCORRECT');
  if (s.content.missingTerms.length) {
    parts.push(`missing ${s.content.missingTerms.map((a) => a.join('/')).join(', ')}`);
  }
  if (s.content.forbiddenFound.length)
    parts.push(`forbidden ${s.content.forbiddenFound.join(', ')}`);
  if (s.retrieval.evidence) {
    parts.push(`evidence ranks ${s.retrieval.ranks.map((r) => r ?? '-').join(',')}`);
  }
  if (s.citations.total) {
    parts.push(
      `citations ${s.citations.valid}/${s.citations.total} valid, ${s.citations.relevant}/${s.citations.total} on expected pages`,
    );
  }
  return parts.join('; ');
}

export function renderMarkdown(header: RunHeader, run: EvalRun): string {
  const out: string[] = [
    `# Evaluation run: ${header.mode}`,
    '',
    `- Started: ${header.startedAt}`,
    `- Embedding model: \`${header.embeddingModel}\``,
    `- LLM: \`${header.llmModel}\``,
    ...(header.notes ?? []).map((n) => `- ${n}`),
    ...(header.usage ?? []).map((u) => `- ${u}`),
    '',
    '## Deterministic metrics',
    '',
    summaryTable(run.summary),
    '',
    categoryTable(run.summary),
    '',
    '## Lifecycle checks',
    '',
    '| Case | Check | Result |',
    '| --- | --- | --- |',
    ...run.lifecycle.map(
      (l) => `| ${l.caseId} | ${cell(l.name)} | ${l.ok ? 'pass' : 'FAIL'}: ${cell(l.detail)} |`,
    ),
    '',
    '## Turns',
    '',
    'Answers are shown next to the human reference for subjective review; only the verdict column',
    'is computed.',
    '',
  ];
  for (const t of run.turns) {
    out.push(
      `### ${t.caseId} (step ${t.step}, ${t.category})`,
      '',
      `- Question: ${t.question}`,
      `- Expected outcome: ${t.expectedOutcomes.join(' or ')}; got: ${t.outcome ?? 'none'}`,
      `- Verdict: ${verdict(t)}`,
      `- Retrieval: full-text hits ${t.retrieval.ftsCandidates ?? '-'}, best similarity ${t.retrieval.bestSimilarity ?? '-'}, passages sent ${t.retrieval.contextChunks}${t.retrieval.earlyExit ? `, early exit ${t.retrieval.earlyExit}` : ''}${t.retrieval.rewrite ? `, rewrite ${t.retrieval.rewrite}` : ''}`,
      `- Reference: ${t.reference}`,
      '',
      '```text',
      t.answer || '(no answer)',
      '```',
      '',
    );
    if (t.citations.length) {
      out.push(
        ...t.citations.map(
          (c, i) =>
            `${i + 1}. ${c.document ?? '?'} v${c.versionNo} p.${c.pages}: "${cell(c.quote)}"`,
        ),
        '',
      );
    }
    if (t.missing.length) out.push(`Missing: ${t.missing.map(cell).join('; ')}`, '');
    if (t.removedClaims) out.push(`Removed by support checking: ${t.removedClaims}`, '');
  }
  return out.join('\n');
}
