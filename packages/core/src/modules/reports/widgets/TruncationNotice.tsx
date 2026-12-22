"use client"

import * as React from 'react'
import { useOptionalLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { readTruncation } from './run-result'

/** Warning shown when an aggregated result covers only the first `meta.cap` records. */
export function TruncationNotice({ meta, className }: { meta: unknown; className?: string }) {
  const t = useT()
  const locale = useOptionalLocale() ?? 'en'
  const { truncated, cap } = readTruncation(meta)
  if (!truncated) return null
  const message = cap != null
    ? t('reports.run.truncated', 'Totals cover the first {cap} records.', {
        cap: new Intl.NumberFormat(locale).format(cap),
      })
    : t('reports.run.truncatedNoCap', 'Totals cover only part of the records.')
  return (
    <Alert status="warning" size="sm" className={className} data-testid="reports-truncation-notice">
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

export default TruncationNotice

/** Warning shown when the Details rows of a grouped result stop at the detail row cap. */
export function DetailsTruncationNotice({ details, className }: { details: { truncated?: boolean; cap?: number }; className?: string }) {
  const t = useT()
  const locale = useOptionalLocale() ?? 'en'
  if (!details.truncated) return null
  const message = details.cap != null
    ? t('reports.run.detailsTruncated', 'Details show the first {cap} records. Narrow the filters or export the report to see all of them.', {
        cap: new Intl.NumberFormat(locale).format(details.cap),
      })
    : t('reports.run.detailsTruncatedNoCap', 'Details show only part of the records.')
  return (
    <Alert status="warning" size="sm" className={className} data-testid="reports-details-truncation-notice">
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}
