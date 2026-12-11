import type { ScimPatchOperation } from './scim-patch'

export const SCIM_ENTERPRISE_USER_SCHEMA = 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User'
export const SCIM_ENTERPRISE_MANAGER_PATH = `${SCIM_ENTERPRISE_USER_SCHEMA}:manager`

const ENTERPRISE_SCHEMA_KEY = SCIM_ENTERPRISE_USER_SCHEMA.toLowerCase()
const MANAGER_PATH_KEY = SCIM_ENTERPRISE_MANAGER_PATH.toLowerCase()
const MAX_MANAGER_REF_LENGTH = 255

export type ScimManagerChange = { present: false } | { present: true; ref: string | null }

const ABSENT: ScimManagerChange = { present: false }

export function isScimManagerPath(path: string | undefined): boolean {
  return typeof path === 'string' && path.toLowerCase() === MANAGER_PATH_KEY
}

export function readScimManagerRef(value: unknown): string | null {
  const candidate = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as { value?: unknown }).value
    : value
  if (typeof candidate !== 'string') return null
  const trimmed = candidate.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_MANAGER_REF_LENGTH) return null
  return trimmed
}

function findKey(record: Record<string, unknown>, lowerKey: string): string | undefined {
  return Object.keys(record).find((key) => key.toLowerCase() === lowerKey)
}

function readFromObject(record: Record<string, unknown>): ScimManagerChange {
  const pathKey = findKey(record, MANAGER_PATH_KEY)
  if (pathKey !== undefined) return { present: true, ref: readScimManagerRef(record[pathKey]) }
  const schemaKey = findKey(record, ENTERPRISE_SCHEMA_KEY)
  if (schemaKey === undefined) return ABSENT
  const extension = record[schemaKey]
  if (!extension || typeof extension !== 'object' || Array.isArray(extension)) return ABSENT
  const managerKey = findKey(extension as Record<string, unknown>, 'manager')
  if (managerKey === undefined) return ABSENT
  return { present: true, ref: readScimManagerRef((extension as Record<string, unknown>)[managerKey]) }
}

export function readScimManagerFromResource(payload: Record<string, unknown>): ScimManagerChange {
  return readFromObject(payload)
}

export function readScimManagerFromPatch(operations: readonly ScimPatchOperation[]): ScimManagerChange {
  let change: ScimManagerChange = ABSENT
  for (const operation of operations) {
    const op = operation.op.toLowerCase()
    if (isScimManagerPath(operation.path)) {
      change = { present: true, ref: op === 'remove' ? null : readScimManagerRef(operation.value) }
      continue
    }
    if (operation.path && operation.path.toLowerCase() === ENTERPRISE_SCHEMA_KEY) {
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
