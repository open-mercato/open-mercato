'use client'

import { sanitizeExternalHttpUrl } from '../../../lib/external-url'

import * as React from 'react'
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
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
import { CURRENT_ORGANIZATION_CONNECTIONS_URL } from '../../../lib/request-connection-sync'

type LinkConnectionOption = {
  id: string
  providerKey: string
  providerLabelKey: string
  conference: { key: string; labelKey: string } | null
}

type LinkPayload = {
  readOnly?: boolean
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

type ActiveConnection = {
  id: string
  providerKey: string
  providerLabelKey: string
  conference?: LinkConnectionOption['conference']
  status: string
  providerAvailable?: boolean
  pushDefaultEnabled: boolean
  notifyAttendeesDefault: boolean
}

async function readLinkOptions(interactionId: string | null, signal: AbortSignal): Promise<LinkPayload | null> {
  if (interactionId) {
    const response = await apiCall<LinkPayload>(
      `/api/calendar_sync/interactions/${encodeURIComponent(interactionId)}/link`,
      { signal },
    )
    return response.ok ? response.result : null
  }

  const response = await apiCall<{ items: ActiveConnection[] }>(CURRENT_ORGANIZATION_CONNECTIONS_URL, { signal })
  if (!response.ok || !response.result) return null
  const connections = response.result.items.filter((item) => item.status === 'active' && item.providerAvailable !== false)
  const first = connections[0]
  return {
    connections: connections.map(({ id, providerKey, providerLabelKey, conference }) => ({
      id,
      providerKey,
      providerLabelKey,
      conference: conference ?? null,
    })),
    link: null,
    defaults: first
      ? {
          connectionId: first.id,
          pushDefaultEnabled: first.pushDefaultEnabled,
          notifyAttendeesDefault: first.notifyAttendeesDefault,
        }
      : null,
  }
}

function initialLinkIntent(data: LinkPayload, creating: boolean) {
  return {
    connectionId: data.link?.connectionId ?? data.defaults?.connectionId ?? data.connections[0]?.id ?? '',
    pushEnabled: data.link?.pushEnabled ?? (creating && !!data.defaults?.pushDefaultEnabled),
    conferenceRequested: data.link?.conferenceRequested ?? false,
    notifyAttendees: data.link?.notifyAttendees ?? (creating && !!data.defaults?.notifyAttendeesDefault),
  }
}

export type CalendarSyncEditorFieldProps = {
  disabled?: boolean
  context?: {
    recordId?: string | null
    values?: Record<string, unknown>
    registerAfterSave?: (fn: (savedId: string) => Promise<void>) => (() => void) | void
  }
}

export function CalendarSyncEditorField({ context, disabled }: CalendarSyncEditorFieldProps) {
  const t = useT()
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: 'calendar-sync-event-link',
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  const interactionId = context?.recordId ?? (typeof context?.values?.id === 'string' ? context.values.id : null)
  const [open, setOpen] = React.useState(true)
  const scopeVersion = useOrganizationScopeVersion()
  const [loaded, setLoaded] = React.useState<{
    interactionId: string | null
    scopeVersion: number
    data: LinkPayload | null
  }>()
  const current = loaded?.interactionId === interactionId && loaded.scopeVersion === scopeVersion ? loaded : undefined
  const data = current?.data ?? null
  const pendingLoad = React.useRef<Promise<LinkPayload | null> | null>(null)
  const [connectionId, setConnectionId] = React.useState<string>('')
  const [pushEnabled, setPushEnabled] = React.useState(false)
  const [conferenceRequested, setConferenceRequested] = React.useState(false)
  const [notifyAttendees, setNotifyAttendees] = React.useState(true)
  const [dirty, setDirty] = React.useState(false)

  React.useEffect(() => {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 10_000)
    let active = true
    const request = readLinkOptions(interactionId, controller.signal).catch(() => null)
    pendingLoad.current = request
    void request.then((result) => {
      clearTimeout(timeout)
      if (!active) return
      setLoaded({ interactionId, scopeVersion, data: result })
      if (!result) return
      const defaults = initialLinkIntent(result, !interactionId)
      setConnectionId(defaults.connectionId)
      setPushEnabled(defaults.pushEnabled)
      setConferenceRequested(defaults.conferenceRequested)
      setNotifyAttendees(defaults.notifyAttendees)
      setDirty(false)
    })
    return () => {
      active = false
      clearTimeout(timeout)
      controller.abort()
    }
  }, [interactionId, scopeVersion])

  const saveLinkIntent = React.useCallback(
    async (savedId: string) => {
      if (interactionId && !dirty) return
      const options = data ?? await pendingLoad.current
      if (scopeVersion !== getCurrentOrganizationScopeVersion()) return
      if (!options) {
        flash(t('calendar_sync.errors.loadConnectionsFailed'), 'error')
        return
      }
      if (options.readOnly) return
      const intent = data && dirty
        ? { connectionId, pushEnabled, conferenceRequested, notifyAttendees }
        : initialLinkIntent(options, !interactionId)
      if (!intent.connectionId || (!dirty && (options.link || !intent.pushEnabled))) return
      try {
        const headers = options.link?.updatedAt ? buildOptimisticLockHeader(options.link.updatedAt) : {}
        const mutationPayload = { interactionId: savedId, ...intent }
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
    [conferenceRequested, connectionId, data, dirty, interactionId, notifyAttendees, pushEnabled, retryLastMutation, runMutation, scopeVersion, t],
  )

  React.useEffect(() => {
    if (!context?.registerAfterSave) return
    const unregister = context.registerAfterSave(saveLinkIntent)
    return () => {
      if (typeof unregister === 'function') unregister()
    }
  }, [context, saveLinkIntent])

  const selectedConn = data?.connections.find((c) => c.id === connectionId) ?? null
  const htmlLink = sanitizeExternalHttpUrl(data?.link?.htmlLink)
  const lastError = data?.link?.lastError
  const syncError = lastError === 'outbound_provider_unavailable'
    ? t('calendar_sync.editor.providerUnavailable')
    : lastError === 'outbound_sync_failed'
      ? t('calendar_sync.editor.outboundSyncFailed')
      : lastError
        ? t('calendar_sync.editor.syncError')
        : null
  const isReadOnlyAttendee = Boolean(
    data?.readOnly || (data?.link && (!data.link.isPrimary || (data.link.origin === 'provider' && !data.link.isOrganizer))),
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
          {!current ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-4" />
              <span>{t('calendar_sync.editor.loading', 'Loading calendar sync preferences…')}</span>
            </div>
          ) : !data ? (
            <Alert status="error">
              <AlertDescription>{t('calendar_sync.errors.loadConnectionsFailed')}</AlertDescription>
            </Alert>
          ) : data.connections.length === 0 ? (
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
                  <Spinner className="size-4" />
                  <span>{t('calendar_sync.editor.creatingConference', 'Creating video meeting link…')}</span>
                </div>
              ) : null}

              <label className="flex items-center justify-between gap-3">
                <span className="font-medium text-foreground">
                  {t('calendar_sync.editor.syncToCalendar', 'Sync to connected calendar')}
                </span>
                <Switch
                  disabled={disabled || isReadOnlyAttendee}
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
                        disabled={disabled || isReadOnlyAttendee || Boolean(data.link)}
                        value={connectionId}
                        onChange={(e) => {
                          setConnectionId(e.target.value)
                          setConferenceRequested(false)
                          setDirty(true)
                        }}
                        className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                      >
                        {data.connections.map((c) => (
                          <option key={c.id} value={c.id}>
                            {t(c.providerLabelKey, t('calendar_sync.editor.connectionLabel'))}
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
                      disabled={disabled || isReadOnlyAttendee}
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
                        disabled={disabled || isReadOnlyAttendee}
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

              {htmlLink ? (
                <div>
                  <a
                    href={htmlLink}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
                  >
                    <ExternalLink className="size-4" aria-hidden />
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
