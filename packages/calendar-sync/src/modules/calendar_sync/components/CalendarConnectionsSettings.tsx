'use client'

import * as React from 'react'
import Link from 'next/link'
import { CalendarDays, RefreshCw, RotateCcw } from 'lucide-react'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader, extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Switch } from '@open-mercato/ui/primitives/switch'

type ConnectionItem = {
  id: string
  channelId: string
  providerKey: string
  providerLabelKey: string
  externalCalendarId: string
  status: 'active' | 'paused' | 'error' | 'requires_reauth'
  shareEventDetails: boolean
  importInteractionType: string
  pushDefaultEnabled: boolean
  notifyAttendeesDefault: boolean
  lastFullSyncAt: string | null
  lastIncrementalSyncAt: string | null
  lastError: string | null
  notificationsActive: boolean
  inboundFailuresSinceFullSync: number
  privacyChangedKeptCount: number
  updatedAt: string
}

type PendingSetupItem = {
  channelId: string
  providerKey: string
  providerLabelKey: string
  attempts: number
  lastAttemptAt: string | null
  lastError: string | null
  retryAfterAt: string | null
  state: 'setting_up' | 'setup_failed' | 'setup_blocked_reauth'
}

type OrgRequiredItem = {
  id: string
  channelId: string
  providerKey: string
  providerLabelKey: string
  externalCalendarId: string
  status: string
  lastError: string
}

function statusVariant(status: ConnectionItem['status']): 'success' | 'warning' | 'error' | 'neutral' {
  if (status === 'active') return 'success'
  if (status === 'requires_reauth' || status === 'error') return 'error'
  return 'neutral'
}

export function CalendarConnectionsSettings() {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation<{
    formId: string
    resourceKind: string
    resourceId: string
    retryLastMutation: () => Promise<boolean>
  }>({
    contextId: 'calendar-sync-connections',
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<string | null>(null)
  const [connections, setConnections] = React.useState<ConnectionItem[]>([])
  const [setups, setSetups] = React.useState<PendingSetupItem[]>([])
  const [orgRequired, setOrgRequired] = React.useState<OrgRequiredItem[]>([])
  const [automaticSyncAvailable, setAutomaticSyncAvailable] = React.useState(true)
  const [savingId, setSavingId] = React.useState<string | null>(null)
  const [syncingId, setSyncingId] = React.useState<string | null>(null)

  const load = React.useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [connPayload, setupsPayload] = await Promise.all([
        readApiResultOrThrow<{ items?: ConnectionItem[]; automaticSyncAvailable?: boolean }>(
          '/api/calendar_sync/connections',
        ),
        readApiResultOrThrow<{
          setups?: PendingSetupItem[]
          organizationRequiredConnections?: OrgRequiredItem[]
        }>('/api/calendar_sync/setups'),
      ])
      setConnections(Array.isArray(connPayload.items) ? connPayload.items : [])
      setAutomaticSyncAvailable(connPayload.automaticSyncAvailable !== false)
      setSetups(Array.isArray(setupsPayload.setups) ? setupsPayload.setups : [])
      setOrgRequired(
        Array.isArray(setupsPayload.organizationRequiredConnections)
          ? setupsPayload.organizationRequiredConnections
          : [],
      )
    } catch {
      setError(t('calendar_sync.errors.loadConnectionsFailed', 'Failed to load calendar sync connections.'))
    } finally {
      setLoading(false)
    }
  }, [t])

  React.useEffect(() => {
    void load()
  }, [load])

  const handleSaveSettings = async (conn: ConnectionItem) => {
    setSavingId(conn.id)
    try {
      await runMutation({
        operation: () =>
          withScopedApiRequestHeaders(buildOptimisticLockHeader(conn.updatedAt), () =>
            apiCallOrThrow('/api/calendar_sync/connections', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                id: conn.id,
                shareEventDetails: conn.shareEventDetails,
                importInteractionType: conn.importInteractionType,
                pushDefaultEnabled: conn.pushDefaultEnabled,
                notifyAttendeesDefault: conn.notifyAttendeesDefault,
              }),
            }),
          ),
        mutationPayload: { id: conn.id, shareEventDetails: conn.shareEventDetails },
        context: {
          formId: `calendar-sync-conn-${conn.id}`,
          resourceKind: 'calendar_sync.connection',
          resourceId: conn.id,
          retryLastMutation,
        },
      })
      flash(t('calendar_sync.connections.saved', 'Calendar connection settings saved'), 'success')
      await load()
    } catch (err) {
      if (extractOptimisticLockConflict(err)) {
        surfaceRecordConflict(err, t)
        return
      }
      flash(t('calendar_sync.errors.saveConnectionFailed', 'Failed to save connection settings'), 'error')
    } finally {
      setSavingId(null)
    }
  }

  const handleRunSync = async (conn: ConnectionItem, mode: 'incremental' | 'full') => {
    if (mode === 'full') {
      const ok = await confirm({
        title: t('calendar_sync.connections.fullResyncConfirmTitle', 'Run full resync?'),
        text: t(
          'calendar_sync.connections.fullResyncConfirmBody',
          'Re-imports your calendar lookback and horizon window. This can be run at most once every 10 minutes.',
        ),
        confirmText: t('calendar_sync.connections.fullResync', 'Full resync'),
      })
      if (!ok) return
    }
    setSyncingId(conn.id)
    try {
      await runMutation({
        operation: () =>
          apiCallOrThrow('/api/calendar_sync/connections/run', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: conn.id, mode }),
          }),
        mutationPayload: { id: conn.id, mode },
        context: {
          formId: `calendar-sync-run-${conn.id}`,
          resourceKind: 'calendar_sync.connection',
          resourceId: conn.id,
          retryLastMutation,
        },
      })
      flash(t('calendar_sync.connections.syncQueued', 'Calendar sync queued'), 'success')
      await load()
    } catch {
      flash(t('calendar_sync.errors.syncQueueFailed', 'Could not queue calendar sync'), 'error')
    } finally {
      setSyncingId(null)
    }
  }

  const handleRetrySetup = async (channelId: string) => {
    try {
      const mutationPayload = { channelId }
      const scopeVersion = getCurrentOrganizationScopeVersion()
      await runMutation({
        isCurrent: () => scopeVersion === getCurrentOrganizationScopeVersion(),
        context: {
          formId: `calendar-sync-retry-${channelId}`,
          resourceKind: 'calendar_sync.channel_setup',
          resourceId: channelId,
          retryLastMutation,
        },
        mutationPayload,
        operation: () => apiCallOrThrow('/api/calendar_sync/setups/retry', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(mutationPayload),
        }),
        onSuccess: async () => {
          flash(t('calendar_sync.connections.retryQueued', 'Setup retry queued'), 'success')
          await load()
        },
      })
    } catch {
      flash(t('calendar_sync.errors.retrySetupFailed', 'Could not retry calendar setup'), 'error')
    }
  }

  if (loading) {
    return <LoadingMessage label={t('calendar_sync.connections.loading', 'Loading calendar connections…')} />
  }
  if (error) {
    return (
      <ErrorMessage
        label={error}
        action={
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
            {t('calendar_sync.connections.retry', 'Retry')}
          </Button>
        }
      />
    )
  }

  const hasAny = connections.length > 0 || setups.length > 0 || orgRequired.length > 0

  return (
    <div className="space-y-6">
      {ConfirmDialogElement}
      {!automaticSyncAvailable ? (
        <Alert status="warning">
          <AlertDescription>
            {t(
              'calendar_sync.connections.automaticSyncUnavailable',
              'Automatic background calendar sync is disabled because the scheduler module is not active. You can still trigger manual syncs below.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      {!hasAny ? (
        <EmptyState
          icon={<CalendarDays className="size-8 text-muted-foreground" />}
          title={t('calendar_sync.connections.emptyTitle', 'No calendars connected yet')}
          description={t(
            'calendar_sync.connections.emptyDescription',
            'Connect Google Calendar or another calendar provider from My communication channels to start syncing meetings and availability.',
          )}
        >
          <Button asChild size="sm">
            <Link href="/backend/profile/communication-channels">
              {t('calendar_sync.connections.connectAction', 'Go to communication channels')}
            </Link>
          </Button>
        </EmptyState>
      ) : null}

      {setups.map((setup) => (
        <div key={setup.channelId} className="rounded-lg border border-border bg-card p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-foreground">{t(setup.providerLabelKey, setup.providerKey)}</h2>
              <p className="text-xs text-muted-foreground">
                {setup.state === 'setup_blocked_reauth'
                  ? t('calendar_sync.connections.setupBlockedReauth', 'Reconnect required to grant calendar access.')
                  : setup.state === 'setup_failed'
                    ? t('calendar_sync.connections.setupFailed', 'Calendar setup failed after repeated attempts.')
                    : t('calendar_sync.connections.settingUp', 'Setting up calendar connection…')}
              </p>
            </div>
            <StatusBadge variant={setup.state === 'setting_up' ? 'info' : 'error'}>
              {setup.state === 'setup_blocked_reauth'
                ? t('calendar_sync.connections.status.requiresReauth', 'Reconnect required')
                : setup.state === 'setup_failed'
                  ? t('calendar_sync.connections.status.setupFailed', 'Setup failed')
                  : t('calendar_sync.connections.status.settingUp', 'Setting up…')}
            </StatusBadge>
          </div>
          <div className="flex items-center gap-2">
            {setup.state === 'setup_blocked_reauth' ? (
              <Button asChild size="sm" variant="outline">
                <Link href="/backend/profile/communication-channels">
                  {t('calendar_sync.connections.reconnect', 'Reconnect')}
                </Link>
              </Button>
            ) : (
              <Button type="button" size="sm" variant="outline" onClick={() => void handleRetrySetup(setup.channelId)}>
                <RotateCcw className="size-3.5" aria-hidden />
                {t('calendar_sync.connections.retrySetup', 'Retry setup')}
              </Button>
            )}
          </div>
        </div>
      ))}

      {orgRequired.map((conn) => (
        <Alert key={conn.id} status="warning">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>
              {t(
                'calendar_sync.connections.organizationRequiredGuidance',
                'Calendar "{calendar}" needs an organization. Set a home organization on your user profile, or delete and reconnect the channel from inside an organization.',
                { calendar: conn.externalCalendarId },
              )}
            </span>
            <Button type="button" size="sm" variant="outline" onClick={() => void handleRetrySetup(conn.channelId)}>
              {t('calendar_sync.connections.retrySetup', 'Retry setup')}
            </Button>
          </AlertDescription>
        </Alert>
      ))}

      {connections.map((conn) => (
        <section key={conn.id} className="rounded-lg border border-border bg-card p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">{t(conn.providerLabelKey, conn.providerKey)}</h2>
                <StatusBadge variant={statusVariant(conn.status)} dot>
                  {t(`calendar_sync.connections.status.${conn.status}`, conn.status)}
                </StatusBadge>
              </div>
              <p className="text-xs text-muted-foreground">{conn.externalCalendarId}</p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('calendar_sync.connections.notificationsStatus', 'Change notifications: {state}', {
                  state: conn.notificationsActive
                    ? t('calendar_sync.connections.notificationsActive', 'Active')
                    : t('calendar_sync.connections.notificationsPolling', 'Polling'),
                })}
                {conn.lastIncrementalSyncAt
                  ? ` · ${t('calendar_sync.connections.lastSync', 'Last sync: {time}', { time: new Date(conn.lastIncrementalSyncAt).toLocaleString() })}`
                  : ''}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={syncingId === conn.id || conn.status === 'paused' || conn.status === 'requires_reauth'}
                onClick={() => void handleRunSync(conn, 'incremental')}
              >
                <RefreshCw className="size-3.5" aria-hidden />
                {t('calendar_sync.connections.syncNow', 'Sync now')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={syncingId === conn.id || conn.status === 'paused' || conn.status === 'requires_reauth'}
                onClick={() => void handleRunSync(conn, 'full')}
              >
                <RotateCcw className="size-3.5" aria-hidden />
                {t('calendar_sync.connections.fullResync', 'Full resync')}
              </Button>
            </div>
          </div>

          {conn.privacyChangedKeptCount > 0 ? (
            <Alert status="warning">
              <AlertDescription>
                {t(
                  'calendar_sync.connections.privacyChangedKeptAlert',
                  '{count} CRM meetings were kept after their calendar copy was marked private. Updates from those copies are paused.',
                  { count: conn.privacyChangedKeptCount },
                )}
              </AlertDescription>
            </Alert>
          ) : null}

          {conn.inboundFailuresSinceFullSync > 0 ? (
            <Alert status="error">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {t(
                    'calendar_sync.errors.inboundEventFailedCount',
                    '{count} calendar events failed to import since the last full sync.',
                    { count: conn.inboundFailuresSinceFullSync },
                  )}
                </span>
                <Link href={`/backend/integrations/channel_${encodeURIComponent(conn.providerKey)}`} className="underline">
                  {t('calendar_sync.connections.viewIntegrationLogs', 'View logs')}
                </Link>
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="grid grid-cols-1 gap-4 border-t border-border pt-4 md:grid-cols-2">
            <label className="flex items-start justify-between gap-3 text-sm">
              <span>
                <span className="font-medium text-foreground">{t('calendar_sync.connections.shareEventDetails', 'Share event details')}</span>
                <span className="block text-xs text-muted-foreground">
                  {t('calendar_sync.connections.shareEventDetailsHelp', 'When off, your non-customer events show as Busy to teammates.')}
                </span>
              </span>
              <Switch
                checked={conn.shareEventDetails}
                onCheckedChange={(checked) =>
                  setConnections((prev) => prev.map((c) => (c.id === conn.id ? { ...c, shareEventDetails: checked } : c)))
                }
              />
            </label>

            <label className="flex flex-col gap-1 text-sm">
              <span className="font-medium text-foreground">{t('calendar_sync.connections.importInteractionType', 'Imported activity type')}</span>
              <Input
                value={conn.importInteractionType}
                onChange={(e) =>
                  setConnections((prev) => prev.map((c) => (c.id === conn.id ? { ...c, importInteractionType: e.target.value } : c)))
                }
              />
            </label>

            <label className="flex items-center justify-between gap-3 text-sm">
              <span className="font-medium text-foreground">{t('calendar_sync.connections.pushDefaultEnabled', 'Push new CRM meetings by default')}</span>
              <Switch
                checked={conn.pushDefaultEnabled}
                onCheckedChange={(checked) =>
                  setConnections((prev) => prev.map((c) => (c.id === conn.id ? { ...c, pushDefaultEnabled: checked } : c)))
                }
              />
            </label>

            <label className="flex items-center justify-between gap-3 text-sm">
              <span className="font-medium text-foreground">{t('calendar_sync.connections.notifyAttendeesDefault', 'Notify attendees by default')}</span>
              <Switch
                checked={conn.notifyAttendeesDefault}
                onCheckedChange={(checked) =>
                  setConnections((prev) => prev.map((c) => (c.id === conn.id ? { ...c, notifyAttendeesDefault: checked } : c)))
                }
              />
            </label>
          </div>

          <div className="flex justify-end">
            <Button type="button" size="sm" disabled={savingId === conn.id} onClick={() => void handleSaveSettings(conn)}>
              {t('calendar_sync.connections.saveSettings', 'Save settings')}
            </Button>
          </div>
        </section>
      ))}
    </div>
  )
}
