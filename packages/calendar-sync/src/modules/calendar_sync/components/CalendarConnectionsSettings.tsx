'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { CalendarDays, Plus, RefreshCw, RotateCcw, Unplug } from 'lucide-react'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { apiCall, apiCallOrThrow, readApiResultOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader, extractOptimisticLockConflict } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { InjectionSpot, useInjectionWidgets } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { EmptyState } from '@open-mercato/ui/primitives/empty-state'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@open-mercato/ui/primitives/card'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { requestConnectionSync } from '../lib/request-connection-sync'
import { Switch } from '@open-mercato/ui/primitives/switch'
import { OAUTH_RESULT_QUERY_PARAM, stripOAuthResultParams } from '@open-mercato/core/modules/communication_channels/lib/oauth-result'
import { useConnectChannel } from '@open-mercato/core/modules/communication_channels/lib/use-connect-channel'
import { extensionPoints } from '../extension-points'
import {
  CALENDAR_HUB_RETURN_URL,
  type CalendarProviderAvailability,
  type CalendarProviderCatalogItem,
  type CalendarProviderConnectContext,
} from '../lib/provider/connect-widget'

const FINISHING_SETUP_POLL_INTERVAL_MS = 2_000
const FINISHING_SETUP_MAX_POLL_MS = 30_000

type ConnectionItem = {
  id: string
  channelId: string
  providerKey: string
  providerLabelKey: string
  providerSuiteLabelKey?: string
  providerIcon?: string | null
  providerAvailable?: boolean
  accountIdentifier?: string | null
  channelUpdatedAt?: string | null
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
  providerSuiteLabelKey?: string
  providerIcon?: string | null
  providerAvailable?: boolean
  accountIdentifier?: string | null
  channelUpdatedAt?: string | null
  attempts: number
  lastAttemptAt: string | null
  lastError: string | null
  retryAfterAt: string | null
  state: 'setting_up' | 'setup_failed' | 'setup_blocked_reauth'
}

function getPendingSetupError(setup: PendingSetupItem): string | null {
  return setup.lastError === 'requires_reauth' ? null : setup.lastError ?? null
}

type OrgRequiredItem = {
  id: string
  channelId: string
  providerKey: string
  providerLabelKey: string
  providerSuiteLabelKey?: string
  providerIcon?: string | null
  providerAvailable?: boolean
  accountIdentifier?: string | null
  channelUpdatedAt?: string | null
  externalCalendarId: string
  status: string
  lastError: string
}

type DisconnectTarget = {
  channelId: string
  providerLabel: string
  accountIdentity: string
  channelUpdatedAt?: string | null
}

type ConsentTarget = {
  provider: CalendarProviderCatalogItem
  mode: 'connect' | 'reconnect'
  reconnectChannelId?: string | null
  accountIdentifier?: string | null
}

type OAuthReturnBanner = {
  kind: 'denied' | 'error'
  message: string
  providerKey?: string | null
}

type PendingReturnState = {
  channelId: string | null
  providerKey: string | null
  kind: 'oauth_return' | 'retry_setup' | 'retry_org_required'
  startedAt: number
  timedOut: boolean
}

function statusVariant(status: ConnectionItem['status']): 'success' | 'warning' | 'error' | 'neutral' {
  if (status === 'active') return 'success'
  if (status === 'requires_reauth' || status === 'error') return 'error'
  return 'neutral'
}

function availabilityVariant(availability: CalendarProviderAvailability): 'success' | 'warning' | 'neutral' {
  if (availability === 'ready') return 'success'
  if (availability === 'setup_required') return 'warning'
  return 'neutral'
}

function resolveMatchingConnectWidgets<T extends { widgetId: string; moduleId: string; module: { metadata: Record<string, unknown> } }>(
  widgets: T[],
  providerKey: string,
): T[] {
  const expectedModuleId = `channel_${providerKey}`
  return widgets.filter((widget) => {
    const metaProvider = typeof widget.module.metadata.providerKey === 'string'
      ? widget.module.metadata.providerKey
      : null
    if (metaProvider) return metaProvider === providerKey
    return widget.moduleId === expectedModuleId || widget.widgetId.startsWith(`${expectedModuleId}.`)
  })
}

function DefaultCalendarProviderConsent({
  provider,
  mode,
  reconnectChannelId,
  accountIdentifier,
  returnUrl,
  canOpenIntegrationSetup,
  onCancel,
  onNotConfigured,
}: {
  provider: CalendarProviderCatalogItem
  mode: 'connect' | 'reconnect'
  reconnectChannelId?: string | null
  accountIdentifier?: string | null
  returnUrl: string
  canOpenIntegrationSetup: boolean
  onCancel: () => void
  onNotConfigured: () => void
}) {
  const t = useT()
  const [notConfiguredOverride, setNotConfiguredOverride] = React.useState(false)
  const availability = notConfiguredOverride ? 'setup_required' : provider.availability

  const { connect, pending } = useConnectChannel({
    providerKey: provider.providerKey,
    returnUrl,
    reconnectChannelId: mode === 'reconnect' ? reconnectChannelId : undefined,
    loginHint: accountIdentifier,
    onNotConfigured: () => {
      setNotConfiguredOverride(true)
      onNotConfigured()
    },
  })

  const canContinue = availability === 'ready' && !pending
  const productLabel = t(provider.labelKey, t('calendar_sync.editor.connectionLabel'))

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && canContinue) {
        event.preventDefault()
        void connect()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [canContinue, connect])

  return (
    <div className="space-y-4" data-testid="default-calendar-consent-widget">
      <div className="space-y-2 text-sm text-muted-foreground">
        <p className="font-medium text-foreground">
          {t('calendar_sync.hub.consent.subtitle', '{product} · Primary calendar', { product: productLabel })}
        </p>
        {mode === 'reconnect' && accountIdentifier ? (
          <p className="text-foreground">
            {t('calendar_sync.hub.consent.reconnectAccount', 'Reconnecting account: {account}', {
              account: accountIdentifier,
            })}
          </p>
        ) : null}
        <p>
          {t(
            'calendar_sync.hub.consent.effects',
            'Open Mercato can read events from your primary calendar and write meetings you choose to sync. Teammates see Busy for external calendar events by default until you enable "Share event details" in settings.',
          )}
        </p>
        <p>
          {t(
            'calendar_sync.hub.consent.separateEmail',
            'Email mailbox access is separate and is not requested by connecting your calendar.',
          )}
        </p>
      </div>

      {availability === 'setup_required' ? (
        <Alert status="warning">
          <AlertDescription className="space-y-1">
            <span>
              {t(
                'calendar_sync.hub.provider.setupRequired',
                'This provider is not configured for your workspace yet. Contact your administrator.',
              )}
            </span>
            {canOpenIntegrationSetup ? (
              <span className="block">
                <Link
                  href={`/backend/integrations/${encodeURIComponent(provider.integrationId)}`}
                  className="font-medium underline underline-offset-4"
                >
                  {t('calendar_sync.hub.provider.openIntegration', 'Open integration setup')}
                </Link>
              </span>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {availability === 'forbidden' ? (
        <Alert status="warning">
          <AlertDescription>
            {t(
              'calendar_sync.hub.provider.forbidden',
              'You do not have permission to connect personal accounts. Contact your administrator to request the channel connection permission.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:items-center sm:justify-end">
        {canContinue ? (
          <span className="hidden text-xs text-muted-foreground sm:mr-auto sm:inline-flex">
            <KbdShortcut keys={['⌘', 'Enter']} />
          </span>
        ) : null}
        <Button type="button" variant="outline" onClick={onCancel} disabled={pending}>
          {t('calendar_sync.hub.actions.cancel', 'Cancel')}
        </Button>
        <Button type="button" onClick={() => void connect()} disabled={!canContinue}>
          {pending
            ? t('calendar_sync.hub.actions.connecting', 'Connecting…')
            : t('calendar_sync.hub.actions.continueWithProvider', 'Continue with {provider}', {
                provider: productLabel,
              })}
        </Button>
      </div>
    </div>
  )
}

export function CalendarConnectionsSettings() {
  const t = useT()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { payload: chromePayload, isLoading: chromeLoading } = useBackendChrome()
  const grantedFeatures = chromeLoading ? undefined : chromePayload?.grantedFeatures
  const canViewIntegrations = hasFeature(grantedFeatures, 'integrations.view')
  const canManageIntegrations =
    canViewIntegrations && hasFeature(grantedFeatures, 'integrations.manage')
  const canConnectChannel =
    chromeLoading || !grantedFeatures
      ? true
      : hasFeature(grantedFeatures, 'communication_channels.connect_user_channel')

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

  const providerConnectSpotId = extensionPoints.hosts.providerConnect.spotId
  const { widgets: providerConnectWidgets } = useInjectionWidgets(providerConnectSpotId)

  const [loading, setLoading] = React.useState(true)
  const [refreshAttempt, advanceRefreshAttempt] = React.useReducer((attempt: number) => attempt + 1, 0)
  const [refreshing, setRefreshing] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [connections, setConnections] = React.useState<ConnectionItem[]>([])
  const [drafts, setDrafts] = React.useState<Record<string, Pick<ConnectionItem,
    'updatedAt' | 'shareEventDetails' | 'pushDefaultEnabled' | 'importInteractionType' | 'notifyAttendeesDefault'
  >>>({})
  const [activityTypes, setActivityTypes] = React.useState<Array<{ value: string; label?: string }>>([])
  const hasConnections = connections.length > 0
  const canViewInteractions = hasFeature(grantedFeatures, 'customers.interactions.view')
  function discardDraft(id: string) {
    setDrafts(current => {
      const remaining = { ...current }
      delete remaining[id]
      return remaining
    })
  }
  function editConnection(conn: ConnectionItem, change: Partial<(typeof drafts)[string]>) {
    const { updatedAt, shareEventDetails, pushDefaultEnabled, importInteractionType, notifyAttendeesDefault } = conn
    setDrafts(current => ({
      ...current,
      [conn.id]: {
        ...(current[conn.id] ?? { updatedAt, shareEventDetails, pushDefaultEnabled, importInteractionType, notifyAttendeesDefault }),
        ...change,
      },
    }))
  }
  const [setups, setSetups] = React.useState<PendingSetupItem[]>([])
  const [orgRequired, setOrgRequired] = React.useState<OrgRequiredItem[]>([])
  const [providers, setProviders] = React.useState<CalendarProviderCatalogItem[]>([])
  const [automaticSyncAvailable, setAutomaticSyncAvailable] = React.useState(true)
  const [savingId, setSavingId] = React.useState<string | null>(null)
  const [syncingId, setSyncingId] = React.useState<string | null>(null)
  const [retryingChannelId, setRetryingChannelId] = React.useState<string | null>(null)
  const [disconnecting, setDisconnecting] = React.useState(false)

  const [statusAnnouncement, setStatusAnnouncement] = React.useState('')
  const [oauthBanner, setOauthBanner] = React.useState<OAuthReturnBanner | null>(null)
  const [pendingReturn, setPendingReturn] = React.useState<PendingReturnState | null>(null)

  const [providerPickerOpen, setProviderPickerOpen] = React.useState(false)
  const [selectedProviderKey, setSelectedProviderKey] = React.useState<string | null>(null)
  const [consentTarget, setConsentTarget] = React.useState<ConsentTarget | null>(null)
  const [disconnectTarget, setDisconnectTarget] = React.useState<DisconnectTarget | null>(null)

  const scopeVersion = useOrganizationScopeVersion()
  const isCurrent = React.useCallback(() => scopeVersion === getCurrentOrganizationScopeVersion(), [scopeVersion])

  const lastTriggerRef = React.useRef<HTMLElement | null>(null)
  const transitioningToConsentRef = React.useRef(false)
  const providerRadioRefs = React.useRef<Record<string, HTMLButtonElement | null>>({})
  const oauthHandledRef = React.useRef<string | null>(null)

  const rememberTrigger = React.useCallback(() => {
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      lastTriggerRef.current = document.activeElement
    }
  }, [])

  const restoreTriggerFocus = React.useCallback((event: Event) => {
    const trigger = lastTriggerRef.current
    if (trigger && trigger.isConnected && typeof trigger.focus === 'function') {
      event.preventDefault()
      trigger.focus()
    }
  }, [])

  const handlePickerCloseAutoFocus = React.useCallback(
    (event: Event) => {
      if (transitioningToConsentRef.current) {
        transitioningToConsentRef.current = false
        event.preventDefault()
        return
      }
      restoreTriggerFocus(event)
    },
    [restoreTriggerFocus],
  )

  const load = React.useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true
    if (silent) {
      setRefreshing(true)
    } else {
      setLoading(true)
      setError(null)
    }
    try {
      const [connPayload, setupsPayload, providersPayload] = await Promise.all([
        readApiResultOrThrow<{ items?: ConnectionItem[]; automaticSyncAvailable?: boolean }>(
          '/api/calendar_sync/connections',
        ),
        readApiResultOrThrow<{
          setups?: PendingSetupItem[]
          organizationRequiredConnections?: OrgRequiredItem[]
        }>('/api/calendar_sync/setups'),
        readApiResultOrThrow<{ items?: CalendarProviderCatalogItem[] }>(
          '/api/calendar_sync/providers',
        ),
      ])
      if (!isCurrent()) return null
      const nextConnections = Array.isArray(connPayload.items) ? connPayload.items : []
      const nextSetups = Array.isArray(setupsPayload.setups) ? setupsPayload.setups : []
      const nextOrgRequired = Array.isArray(setupsPayload.organizationRequiredConnections)
        ? setupsPayload.organizationRequiredConnections
        : []
      const nextProviders = Array.isArray(providersPayload.items) ? providersPayload.items : []

      setConnections(nextConnections)
      setAutomaticSyncAvailable(connPayload.automaticSyncAvailable !== false)
      setSetups(nextSetups)
      setOrgRequired(nextOrgRequired)
      setProviders(nextProviders)
      setError(null)
      return { connections: nextConnections, setups: nextSetups, orgRequired: nextOrgRequired, providers: nextProviders }
    } catch {
      if (!isCurrent()) return null
      if (!silent) {
        setError(t('calendar_sync.errors.loadConnectionsFailed', 'Failed to load calendar sync connections.'))
      }
      return null
    } finally {
      if (isCurrent()) {
        if (silent) {
          setRefreshing(false)
          advanceRefreshAttempt()
        } else {
          setLoading(false)
        }
      }
    }
  }, [isCurrent, t])

  React.useEffect(() => {
    setDrafts({})
  }, [scopeVersion])

  React.useEffect(() => {
    void load()
  }, [load, scopeVersion])

  React.useEffect(() => {
    setActivityTypes([])
    if (!hasConnections || !canViewInteractions) return
    const controller = new AbortController()
    void readApiResultOrThrow<{ items?: Array<{ value: string; label?: string }> }>(
      '/api/customers/dictionaries/activity-types',
      { signal: controller.signal },
    ).then(result => {
      if (!controller.signal.aborted && Array.isArray(result.items)) setActivityTypes(result.items)
    }).catch(() => {
      if (!controller.signal.aborted) setActivityTypes([])
    })
    return () => controller.abort()
  }, [hasConnections, scopeVersion, canViewInteractions])

  // Handle OAuth callback query parameters without inferring success from the URL.
  const oauthParam = searchParams?.get(OAUTH_RESULT_QUERY_PARAM) ?? null
  const codeParam = searchParams?.get('code') ?? null
  const providerParam = searchParams?.get('provider') ?? null
  const channelIdParam = searchParams?.get('channelId') ?? null

  React.useEffect(() => {
    if (!oauthParam) return
    const signature = `${oauthParam}|${codeParam ?? ''}|${providerParam ?? ''}|${channelIdParam ?? ''}`
    if (oauthHandledRef.current === signature) return
    oauthHandledRef.current = signature

    if (oauthParam === 'connected') {
      setOauthBanner(null)
      setPendingReturn({
        channelId: channelIdParam,
        providerKey: providerParam,
        kind: 'oauth_return',
        startedAt: Date.now(),
        timedOut: false,
      })
      setStatusAnnouncement(t('calendar_sync.hub.return.finishingSetup', 'Finishing calendar setup…'))
      void load({ silent: true })
    } else if (oauthParam === 'error') {
      setPendingReturn(null)
      const isDenied = codeParam === 'access_denied'
      const message = isDenied
        ? t('calendar_sync.hub.return.denied', 'Calendar access was canceled. No account was connected.')
        : codeParam === 'account_mismatch'
          ? t(
              'calendar_sync.hub.return.accountMismatch',
              'You authorized a different account than the one being reconnected. Please select the matching account and try again.',
            )
          : codeParam === 'oauth_client_not_configured'
            ? t(
                'calendar_sync.hub.return.notConfigured',
                'This calendar provider is not configured for your workspace yet. Contact your administrator.',
              )
            : codeParam === 'forbidden' || codeParam === 'missing_required_feature'
              ? t(
                  'calendar_sync.hub.return.forbidden',
                  'You do not have permission to connect this calendar provider.',
                )
              : codeParam === 'organization_mismatch'
                ? t(
                    'calendar_sync.hub.return.organizationMismatch',
                    'Your active organization changed during authorization. Please try again.',
                  )
                : codeParam === 'replay'
                  ? t(
                      'calendar_sync.hub.return.replay',
                      'This authorization link was already used. Please start the connection again.',
                    )
                  : codeParam === 'reconnect_target_invalid'
                    ? t(
                        'calendar_sync.hub.return.reconnectTargetInvalid',
                        'The account you tried to reconnect is no longer available.',
                      )
                    : t('calendar_sync.hub.return.failed', 'Could not connect calendar. Please try again.')
      setOauthBanner({
        kind: isDenied ? 'denied' : 'error',
        message,
        providerKey: providerParam,
      })
      setStatusAnnouncement(message)
      void load({ silent: true })
    }

    if (typeof window !== 'undefined') {
      router.replace(stripOAuthResultParams(window.location.href), { scroll: false })
    }
  }, [channelIdParam, codeParam, load, oauthParam, providerParam, router, t])

  // Group by channelId: prefer a provisioned row over a stale setup row.
  const provisionedChannelIds = React.useMemo(() => {
    const ids = new Set<string>()
    for (const conn of connections) ids.add(conn.channelId)
    for (const item of orgRequired) ids.add(item.channelId)
    return ids
  }, [connections, orgRequired])

  const visibleSetups = React.useMemo(
    () => setups.filter((setup) => !provisionedChannelIds.has(setup.channelId)),
    [provisionedChannelIds, setups],
  )

  const hasSettingUpRow = React.useMemo(
    () => visibleSetups.some((setup) => setup.state === 'setting_up'),
    [visibleSetups],
  )

  // Bounded polling (30s) when returning from OAuth or while setup is finishing.
  React.useEffect(() => {
    if (!pendingReturn) return
    const targetProvisioned = pendingReturn.channelId
      ? connections.some(
          (conn) => conn.channelId === pendingReturn.channelId && conn.status !== 'requires_reauth',
        )
      : connections.some((conn) => conn.status !== 'requires_reauth') && !hasSettingUpRow

    if (targetProvisioned) {
      setPendingReturn(null)
      setStatusAnnouncement(t('calendar_sync.hub.return.connected', 'Calendar connected.'))
      return
    }

    const targetNeedsOrg =
      pendingReturn.kind !== 'retry_org_required' &&
      pendingReturn.channelId !== null &&
      orgRequired.some((conn) => conn.channelId === pendingReturn.channelId)
    if (targetNeedsOrg) {
      setPendingReturn(null)
      setStatusAnnouncement(t('calendar_sync.hub.status.organizationRequired', 'Organization required'))
      return
    }

    const targetFailedOrBlocked = pendingReturn.channelId
      ? visibleSetups.some(
          (setup) =>
            setup.channelId === pendingReturn.channelId &&
            (setup.state !== 'setting_up' || getPendingSetupError(setup) !== null),
        )
      : false
    if (targetFailedOrBlocked) {
      setPendingReturn(null)
      return
    }

    if (pendingReturn.timedOut || refreshing) return

    const elapsed = Date.now() - pendingReturn.startedAt
    if (elapsed >= FINISHING_SETUP_MAX_POLL_MS) {
      setPendingReturn((current) => (current ? { ...current, timedOut: true } : null))
      setStatusAnnouncement(
        t(
          'calendar_sync.hub.return.pollTimeout',
          'Setup is still finishing. Select Refresh to check again.',
        ),
      )
      return
    }

    const timer = window.setTimeout(() => {
      if (Date.now() - pendingReturn.startedAt >= FINISHING_SETUP_MAX_POLL_MS) {
        setPendingReturn((current) => (current ? { ...current, timedOut: true } : null))
        setStatusAnnouncement(
          t(
            'calendar_sync.hub.return.pollTimeout',
            'Setup is still finishing. Select Refresh to check again.',
          ),
        )
        return
      }
      void load({ silent: true })
    }, FINISHING_SETUP_POLL_INTERVAL_MS)

    return () => window.clearTimeout(timer)
  }, [connections, hasSettingUpRow, load, orgRequired, pendingReturn, refreshAttempt, refreshing, t, visibleSetups])

  const openProviderPicker = React.useCallback(() => {
    rememberTrigger()
    setSelectedProviderKey(providers[0]?.providerKey ?? null)
    setProviderPickerOpen(true)
  }, [providers, rememberTrigger])

  const openConsentForProvider = React.useCallback(
    (
      provider: CalendarProviderCatalogItem,
      options?: {
        mode?: 'connect' | 'reconnect'
        reconnectChannelId?: string | null
        accountIdentifier?: string | null
        fromPicker?: boolean
      },
    ) => {
      if (options?.fromPicker) {
        transitioningToConsentRef.current = true
      } else {
        rememberTrigger()
      }
      setProviderPickerOpen(false)
      setConsentTarget({
        provider,
        mode: options?.mode ?? 'connect',
        reconnectChannelId: options?.reconnectChannelId ?? null,
        accountIdentifier: options?.accountIdentifier ?? null,
      })
    },
    [rememberTrigger],
  )

  const openReconnectForChannel = React.useCallback(
    (params: { providerKey: string; providerLabelKey: string; providerSuiteLabelKey?: string; channelId: string; accountIdentifier?: string | null }) => {
      rememberTrigger()
      const fromCatalog = providers.find((item) => item.providerKey === params.providerKey)
      const fallbackProvider: CalendarProviderCatalogItem = fromCatalog ?? {
        providerKey: params.providerKey,
        suiteLabelKey: params.providerSuiteLabelKey ?? params.providerLabelKey,
        labelKey: params.providerLabelKey,
        integrationId: `channel_${params.providerKey}`,
        availability: canConnectChannel ? 'ready' : 'forbidden',
      }
      setConsentTarget({
        provider: fallbackProvider,
        mode: 'reconnect',
        reconnectChannelId: params.channelId,
        accountIdentifier: params.accountIdentifier ?? null,
      })
    },
    [canConnectChannel, providers, rememberTrigger],
  )

  const handleTryAgain = React.useCallback(() => {
    rememberTrigger()
    const matching = oauthBanner?.providerKey
      ? providers.find((p) => p.providerKey === oauthBanner.providerKey)
      : undefined
    setOauthBanner(null)
    if (matching) {
      openConsentForProvider(matching, { mode: 'connect' })
      return
    }
    if (providers.length > 0) {
      openProviderPicker()
    }
  }, [oauthBanner?.providerKey, openConsentForProvider, openProviderPicker, providers, rememberTrigger])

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
      discardDraft(conn.id)
      const savedMessage = t('calendar_sync.connections.saved', 'Calendar connection settings saved')
      flash(savedMessage, 'success')
      setStatusAnnouncement(savedMessage)
      await load({ silent: true })
    } catch (err) {
      if (extractOptimisticLockConflict(err)) {
        surfaceRecordConflict(err, t, { onRefresh: () => {
          discardDraft(conn.id)
          void load({ silent: true })
        } })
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
        headerMode: 'request-local',
        operation: (requestHeaders) => requestConnectionSync(conn, mode, requestHeaders),
        mutationPayload: { id: conn.id, mode },
        context: {
          formId: `calendar-sync-run-${conn.id}`,
          resourceKind: 'calendar_sync.connection',
          resourceId: conn.id,
          retryLastMutation,
        },
      })
      const queuedMsg = t('calendar_sync.connections.syncQueued', 'Calendar sync queued')
      flash(queuedMsg, 'success')
      setStatusAnnouncement(queuedMsg)
      await load({ silent: true })
    } catch {
      flash(t('calendar_sync.errors.syncQueueFailed', 'Could not queue calendar sync'), 'error')
    } finally {
      setSyncingId(null)
    }
  }

  const handleRetrySetup = async (
    channelId: string,
    kind: 'retry_setup' | 'retry_org_required' = 'retry_setup',
  ) => {
    setRetryingChannelId(channelId)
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
        operation: () =>
          apiCallOrThrow('/api/calendar_sync/setups/retry', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(mutationPayload),
          }),
        onSuccess: async () => {
          const msg = t('calendar_sync.connections.retryQueued', 'Setup retry queued')
          flash(msg, 'success')
          setStatusAnnouncement(msg)
          const latest = await load({ silent: true })
          const alreadyActive = latest?.connections.some(
            (conn) => conn.channelId === channelId && conn.status !== 'requires_reauth',
          )
          if (!alreadyActive) {
            setPendingReturn({
              channelId,
              providerKey: null,
              kind,
              startedAt: Date.now(),
              timedOut: false,
            })
          }
        },
      })
    } catch {
      flash(t('calendar_sync.errors.retrySetupFailed', 'Could not retry calendar setup'), 'error')
    } finally {
      setRetryingChannelId(null)
    }
  }

  const handleConfirmDisconnect = React.useCallback(async () => {
    if (!disconnectTarget || disconnecting) return
    setDisconnecting(true)
    try {
      const response = await runMutation({
        operation: () =>
          withScopedApiRequestHeaders(
            buildOptimisticLockHeader(disconnectTarget.channelUpdatedAt ?? null),
            () =>
              apiCall(
                `/api/communication_channels/channels/${encodeURIComponent(disconnectTarget.channelId)}`,
                { method: 'DELETE' },
              ),
          ),
        mutationPayload: { action: 'disconnect', channelId: disconnectTarget.channelId },
        context: {
          formId: `calendar-sync-disconnect-${disconnectTarget.channelId}`,
          resourceKind: 'communication_channels.channel',
          resourceId: disconnectTarget.channelId,
          retryLastMutation,
        },
      })
      if (!response.ok) {
        const conflict = extractOptimisticLockConflict({
          status: response.status,
          body: response.result,
        })
        if (conflict) {
          surfaceRecordConflict(
            { status: response.status, body: response.result },
            t,
            { onRefresh: () => void load({ silent: true }) },
          )
          return
        }
        flash(t('calendar_sync.hub.disconnect.failed', 'Failed to disconnect calendar account.'), 'error')
        return
      }
      const msg = t('calendar_sync.hub.disconnect.success', 'Calendar disconnected.')
      flash(msg, 'success')
      setStatusAnnouncement(msg)
      setDisconnectTarget(null)
      await load({ silent: true })
    } catch (err) {
      if (surfaceRecordConflict(err, t, { onRefresh: () => void load({ silent: true }) })) {
        return
      }
      flash(t('calendar_sync.hub.disconnect.failed', 'Failed to disconnect calendar account.'), 'error')
    } finally {
      setDisconnecting(false)
    }
  }, [disconnectTarget, disconnecting, load, retryLastMutation, runMutation, t])

  const selectedProvider = React.useMemo(
    () => providers.find((item) => item.providerKey === selectedProviderKey) ?? providers[0] ?? null,
    [providers, selectedProviderKey],
  )

  const handleProviderPickerKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && selectedProvider) {
        event.preventDefault()
        openConsentForProvider(selectedProvider, { mode: 'connect', fromPicker: true })
      }
    },
    [openConsentForProvider, selectedProvider],
  )

  const handleDisconnectKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        void handleConfirmDisconnect()
      }
    },
    [handleConfirmDisconnect],
  )

  const consentContext = React.useMemo<CalendarProviderConnectContext | null>(() => {
    if (!consentTarget) return null
    return {
      providerKey: consentTarget.provider.providerKey,
      mode: consentTarget.mode,
      reconnectChannelId: consentTarget.reconnectChannelId ?? null,
      accountIdentifier: consentTarget.accountIdentifier ?? null,
      returnUrl: CALENDAR_HUB_RETURN_URL,
      availability: consentTarget.provider.availability,
      canOpenIntegrationSetup: canManageIntegrations,
      integrationSetupHref: canManageIntegrations
        ? `/backend/integrations/${encodeURIComponent(consentTarget.provider.integrationId)}`
        : null,
      onCancel: () => setConsentTarget(null),
      onNotConfigured: () => {
        setProviders((prev) =>
          prev.map((item) =>
            item.providerKey === consentTarget.provider.providerKey
              ? { ...item, availability: 'setup_required' }
              : item,
          ),
        )
      },
    }
  }, [canManageIntegrations, consentTarget])

  const matchingConsentWidgets = React.useMemo(() => {
    if (!consentTarget) return []
    return resolveMatchingConnectWidgets(providerConnectWidgets, consentTarget.provider.providerKey)
  }, [consentTarget, providerConnectWidgets])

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

  const hasAccounts = connections.length > 0 || visibleSetups.length > 0 || orgRequired.length > 0
  const hasProviders = providers.length > 0

  return (
    <div className="space-y-6">
      {ConfirmDialogElement}

      <div className="sr-only" role="status" aria-live="polite">
        {statusAnnouncement}
      </div>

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

      {pendingReturn ? (
        <Alert status="information" data-testid="calendar-hub-finishing-setup">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>
              {pendingReturn.timedOut
                ? t(
                    'calendar_sync.hub.return.pollTimeout',
                    'Setup is still finishing. Select Refresh to check again.',
                  )
                : t(
                    'calendar_sync.hub.return.finishingSetup',
                    'Finishing calendar setup…',
                  )}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={refreshing}
              onClick={() => void load({ silent: true })}
            >
              <RefreshCw className="size-3.5" aria-hidden />
              {t('calendar_sync.hub.actions.refresh', 'Refresh')}
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      {oauthBanner ? (
        <Alert status={oauthBanner.kind === 'denied' ? 'warning' : 'error'} data-testid="calendar-hub-oauth-banner">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>{oauthBanner.message}</span>
            {hasProviders ? (
              <Button type="button" size="sm" variant="outline" onClick={handleTryAgain}>
                {t('calendar_sync.hub.actions.tryAgain', 'Try again')}
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      {/* Top-level empty states: distinguish no installed providers vs no accounts yet */}
      {!hasAccounts && !hasProviders ? (
        <Card data-testid="calendar-hub-no-providers">
          <CardContent className="pt-6">
            <EmptyState
              icon={<CalendarDays className="size-8 text-muted-foreground" />}
              title={t('calendar_sync.hub.empty.noProvidersTitle', 'No calendar providers available')}
              description={t(
                'calendar_sync.hub.empty.noProvidersDescription',
                'Ask your administrator to enable a calendar integration before connecting an account.',
              )}
            >
              {canManageIntegrations ? (
                <Button asChild size="sm" variant="outline">
                  <Link href="/backend/integrations">
                    {t('calendar_sync.hub.provider.openIntegrationsDirectory', 'Open integrations')}
                  </Link>
                </Button>
              ) : null}
            </EmptyState>
          </CardContent>
        </Card>
      ) : null}

      {!hasAccounts && hasProviders ? (
        <Card data-testid="calendar-hub-empty-accounts">
          <CardContent className="pt-6">
            <EmptyState
              icon={<CalendarDays className="size-8 text-muted-foreground" />}
              title={t('calendar_sync.hub.empty.noAccountsTitle', 'Connect your first calendar')}
              description={t(
                'calendar_sync.hub.empty.noAccountsDescription',
                'See your meetings alongside CRM activities and sync events you choose.',
              )}
            >
              <Button type="button" onClick={openProviderPicker}>
                <Plus className="size-4" aria-hidden />
                {t('calendar_sync.hub.actions.connectCalendar', 'Connect calendar')}
              </Button>
            </EmptyState>
          </CardContent>
        </Card>
      ) : null}

      {/* Connected accounts & recovery cards first */}
      {hasAccounts ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-base font-semibold text-foreground">
              {t('calendar_sync.hub.sections.connectedAccounts', 'Connected accounts')}
            </h2>
            {hasProviders ? (
              <Button type="button" size="sm" onClick={openProviderPicker}>
                <Plus className="size-4" aria-hidden />
                {t('calendar_sync.hub.actions.connectCalendar', 'Connect calendar')}
              </Button>
            ) : null}
          </div>

          {visibleSetups.map((setup) => {
            const suiteLabel = t(setup.providerSuiteLabelKey ?? setup.providerLabelKey, t('calendar_sync.editor.connectionLabel'))
            const productLabel = t(setup.providerLabelKey, t('calendar_sync.editor.connectionLabel'))
            const unavailable = setup.providerAvailable === false
            const needsReconnect = setup.state === 'setup_blocked_reauth'
            const setupError = getPendingSetupError(setup)
            const isDelayed = setupError === 'rate_limited'
            const failed = setup.state === 'setup_failed' || setupError !== null
            return (
              <Card key={setup.channelId} data-testid={`calendar-setup-card-${setup.channelId}`}>
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <CardTitle className="text-base">{suiteLabel}</CardTitle>
                      <CardDescription>
                        {productLabel}
                        {setup.accountIdentifier ? ` · ${setup.accountIdentifier}` : ''}
                      </CardDescription>
                    </div>
                    <StatusBadge
                      variant={
                        unavailable || isDelayed
                          ? 'warning'
                          : needsReconnect || failed
                            ? 'error'
                            : 'info'
                      }
                    >
                      {unavailable
                        ? t('calendar_sync.connections.status.unavailable', 'Unavailable')
                        : needsReconnect
                          ? t('calendar_sync.connections.status.requiresReauth', 'Reconnect required')
                          : isDelayed
                            ? t('calendar_sync.connections.status.setupDelayed')
                            : failed
                              ? t('calendar_sync.connections.status.setupFailed', 'Setup failed')
                              : t('calendar_sync.connections.status.settingUp', 'Finishing setup…')}
                    </StatusBadge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  <p className="text-sm text-muted-foreground">
                    {unavailable
                      ? t(
                          'calendar_sync.hub.provider.unavailableAccount',
                          'This calendar provider is currently disabled or unavailable. Sync is paused until an administrator re-enables it.',
                        )
                      : needsReconnect
                        ? t('calendar_sync.connections.setupBlockedReauth', 'Reconnect required to grant calendar access.')
                        : setupError
                          ? t(`calendar_sync.setupErrors.${setupError}`, t('calendar_sync.setupErrors.unknown'))
                          : failed
                            ? t('calendar_sync.connections.setupFailed', 'Calendar setup failed after repeated attempts.')
                            : t('calendar_sync.connections.settingUp', 'Setting up calendar connection…')}
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                    {!unavailable && needsReconnect ? (
                      <Button
                        type="button"
                        size="sm"
                        onClick={() =>
                          openReconnectForChannel({
                            providerKey: setup.providerKey,
                            providerLabelKey: setup.providerLabelKey,
                            providerSuiteLabelKey: setup.providerSuiteLabelKey,
                            channelId: setup.channelId,
                            accountIdentifier: setup.accountIdentifier,
                          })
                        }
                      >
                        {t('calendar_sync.connections.reconnect', 'Reconnect')}
                      </Button>
                    ) : !unavailable ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={retryingChannelId === setup.channelId}
                        onClick={() => void handleRetrySetup(setup.channelId)}
                      >
                        <RotateCcw className="size-3.5" aria-hidden />
                        {t('calendar_sync.connections.retrySetup', 'Retry setup')}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!canConnectChannel}
                      onClick={() => {
                        rememberTrigger()
                        setDisconnectTarget({
                          channelId: setup.channelId,
                          providerLabel: productLabel,
                          accountIdentity: setup.accountIdentifier ?? productLabel,
                          channelUpdatedAt: setup.channelUpdatedAt ?? null,
                        })
                      }}
                    >
                      <Unplug className="size-3.5" aria-hidden />
                      {t('calendar_sync.hub.actions.disconnect', 'Disconnect')}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )
          })}

          {orgRequired.map((conn) => {
            const suiteLabel = t(conn.providerSuiteLabelKey ?? conn.providerLabelKey, t('calendar_sync.editor.connectionLabel'))
            const productLabel = t(conn.providerLabelKey, t('calendar_sync.editor.connectionLabel'))
            const unavailable = conn.providerAvailable === false
            return (
              <Card key={conn.id} data-testid={`calendar-org-required-card-${conn.id}`}>
                <CardHeader className="pb-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <CardTitle className="text-base">{suiteLabel}</CardTitle>
                      <CardDescription>
                        {productLabel} · {conn.externalCalendarId}
                      </CardDescription>
                    </div>
                    <StatusBadge variant="warning">
                      {unavailable
                        ? t('calendar_sync.connections.status.unavailable', 'Unavailable')
                        : t('calendar_sync.hub.status.organizationRequired', 'Organization required')}
                    </StatusBadge>
                  </div>
                </CardHeader>
                <CardContent className="space-y-3">
                  <Alert status="warning">
                    <AlertDescription>
                      {unavailable
                        ? t(
                            'calendar_sync.hub.provider.unavailableAccount',
                            'This calendar provider is currently disabled or unavailable. Sync is paused until an administrator re-enables it.',
                          )
                        : t(
                            'calendar_sync.connections.organizationRequiredGuidance',
                            'Calendar "{calendar}" needs an organization. Set a home organization on your user profile, then retry setup.',
                            { calendar: conn.externalCalendarId },
                          )}
                    </AlertDescription>
                  </Alert>
                  <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                    {!unavailable ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={retryingChannelId === conn.channelId}
                        onClick={() => void handleRetrySetup(conn.channelId, 'retry_org_required')}
                      >
                        <RotateCcw className="size-3.5" aria-hidden />
                        {t('calendar_sync.connections.retrySetup', 'Retry setup')}
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!canConnectChannel}
                      onClick={() => {
                        rememberTrigger()
                        setDisconnectTarget({
                          channelId: conn.channelId,
                          providerLabel: productLabel,
                          accountIdentity: conn.accountIdentifier ?? conn.externalCalendarId,
                          channelUpdatedAt: conn.channelUpdatedAt ?? null,
                        })
                      }}
                    >
                      <Unplug className="size-3.5" aria-hidden />
                      {t('calendar_sync.hub.actions.disconnect', 'Disconnect')}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )
          })}

          {connections.map((connection) => {
            const conn = { ...connection, ...drafts[connection.id] }
            const suiteLabel = t(conn.providerSuiteLabelKey ?? conn.providerLabelKey, t('calendar_sync.editor.connectionLabel'))
            const productLabel = t(conn.providerLabelKey, t('calendar_sync.editor.connectionLabel'))
            const unavailable = conn.providerAvailable === false
            const syncDisabled =
              syncingId === conn.id ||
              unavailable ||
              conn.status === 'paused' ||
              conn.status === 'requires_reauth'
            const accountIdentity = conn.accountIdentifier ?? conn.externalCalendarId
            return (
              <Card key={conn.id} data-testid={`calendar-connection-card-${conn.id}`}>
                <CardHeader className="pb-3">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle className="text-base">{suiteLabel}</CardTitle>
                        <StatusBadge
                          variant={unavailable ? 'warning' : statusVariant(conn.status)}
                          dot
                        >
                          {unavailable
                            ? t('calendar_sync.connections.status.unavailable', 'Unavailable')
                            : t(`calendar_sync.connections.status.${conn.status}`, t('calendar_sync.connections.status.error'))}
                        </StatusBadge>
                      </div>
                      <CardDescription className="break-all">
                        {productLabel} · {conn.externalCalendarId}
                      </CardDescription>
                      <p className="text-xs text-muted-foreground">
                        {t('calendar_sync.connections.notificationsStatus', 'Change notifications: {state}', {
                          state: conn.notificationsActive
                            ? t('calendar_sync.connections.notificationsActive', 'Active')
                            : t('calendar_sync.connections.notificationsPolling', 'Polling'),
                        })}
                        {conn.lastIncrementalSyncAt
                          ? ` · ${t('calendar_sync.connections.lastSync', 'Last sync: {time}', {
                              time: new Date(conn.lastIncrementalSyncAt).toLocaleString(),
                            })}`
                          : ''}
                      </p>
                    </div>
                    <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                      {!unavailable && conn.status === 'requires_reauth' ? (
                        <Button
                          type="button"
                          size="sm"
                          onClick={() =>
                            openReconnectForChannel({
                              providerKey: conn.providerKey,
                              providerLabelKey: conn.providerLabelKey,
                              providerSuiteLabelKey: conn.providerSuiteLabelKey,
                              channelId: conn.channelId,
                              accountIdentifier: accountIdentity,
                            })
                          }
                        >
                          {t('calendar_sync.connections.reconnect', 'Reconnect')}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={syncDisabled}
                        onClick={() => void handleRunSync(conn, 'incremental')}
                      >
                        <RefreshCw className="size-3.5" aria-hidden />
                        {t('calendar_sync.connections.syncNow', 'Sync now')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={syncDisabled}
                        onClick={() => void handleRunSync(conn, 'full')}
                      >
                        <RotateCcw className="size-3.5" aria-hidden />
                        {t('calendar_sync.connections.fullResync', 'Full resync')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!canConnectChannel}
                        onClick={() => {
                          rememberTrigger()
                          setDisconnectTarget({
                            channelId: conn.channelId,
                            providerLabel: productLabel,
                            accountIdentity,
                            channelUpdatedAt: conn.channelUpdatedAt ?? null,
                          })
                        }}
                      >
                        <Unplug className="size-3.5" aria-hidden />
                        {t('calendar_sync.hub.actions.disconnect', 'Disconnect')}
                      </Button>
                    </div>
                  </div>
                </CardHeader>
                <CardContent className="space-y-4">
                  {unavailable ? (
                    <Alert status="warning">
                      <AlertDescription>
                        {t(
                          'calendar_sync.hub.provider.unavailableAccount',
                          'This calendar provider is currently disabled or unavailable. Sync is paused until an administrator re-enables it.',
                        )}
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  {!canConnectChannel ? (
                    <Alert status="warning">
                      <AlertDescription>
                        {t(
                          'calendar_sync.hub.provider.forbidden',
                          'You do not have permission to connect personal accounts. Contact your administrator to request the channel connection permission.',
                        )}
                      </AlertDescription>
                    </Alert>
                  ) : null}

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
                        {canViewIntegrations ? (
                          <Link
                            href={`/backend/integrations/channel_${encodeURIComponent(conn.providerKey)}`}
                            className="underline"
                          >
                            {t('calendar_sync.connections.viewIntegrationLogs', 'View logs')}
                          </Link>
                        ) : null}
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  <div className="grid grid-cols-1 gap-4 border-t border-border pt-4 md:grid-cols-2">
                    <label className="flex items-start justify-between gap-3 text-sm">
                      <span>
                        <span className="font-medium text-foreground">
                          {t('calendar_sync.connections.shareEventDetails', 'Share event details')}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {t(
                            'calendar_sync.connections.shareEventDetailsHelp',
                            'When off (default), your external calendar events show as Busy to teammates.',
                          )}
                        </span>
                      </span>
                      <Switch
                        checked={conn.shareEventDetails}
                        disabled={savingId === conn.id}
                        onCheckedChange={checked => editConnection(conn, { shareEventDetails: checked })}
                      />
                    </label>

                    <label className="flex flex-col gap-1 text-sm">
                      <span className="font-medium text-foreground">
                        {t('calendar_sync.connections.importInteractionType', 'Imported activity type')}
                      </span>
                      <select
                        className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                        disabled={savingId === conn.id || !activityTypes.length}
                        value={conn.importInteractionType}
                        onChange={event => editConnection(conn, { importInteractionType: event.target.value })}
                      >
                        {!activityTypes.some(entry => entry.value === conn.importInteractionType) ? (
                          <option value={conn.importInteractionType}>{conn.importInteractionType}</option>
                        ) : null}
                        {activityTypes.map(entry => (
                          <option key={entry.value} value={entry.value}>{entry.label || entry.value}</option>
                        ))}
                      </select>
                    </label>

                    <label className="flex items-center justify-between gap-3 text-sm">
                      <span className="font-medium text-foreground">
                        {t('calendar_sync.connections.pushDefaultEnabled', 'Push new CRM meetings by default')}
                      </span>
                      <Switch
                        checked={conn.pushDefaultEnabled}
                        disabled={savingId === conn.id}
                        onCheckedChange={checked => editConnection(conn, { pushDefaultEnabled: checked })}
                      />
                    </label>

                    <label className="flex items-center justify-between gap-3 text-sm">
                      <span className="font-medium text-foreground">
                        {t('calendar_sync.connections.notifyAttendeesDefault', 'Notify attendees by default')}
                      </span>
                      <Switch
                        checked={conn.notifyAttendeesDefault}
                        disabled={savingId === conn.id}
                        onCheckedChange={checked => editConnection(conn, { notifyAttendeesDefault: checked })}
                      />
                    </label>
                  </div>

                  <div className="flex justify-end">
                    <Button
                      type="button"
                      size="sm"
                      disabled={savingId === conn.id}
                      onClick={() => void handleSaveSettings(conn)}
                    >
                      {t('calendar_sync.connections.saveSettings', 'Save settings')}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )
          })}
        </div>
      ) : null}

      {/* Available providers section (shown after connected accounts) */}
      {hasProviders ? (
        <section className="space-y-3" aria-labelledby="calendar-hub-providers-heading">
          <div>
            <h2 id="calendar-hub-providers-heading" className="text-base font-semibold text-foreground">
              {t('calendar_sync.hub.sections.availableProviders', 'Available providers')}
            </h2>
            <p className="text-sm text-muted-foreground">
              {t(
                'calendar_sync.hub.sections.availableProvidersDescription',
                'Calendar providers enabled in your organization.',
              )}
            </p>
          </div>
          <div className="grid grid-cols-1 gap-3">
            {providers.map((provider) => {
              const suiteLabel = t(provider.suiteLabelKey, t('calendar_sync.editor.connectionLabel'))
              const productLabel = t(provider.labelKey, t('calendar_sync.editor.connectionLabel'))
              const availabilityLabel =
                provider.availability === 'ready'
                  ? t('calendar_sync.hub.availability.ready', 'Ready')
                  : provider.availability === 'setup_required'
                    ? t('calendar_sync.hub.availability.setupRequired', 'Setup required')
                    : t('calendar_sync.hub.availability.forbidden', 'Access required')

              return (
                <Card key={provider.providerKey} data-testid={`calendar-provider-row-${provider.providerKey}`}>
                  <CardContent className="flex flex-col gap-3 pt-6 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{suiteLabel}</span>
                        <StatusBadge variant={availabilityVariant(provider.availability)}>
                          {availabilityLabel}
                        </StatusBadge>
                      </div>
                      <p className="text-sm text-muted-foreground">{productLabel}</p>
                      {provider.availability === 'setup_required' ? (
                        <p className="text-xs text-muted-foreground">
                          {t(
                            'calendar_sync.hub.provider.contactAdmin',
                            'Contact your administrator to configure this provider.',
                          )}
                          {canManageIntegrations ? (
                            <>
                              {' '}
                              <Link
                                href={`/backend/integrations/${encodeURIComponent(provider.integrationId)}`}
                                className="font-medium text-foreground underline underline-offset-4"
                              >
                                {t('calendar_sync.hub.provider.openIntegration', 'Open integration setup')}
                              </Link>
                            </>
                          ) : null}
                        </p>
                      ) : provider.availability === 'forbidden' ? (
                        <p className="text-xs text-muted-foreground">
                          {t(
                            'calendar_sync.hub.provider.forbiddenShort',
                            'Requires channel connection permission from your administrator.',
                          )}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:items-center">
                      <Button
                        type="button"
                        size="sm"
                        variant={provider.availability === 'ready' ? 'default' : 'outline'}
                        disabled={provider.availability !== 'ready'}
                        onClick={() => openConsentForProvider(provider, { mode: 'connect' })}
                      >
                        {t('calendar_sync.hub.actions.connectProvider', 'Connect')}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )
            })}
          </div>
        </section>
      ) : null}

      {/* Provider Selection Dialog */}
      <Dialog open={providerPickerOpen} onOpenChange={setProviderPickerOpen}>
        <DialogContent
          onKeyDown={handleProviderPickerKeyDown}
          onCloseAutoFocus={handlePickerCloseAutoFocus}
          data-testid="calendar-provider-picker-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('calendar_sync.hub.picker.title', 'Choose a provider')}
            </DialogTitle>
            <DialogDescription>
              {t('calendar_sync.hub.picker.description', 'Available in your organization')}
            </DialogDescription>
          </DialogHeader>
          <div
            className="space-y-2"
            role="radiogroup"
            aria-label={t('calendar_sync.hub.picker.title', 'Choose a provider')}
            onKeyDown={(event) => {
              if (providers.length < 2) return
              if (
                event.key !== 'ArrowDown' &&
                event.key !== 'ArrowRight' &&
                event.key !== 'ArrowUp' &&
                event.key !== 'ArrowLeft'
              ) {
                return
              }
              event.preventDefault()
              const currentIndex = providers.findIndex(
                (item) => item.providerKey === (selectedProvider?.providerKey ?? null),
              )
              const delta = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1
              const nextIndex = ((currentIndex < 0 ? 0 : currentIndex) + delta + providers.length) % providers.length
              const nextProvider = providers[nextIndex]
              if (!nextProvider) return
              setSelectedProviderKey(nextProvider.providerKey)
              providerRadioRefs.current[nextProvider.providerKey]?.focus()
            }}
          >
            {providers.map((provider) => {
              const suiteLabel = t(provider.suiteLabelKey, t('calendar_sync.editor.connectionLabel'))
              const productLabel = t(provider.labelKey, t('calendar_sync.editor.connectionLabel'))
              const isSelected = (selectedProvider?.providerKey ?? null) === provider.providerKey
              const availabilityLabel =
                provider.availability === 'ready'
                  ? t('calendar_sync.hub.availability.ready', 'Ready')
                  : provider.availability === 'setup_required'
                    ? t('calendar_sync.hub.availability.setupRequired', 'Setup required')
                    : t('calendar_sync.hub.availability.forbidden', 'Access required')
              return (
                <button
                  key={provider.providerKey}
                  ref={(el) => {
                    providerRadioRefs.current[provider.providerKey] = el
                  }}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  tabIndex={isSelected ? 0 : -1}
                  onClick={() => setSelectedProviderKey(provider.providerKey)}
                  className={`flex w-full items-center justify-between gap-3 rounded-lg border p-3 text-left transition-colors ${
                    isSelected
                      ? 'border-primary bg-muted/40'
                      : 'border-border bg-card hover:bg-muted/20'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="font-medium text-foreground">{suiteLabel}</div>
                    <div className="text-xs text-muted-foreground">{productLabel}</div>
                  </div>
                  <StatusBadge variant={availabilityVariant(provider.availability)}>
                    {availabilityLabel}
                  </StatusBadge>
                </button>
              )
            })}
          </div>
          <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:items-center">
            {selectedProvider ? (
              <span className="hidden text-xs text-muted-foreground sm:mr-auto sm:inline-flex">
                <KbdShortcut keys={['⌘', 'Enter']} />
              </span>
            ) : null}
            <Button type="button" variant="outline" onClick={() => setProviderPickerOpen(false)}>
              {t('calendar_sync.hub.actions.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              disabled={!selectedProvider}
              onClick={() => {
                if (selectedProvider) {
                  openConsentForProvider(selectedProvider, { mode: 'connect', fromPicker: true })
                }
              }}
            >
              {selectedProvider
                ? t('calendar_sync.hub.picker.selectProvider', 'Select {suite}', {
                    suite: t(selectedProvider.suiteLabelKey, t('calendar_sync.editor.connectionLabel')),
                  })
                : t('calendar_sync.hub.picker.continue', 'Continue')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Consent / Reconnect Dialog hosting calendar_sync:providers:connect */}
      <Dialog
        open={consentTarget !== null}
        onOpenChange={(open) => {
          if (!open) setConsentTarget(null)
        }}
      >
        <DialogContent
          onCloseAutoFocus={restoreTriggerFocus}
          data-testid="calendar-provider-consent-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {consentTarget
                ? consentTarget.mode === 'reconnect'
                  ? t('calendar_sync.hub.consent.reconnectTitle', 'Reconnect {suite}', {
                      suite: t(consentTarget.provider.suiteLabelKey, t('calendar_sync.editor.connectionLabel')),
                    })
                  : t('calendar_sync.hub.consent.connectTitle', 'Connect {suite}', {
                      suite: t(consentTarget.provider.suiteLabelKey, t('calendar_sync.editor.connectionLabel')),
                    })
                : ''}
            </DialogTitle>
            <DialogDescription>
              {consentTarget
                ? t(consentTarget.provider.labelKey, t('calendar_sync.editor.connectionLabel'))
                : ''}
            </DialogDescription>
          </DialogHeader>
          {consentTarget && consentContext ? (
            matchingConsentWidgets.length > 0 ? (
              <InjectionSpot
                spotId={providerConnectSpotId}
                context={consentContext}
                data={{}}
                widgetsOverride={matchingConsentWidgets}
              />
            ) : (
              <DefaultCalendarProviderConsent
                provider={consentTarget.provider}
                mode={consentTarget.mode}
                reconnectChannelId={consentTarget.reconnectChannelId}
                accountIdentifier={consentTarget.accountIdentifier}
                returnUrl={CALENDAR_HUB_RETURN_URL}
                canOpenIntegrationSetup={canManageIntegrations}
                onCancel={() => setConsentTarget(null)}
                onNotConfigured={() => {
                  setProviders((prev) =>
                    prev.map((item) =>
                      item.providerKey === consentTarget.provider.providerKey
                        ? { ...item, availability: 'setup_required' }
                        : item,
                    ),
                  )
                }}
              />
            )
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Disconnect Confirmation Dialog */}
      <Dialog
        open={disconnectTarget !== null}
        onOpenChange={(open) => {
          if (!open && !disconnecting) setDisconnectTarget(null)
        }}
      >
        <DialogContent
          onKeyDown={handleDisconnectKeyDown}
          onCloseAutoFocus={restoreTriggerFocus}
          data-testid="calendar-disconnect-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('calendar_sync.hub.disconnect.title', 'Disconnect {provider}?', {
                provider: disconnectTarget?.providerLabel ?? '',
              })}
            </DialogTitle>
            <DialogDescription>
              {t(
                'calendar_sync.hub.disconnect.description',
                'Future calendar sync for {account} will stop. Saved CRM interactions and separate email mailboxes remain untouched.',
                { account: disconnectTarget?.accountIdentity ?? '' },
              )}
            </DialogDescription>
          </DialogHeader>
          {disconnectTarget ? (
            <p className="break-all text-sm font-medium text-foreground">
              {disconnectTarget.accountIdentity}
            </p>
          ) : null}
          <DialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:items-center">
            <span className="hidden text-xs text-muted-foreground sm:mr-auto sm:inline-flex">
              <KbdShortcut keys={['⌘', 'Enter']} />
            </span>
            <Button
              type="button"
              variant="outline"
              disabled={disconnecting}
              onClick={() => setDisconnectTarget(null)}
            >
              {t('calendar_sync.hub.actions.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive-solid"
              disabled={disconnecting}
              onClick={() => void handleConfirmDisconnect()}
            >
              {disconnecting
                ? t('calendar_sync.hub.disconnect.submitting', 'Disconnecting…')
                : t('calendar_sync.hub.actions.disconnect', 'Disconnect')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
