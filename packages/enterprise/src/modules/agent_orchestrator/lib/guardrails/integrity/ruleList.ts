import { z } from 'zod'
import type { EvidenceQuoteRule, IntegrityRule } from '../../../data/validators'

export const evidenceQuoteSourceKindSchema = z.enum([
  'input',
  'fromItem',
  'fromToolResult',
  'fromCitableSources',
])
export type EvidenceQuoteSourceKind = z.infer<typeof evidenceQuoteSourceKindSchema>

/**
 * The read-only "Integrity rules" list the agent detail API returns (spec
 * `2026-10-21-output-integrity-guardrails` → UI/UX): rule id, its optional
 * label and description, kind, the action a violation takes, and what the rule
 * is bound to (checker, tools, resolver or quote source kind). Paths and
 * checker config stay out.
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
  sourceKind: evidenceQuoteSourceKindSchema.nullable().optional(),
})
export type IntegrityRuleListItem = z.infer<typeof integrityRuleListItemSchema>

function quoteSourceKindOf(rule: EvidenceQuoteRule): EvidenceQuoteSourceKind {
  if ('input' in rule.source) return 'input'
  if ('fromItem' in rule.source) return 'fromItem'
  if ('fromToolResult' in rule.source) return 'fromToolResult'
  return 'fromCitableSources'
}

function bindingOf(
  rule: IntegrityRule,
): Pick<IntegrityRuleListItem, 'checker' | 'resolver' | 'tools' | 'sourceKind'> {
  if (rule.kind === 'custom') return { checker: rule.checker, resolver: null, tools: [], sourceKind: null }
  if (rule.kind === 'reference_exists') return { checker: null, resolver: rule.resolver, tools: [], sourceKind: null }
  if (rule.kind === 'tool_consulted') return { checker: null, resolver: null, tools: [...rule.tools], sourceKind: null }
  if (rule.kind === 'evidence_quote') {
    return {
      checker: null,
      resolver: null,
      tools: 'fromToolResult' in rule.source ? [...rule.source.fromToolResult.tools] : [],
      sourceKind: quoteSourceKindOf(rule),
    }
  }
  return { checker: null, resolver: null, tools: [], sourceKind: null }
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
