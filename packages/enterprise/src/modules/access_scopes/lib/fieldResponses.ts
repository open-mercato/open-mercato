import { RECORD_ACCESS_META_KEY, type FieldAccessLevel, type RecordAccessMeta } from '@open-mercato/shared/lib/access/types'
import {
  projectFieldRow,
  resolveGovernedField,
  stricterLevel,
  type FieldCellDecision,
  type FieldPolicyRules,
} from './fieldAccess'
import { ACCESS_SCOPE_DEFAULT_MASK, applyMaskRule } from './fieldMasks'
import { CUSTOM_FIELD_CONTAINERS } from './fieldWrites'

export type FieldReadAccess = {
  governed: ReadonlyMap<string, FieldPolicyRules[]>
  derived?: ReadonlySet<string>
  cell(field: string, organizationId: string | null): FieldCellDecision
  policyCell(policy: FieldPolicyRules, organizationId: string | null): FieldCellDecision
}

const MAX_CHANGE_SET_DEPTH = 8
const CHANGE_SET_KEYS = ['snapshotBefore', 'snapshotAfter', 'changes', 'changesJson'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isFromToPair(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const keys = Object.keys(value)
  return keys.length > 0 && keys.every((key) => key === 'from' || key === 'to')
}

export function governedFieldOfKey(key: string, governed: ReadonlyMap<string, unknown>, inCustomContainer: boolean): string | null {
  const trimmed = key.trim()
  if (!trimmed) return null
  if (inCustomContainer) return resolveGovernedField(`cf:${trimmed}`, governed)
  const dotted = trimmed.split('.')
  if (dotted.length > 1 && (CUSTOM_FIELD_CONTAINERS.has(dotted[0]!) || dotted[0] === 'custom')) {
    const leaf = dotted[dotted.length - 1]!.trim()
    const customField = leaf ? resolveGovernedField(`cf:${leaf}`, governed) : null
    if (customField) return customField
  }
  return resolveGovernedField(trimmed, governed)
}

function maskValue(decision: FieldCellDecision, value: unknown): unknown {
  if (isFromToPair(value)) {
    const masked: Record<string, unknown> = {}
    for (const [key, side] of Object.entries(value)) masked[key] = applyMaskRule(decision.mask, side)
    return masked
  }
  return applyMaskRule(decision.mask, value)
}

/**
 * Masks or drops governed fields anywhere inside an audit snapshot or change set: keys named like a governed
 * field (column, camelCase, `cf_`/`cf:` forms, dotted paths) and entries of custom-field containers
 * (`custom`, `customFields`, `customValues`). Hidden fields disappear; masked fields keep their key and show
 * the mask for the value, or for both `from` and `to` of a change.
 */
export function maskChangeSet(
  value: unknown,
  access: Pick<FieldReadAccess, 'governed' | 'cell'>,
  organizationId: string | null,
  depth = 0,
  inCustomContainer = false,
): unknown {
  if (depth > MAX_CHANGE_SET_DEPTH) {
    if (access.governed.size > 0 && (isRecord(value) || Array.isArray(value) || inCustomContainer)) {
      return ACCESS_SCOPE_DEFAULT_MASK
    }
    return value
  }
  if (Array.isArray(value)) {
    if (!inCustomContainer) {
      return value.map((entry) => maskChangeSet(entry, access, organizationId, depth + 1, false))
    }
    const projected: unknown[] = []
    for (const entry of value) {
      if (isRecord(entry) && typeof entry.key === 'string') {
        const field = governedFieldOfKey(entry.key, access.governed, true)
        if (field) {
          const decision = access.cell(field, organizationId)
          if (decision.level === 'hidden') continue
          if (decision.level === 'masked') {
            const nextEntry: Record<string, unknown> = { ...entry }
            if (Object.prototype.hasOwnProperty.call(entry, 'value')) {
              nextEntry.value = maskValue(decision, entry.value)
            }
            if (Object.prototype.hasOwnProperty.call(entry, 'from')) {
              nextEntry.from = applyMaskRule(decision.mask, entry.from)
            }
            if (Object.prototype.hasOwnProperty.call(entry, 'to')) {
              nextEntry.to = applyMaskRule(decision.mask, entry.to)
            }
            projected.push(nextEntry)
            continue
          }
          projected.push(entry)
          continue
        }
      }
      projected.push(maskChangeSet(entry, access, organizationId, depth + 1, false))
    }
    return projected
  }
  if (!isRecord(value)) return value
  const masked: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    const field = governedFieldOfKey(key, access.governed, inCustomContainer)
    if (!field) {
      const container = key === 'custom'
        || CUSTOM_FIELD_CONTAINERS.has(key)
        || (inCustomContainer && (key === 'from' || key === 'to'))
      masked[key] = maskChangeSet(child, access, organizationId, depth + 1, container)
      continue
    }
    const decision = access.cell(field, organizationId)
    if (decision.level === 'hidden') continue
    masked[key] = decision.level === 'masked' ? maskValue(decision, child) : child
  }
  return masked
}

function readOrganizationId(value: unknown): string | null {
  if (!isRecord(value)) return null
  const candidate = value.organizationId ?? value.organization_id
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : null
}

/** Masks the change-set payload of one audit log entry with the decision of the entry's organization. */
export function maskActionLogEntry<T extends Record<string, unknown>>(
  entry: T,
  access: Pick<FieldReadAccess, 'governed' | 'cell'>,
): T {
  const organizationId = readOrganizationId(entry)
  const masked: Record<string, unknown> = { ...entry }
  for (const key of CHANGE_SET_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(entry, key)) continue
    masked[key] = maskChangeSet(entry[key], access, organizationId)
  }
  return masked as T
}

function readAccessMeta(record: Record<string, unknown>): RecordAccessMeta {
  const meta = record[RECORD_ACCESS_META_KEY]
  return isRecord(meta) ? meta as RecordAccessMeta : {}
}

function sameRecordId(candidate: unknown, recordId: string): boolean {
  return typeof candidate === 'string' && candidate.toLowerCase() === recordId.toLowerCase()
}

function findSiblingRecordKey(body: Record<string, unknown>, recordId: string | null): string | null {
  if (!recordId) return null
  return Object.keys(body).find((key) => isRecord(body[key]) && sameRecordId((body[key] as Record<string, unknown>).id, recordId)) ?? null
}

/** True when the detail body is the record itself (`{ id: recordId, ... }`) rather than a wrapper with sibling keys. */
export function isFlatRecordPayload(body: Record<string, unknown>, recordId: string | null): boolean {
  return recordId !== null && sameRecordId(body.id, recordId) && findSiblingRecordKey(body, recordId) === null
}

/**
 * Projects a detail payload whose record and custom fields are siblings (`{ deal: {...}, customFields: {...} }`).
 * The record is the top-level object whose `id` is `recordId`; its organization decides every cell. The record
 * itself is projected (idempotent), custom-field containers are projected as `cf_<key>` cells, and their levels
 * are added to the record's `_access.fields` as `cf_<key>`. A flat body (`{ id: recordId, ... }`) is the record
 * itself and the whole projected body is returned (apply it with `replace`, so hidden keys disappear); otherwise
 * only the changed top-level keys are returned.
 */
export function projectSiblingPayload(
  body: Record<string, unknown>,
  recordId: string | null,
  access: FieldReadAccess,
): Record<string, unknown> {
  const recordKey = findSiblingRecordKey(body, recordId)
  const record = recordKey ? body[recordKey] as Record<string, unknown> : null
  const organizationId = readOrganizationId(record) ?? readOrganizationId(body)
  const cellFor = (policy: FieldPolicyRules, organizationId: string | null) => access.policyCell(policy, organizationId)
  if (isFlatRecordPayload(body, recordId)) {
    return projectFieldRow(body, access.governed, cellFor, { organizationId, derived: access.derived })
  }
  const changes: Record<string, unknown> = {}
  const customLevels: Record<string, FieldAccessLevel> = {}
  const governsCustomFields = [...access.governed.keys()].some((field) => field.startsWith('cf:') || field.startsWith('cf_'))

  for (const containerKey of CUSTOM_FIELD_CONTAINERS) {
    const container = body[containerKey]
    if (!governsCustomFields) continue
    if (Array.isArray(container)) {
      const projectedEntries: unknown[] = []
      for (const entry of container) {
        if (!isRecord(entry) || typeof entry.key !== 'string') {
          projectedEntries.push(entry)
          continue
        }
        const trimmedKey = entry.key.trim()
        const field = trimmedKey ? resolveGovernedField(`cf:${trimmedKey}`, access.governed) : null
        if (!field) {
          projectedEntries.push(entry)
          continue
        }
        const decision = access.cell(field, organizationId)
        const cfKey = `cf_${trimmedKey}`
        customLevels[cfKey] = customLevels[cfKey] ? stricterLevel(customLevels[cfKey]!, decision.level) : decision.level
        if (decision.level === 'hidden') continue
        projectedEntries.push(decision.level === 'masked' ? { ...entry, value: applyMaskRule(decision.mask, entry.value) } : entry)
      }
      changes[containerKey] = projectedEntries
      continue
    }
    if (!isRecord(container)) continue
    const projectedContainer: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(container)) {
      const trimmedKey = key.trim()
      const field = trimmedKey ? resolveGovernedField(`cf:${trimmedKey}`, access.governed) : null
      if (!field) {
        projectedContainer[key] = value
        continue
      }
      const decision = access.cell(field, organizationId)
      const cfKey = `cf_${trimmedKey}`
      customLevels[cfKey] = customLevels[cfKey] ? stricterLevel(customLevels[cfKey]!, decision.level) : decision.level
      if (decision.level === 'hidden') continue
      projectedContainer[key] = decision.level === 'masked' ? applyMaskRule(decision.mask, value) : value
    }
    changes[containerKey] = projectedContainer
  }

  if (record && recordKey) {
    const projected = projectFieldRow(record, access.governed, cellFor, { organizationId, derived: access.derived })
    if (Object.keys(customLevels).length > 0) {
      const meta = readAccessMeta(projected)
      const fields: Record<string, FieldAccessLevel> = { ...(meta.fields ?? {}) }
      for (const [key, level] of Object.entries(customLevels)) fields[key] = fields[key] ? stricterLevel(fields[key]!, level) : level
      projected[RECORD_ACCESS_META_KEY] = { ...meta, fields }
    }
    changes[recordKey] = projected
  }
  return changes
}
