'use client'

import * as React from 'react'
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import {
  apiCall,
  apiCallOrThrow,
} from '@open-mercato/ui/backend/utils/apiCall'
import {
  buildOptimisticLockHeader,
  extractOptimisticLockConflict,
} from '@open-mercato/ui/backend/utils/optimisticLock'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Spinner } from '@open-mercato/ui/primitives/spinner'
import { Switch } from '@open-mercato/ui/primitives/switch'

type LinkConnectionOption = {
  id: string
  providerKey: string
  providerLabelKey: string
  conference: { key: string; labelKey: string } | null
}

type LinkPayload = {
  connections: LinkConnectionOption[]
  link: {
    id: string
    connectionId: string
    origin: 'provider' | 'crm'
    isPrimary: boolean
    isOrganizer: boolean
    pushEnabled: boolean
    conferenceRequested: boolean
    conferencePending: boolean
    notifyAttendees: boolean
    htmlLink: string | null
    lastError: string | null
    updatedAt: string
  } | null
  defaults: {
    connectionId: string
    pushDefaultEnabled: boolean
    notifyAttendeesDefault: boolean
  } | null
}

export type CalendarSyncEditorFieldProps = {
  context?: {
    recordId?: string | null
    values?: Record<string, unknown>
    registerAfterSave?: (fn: (savedId: string) => Promise<void>) => (() => void) | void
  }
}

export function CalendarSyncEditorField({ context }: CalendarSyncEditorFieldProps) {
  const t = useT()
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: 'calendar-sync-event-link',
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const interactionId = context?.recordId ?? (typeof context?.values?.id === 'string' ? context.values.id : null)
  const [open, setOpen] = React.useState(true)
  const [loading, setLoading] = React.useState(false)
  const [data, setData] = React.useState<LinkPayload | null>(null)
  const [connectionId, setConnectionId] = React.useState<string>('')
  const [pushEnabled, setPushEnabled] = React.useState(false)
  const [conferenceRequested, setConferenceRequested] = React.useState(false)
  const [notifyAttendees, setNotifyAttendees] = React.useState(true)
  const [dirty, setDirty] = React.useState(false)

  React.useEffect(() => {
    let active = true
    setLoading(true)
    void (async () => {
      try {
        if (interactionId) {
          const res = await apiCall<LinkPayload>(
            `/api/calendar_sync/interactions/${encodeURIComponent(interactionId)}/link`,
          )
          if (!active) return
          if (res.ok && res.result) {
            setData(res.result)
            const link = res.result.link
            const def = res.result.defaults
            setConnectionId(link?.connectionId ?? def?.connectionId ?? res.result.connections[0]?.id ?? '')
            setPushEnabled(link ? link.pushEnabled : Boolean(def?.pushDefaultEnabled))
            setConferenceRequested(link ? link.conferenceRequested : false)
            setNotifyAttendees(link ? link.notifyAttendees : Boolean(def?.notifyAttendeesDefault ?? true))
            setDirty(false)
          }
        } else {
          // New interaction: read caller's active connections for defaults
          const res = await apiCall<{
            items?: Array<{
              id: string
              providerKey: string
              providerLabelKey: string
              status: string
              pushDefaultEnabled: boolean
              notifyAttendeesDefault: boolean
            }>
          }>('/api/calendar_sync/connections')
          if (!active || !res.ok || !res.result) return
          const activeConns = (res.result.items ?? []).filter((c) => c.status === 'active')
          const first = activeConns[0]
          setData({
            connections: activeConns.map((c) => ({
              id: c.id,
              providerKey: c.providerKey,
              providerLabelKey: c.providerLabelKey,
              conference: c.providerKey === 'google_calendar'
                ? { key: 'google_meet', labelKey: 'calendar_sync.conference.fakeMeet' }
                : null,
            })),
            link: null,
            defaults: first
              ? {
                  connectionId: first.id,
                  pushDefaultEnabled: first.pushDefaultEnabled,
                  notifyAttendeesDefault: first.notifyAttendeesDefault,
                }
              : null,
          })
          if (first) {
            setConnectionId(first.id)
            setPushEnabled(first.pushDefaultEnabled)
            setNotifyAttendees(first.notifyAttendeesDefault)
          }
        }
      } finally {
        if (active) setLoading(false)
      }
    })()
    return () => {
      active = false
    }
  }, [interactionId])

  const saveLinkIntent = React.useCallback(
    async (savedId: string) => {
      if (!connectionId || (!dirty && (data?.link || !pushEnabled))) return
      try {
        const headers = data?.link?.updatedAt ? buildOptimisticLockHeader(data.link.updatedAt) : {}
        const mutationPayload = { interactionId: savedId, connectionId, pushEnabled, conferenceRequested, notifyAttendees }
        const scopeVersion = getCurrentOrganizationScopeVersion()
        await runMutation({
          isCurrent: () => scopeVersion === getCurrentOrganizationScopeVersion(),
          context: {
            formId: `calendar-sync-event-link-${savedId}`,
            resourceKind: 'calendar_sync.event_link',
            resourceId: savedId,
            retryLastMutation,
          },
          mutationPayload,
          headerMode: 'request-local',
          operation: (requestHeaders) =>
            apiCallOrThrow(`/api/calendar_sync/interactions/${encodeURIComponent(savedId)}/link`, {
              method: 'PUT',
              headers: { 'content-type': 'application/json', ...requestHeaders, ...headers },
              body: JSON.stringify(mutationPayload),
            }, { inheritScopedHeaders: false }),
          onSuccess: () => setDirty(false),
        })
      } catch (err) {
        if (extractOptimisticLockConflict(err)) return
        flash(t('calendar_sync.editor.saveFailed', 'Could not update calendar sync preferences'), 'error')
      }
    },
    [conferenceRequested, connectionId, data?.link, dirty, notifyAttendees, pushEnabled, retryLastMutation, runMutation, t],
  )

  React.useEffect(() => {
    if (!context?.registerAfterSave) return
    const unregister = context.registerAfterSave(saveLinkIntent)
    return () => {
      if (typeof unregister === 'function') unregister()
    }
  }, [context, saveLinkIntent])

  const selectedConn = data?.connections.find((c) => c.id === connectionId) ?? null
  const lastError = data?.link?.lastError
  const syncError = lastError === 'outbound_provider_unavailable'
    ? t('calendar_sync.editor.providerUnavailable')
    : lastError === 'outbound_sync_failed'
      ? t('calendar_sync.editor.outboundSyncFailed')
      : lastError
        ? t('calendar_sync.editor.syncError', 'Last calendar sync failed: {error}', { error: lastError })
        : null
  const isReadOnlyAttendee = Boolean(
    data?.link && (!data.link.isPrimary || (data.link.origin === 'provider' && !data.link.isOrganizer)),
  )

  return (
    <div className="rounded-lg border border-border bg-card/50">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-4 py-3 text-left text-sm font-medium text-foreground"
      >
        <span>{t('calendar_sync.editor.sectionTitle', 'Calendar sync')}</span>
        {open ? <ChevronDown className="size-4 text-muted-foreground" /> : <ChevronRight className="size-4 text-muted-foreground" />}
      </button>

      {open ? (
        <div className="space-y-3 border-t border-border px-4 py-3 text-sm">
          {loading ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3.5" />
              <span>{t('calendar_sync.connections.loading', 'Loading calendar connections…')}</span>
            </div>
          ) : !data || data.connections.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t(
                'calendar_sync.editor.noConnection',
                'Connect a calendar in Profile → Calendar sync to enable two-way meeting sync.',
              )}
            </p>
          ) : (
            <>
              {isReadOnlyAttendee ? (
                <Alert status="information">
                  <AlertDescription>
                    {t(
                      'calendar_sync.editor.readOnlyAttendee',
                      'Only the meeting organizer can edit calendar sync settings.',
                    )}
                  </AlertDescription>
                </Alert>
              ) : null}

              {lastError === 'privacy_changed_kept' ? (
                <Alert status="warning">
                  <AlertDescription>
                    {t(
                      'calendar_sync.editor.privacyPaused',
                      'Inbound updates are paused because this event was marked private in the external calendar.',
                    )}
                  </AlertDescription>
                </Alert>
              ) : syncError ? (
                <Alert status="error">
                  <AlertDescription>{syncError}</AlertDescription>
                </Alert>
              ) : null}

              {data.link?.conferencePending ? (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Spinner className="size-3.5" />
                  <span>{t('calendar_sync.editor.creatingConference', 'Creating video meeting link…')}</span>
                </div>
              ) : null}

              <label className="flex items-center justify-between gap-3">
                <span className="font-medium text-foreground">
                  {t('calendar_sync.editor.syncToCalendar', 'Sync to connected calendar')}
                </span>
                <Switch
                  disabled={isReadOnlyAttendee}
                  checked={pushEnabled}
                  onCheckedChange={(checked) => {
                    setPushEnabled(checked)
                    setDirty(true)
                  }}
                />
              </label>

              {pushEnabled ? (
                <div className="space-y-3 pl-1">
                  {data.connections.length > 1 ? (
                    <label className="flex flex-col gap-1 text-xs">
                      <span className="font-medium text-foreground">
                        {t('calendar_sync.editor.connectionLabel', 'Calendar connection')}
                      </span>
                      <select
                        disabled={isReadOnlyAttendee || Boolean(data.link)}
                        value={connectionId}
                        onChange={(e) => {
                          setConnectionId(e.target.value)
                          setDirty(true)
                        }}
                        className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                      >
                        {data.connections.map((c) => (
                          <option key={c.id} value={c.id}>
                            {t(c.providerLabelKey, c.providerKey)}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : null}

                  <label className="flex items-center justify-between gap-3 text-xs">
                    <span className="text-foreground">
                      {t('calendar_sync.editor.notifyAttendees', 'Send calendar invites to attendees')}
                    </span>
                    <Switch
                      disabled={isReadOnlyAttendee}
                      checked={notifyAttendees}
                      onCheckedChange={(checked) => {
                        setNotifyAttendees(checked)
                        setDirty(true)
                      }}
                    />
                  </label>

                  {selectedConn?.conference ? (
                    <label className="flex items-center justify-between gap-3 text-xs">
                      <span className="text-foreground">
                        {t('calendar_sync.editor.createConference', 'Create video meeting link')}
                      </span>
                      <Switch
                        disabled={isReadOnlyAttendee}
                        checked={conferenceRequested}
                        onCheckedChange={(checked) => {
                          setConferenceRequested(checked)
                          setDirty(true)
                        }}
                      />
                    </label>
                  ) : null}
                </div>
              ) : null}

              {data.link?.htmlLink ? (
                <div>
                  <a
                    href={data.link.htmlLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                  >
                    <ExternalLink className="size-3.5" aria-hidden />
                    <span>{t('calendar_sync.external.openInProvider', 'Open in external calendar')}</span>
                  </a>
                </div>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}

export default CalendarSyncEditorField
