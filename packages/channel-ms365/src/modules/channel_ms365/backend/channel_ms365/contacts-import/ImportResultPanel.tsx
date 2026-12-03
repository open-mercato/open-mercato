"use client"

import * as React from 'react'
import Link from 'next/link'
import { Users } from 'lucide-react'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { SectionHeader } from '@open-mercato/ui/backend/SectionHeader'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import {
  codeLabel,
  companyOutcomeLabel,
  errorLabel,
  importStatusLabel,
  importStatusVariant,
  outcomeLabel,
  outcomeVariant,
} from './labels'
import { buildImportedPeopleLinks, possibleDuplicateItems, submittedItemFor } from './selection'
import type { ImportRecord, ImportResultEntry, SubmittedImportItem } from './types'

const PEOPLE_LIST_PATH = '/backend/customers/people'

type ResultRow = {
  id: string
  label: string
  entry: ImportResultEntry
}

export type ImportResultPanelProps = {
  record: ImportRecord
  submitted: SubmittedImportItem[] | null
  importAnywayPending: boolean
  onImportAnyway: (items: SubmittedImportItem[]) => void
}

export function ImportResultPanel({ record, submitted, importAnywayPending, onImportAnyway }: ImportResultPanelProps) {
  const t = useT()
  const customersEnabled = useModuleEnabled('customers') !== false
  const peopleLinks = React.useMemo(() => buildImportedPeopleLinks(record, PEOPLE_LIST_PATH), [record])
  const duplicates = React.useMemo(
    () => possibleDuplicateItems(record, submitted ?? []),
    [record, submitted],
  )

  const rows = React.useMemo<ResultRow[]>(
    () => [...record.results]
      .sort((left, right) => left.index - right.index)
      .map((entry) => ({
        id: `${entry.index}`,
        label: submittedItemFor(entry, submitted)?.label
          ?? t('channel_ms365.contactsImport.result.contactFallback', 'Contact {number}', { number: entry.index + 1 }),
        entry,
      })),
    [record.results, submitted, t],
  )

  const columns = React.useMemo<ColumnDef<ResultRow>[]>(() => [
    {
      id: 'contact',
      header: t('channel_ms365.contactsImport.result.columns.contact', 'Contact'),
      meta: { maxWidth: '240px', truncate: true, tooltipContent: (row: ResultRow) => row.label },
      cell: ({ row }) => <span className="text-sm">{row.original.label}</span>,
    },
    {
      id: 'outcome',
      header: t('channel_ms365.contactsImport.result.columns.outcome', 'Outcome'),
      meta: { truncate: false },
      cell: ({ row }) => (
        <StatusBadge variant={outcomeVariant(row.original.entry.outcome, row.original.entry.code)} dot>
          {outcomeLabel(t, row.original.entry.outcome)}
        </StatusBadge>
      ),
    },
    {
      id: 'details',
      header: t('channel_ms365.contactsImport.result.columns.details', 'Details'),
      meta: { truncate: false },
      cell: ({ row }) => {
        const { entry } = row.original
        const details = [
          entry.code ? codeLabel(t, entry.code) : null,
          entry.companyOutcome ? companyOutcomeLabel(t, entry.companyOutcome) : null,
          ...(entry.notes ?? []).map((note) => codeLabel(t, note)),
        ].filter((value): value is string => Boolean(value))
        if (!details.length) return <span className="text-sm text-muted-foreground">{t('channel_ms365.contactsImport.result.noDetails', '—')}</span>
        return <span className="block max-w-sm text-sm">{details.join(' · ')}</span>
      },
    },
    {
      id: 'links',
      header: t('channel_ms365.contactsImport.result.columns.records', 'Records'),
      cell: ({ row }) => {
        const { entry } = row.original
        return (
          <div className="flex flex-wrap gap-3 text-sm">
            {customersEnabled && entry.personEntityId ? (
              <Link className="text-primary underline-offset-4 hover:underline" href={`/backend/customers/people-v2/${entry.personEntityId}`}>
                {t('channel_ms365.contactsImport.result.openPerson', 'Person')}
              </Link>
            ) : null}
            {customersEnabled && entry.companyEntityId ? (
              <Link className="text-primary underline-offset-4 hover:underline" href={`/backend/customers/companies-v2/${entry.companyEntityId}`}>
                {t('channel_ms365.contactsImport.result.openCompany', 'Company')}
              </Link>
            ) : null}
          </div>
        )
      },
    },
  ], [customersEnabled, t])

  const status = record.effectiveStatus

  return (
    <section className="space-y-3 rounded-lg border bg-background p-4" data-testid="contacts-import-result">
      <SectionHeader
        title={t('channel_ms365.contactsImport.result.title', 'Import result')}
        action={<StatusBadge variant={importStatusVariant(status)} dot>{importStatusLabel(t, status)}</StatusBadge>}
      />
      <p className="text-sm">
        {t('channel_ms365.contactsImport.result.summary', '{created} imported, {skipped} skipped, {failed} failed', {
          created: record.createdCount,
          skipped: record.skippedCount,
          failed: record.failedCount,
        })}
      </p>
      {record.errorCode ? (
        <Alert status={status === 'cancelled' ? 'information' : 'error'}>
          <AlertDescription>{errorLabel(t, record.errorCode)}</AlertDescription>
        </Alert>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {(customersEnabled ? peopleLinks : []).map((href, index) => (
          <Button key={href} asChild variant="outline">
            <Link href={href}>
              <Users aria-hidden="true" />
              {peopleLinks.length > 1
                ? t('channel_ms365.contactsImport.result.openImportedPeoplePart', 'Open imported people ({part} of {parts})', {
                    part: index + 1,
                    parts: peopleLinks.length,
                  })
                : t('channel_ms365.contactsImport.result.openImportedPeople', 'Open imported people')}
            </Link>
          </Button>
        ))}
        {duplicates.length ? (
          <Button
            type="button"
            variant="outline"
            disabled={importAnywayPending}
            onClick={() => onImportAnyway(duplicates)}
          >
            {t('channel_ms365.contactsImport.result.importAnyway', 'Import anyway ({count})', { count: duplicates.length })}
          </Button>
        ) : null}
      </div>
      {rows.length ? (
        <DataTable<ResultRow>
          embedded
          columns={columns}
          data={rows}
          emptyState={t('channel_ms365.contactsImport.result.empty', 'No contacts were processed.')}
        />
      ) : null}
    </section>
  )
}
