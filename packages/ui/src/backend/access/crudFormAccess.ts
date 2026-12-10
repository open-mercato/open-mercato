import type { FieldAccessLevel, RecordAccessMeta } from '@open-mercato/shared/lib/access/types'
import type { CrudField, CrudFormGroup } from '../CrudForm'
import { resolveFieldAccessLevel, stripRecordAccessMeta } from './useRecordAccess'

export function isRestrictedFieldAccessLevel(level: FieldAccessLevel): boolean {
  return level === 'hidden' || level === 'masked'
}

export function isLockedFieldAccessLevel(level: FieldAccessLevel | undefined): level is 'read_only' | 'masked' {
  return level === 'read_only' || level === 'masked'
}

export function applyRecordAccessToField<TField extends CrudField>(field: TField, meta: RecordAccessMeta | null): TField | null {
  if (!meta) return field
  const level = resolveFieldAccessLevel(meta, field.id)
  if (level === 'hidden') return null
  if (level === 'read_only') return { ...field, disabled: true }
  if (level === 'masked') return { ...field, disabled: true, readOnly: true }
  return field
}

export function applyRecordAccessToFields(fields: CrudField[], meta: RecordAccessMeta | null): CrudField[] {
  if (!meta?.fields) return fields
  const next: CrudField[] = []
  for (const field of fields) {
    const resolved = applyRecordAccessToField(field, meta)
    if (resolved) next.push(resolved)
  }
  return next
}

export function applyRecordAccessToGroups(
  groups: CrudFormGroup[] | undefined,
  meta: RecordAccessMeta | null,
): CrudFormGroup[] | undefined {
  if (!groups || !meta?.fields) return groups
  const next: CrudFormGroup[] = []
  for (const group of groups) {
    if (!group.fields || group.kind === 'customFields') {
      next.push(group)
      continue
    }
    const fields: (CrudField | string)[] = []
    for (const entry of group.fields) {
      if (typeof entry === 'string') {
        if (resolveFieldAccessLevel(meta, entry) !== 'hidden') fields.push(entry)
        continue
      }
      const resolved = applyRecordAccessToField(entry, meta)
      if (resolved) fields.push(resolved)
    }
    if (fields.length === 0 && group.fields.length > 0 && !group.component) continue
    next.push(fields.length === group.fields.length && fields.every((entry, index) => entry === group.fields?.[index])
      ? group
      : { ...group, fields })
  }
  return next
}

export function collectRestrictedFieldIds(meta: RecordAccessMeta | null): ReadonlySet<string> {
  const restricted = new Set<string>()
  if (!meta?.fields) return restricted
  for (const [fieldId, level] of Object.entries(meta.fields)) {
    if (isRestrictedFieldAccessLevel(level)) restricted.add(fieldId)
  }
  return restricted
}

export function omitRecordAccessRestrictedValues<TValues extends Record<string, unknown>>(
  values: TValues,
  meta: RecordAccessMeta | null,
): TValues {
  const stripped = stripRecordAccessMeta(values)
  const restricted = collectRestrictedFieldIds(meta)
  if (restricted.size === 0) return stripped
  const next: Record<string, unknown> = { ...stripped }
  for (const fieldId of restricted) delete next[fieldId]
  return next as TValues
}
