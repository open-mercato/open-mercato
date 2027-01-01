import { z } from 'zod'
import type { ScorerDefinition } from '../types'
import { skipped } from '../types'
import { judgeMaxInputCharsSchema, judgeRubricSchema } from '../judgeRubric'
import { rubricKeySchema, rubricTuningShape } from '../rubrics'
import { baseConfigSchema } from './shared'

const I18N = 'agent_orchestrator.evalAssertions.scorer'

/**
 * Three mutually exclusive shapes:
 *
 * - `{ rubricRef }` names a library rubric (`lib/eval/rubrics`) plus optional tuning.
 *   Whether the ref exists depends on the agent, so callers that know it check that separately;
 * - `{ rubric: string }`, the plain-text rubric eval set files use, lifted into a binary
 *   rubric by `normalizeJudgeRubric`;
 * - the structured `JudgeRubric` (choice scoring, evaluation steps, sampling).
 */
const noRubricRef = z.object({ rubricRef: z.never().optional() })
const judgeConfig = z.union([
  baseConfigSchema.extend({ rubricRef: rubricKeySchema, ...rubricTuningShape }).strict(),
  baseConfigSchema
    .extend({
      rubric: z.string().min(1),
      includeInput: z.boolean().optional(),
      maxInputChars: judgeMaxInputCharsSchema.optional(),
    })
    .and(noRubricRef),
  judgeRubricSchema.and(baseConfigSchema).and(noRubricRef),
])
export type JudgeConfig = z.infer<typeof judgeConfig>

/**
 * `llm_judge` is a first-class registry member so `GET /eval-scorers` can project
 * it and the generated form can render it — it is the registry's hardest scorer,
 * not a parallel mechanism.
 *
 * Its `score` is a deliberate no-op returning SKIPPED. A judge verdict needs an
 * async model round-trip, and `ScorerDefinition.score` is contractually a PURE,
 * SYNCHRONOUS function — that purity is what guarantees online/offline parity for
 * the deterministic tier. Judge scoring therefore runs on its own async path in
 * `lib/eval/llmJudge.ts`, which reads this definition's `configSchema` for
 * validation. Callers of the deterministic evaluator never reach this branch:
 * `evaluateRun` selects assertions by `type: 'deterministic'`.
 */
export const llmJudge: ScorerDefinition<JudgeConfig> = {
  scorerKey: 'llm_judge',
  labelKey: `${I18N}.llm_judge`,
  group: 'judge',
  kind: 'llm_judge',
  configSchema: judgeConfig,
  fields: [
    {
      name: 'rubricRef',
      kind: 'text',
      labelKey: `${I18N}.llm_judge.field.rubricRef`,
      hintKey: `${I18N}.llm_judge.field.rubricRef.hint`,
      suggest: 'rubric',
    },
    {
      name: 'promptTemplate',
      kind: 'textarea',
      labelKey: `${I18N}.llm_judge.field.rubric`,
      hintKey: `${I18N}.llm_judge.field.rubric.hint`,
      placeholderKey: `${I18N}.llm_judge.field.rubric.placeholder`,
    },
    {
      name: 'threshold',
      kind: 'slider',
      labelKey: `${I18N}.llm_judge.field.threshold`,
      hintKey: `${I18N}.llm_judge.field.threshold.hint`,
      min: 0,
      max: 1,
      step: 0.05,
      default: 0.5,
    },
    {
      name: 'samples',
      kind: 'number',
      labelKey: `${I18N}.llm_judge.field.samples`,
      hintKey: `${I18N}.llm_judge.field.samples.hint`,
      min: 1,
      max: 9,
      step: 2,
      default: 1,
    },
    {
      name: 'requireReasoning',
      kind: 'boolean',
      labelKey: `${I18N}.llm_judge.field.requireReasoning`,
      hintKey: `${I18N}.llm_judge.field.requireReasoning.hint`,
      default: true,
    },
  ],
  needsExpected: () => false,
  score: () => skipped('unknown_scorer', { reason: 'llm_judge is scored asynchronously by the judge runner' }),
}

export const judgeScorers = [llmJudge] as const
