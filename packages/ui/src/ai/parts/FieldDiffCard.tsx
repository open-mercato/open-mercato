"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '../../primitives/alert'
import type {
  AiPendingActionCardFieldDiff,
  AiPendingActionCardRecordDiff,
} from './types'

/**
 * Presentational card rendering a `fieldDiff` list in compact three-column
 * form (field | before | after) with DS-compliant semantic-token colors.
 * Accepts either a flat `fieldDiff[]` (single-record preview) or grouped
 * `records[]` (batch preview) — when both are supplied, `records` wins,
 * matching the server-side `AiPendingAction` contract (spec §8 rule 2).
 */
export interface FieldDiffCardProps {
  fieldDiff?: AiPendingActionCardFieldDiff[] | null
  records?: AiPendingActionCardRecordDiff[] | null
  /** Optional mutation operation ('create' | 'update' | 'delete' | ...) for rendering removals clearly. */
  operation?: string | null
  /** Optional forwarded componentId for the registry renderer. */
  componentId?: string
}

function formatValue(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function hasNonEmptyValue(entry: AiPendingActionCardFieldDiff): boolean {
  const before = entry.beforeDisplay ?? entry.before
  const after = entry.afterDisplay ?? entry.after
  return (before ?? '') !== '' || (after ?? '') !== ''
}

function DiffRow({
  entry,
  isDelete,
  removedLabel,
}: {
  entry: AiPendingActionCardFieldDiff
  isDelete: boolean
  removedLabel: string
}) {
  const before = formatValue(entry.beforeDisplay ?? entry.before)
  const after = formatValue(entry.afterDisplay ?? entry.after)
  const field = entry.fieldLabel ?? entry.field
  const isRemoval = isDelete && after === ''
  return (
    <tr className="border-b border-border last:border-b-0" data-ai-field-diff-row>
      <td className="py-2 pr-4 text-xs font-mono text-muted-foreground align-top">
        {field}
      </td>
      <td
        className={`py-2 pr-4 text-sm align-top ${isRemoval ? 'text-status-error-text' : 'text-status-warning-text'}`}
        data-ai-field-diff-before
      >
        <span className="line-through break-all">{before || '—'}</span>
      </td>
      <td
        className={`py-2 text-sm align-top ${isRemoval ? 'text-status-error-text' : 'text-status-success-text'}`}
        data-ai-field-diff-after
        data-ai-field-diff-removed={isRemoval ? 'true' : undefined}
      >
        <span className={isRemoval ? 'font-medium whitespace-nowrap' : 'font-medium break-all'}>
          {isRemoval ? removedLabel : (after || '—')}
        </span>
      </td>
    </tr>
  )
}

function DiffTable({
  rows,
  fieldHeader,
  beforeHeader,
  afterHeader,
  isDelete,
  removedLabel,
}: {
  rows: AiPendingActionCardFieldDiff[]
  fieldHeader: string
  beforeHeader: string
  afterHeader: string
  isDelete: boolean
  removedLabel: string
}) {
  return (
    <table className="w-full" data-ai-field-diff-table>
      <thead>
        <tr className="border-b border-border">
          <th className="py-2 pr-4 text-left text-xs font-semibold text-muted-foreground">
            {fieldHeader}
          </th>
          <th className="py-2 pr-4 text-left text-xs font-semibold text-muted-foreground">
            {beforeHeader}
          </th>
          <th className="py-2 text-left text-xs font-semibold text-muted-foreground">
            {afterHeader}
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((entry, idx) => (
          <DiffRow
            key={`${entry.field}-${idx}`}
            entry={entry}
            isDelete={isDelete}
            removedLabel={removedLabel}
          />
        ))}
      </tbody>
    </table>
  )
}

export function FieldDiffCard({ fieldDiff, records, operation }: FieldDiffCardProps) {
  const t = useT()
  const isDelete = operation === 'delete'
  const fieldHeader = t(
    'ai_assistant.chat.mutation_cards.diff.fieldHeader',
    'Field',
  )
  const beforeHeader = t(
    'ai_assistant.chat.mutation_cards.diff.beforeHeader',
    'Before',
  )
  const afterHeader = t(
    'ai_assistant.chat.mutation_cards.diff.afterHeader',
    'After',
  )
  const removedLabel = t(
    'ai_assistant.chat.mutation_cards.diff.removed',
    'Removed',
  )
  const emptyMessage = isDelete
    ? t(
        'ai_assistant.chat.mutation_cards.diff.emptyDelete',
        'This action deletes the record, but no field values are available to preview.',
      )
    : t(
        'ai_assistant.chat.mutation_cards.diff.empty',
        'No field changes for this record.',
      )

  const batch = Array.isArray(records) && records.length > 0
    ? records.map((record) => ({
        ...record,
        fieldDiff: record.fieldDiff.filter(hasNonEmptyValue),
      }))
    : null
  const flat = Array.isArray(fieldDiff) ? fieldDiff.filter(hasNonEmptyValue) : []

  if (batch) {
    return (
      <div className="flex flex-col gap-3" data-ai-field-diff-mode="batch">
        {batch.map((record) => (
          <section
            key={record.recordId}
            className="rounded-md border border-border bg-background p-3"
            data-ai-field-diff-record={record.recordId}
          >
            <header className="mb-2 flex items-baseline justify-between gap-2">
              <h4 className="text-sm font-semibold">{record.label}</h4>
              <span className="text-xs font-mono text-muted-foreground">
                {record.entityType}
              </span>
            </header>
            {record.fieldDiff.length > 0 ? (
              <DiffTable
                rows={record.fieldDiff}
                fieldHeader={fieldHeader}
                beforeHeader={beforeHeader}
                afterHeader={afterHeader}
                isDelete={isDelete}
                removedLabel={removedLabel}
              />
            ) : (
              <Alert status={isDelete ? 'warning' : 'information'}>
                <AlertDescription>{emptyMessage}</AlertDescription>
              </Alert>
            )}
          </section>
        ))}
      </div>
    )
  }

  if (flat.length === 0) {
    return (
      <Alert status={isDelete ? 'warning' : 'information'} data-ai-field-diff-mode="empty">
        <AlertDescription>{emptyMessage}</AlertDescription>
      </Alert>
    )
  }

  return (
    <div data-ai-field-diff-mode="flat">
      <DiffTable
        rows={flat}
        fieldHeader={fieldHeader}
        beforeHeader={beforeHeader}
        afterHeader={afterHeader}
        isDelete={isDelete}
        removedLabel={removedLabel}
      />
    </div>
  )
}

export default FieldDiffCard
