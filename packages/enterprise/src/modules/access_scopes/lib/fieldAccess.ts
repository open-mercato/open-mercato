import { RECORD_ACCESS_META_KEY, type FieldAccessLevel, type RecordAccessMeta } from '@open-mercato/shared/lib/access/types'
import type { AccessScopeFieldBinding } from './declarations'
import { applyMaskRule, type AccessScopeMaskRule } from './fieldMasks'
import { compareCodeUnits } from './resolution'

export const ACCESS_SCOPE_FIELD_ACCESS_MODES = ['read_only', 'masked', 'hidden'] as const
export type AccessScopeFieldAccessMode = typeof ACCESS_SCOPE_FIELD_ACCESS_MODES[number]

export const ACCESS_SCOPE_FIELD_SENSITIVITIES = ['internal', 'confidential', 'restricted'] as const
export type AccessScopeFieldSensitivity = typeof ACCESS_SCOPE_FIELD_SENSITIVITIES[number]

export const ACCESS_SCOPE_FIELD_QUERY_DENIED = 'ACCESS_SCOPE_FIELD_QUERY_DENIED' as const

export type FieldPolicyRules = {
  field: string
  defaultAccess: AccessScopeFieldAccessMode
  maskRule: AccessScopeMaskRule | null
  revealFeatures: string[]
  editFeatures: string[]
  revealRequiresAction: boolean
}

export type FieldUnlock = 'reveal' | 'edit'

/** `null` = everywhere; otherwise the organization ids where the principal holds the unlocking feature. */
export type FieldUnlockScope = readonly string[] | null

export type FieldUnlockScopes = { reveal: FieldUnlockScope; edit: FieldUnlockScope }

export type FieldCellDecision = { level: FieldAccessLevel; mask: AccessScopeMaskRule | null }

const LEVEL_SEVERITY: Readonly<Record<FieldAccessLevel, number>> = { editable: 0, read_only: 1, masked: 2, hidden: 3 }

export function fieldUnlockFeatureId(entityId: string, field: string, unlock: FieldUnlock): string {
  return `access_scopes.fields.${entityId}.${field}.${unlock}`
}

export function unlockFeaturesOf(entityId: string, policy: FieldPolicyRules, unlock: FieldUnlock): string[] {
  const declared = unlock === 'reveal' ? policy.revealFeatures : policy.editFeatures
  return Array.from(new Set([fieldUnlockFeatureId(entityId, policy.field, unlock), ...declared])).sort(compareCodeUnits)
}

export function stricterLevel(left: FieldAccessLevel, right: FieldAccessLevel): FieldAccessLevel {
  return LEVEL_SEVERITY[right] > LEVEL_SEVERITY[left] ? right : left
}

export function isScopeUnlocked(scope: FieldUnlockScope, organizationId: string | null): boolean {
  if (scope === null) return true
  return organizationId !== null && scope.includes(organizationId)
}

/** Whether `scope` unlocks every company in `reach`. An unknown (empty) reach is covered only by a tenant-wide scope. */
export function scopeCovers(scope: FieldUnlockScope, reach: FieldUnlockScope): boolean {
  if (scope === null) return true
  if (reach === null || reach.length === 0) return false
  return reach.every((organizationId) => scope.includes(organizationId))
}

export function decidePolicyCell(
  policy: FieldPolicyRules,
  scopes: FieldUnlockScopes,
  organizationId: string | null,
): FieldCellDecision {
  const canEdit = isScopeUnlocked(scopes.edit, organizationId)
  const writable: FieldAccessLevel = canEdit ? 'editable' : 'read_only'
  if (policy.defaultAccess === 'read_only') return { level: writable, mask: null }
  const revealed = !policy.revealRequiresAction && isScopeUnlocked(scopes.reveal, organizationId)
  if (revealed) return { level: writable, mask: null }
  return { level: policy.defaultAccess, mask: policy.maskRule }
}

/** Whether a governed field may be written in a company: never for derived fields, else every combined policy's edit scope. */
export function canWriteField(
  combined: readonly FieldPolicyRules[],
  derived: boolean,
  editScopeOf: (policy: FieldPolicyRules) => FieldUnlockScope,
  organizationId: string | null,
): boolean {
  if (derived) return false
  return combined.every((policy) => isScopeUnlocked(editScopeOf(policy), organizationId))
}

export type FieldBindingIndex = {
  fields: ReadonlySet<string>
  derived: ReadonlyMap<string, readonly string[]>
}

export function buildFieldBindingIndex(bindings: readonly AccessScopeFieldBinding[]): FieldBindingIndex {
  const fields = new Set<string>()
  const derived = new Map<string, readonly string[]>()
  for (const binding of bindings) {
    for (const field of binding.fields) fields.add(field)
    for (const [field, definition] of Object.entries(binding.derived ?? {})) {
      derived.set(field, [...definition.derivedFrom])
      fields.add(field)
    }
  }
  return { fields, derived }
}

/** The policy fields a field depends on, itself included: transitive `derivedFrom` sources, cycle-safe. */
export function fieldSources(index: FieldBindingIndex, field: string): string[] {
  const seen = new Set<string>()
  const pending = [field]
  while (pending.length > 0) {
    const current = pending.pop()!
    if (seen.has(current)) continue
    seen.add(current)
    for (const source of index.derived.get(current) ?? []) pending.push(source)
  }
  return [...seen].sort(compareCodeUnits)
}

/**
 * Fields whose access is governed for one tenant: every field with a stored policy, and every
 * derived field with a governed source. Each maps to the policies it combines (strictest wins).
 */
export function governedFields(
  index: FieldBindingIndex,
  policies: ReadonlyMap<string, FieldPolicyRules>,
): Map<string, FieldPolicyRules[]> {
  const governed = new Map<string, FieldPolicyRules[]>()
  if (policies.size === 0) return governed
  for (const field of [...index.fields, ...policies.keys()]) {
    if (governed.has(field)) continue
    const combined = fieldSources(index, field)
      .map((source) => policies.get(source))
      .filter((policy): policy is FieldPolicyRules => policy !== undefined)
    if (combined.length > 0) governed.set(field, combined)
  }
  return governed
}

export function combineCells(
  field: string,
  combined: readonly FieldPolicyRules[],
  cellOf: (policy: FieldPolicyRules) => FieldCellDecision,
): FieldCellDecision {
  let decision: FieldCellDecision = { level: 'editable', mask: null }
  let own: FieldCellDecision | null = null
  for (const policy of combined) {
    const cell = cellOf(policy)
    if (policy.field === field) own = cell
    if (LEVEL_SEVERITY[cell.level] > LEVEL_SEVERITY[decision.level]) decision = cell
  }
  if (decision.level !== 'masked') return { level: decision.level, mask: null }
  return { level: 'masked', mask: own?.level === 'masked' ? own.mask : null }
}

function camelCase(field: string): string {
  return field.replace(/_([a-z0-9])/g, (_match, character: string) => character.toUpperCase())
}

/** Record keys a policy field may appear under: the column, its camelCase form, and `cf:`/`cf_` forms of custom fields. */
export function fieldKeyVariants(field: string): string[] {
  if (field.startsWith('cf:') || field.startsWith('cf_')) {
    const bare = field.slice(3)
    return [`cf:${bare}`, `cf_${bare}`]
  }
  const camel = camelCase(field)
  return camel === field ? [field] : [field, camel]
}

/** Policy field name of a query or record key, or null when the key names no governed field. */
export function resolveGovernedField(key: string, governed: ReadonlyMap<string, unknown>): string | null {
  if (governed.has(key)) return key
  for (const field of governed.keys()) {
    if (fieldKeyVariants(field).includes(key)) return field
  }
  const dotted = key.lastIndexOf('.')
  return dotted >= 0 ? resolveGovernedField(key.slice(dotted + 1), governed) : null
}

function readOrganizationId(row: Record<string, unknown>): string | null {
  const value = row.organization_id ?? row.organizationId
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readExistingMeta(row: Record<string, unknown>): RecordAccessMeta {
  const existing = row[RECORD_ACCESS_META_KEY]
  return existing && typeof existing === 'object' && !Array.isArray(existing) ? existing as RecordAccessMeta : {}
}

type CustomCell = { level: FieldAccessLevel; mask: AccessScopeMaskRule | null; alreadyMasked: boolean }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function projectCustomValue(cell: CustomCell, value: unknown): unknown {
  return cell.level === 'masked' && !cell.alreadyMasked ? applyMaskRule(cell.mask, value) : value
}

function projectCustomValues(values: Record<string, unknown>, cells: ReadonlyMap<string, CustomCell>): Record<string, unknown> {
  const projected: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    const cell = cells.get(key.trim())
    if (cell?.level === 'hidden') continue
    projected[key] = cell ? projectCustomValue(cell, value) : value
  }
  return projected
}

function projectCustomFieldEntries(entries: unknown[], cells: ReadonlyMap<string, CustomCell>): unknown[] {
  const projected: unknown[] = []
  for (const entry of entries) {
    const cell = isPlainObject(entry) && typeof entry.key === 'string' ? cells.get(entry.key.trim()) : undefined
    if (!cell || !isPlainObject(entry)) {
      projected.push(entry)
      continue
    }
    if (cell.level === 'hidden') continue
    projected.push({ ...entry, value: projectCustomValue(cell, entry.value) })
  }
  return projected
}

/**
 * Projects one row: masks or removes governed fields per the row's organization and writes
 * `_access.fields` for the governed fields only, under every key form of the field (column and
 * camelCase, or `cf:`/`cf_`), so clients that map rows to camelCase find the level. Idempotent: a
 * field already marked masked or hidden in `_access` is not masked again, and the strictest earlier
 * level of any key form is kept.
 */
export function projectFieldRow<T extends Record<string, unknown>>(
  row: T,
  governed: ReadonlyMap<string, FieldPolicyRules[]>,
  cellFor: (policy: FieldPolicyRules, organizationId: string | null) => FieldCellDecision,
  options: { canEdit?: boolean; organizationId?: string | null; derived?: ReadonlySet<string> } = {},
): T {
  if (governed.size === 0) return row
  const organizationId = options.organizationId !== undefined ? options.organizationId : readOrganizationId(row)
  const existing = readExistingMeta(row)
  const previous = existing.fields ?? {}
  const levels: Record<string, FieldAccessLevel> = { ...previous }
  const projected: Record<string, unknown> = { ...row }
  const customCells = new Map<string, CustomCell>()
  for (const [field, combined] of governed) {
    const combinedDecision = combineCells(field, combined, (policy) => cellFor(policy, organizationId))
    const decision: FieldCellDecision = combinedDecision.level === 'editable' && (options.canEdit === false || options.derived?.has(field))
      ? { level: 'read_only', mask: null }
      : combinedDecision
    const keys = fieldKeyVariants(field)
    const level = keys.reduce<FieldAccessLevel>(
      (strictest, key) => (previous[key] ? stricterLevel(strictest, previous[key]!) : strictest),
      decision.level,
    )
    for (const key of keys) {
      levels[key] = level
      if (!Object.prototype.hasOwnProperty.call(row, key)) continue
      if (level === 'hidden') delete projected[key]
      else if (level === 'masked' && previous[key] !== 'masked') projected[key] = applyMaskRule(decision.mask, row[key])
    }
    if (field.startsWith('cf:') || field.startsWith('cf_')) {
      customCells.set(field.slice(3), { level, mask: decision.mask, alreadyMasked: keys.some((key) => previous[key] === 'masked') })
    }
  }
  if (customCells.size > 0) {
    if (isPlainObject(row.customValues)) projected.customValues = projectCustomValues(row.customValues, customCells)
    if (Array.isArray(row.customFields)) projected.customFields = projectCustomFieldEntries(row.customFields, customCells)
    else if (isPlainObject(row.customFields)) projected.customFields = projectCustomValues(row.customFields, customCells)
  }
  const meta: RecordAccessMeta = { ...existing, fields: levels }
  if (options.canEdit !== undefined) meta.canEdit = existing.canEdit === false ? false : options.canEdit
  projected[RECORD_ACCESS_META_KEY] = meta
  return projected as T
}
