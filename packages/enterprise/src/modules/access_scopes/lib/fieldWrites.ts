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

/** A payload key whose value is unchanged and must not reach the command: a top-level key, or an entry of a custom-field container. */
export type FieldWriteRewrite = { key: string; field: string; container: string | null; index?: number }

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

/**
 * Plans the field checks of one payload object. Omitted (`undefined`) values are unchanged by definition.
 * Unchanged values are listed as rewrites: top-level keys (base and `cf_*`/`cf:*`) are removed from the payload,
 * entries of custom-field containers (`customFields`, `customValues`) are removed from their container.
 */
export function planFieldWrites(
  payload: Record<string, unknown>,
  access: FieldWriteAccess,
  target: FieldWriteTarget,
): FieldWritePlan {
  const denied: string[] = []
  const rewrites: FieldWriteRewrite[] = []
  const check = (key: string, field: string, value: unknown, container: string | null, index?: number) => {
    if (value === undefined) return
    const verdict = decideFieldWrite(access, field, value, target)
    if (verdict === 'deny') denied.push(key)
    if (verdict === 'unchanged') rewrites.push(index === undefined ? { key, field, container } : { key, field, container, index })
  }
  for (const [key, value] of Object.entries(payload)) {
    if (CUSTOM_FIELD_CONTAINERS.has(key)) {
      if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index += 1) {
          const entry = value[index]
          if (!isRecord(entry) || typeof entry.key !== 'string') continue
          const trimmedKey = entry.key.trim()
          if (!trimmedKey) continue
          const field = resolveGovernedField(`cf:${trimmedKey}`, access.governed)
          if (field) check(trimmedKey, field, entry.value, key, index)
        }
        continue
      }
      if (isRecord(value)) {
        for (const [customKey, customValue] of Object.entries(value)) {
          const trimmedKey = customKey.trim()
          if (!trimmedKey) continue
          const field = resolveGovernedField(`cf:${trimmedKey}`, access.governed)
          if (field) check(customKey, field, customValue, key)
        }
        continue
      }
    }
    const field = resolveGovernedField(key, access.governed)
    if (field) check(key, field, value, null)
  }
  return { denied: Array.from(new Set(denied)).sort(compareCodeUnits), rewrites }
}

/** Applies a plan to a payload object: unchanged top-level keys and unchanged container entries are removed. */
export function applyFieldWritePlan(payload: Record<string, unknown>, rewrites: readonly FieldWriteRewrite[]): Record<string, unknown> {
  if (rewrites.length === 0) return payload
  const next: Record<string, unknown> = { ...payload }
  const arrayRemovals = new Map<string, Set<number>>()
  for (const rewrite of rewrites) {
    if (rewrite.container === null) {
      delete next[rewrite.key]
      continue
    }
    const container = next[rewrite.container]
    if (Array.isArray(container) && rewrite.index !== undefined) {
      let indices = arrayRemovals.get(rewrite.container)
      if (!indices) {
        indices = new Set<number>()
        arrayRemovals.set(rewrite.container, indices)
      }
      indices.add(rewrite.index)
      continue
    }
    if (!isRecord(container)) continue
    const copy = { ...container }
    delete copy[rewrite.key]
    next[rewrite.container] = copy
  }
  for (const [containerKey, indices] of arrayRemovals) {
    const container = next[containerKey]
    if (Array.isArray(container)) {
      next[containerKey] = container.filter((_, index) => !indices.has(index))
    }
  }
  return next
}

/**
 * The command-interceptor result for a top-level command input: unchanged top-level keys go to `removeInputKeys`
 * (the command bus deletes them after merging `modifiedInput`). Container entries cannot be addressed by
 * `removeInputKeys`, which only names top-level keys, so a container with unchanged entries is replaced through
 * `modifiedInput` by a copy without them.
 */
export function fieldWriteInputChanges(
  payload: Record<string, unknown>,
  rewrites: readonly FieldWriteRewrite[],
): { modifiedInput: Record<string, unknown>; removeInputKeys: string[] } {
  const applied = applyFieldWritePlan(payload, rewrites)
  const removeInputKeys = new Set<string>()
  const modifiedInput: Record<string, unknown> = {}
  for (const rewrite of rewrites) {
    if (rewrite.container === null) removeInputKeys.add(rewrite.key)
    else if (applied[rewrite.container] !== undefined) modifiedInput[rewrite.container] = applied[rewrite.container]
  }
  return { modifiedInput, removeInputKeys: [...removeInputKeys].sort(compareCodeUnits) }
}

/** Whether a payload object carries a value for any governed field (top level or custom-field containers). */
export function hasGovernedValues(payload: Record<string, unknown>, governed: ReadonlyMap<string, unknown>): boolean {
  for (const [key, value] of Object.entries(payload)) {
    if (CUSTOM_FIELD_CONTAINERS.has(key)) {
      if (Array.isArray(value)) {
        for (const entry of value) {
          if (!isRecord(entry) || typeof entry.key !== 'string' || entry.value === undefined) continue
          const trimmedKey = entry.key.trim()
          if (trimmedKey && resolveGovernedField(`cf:${trimmedKey}`, governed)) return true
        }
        continue
      }
      if (isRecord(value)) {
        for (const [customKey, customValue] of Object.entries(value)) {
          const trimmedKey = customKey.trim()
          if (customValue !== undefined && trimmedKey && resolveGovernedField(`cf:${trimmedKey}`, governed)) return true
        }
        continue
      }
    }
    if (value !== undefined && resolveGovernedField(key, governed)) return true
  }
  return false
}
