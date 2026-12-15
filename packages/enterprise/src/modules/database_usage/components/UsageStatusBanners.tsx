"use client"

import * as React from 'react'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { formatAgeLabel } from './formatters'
import type { DatabaseUsageOverviewDto } from './types'

export interface UsageStatusBannersProps {
  overview: DatabaseUsageOverviewDto
  loadError?: string | null
  refreshNotice: string | null
  refreshError: string | null
}

export function UsageStatusBanners({
  overview,
  loadError = null,
  refreshNotice,
  refreshError,
}: UsageStatusBannersProps) {
  const t = useT()
  const age = formatAgeLabel(overview.ageSeconds)
  const ageText =
    age.unit === 'seconds'
      ? t('database_usage.freshness.ageSeconds', '{count}s', { count: age.value })
      : t('database_usage.freshness.ageMinutes', '{count}m', { count: age.value })

  const partialReasons: string[] = []
  if (overview.coverage.truncatedAtCap) {
    partialReasons.push(
      t('database_usage.coverage.reasonCap', 'Physical relation cap reached ({count}/{cap}).', {
        count: overview.coverage.physicalNodeCount,
        cap: overview.coverage.physicalNodeCap,
      }),
    )
  }
  if (overview.coverage.missingRelationCount > 0) {
    partialReasons.push(
      t('database_usage.coverage.reasonMissing', '{count} attributed relation(s) missing from catalog.', {
        count: overview.coverage.missingRelationCount,
      }),
    )
  }
  if (overview.coverage.ambiguousOwnershipCount > 0) {
    partialReasons.push(
      t('database_usage.coverage.reasonAmbiguous', '{count} relation(s) have shared module ownership.', {
        count: overview.coverage.ambiguousOwnershipCount,
      }),
    )
  }
  if (overview.coverage.unsupportedRelationCount > 0) {
    partialReasons.push(
      t('database_usage.coverage.reasonUnsupported', '{count} unsupported relation(s) excluded from attribution.', {
        count: overview.coverage.unsupportedRelationCount,
      }),
    )
  }
  if (overview.coverage.unknownEstimateCount > 0) {
    partialReasons.push(
      t('database_usage.coverage.reasonUnknownStats', '{count} relation(s) have unknown or partial row statistics.', {
        count: overview.coverage.unknownEstimateCount,
      }),
    )
  }
  if (overview.coverage.rollingOwnershipFallback) {
    partialReasons.push(
      t('database_usage.coverage.reasonRollingFallback', 'Using fallback entity ownership metadata until next generation.'),
    )
  }

  return (
    <div className="flex flex-col gap-2">
      {loadError ? (
        <Alert status="error" style="lighter" size="sm">
          <AlertDescription>{loadError}</AlertDescription>
        </Alert>
      ) : null}

      {refreshError ? (
        <Alert status="error" style="lighter" size="sm">
          <AlertTitle>{t('database_usage.refresh.failedTitle', 'Refresh unavailable')}</AlertTitle>
          <AlertDescription>{refreshError}</AlertDescription>
        </Alert>
      ) : null}

      {refreshNotice ? (
        <Alert status="information" style="lighter" size="sm">
          <AlertDescription>{refreshNotice}</AlertDescription>
        </Alert>
      ) : null}

      {overview.freshness === 'stale' ? (
        <Alert status="warning" style="lighter" size="sm">
          <AlertTitle>{t('database_usage.freshness.staleTitle', 'Showing last-good snapshot')}</AlertTitle>
          <AlertDescription>
            {t(
              'database_usage.freshness.staleDescription',
              'Live collection failed. Showing cached data from {age} ago while retries remain available.',
              { age: ageText },
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      {overview.coverage.status === 'partial' ? (
        <Alert status="warning" style="lighter" size="sm">
          <AlertTitle>{t('database_usage.coverage.partialTitle', 'Partial coverage')}</AlertTitle>
          <AlertDescription>
            {partialReasons.length > 0
              ? partialReasons.join(' ')
              : t(
                  'database_usage.coverage.reasonGeneric',
                  'Some enabled relations or catalog statistics could not be fully attributed in this snapshot.',
                )}
          </AlertDescription>
        </Alert>
      ) : null}
    </div>
  )
}
