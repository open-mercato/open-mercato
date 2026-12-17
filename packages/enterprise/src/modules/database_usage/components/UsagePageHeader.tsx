"use client"

import * as React from 'react'
import { RefreshCw } from 'lucide-react'
import { Badge } from '@open-mercato/ui/primitives/badge'
import { Button } from '@open-mercato/ui/primitives/button'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { useDateLocaleSettings } from '@open-mercato/ui/primitives/date-locale-settings'
import { formatSnapshotTimestamp } from './formatters'

export interface UsagePageHeaderProps {
  collectedAt: string | null
  refreshing: boolean
  onRefresh: () => void
}

export function UsagePageHeader({ collectedAt, refreshing, onRefresh }: UsagePageHeaderProps) {
  const t = useT()
  const locale = useLocale()
  const dateLocaleSettings = useDateLocaleSettings()

  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-2xl font-semibold tracking-tight text-foreground">
            {t('database_usage.header.title', 'Database Usage')}
          </h1>
          <Badge variant="secondary">
            {t('database_usage.header.scopeBadge', 'Installation-wide')}
          </Badge>
        </div>
        <p className="text-sm text-muted-foreground">
          {t(
            'database_usage.header.subtitle',
            'PostgreSQL storage and estimated live records across enabled modules. Tenant and organization selectors do not change this view.',
          )}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        {collectedAt ? (
          <span className="text-xs text-muted-foreground tabular-nums">
            {t('database_usage.header.collectedAt', 'Collected {timestamp}', {
              timestamp: formatSnapshotTimestamp(collectedAt, locale, dateLocaleSettings),
            })}
          </span>
        ) : null}
        <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={refreshing}>
          <RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          {refreshing
            ? t('database_usage.header.refreshing', 'Refreshing...')
            : t('database_usage.header.refresh', 'Refresh snapshot')}
        </Button>
      </div>
    </header>
  )
}
