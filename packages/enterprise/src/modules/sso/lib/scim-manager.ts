import type { ScimPatchOperation } from './scim-patch'

export const SCIM_ENTERPRISE_USER_SCHEMA = 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'
export const SCIM_ENTERPRISE_MANAGER_PATH = `${SCIM_ENTERPRISE_USER_SCHEMA}:manager`

const ENTERPRISE_SCHEMA_KEY = SCIM_ENTERPRISE_USER_SCHEMA.toLowerCase()
const MANAGER_PATH_KEY = SCIM_ENTERPRISE_MANAGER_PATH.toLowerCase()
const MANAGER_VALUE_PATH_KEY = `${MANAGER_PATH_KEY}.value`
const MAX_MANAGER_REF_LENGTH = 255

export type ScimManagerChange =
  | { present: false }
  | { present: true; ref: string | null }
  | { present: true; ref: null; unreadable: true }

const ABSENT: ScimManagerChange = { present: false }

export function isScimManagerPath(path: string | undefined): boolean {
  if (typeof path !== 'string') return false
  const lower = path.toLowerCase()
  return lower === MANAGER_PATH_KEY
    || lower === MANAGER_VALUE_PATH_KEY
    || lower === 'manager'
    || lower === 'manager.value'
}

const UNREADABLE = Symbol('unreadable-scim-manager')

function readManagerValue(value: unknown): string | null | typeof UNREADABLE {
  let candidate: unknown = value
  if (Array.isArray(candidate)) {
    if (candidate.length !== 1) return UNREADABLE
    candidate = candidate[0]
  }
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const record = candidate as Record<string, unknown>
    const valueKey = findKey(record, 'value')
    if (valueKey === undefined) return UNREADABLE
    candidate = record[valueKey]
  }
  if (candidate === null || candidate === undefined) return null
  if (typeof candidate !== 'string') return UNREADABLE
  const trimmed = candidate.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > MAX_MANAGER_REF_LENGTH) return UNREADABLE
  return trimmed
}

function managerChange(value: unknown): ScimManagerChange {
  const ref = readManagerValue(value)
  return ref === UNREADABLE ? { present: true, ref: null, unreadable: true } : { present: true, ref }
}

function findKey(record: Record<string, unknown>, lowerKey: string): string | undefined {
  return Object.keys(record).find((key) => key.toLowerCase() === lowerKey)
}

function readFromObject(record: Record<string, unknown>): ScimManagerChange {
  const pathKey = findKey(record, MANAGER_PATH_KEY)
  if (pathKey !== undefined) return managerChange(record[pathKey])
  const schemaKey = findKey(record, ENTERPRISE_SCHEMA_KEY)
  if (schemaKey === undefined) return ABSENT
  const extension = record[schemaKey]
  if (!extension || typeof extension !== 'object' || Array.isArray(extension)) return ABSENT
  const managerKey = findKey(extension as Record<string, unknown>, 'manager')
  if (managerKey === undefined) return ABSENT
  return managerChange((extension as Record<string, unknown>)[managerKey])
}

export function readScimManagerFromResource(payload: Record<string, unknown>): ScimManagerChange {
  return readFromObject(payload)
}

export function readScimManagerFromPatch(operations: readonly ScimPatchOperation[]): ScimManagerChange {
  let change: ScimManagerChange = ABSENT
  for (const operation of operations) {
    const op = operation.op.toLowerCase()
    if (isScimManagerPath(operation.path)) {
      change = op === 'remove' ? { present: true, ref: null } : managerChange(operation.value)
      continue
    }
    if (operation.path && operation.path.toLowerCase() === ENTERPRISE_SCHEMA_KEY) {
      if (op === 'remove' && (operation.value === undefined || operation.value === null)) {
        change = { present: true, ref: null }
        continue
      }
      const nested = operation.value && typeof operation.value === 'object' && !Array.isArray(operation.value)
        ? readFromObject({ [SCIM_ENTERPRISE_USER_SCHEMA]: operation.value })
        : ABSENT
      if (nested.present) change = op === 'remove' ? { present: true, ref: null } : nested
      continue
    }
    if (!operation.path && operation.value && typeof operation.value === 'object' && !Array.isArray(operation.value)) {
      const nested = readFromObject(operation.value as Record<string, unknown>)
      if (nested.present) change = nested
    }
  }
  return change
}
