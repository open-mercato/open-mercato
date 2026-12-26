// packages/ui/src/backend/filters/filterValidation.ts
import type { AdvancedFilterTree, FilterRule, FilterGroup } from '@open-mercato/shared/lib/query/advanced-filter-tree'
import type { FilterFieldDef, FilterFieldType } from '@open-mercato/shared/lib/query/advanced-filter'
import { isValuelessOperator } from '@open-mercato/shared/lib/query/advanced-filter'

export type ValidationError = {
  ruleId: string
  messageKey: string
  message: string
}

export type ValidationResult =
  | { ok: true }
  | { ok: false; errors: ValidationError[] }

const MULTI_VALUE_OPS = new Set(['is_any_of', 'is_none_of', 'has_any_of', 'has_all_of', 'has_none_of'])
const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

function isBlank(value: unknown): boolean {
  if (value == null) return true
  if (typeof value === 'string') return value.trim().length === 0
  return false
}

function parseDateOnlyMs(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = DATE_ONLY_PATTERN.exec(value.trim())
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(0, 0, 0, 0)
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null
  }
  return date.getTime()
}

function parseComparableDateMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isNaN(ms) ? null : ms
  }
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (DATE_ONLY_PATTERN.test(trimmed)) return parseDateOnlyMs(trimmed)
  const ms = Date.parse(trimmed)
  return Number.isNaN(ms) ? null : ms
}

function isReversedDateRange(start: unknown, end: unknown, fieldType: FilterFieldType | undefined): boolean {
  if (fieldType === 'date') {
    const startMs = parseComparableDateMs(start)
    const endMs = parseComparableDateMs(end)
    return startMs !== null && endMs !== null && endMs < startMs
  }
  if (fieldType === undefined) {
    const startMs = parseDateOnlyMs(start)
    const endMs = parseDateOnlyMs(end)
    return startMs !== null && endMs !== null && endMs < startMs
  }
  return false
}

function validateRule(rule: FilterRule, fieldTypeByKey: Map<string, FilterFieldType>): ValidationError | null {
  if (isValuelessOperator(rule.operator)) return null
  const op = rule.operator
  if (op === 'between') {
    if (!Array.isArray(rule.value) || rule.value.length !== 2 || isBlank(rule.value[0]) || isBlank(rule.value[1])) {
      return { ruleId: rule.id, messageKey: 'ui.advancedFilter.error.betweenIncomplete', message: 'Pick both endpoints' }
    }
    if (isReversedDateRange(rule.value[0], rule.value[1], fieldTypeByKey.get(rule.field))) {
      return {
        ruleId: rule.id,
        messageKey: 'ui.advancedFilter.error.betweenReversed',
        message: 'End date must be on or after start date',
      }
    }
    return null
  }
  if (MULTI_VALUE_OPS.has(op)) {
    if (!Array.isArray(rule.value) || rule.value.every(isBlank)) {
      return { ruleId: rule.id, messageKey: 'ui.advancedFilter.error.missingValue', message: 'Pick at least one value' }
    }
    return null
  }
  if (isBlank(rule.value)) {
    return { ruleId: rule.id, messageKey: 'ui.advancedFilter.error.missingValue', message: 'Pick a value to apply this filter' }
  }
  return null
}

function walkGroup(group: FilterGroup, fieldTypeByKey: Map<string, FilterFieldType>, acc: ValidationError[]): void {
  for (const child of group.children) {
    if (child.type === 'rule') {
      const err = validateRule(child, fieldTypeByKey)
      if (err) acc.push(err)
    } else {
      walkGroup(child, fieldTypeByKey, acc)
    }
  }
}

export function validateTreeForApply(tree: AdvancedFilterTree, fields: FilterFieldDef[]): ValidationResult {
  const fieldTypeByKey = new Map<string, FilterFieldType>()
  for (const field of fields) {
    fieldTypeByKey.set(field.key, field.type)
  }
  const errors: ValidationError[] = []
  walkGroup(tree.root, fieldTypeByKey, errors)
  return errors.length === 0 ? { ok: true } : { ok: false, errors }
}
