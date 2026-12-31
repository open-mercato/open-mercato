import { parseCommaSeparatedList } from '@open-mercato/shared/lib/string'
import type { EmbedBindings, EmbedSize, ReportEmbedPlacement } from './embed-spots'
import type { EmbedCondition, EmbedConditionOp, EmbedConditionRule, EmbedVisibility } from './embed-visibility'

/**
 * Pure helpers of the in-page embed configurator (record-page embeds spec §2,
 * §3): the flat condition rows the dialog edits, and the save payload.
 */

export type ConditionRowDraft = { field: string; op: EmbedConditionOp; value: string }
export type ConditionDraft = { match: 'and' | 'or'; rows: ConditionRowDraft[] }

const VALUELESS_OPS: readonly EmbedConditionOp[] = ['is_null', 'is_not_null']
const LIST_OPS: readonly EmbedConditionOp[] = ['in', 'nin']

export function conditionOpTakesValue(op: EmbedConditionOp): boolean {
  return !VALUELESS_OPS.includes(op)
}

function ruleValueToText(rule: EmbedConditionRule): string {
  if (Array.isArray(rule.value)) return rule.value.map((item) => String(item)).join(', ')
  if (rule.value === undefined || rule.value === null) return ''
  return String(rule.value)
}

/**
 * Read a stored condition into the dialog's flat form. Only one level
 * (a single group of rules, or one rule) is editable in the dialog; deeper
 * trees authored through the API are flattened to their leaf rules under the
 * top-level operator.
 */
export function conditionToDraft(condition: EmbedCondition | null | undefined): ConditionDraft {
  if (!condition) return { match: 'and', rows: [] }
  if (condition.kind === 'rule') return { match: 'and', rows: [{ field: condition.field, op: condition.op, value: ruleValueToText(condition) }] }
  const rows: ConditionRowDraft[] = []
  const walk = (node: EmbedCondition) => {
    if (node.kind === 'rule') rows.push({ field: node.field, op: node.op, value: ruleValueToText(node) })
    else node.children.forEach(walk)
  }
  condition.children.forEach(walk)
  return { match: condition.op, rows }
}

/** Dialog rows → stored condition; rows without a field (or a needed value) are dropped. */
export function draftToCondition(draft: ConditionDraft): EmbedCondition | null {
  const rules: EmbedConditionRule[] = []
  for (const row of draft.rows) {
    const field = row.field.trim()
    if (!field) continue
    if (!conditionOpTakesValue(row.op)) {
      rules.push({ kind: 'rule', field, op: row.op })
      continue
    }
    if (LIST_OPS.includes(row.op)) {
      const values = parseCommaSeparatedList(row.value)
      if (values.length === 0) continue
      rules.push({ kind: 'rule', field, op: row.op, value: values })
      continue
    }
    const value = row.value.trim()
    if (!value) continue
    rules.push({ kind: 'rule', field, op: row.op, value })
  }
  if (rules.length === 0) return null
  return { kind: 'group', op: draft.match, children: rules }
}

export function buildVisibility(requiredFeaturesText: string, condition: ConditionDraft): EmbedVisibility | null {
  const requiredFeatures = parseCommaSeparatedList(requiredFeaturesText)
  const tree = draftToCondition(condition)
  if (requiredFeatures.length === 0 && !tree) return null
  return {
    ...(requiredFeatures.length ? { requiredFeatures } : {}),
    ...(tree ? { condition: tree } : {}),
  }
}

export type EmbedSaveDraft = {
  id?: string | null
  hostSpotId: string
  artifactType: 'report' | 'dashboard'
  artifactId: string
  paramBindings: EmbedBindings
  displayTitle: string
  placement: ReportEmbedPlacement
  size: EmbedSize
  collapsed: boolean
  visibility: EmbedVisibility | null
}

/** Body of `POST` / `PUT /api/reports/embeds`. */
export function buildEmbedSavePayload(draft: EmbedSaveDraft): Record<string, unknown> {
  const title = draft.displayTitle.trim()
  return {
    ...(draft.id ? { id: draft.id } : {}),
    hostSpotId: draft.hostSpotId,
    artifactType: draft.artifactType,
    artifactId: draft.artifactId,
    paramBindings: draft.paramBindings,
    displayTitle: title ? title : null,
    placement: draft.placement,
    size: draft.size,
    collapsed: draft.collapsed,
    visibility: draft.visibility,
  }
}
