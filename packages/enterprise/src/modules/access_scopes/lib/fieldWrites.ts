import type { FieldCellDecision } from './fieldAccess'
import { resolveGovernedField } from './fieldAccess'
import { applyMaskRule } from './fieldMasks'
import { compareCodeUnits } from './resolution'

export const ACCESS_SCOPE_FIELD_READ_ONLY = 'ACCESS_SCOPE_FIELD_READ_ONLY' as const

export const CUSTOM_FIELD_CONTAINERS: ReadonlySet<string> = new Set(['customFields', 'customValues'])

export type FieldWriteAccess = {
  governed: ReadonlyMap<string, unknown>
  cell(field: string, organizationId: string | null): FieldCellDecision
  canWrite(field: string, organizationId: string | null): boolean
}

/**
 * The record a write addresses. `stored` maps policy field names to the stored (decrypted) values of the
 * record; null for a create. A field missing from `stored` has no comparable stored value.
 */
export type FieldWriteTarget = {
  organizationId: string | null
  stored: Readonly<Record<string, unknown>> | null
}

export type FieldWriteVerdict = 'keep' | 'unchanged' | 'deny'

/** A payload key whose value must not reach the command: `replacement` undefined = drop the key. */
export type FieldWriteRewrite = { key: string; field: string; container: string | null; replacement: unknown }

export type FieldWritePlan = {
  denied: string[]
  rewrites: FieldWriteRewrite[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNumeric(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value)
  return typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Number(value))
}

function comparable(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value
}

/** Equality of a submitted value and a stored value, tolerant of numeric strings and dates. */
export function fieldValuesEqual(submitted: unknown, stored: unknown): boolean {
  const left = comparable(submitted)
  const right = comparable(stored)
  if (left === right) return true
  if (left === null || left === undefined || right === null || right === undefined) return false
  if (isNumeric(left) && isNumeric(right)) return Number(left) === Number(right)
  if (typeof left === 'object' || typeof right === 'object') return JSON.stringify(left) === JSON.stringify(right)
  return String(left) === String(right)
}

/**
 * Decides one submitted value of a governed field. The mask is recomputed from the stored value, so a
 * client-supplied token that is not the real mask is a write. A value equal to the stored one counts as
 * unchanged only for a visible field (no oracle on masked or hidden values). Creates have no stored value:
 * a non-editable field may only be left empty.
 */
export function decideFieldWrite(
  access: FieldWriteAccess,
  field: string,
  value: unknown,
  target: FieldWriteTarget,
): FieldWriteVerdict {
  const cell = access.cell(field, target.organizationId)
  const hasStored = target.stored !== null && Object.prototype.hasOwnProperty.call(target.stored, field)
  const stored = hasStored ? target.stored![field] : undefined
  if (cell.level === 'masked' && hasStored && typeof value === 'string' && value === applyMaskRule(cell.mask, stored)) {
    return 'unchanged'
  }
  if (access.canWrite(field, target.organizationId)) return 'keep'
  if (target.stored === null) return value === null ? 'keep' : 'deny'
  if ((cell.level === 'editable' || cell.level === 'read_only') && hasStored && fieldValuesEqual(value, stored)) return 'unchanged'
  return 'deny'
}

function isCustomRootKey(key: string): boolean {
  return key.startsWith('cf_') || key.startsWith('cf:')
}

/**
 * Plans the field checks of one payload object. Omitted (`undefined`) values are unchanged by definition.
 * Unchanged base keys are dropped; unchanged top-level `cf_*` keys are rewritten to the stored value (the
 * command bus merges `modifiedInput` shallowly, and an `undefined` custom value could clear the field);
 * custom-field containers (`customFields`, `customValues`) are rewritten without the unchanged entries.
 */
export function planFieldWrites(
  payload: Record<string, unknown>,
  access: FieldWriteAccess,
  target: FieldWriteTarget,
): FieldWritePlan {
  const denied: string[] = []
  const rewrites: FieldWriteRewrite[] = []
  const check = (key: string, field: string, value: unknown, container: string | null) => {
    if (value === undefined) return
    const verdict = decideFieldWrite(access, field, value, target)
    if (verdict === 'deny') denied.push(key)
    if (verdict !== 'unchanged') return
    const replacement = container === null && isCustomRootKey(key) ? target.stored?.[field] : undefined
    rewrites.push({ key, field, container, replacement })
  }
  for (const [key, value] of Object.entries(payload)) {
    if (CUSTOM_FIELD_CONTAINERS.has(key) && isRecord(value)) {
      for (const [customKey, customValue] of Object.entries(value)) {
        const field = resolveGovernedField(`cf:${customKey}`, access.governed)
        if (field) check(customKey, field, customValue, key)
      }
      continue
    }
    const field = resolveGovernedField(key, access.governed)
    if (field) check(key, field, value, null)
  }
  return { denied: Array.from(new Set(denied)).sort(compareCodeUnits), rewrites }
}

/** Applies a plan to a payload object, dropping keys whose replacement is undefined. */
export function applyFieldWritePlan(payload: Record<string, unknown>, rewrites: readonly FieldWriteRewrite[]): Record<string, unknown> {
  if (rewrites.length === 0) return payload
  const next: Record<string, unknown> = { ...payload }
  for (const rewrite of rewrites) {
    if (rewrite.container !== null) {
      const container = next[rewrite.container]
      if (!isRecord(container)) continue
      const copy = { ...container }
      delete copy[rewrite.key]
      next[rewrite.container] = copy
      continue
    }
    if (rewrite.replacement === undefined) delete next[rewrite.key]
    else next[rewrite.key] = rewrite.replacement
  }
  return next
}

/** The shallow `modifiedInput` patch for a top-level payload (dropped keys become `undefined`). */
export function fieldWritePatch(payload: Record<string, unknown>, rewrites: readonly FieldWriteRewrite[]): Record<string, unknown> {
  const applied = applyFieldWritePlan(payload, rewrites)
  const patch: Record<string, unknown> = {}
  for (const rewrite of rewrites) {
    const key = rewrite.container ?? rewrite.key
    patch[key] = applied[key]
  }
  return patch
}

/** Whether a payload object carries a value for any governed field (top level or custom-field containers). */
export function hasGovernedValues(payload: Record<string, unknown>, governed: ReadonlyMap<string, unknown>): boolean {
  for (const [key, value] of Object.entries(payload)) {
    if (CUSTOM_FIELD_CONTAINERS.has(key) && isRecord(value)) {
      for (const [customKey, customValue] of Object.entries(value)) {
        if (customValue !== undefined && resolveGovernedField(`cf:${customKey}`, governed)) return true
      }
      continue
    }
    if (value !== undefined && resolveGovernedField(key, governed)) return true
  }
  return false
}
