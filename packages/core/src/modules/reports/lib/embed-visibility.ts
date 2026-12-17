import { z } from 'zod'

/**
 * Visibility rules of a record-page embed (record-page embeds spec §3).
 *
 * `requiredFeatures` hide the embed from users lacking any listed feature
 * (wildcard-aware, enforced by the render and run endpoints). `condition` is
 * a filter tree over the host record's bindable fields, evaluated on the
 * record the page already loaded: the embed only shows for records that
 * match (e.g. `status in ('active','won') AND customFields.segment = 'enterprise'`).
 */

export const EMBED_CONDITION_OPS = [
  'eq',
  'ne',
  'in',
  'nin',
  'contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_null',
  'is_not_null',
] as const

export type EmbedConditionOp = (typeof EMBED_CONDITION_OPS)[number]

export type EmbedConditionRule = { kind: 'rule'; field: string; op: EmbedConditionOp; value?: unknown }
export type EmbedConditionGroup = { kind: 'group'; op: 'and' | 'or'; children: EmbedCondition[] }
export type EmbedCondition = EmbedConditionRule | EmbedConditionGroup

export type EmbedVisibility = {
  requiredFeatures?: string[]
  condition?: EmbedCondition | null
}

const MAX_CONDITION_DEPTH = 4
const MAX_CONDITION_NODES = 50

const conditionRuleSchema = z.object({
  kind: z.literal('rule'),
  field: z.string().trim().min(1).max(200),
  op: z.enum(EMBED_CONDITION_OPS),
  value: z.unknown().optional(),
})

export const embedConditionSchema: z.ZodType<EmbedCondition> = z.lazy(() =>
  z.union([
    conditionRuleSchema,
    z.object({
      kind: z.literal('group'),
      op: z.enum(['and', 'or']),
      children: z.array(embedConditionSchema).max(MAX_CONDITION_NODES),
    }),
  ]),
) as z.ZodType<EmbedCondition>

export const embedVisibilitySchema = z
  .object({
    requiredFeatures: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
    condition: embedConditionSchema.nullable().optional(),
  })
  .superRefine((value, ctx) => {
    if (!value.condition) return
    const stats = measureCondition(value.condition)
    if (stats.depth > MAX_CONDITION_DEPTH || stats.nodes > MAX_CONDITION_NODES) {
      ctx.addIssue({ code: 'custom', path: ['condition'], message: 'Visibility condition is too complex' })
    }
  })

function measureCondition(condition: EmbedCondition, depth = 1): { depth: number; nodes: number } {
  if (condition.kind === 'rule') return { depth, nodes: 1 }
  let maxDepth = depth
  let nodes = 1
  for (const child of condition.children) {
    const stats = measureCondition(child, depth + 1)
    maxDepth = Math.max(maxDepth, stats.depth)
    nodes += stats.nodes
  }
  return { depth: maxDepth, nodes }
}

/** Narrow a stored `visibility_json` value; malformed input reads as "no rules". */
export function readEmbedVisibility(raw: unknown): EmbedVisibility {
  const parsed = embedVisibilitySchema.safeParse(raw ?? {})
  if (!parsed.success) return {}
  const out: EmbedVisibility = {}
  if (parsed.data.requiredFeatures?.length) out.requiredFeatures = parsed.data.requiredFeatures
  if (parsed.data.condition) out.condition = parsed.data.condition
  return out
}

/** Every record field a condition references (for validation against the host). */
export function collectConditionFields(condition: EmbedCondition | null | undefined): string[] {
  if (!condition) return []
  if (condition.kind === 'rule') return [condition.field]
  return Array.from(new Set(condition.children.flatMap((child) => collectConditionFields(child))))
}

function readPath(data: unknown, path: string): unknown {
  let cursor: unknown = data
  for (const segment of path.split('.')) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  return false
}

function normalize(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim().toLowerCase()
  return String(value).toLowerCase()
}

function toList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') return value.split(',').map((part) => part.trim()).filter((part) => part.length > 0)
  return value === undefined || value === null ? [] : [value]
}

function compareOrdered(left: unknown, right: unknown): number | null {
  const leftNumber = typeof left === 'number' ? left : typeof left === 'string' && left.trim() !== '' ? Number(left) : Number.NaN
  const rightNumber = typeof right === 'number' ? right : typeof right === 'string' && right.trim() !== '' ? Number(right) : Number.NaN
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) return leftNumber - rightNumber
  const leftDate = typeof left === 'string' ? Date.parse(left) : Number.NaN
  const rightDate = typeof right === 'string' ? Date.parse(right) : Number.NaN
  if (Number.isFinite(leftDate) && Number.isFinite(rightDate)) return leftDate - rightDate
  return null
}

function valuesOf(actual: unknown): unknown[] {
  return Array.isArray(actual) ? actual : [actual]
}

function evaluateRule(rule: EmbedConditionRule, data: unknown): boolean {
  const actual = readPath(data, rule.field)
  switch (rule.op) {
    case 'is_null':
      return isEmpty(actual)
    case 'is_not_null':
      return !isEmpty(actual)
    case 'eq':
      return valuesOf(actual).some((item) => normalize(item) === normalize(rule.value))
    case 'ne':
      return !valuesOf(actual).some((item) => normalize(item) === normalize(rule.value))
    case 'in': {
      const allowed = new Set(toList(rule.value).map(normalize))
      return valuesOf(actual).some((item) => allowed.has(normalize(item)))
    }
    case 'nin': {
      const denied = new Set(toList(rule.value).map(normalize))
      return !valuesOf(actual).some((item) => denied.has(normalize(item)))
    }
    case 'contains': {
      const needle = normalize(rule.value)
      if (!needle) return true
      return valuesOf(actual).some((item) => normalize(item).includes(needle))
    }
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const diff = compareOrdered(actual, rule.value)
      if (diff === null) return false
      if (rule.op === 'gt') return diff > 0
      if (rule.op === 'gte') return diff >= 0
      if (rule.op === 'lt') return diff < 0
      return diff <= 0
    }
    default:
      return false
  }
}

/**
 * Evaluate a visibility condition against the host record. No condition, or
 * an empty group, means "always visible".
 */
export function evaluateEmbedCondition(condition: EmbedCondition | null | undefined, data: unknown): boolean {
  if (!condition) return true
  if (condition.kind === 'rule') return evaluateRule(condition, data)
  if (condition.children.length === 0) return true
  return condition.op === 'and'
    ? condition.children.every((child) => evaluateEmbedCondition(child, data))
    : condition.children.some((child) => evaluateEmbedCondition(child, data))
}

/** Feature part of the visibility rules, over a wildcard-aware feature check. */
export function passesEmbedFeatureRule(
  visibility: EmbedVisibility,
  hasFeature: (feature: string) => boolean,
): boolean {
  return (visibility.requiredFeatures ?? []).every((feature) => hasFeature(feature))
}
