import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { MESSAGE_OUTCOMES } from '@app/shared';

/**
 * The evaluation dataset (eval/dataset.json), validated on load. See eval/README.md for what each
 * field means and how it is scored.
 */

const nonEmpty = z.string().trim().min(1);

const documentSchema = z.union([
  z.strictObject({ fixture: nonEmpty, title: nonEmpty }),
  z.strictObject({ synthetic: z.enum(['returns-memo', 'service-levels-v2']), title: nonEmpty }),
]);

const sourceSchema = z.strictObject({
  document: nonEmpty,
  /** The cited pages must intersect these. */
  pages: z.array(z.number().int().positive()).min(1),
  /** When set, the citation must be of this version number. */
  versionNo: z.number().int().positive().optional(),
});

const outcomeSchema = z.enum(MESSAGE_OUTCOMES);

const expectSchema = z.strictObject({
  /** Acceptable outcomes. */
  outcomes: z.array(outcomeSchema).min(1),
  /** True when the question cannot be answered from the documents (abstention is correct). */
  unanswerable: z.boolean().optional(),
  sources: z.array(sourceSchema).optional(),
  /** Verbatim text of the blocks that answer the question; identifies the expected chunks. */
  evidence: z.array(nonEmpty).optional(),
  /** Each item is a list of alternatives; one of them must appear in the answer. */
  mustInclude: z.array(z.array(nonEmpty).min(1)).optional(),
  mustNotInclude: z.array(nonEmpty).optional(),
  /** Regular expressions (case-insensitive) the answer must not match. */
  mustNotMatch: z.array(nonEmpty).optional(),
  /** Human reference answer: for subjective review only, never scored automatically. */
  reference: nonEmpty,
});

const askStepSchema = z.strictObject({
  ask: nonEmpty,
  /** `new` starts a new conversation; by default a case's asks share one (follow-ups). */
  conversation: z.enum(['new', 'same']).optional(),
  /**
   * The standalone question a follow-up should become. Used only by the mocked oracle model; a
   * live run is free to rewrite differently.
   */
  rewriteHint: nonEmpty.optional(),
  expect: expectSchema,
});

const lifecycleFields = {
  /** Indices (into this case's steps) of earlier asks whose answers must now be redacted. */
  expectRedacted: z.array(z.number().int().nonnegative()).default([]),
  /** Text that must no longer exist anywhere in the user's searchable or saved data. */
  expectGone: z.array(nonEmpty).default([]),
};

const replaceStepSchema = z.strictObject({
  replace: nonEmpty,
  with: nonEmpty,
  ...lifecycleFields,
});

const deleteStepSchema = z.strictObject({ delete: nonEmpty, ...lifecycleFields });

const stepSchema = z.union([askStepSchema, replaceStepSchema, deleteStepSchema]);

export const CATEGORIES = [
  'direct',
  'table',
  'multi-passage',
  'unanswerable',
  'partial',
  'conflict',
  'follow-up',
  'citation',
  'lifecycle',
] as const;

const caseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  category: z.enum(CATEGORIES),
  steps: z.array(stepSchema).min(1),
});

const scenarioSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  description: nonEmpty,
  documents: z.array(nonEmpty).min(1),
  cases: z.array(caseSchema).min(1),
});

export const datasetSchema = z
  .strictObject({
    version: z.literal(1),
    notes: z.string(),
    documents: z.record(z.string(), documentSchema),
    scenarios: z.array(scenarioSchema).min(1),
  })
  .superRefine((d, ctx) => {
    const known = (key: string, path: (string | number)[]): void => {
      if (!(key in d.documents)) ctx.addIssue({ code: 'custom', path, message: `unknown ${key}` });
    };
    const ids = new Set<string>();
    d.scenarios.forEach((s, si) => {
      s.documents.forEach((k, i) => {
        known(k, ['scenarios', si, 'documents', i]);
      });
      s.cases.forEach((c, ci) => {
        const path = ['scenarios', si, 'cases', ci];
        if (ids.has(c.id)) ctx.addIssue({ code: 'custom', path, message: `duplicate ${c.id}` });
        ids.add(c.id);
        c.steps.forEach((step, i) => {
          if ('ask' in step) {
            for (const src of step.expect.sources ?? []) known(src.document, [...path, 'steps', i]);
            return;
          }
          const target = 'replace' in step ? step.replace : step.delete;
          if (!s.documents.includes(target)) {
            ctx.addIssue({ code: 'custom', path, message: `${target} not in scenario` });
          }
          if ('with' in step) known(step.with, [...path, 'steps', i]);
          for (const r of step.expectRedacted) {
            const earlier = c.steps[r];
            if (r >= i || !earlier || !('ask' in earlier)) {
              ctx.addIssue({ code: 'custom', path, message: `expectRedacted ${r} is not an ask` });
            }
          }
        });
      });
    });
  });

export type Dataset = z.infer<typeof datasetSchema>;
export type DatasetDocument = Dataset['documents'][string];
export type Scenario = Dataset['scenarios'][number];
export type EvalCase = Scenario['cases'][number];
export type Step = EvalCase['steps'][number];
export type AskStep = z.infer<typeof askStepSchema>;
export type TurnExpect = AskStep['expect'];
export type Category = (typeof CATEGORIES)[number];

export const DATASET_PATH = new URL('./dataset.json', import.meta.url);

export function loadDataset(path: URL = DATASET_PATH): Dataset {
  return datasetSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

export function isAsk(step: Step): step is AskStep {
  return 'ask' in step;
}

/** Number of cases, asks, and asks that continue an existing conversation (follow-ups). */
export function datasetCounts(
  d: Dataset,
  only?: ReadonlySet<string>,
): {
  cases: number;
  asks: number;
  followUps: number;
} {
  let cases = 0;
  let asks = 0;
  let followUps = 0;
  for (const s of d.scenarios) {
    for (const c of s.cases) {
      if (only && !only.has(c.id)) continue;
      cases++;
      let inConversation = false;
      for (const step of c.steps) {
        if (!isAsk(step)) continue;
        asks++;
        if (step.conversation === 'new') inConversation = false;
        if (inConversation) followUps++;
        inConversation = true;
      }
    }
  }
  return { cases, asks, followUps };
}
