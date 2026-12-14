import { z } from 'zod'
import type { IntegrityRule } from '../../../data/validators'

/**
 * The read-only "Integrity rules" list the agent detail API returns (spec
 * `2026-10-21-output-integrity-guardrails` → UI/UX): rule id, its optional
 * label and description, kind, the action a violation takes, and what the rule
 * is bound to (checker, tools or resolver). Paths and checker config stay out.
 */
export const integrityRuleListItemSchema = z.object({
  id: z.string(),
  label: z.string().nullable(),
  description: z.string().nullable(),
  kind: z.string(),
  onViolation: z.string().nullable(),
  reviewRoute: z.enum(['flag', 'review']).nullable(),
  checker: z.string().nullable(),
  resolver: z.string().nullable(),
  tools: z.array(z.string()),
})
export type IntegrityRuleListItem = z.infer<typeof integrityRuleListItemSchema>

function bindingOf(rule: IntegrityRule): Pick<IntegrityRuleListItem, 'checker' | 'resolver' | 'tools'> {
  if (rule.kind === 'custom') return { checker: rule.checker, resolver: null, tools: [] }
  if (rule.kind === 'reference_exists') return { checker: null, resolver: rule.resolver, tools: [] }
  if (rule.kind === 'tool_consulted') return { checker: null, resolver: null, tools: [...rule.tools] }
  return { checker: null, resolver: null, tools: [] }
}

export function listIntegrityRules(rules: readonly IntegrityRule[] | undefined): IntegrityRuleListItem[] {
  return (rules ?? []).map((rule) => ({
    id: rule.id,
    label: rule.label ?? null,
    description: rule.description ?? null,
    kind: rule.kind,
    onViolation: rule.kind === 'abstain_or_review' ? null : rule.onViolation,
    reviewRoute: rule.kind === 'abstain_or_review' ? rule.needsReview?.route ?? null : null,
    ...bindingOf(rule),
  }))
}
