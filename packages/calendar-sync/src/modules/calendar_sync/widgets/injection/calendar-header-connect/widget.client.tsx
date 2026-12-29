'use client'

import * as React from 'react'
import Link from 'next/link'
import { CalendarDays, RefreshCw } from 'lucide-react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { Button } from '@open-mercato/ui/primitives/button'
import { CALENDAR_HUB_RETURN_URL } from '../../../lib/provider/connect-widget'
import { CURRENT_ORGANIZATION_CONNECTIONS_URL, requestConnectionSync } from '../../../lib/request-connection-sync'

type HeaderConnection = {
  id: string
  status: string
  providerAvailable?: boolean
  updatedAt: string
}

export default function CalendarHeaderConnectWidget(
  _props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>,
) {
  const t = useT()
  const scopeVersion = useOrganizationScopeVersion()
  const [result, setResult] = React.useState<{ scopeVersion: number; connection: HeaderConnection | null; failed: boolean }>()
  const [syncing, setSyncing] = React.useState(false)
  const [reload, setReload] = React.useState(0)
  const { runMutation, retryLastMutation } = useGuardedMutation({ contextId: 'calendar-header-sync' })

  React.useEffect(() => {
    const controller = new AbortController()
    void apiCall<{ items: HeaderConnection[] }>(CURRENT_ORGANIZATION_CONNECTIONS_URL, { signal: controller.signal })
      .then(({ ok, result: response }) => {
        if (controller.signal.aborted) return
        const connection = response?.items?.find((item) => item.status === 'active' && item.providerAvailable !== false)
        setResult({ scopeVersion, connection: connection ?? null, failed: !ok })
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ scopeVersion, connection: null, failed: true })
      })
    return () => controller.abort()
  }, [scopeVersion, reload])

  if (result?.scopeVersion !== scopeVersion) return null
  const { connection, failed } = result
  const label = connection
    ? t('calendar_sync.hub.status.calendarConnected')
    : failed
      ? t('calendar_sync.connections.pageTitle', 'Calendar Hub')
      : t('calendar_sync.hub.actions.connectCalendar', 'Connect calendar')

  const syncNow = async () => {
    if (!connection || syncing) return
    const isCurrent = () => scopeVersion === getCurrentOrganizationScopeVersion()
    setSyncing(true)
    try {
      await runMutation({
        headerMode: 'request-local',
        isCurrent,
        operation: (requestHeaders) => requestConnectionSync(connection, 'incremental', requestHeaders),
        mutationPayload: { id: connection.id, mode: 'incremental' },
        context: { formId: 'calendar-header-sync', resourceKind: 'calendar_sync.connection', resourceId: connection.id, retryLastMutation },
      })
      if (isCurrent()) flash(t('calendar_sync.connections.syncQueued', 'Calendar sync queued'), 'success')
    } catch (error) {
      if (!isCurrent()) return
      setReload((current) => current + 1)
      if (!extractOptimisticLockConflict(error)) flash(t('calendar_sync.errors.syncQueueFailed', 'Could not queue calendar sync'), 'error')
    } finally {
      setSyncing(false)
    }
  }

  const syncLabel = t('calendar_sync.connections.syncNow', 'Sync now')
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button asChild variant="outline" aria-label={label} data-testid="calendar-header-connect-link">
        <Link href={CALENDAR_HUB_RETURN_URL}>
          <CalendarDays aria-hidden="true" />
          <span className="hidden sm:inline">{label}</span>
        </Link>
      </Button>
      {connection ? (
        <Button type="button" variant="outline" aria-label={syncLabel} disabled={syncing} aria-busy={syncing} onClick={() => void syncNow()}>
          <RefreshCw aria-hidden="true" className={syncing ? 'animate-spin' : undefined} />
          <span className="hidden sm:inline">{syncLabel}</span>
        </Button>
      ) : null}
    </div>
  )
}
