import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import type { EntityMergeParticipantResult } from '@open-mercato/shared/lib/entities/merge-participants'
import { normalizeCustomFieldResponse } from '@open-mercato/shared/lib/custom-fields/normalize'

export const CUSTOMER_MERGE_NOTE_MAX_LENGTH = 8000

export type CustomerMergeNoteSide = {
  fields: Record<string, unknown>
  fieldLabels?: Record<string, string | null>
  customFields: Record<string, unknown>
}

export type CustomerMergeNoteInput = {
  translate: TranslateWithFallbackFn
  sourceName: string
  sourceId: string
  survivorBefore: CustomerMergeNoteSide
  sourceBefore: CustomerMergeNoteSide
  finalFields: Record<string, unknown>
  requestedCustomFields: Record<string, unknown>
  participantResults: Record<string, EntityMergeParticipantResult>
}

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  return false
}

function sameValue(left: unknown, right: unknown): boolean {
  if (isEmptyValue(left) && isEmptyValue(right)) return true
  return JSON.stringify(left) === JSON.stringify(right)
}

const MARKDOWN_SPECIAL_CHARACTERS = /[\\`*_{}[\]()#+!|<>~]/g

export function escapeMarkdown(text: string): string {
  return text.replace(MARKDOWN_SPECIAL_CHARACTERS, '\\$&')
}

function formatValue(value: unknown, label: string | null | undefined): string {
  return escapeMarkdown(formatRawValue(value, label))
}

function formatRawValue(value: unknown, label: string | null | undefined): string {
  if (label) return label
  if (Array.isArray(value)) return value.map((entry) => formatRawValue(entry, null)).join(', ')
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    if (typeof record.name === 'string' && typeof record.at === 'string') return `${record.name} (${record.at})`
    return JSON.stringify(value)
  }
  return String(value)
}

export function buildCustomerMergeNote(input: CustomerMergeNoteInput): string {
  const { translate, survivorBefore, sourceBefore } = input
  const sideLabel = {
    survivor: translate('customers.merge.note.sideSurvivor', 'previous survivor value'),
    source: translate('customers.merge.note.sideSource', 'source'),
  }
  const discarded: string[] = []
  const collect = (fieldLabel: string, finalValue: unknown, survivorValue: unknown, sourceValue: unknown, labels: { survivor?: string | null; source?: string | null }) => {
    if (!isEmptyValue(survivorValue) && !sameValue(survivorValue, finalValue)) {
      discarded.push(`- ${fieldLabel}: ${formatValue(survivorValue, labels.survivor)} (${sideLabel.survivor})`)
    }
    if (!isEmptyValue(sourceValue) && !sameValue(sourceValue, finalValue) && !sameValue(sourceValue, survivorValue)) {
      discarded.push(`- ${fieldLabel}: ${formatValue(sourceValue, labels.source)} (${sideLabel.source})`)
    }
  }
  for (const key of Object.keys(input.finalFields)) {
    collect(translate(`customers.merge.fields.${key}`, key), input.finalFields[key], survivorBefore.fields[key], sourceBefore.fields[key], {
      survivor: survivorBefore.fieldLabels?.[key], source: sourceBefore.fieldLabels?.[key],
    })
  }
  const finalCustomFields = { ...survivorBefore.customFields, ...normalizeCustomFieldResponse(input.requestedCustomFields) }
  const customKeys = [...new Set([...Object.keys(survivorBefore.customFields), ...Object.keys(sourceBefore.customFields)])].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  for (const key of customKeys) {
    collect(key, finalCustomFields[key], survivorBefore.customFields[key], sourceBefore.customFields[key], {})
  }
  const deleted = new Map<string, string[]>()
  for (const result of Object.values(input.participantResults)) {
    for (const record of result.affectedRecords ?? []) {
      if (record.action === 'deleted') deleted.set(record.entityId, [...(deleted.get(record.entityId) ?? []), record.recordId])
    }
  }
  const lines = [translate('customers.merge.note.header', 'Merged from {name} ({id})', { name: escapeMarkdown(input.sourceName), id: input.sourceId })]
  if (discarded.length) lines.push('', translate('customers.merge.note.discarded', 'Values not kept:'), ...discarded)
  if (deleted.size) {
    lines.push('', translate('customers.merge.note.deleted', 'Deleted during merge:'))
    for (const [entityId, ids] of deleted) lines.push(`- ${entityId}: ${ids.length} (${ids.join(', ')})`)
  }
  const body = lines.join('\n')
  return body.length > CUSTOMER_MERGE_NOTE_MAX_LENGTH ? `${body.slice(0, CUSTOMER_MERGE_NOTE_MAX_LENGTH - 1)}…` : body
}
