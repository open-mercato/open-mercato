'use client'

import * as React from 'react'
import { extensionPoints } from '@open-mercato/core/modules/communication_channels/extension-points'
import { getImportHistoryLimits } from '@open-mercato/core/modules/communication_channels/lib/import-history-limits'
import { OAUTH_RESULT_QUERY_PARAM, stripOAuthResultParams } from '@open-mercato/core/modules/communication_channels/lib/oauth-result'
import { isCalendarOnlyChannelType } from '@open-mercato/core/modules/communication_channels/lib/provider-policy'
import type { LegacyColumnDef as ColumnDef } from '@tanstack/react-table/legacy'
import { useRouter, useSearchParams } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { InjectionSpot } from '@open-mercato/ui/backend/injection/InjectionSpot'
import { DataTable } from '@open-mercato/ui/backend/DataTable'
import { Tag } from '@open-mercato/ui/primitives/tag'
import { Button } from '@open-mercato/ui/primitives/button'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { Input } from '@open-mercato/ui/primitives/input'
import { Label } from '@open-mercato/ui/primitives/label'
import { Textarea } from '@open-mercato/ui/primitives/textarea'
import { KbdShortcut } from '@open-mercato/ui/primitives/kbd'
import { RowActions, type RowActionItem } from '@open-mercato/ui/backend/RowActions'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useLocale, useT } from '@open-mercato/shared/lib/i18n/context'
import { formatDisplayDateTime } from '@open-mercato/ui/primitives/date-format'
import { OAuthProviderSetupHint } from '../../../components/OAuthProviderSetupHint'
import { ConnectChannelMenu } from './ConnectChannelMenu'
import { InboundSourcesDialog } from './InboundSourcesDialog'
import { parseInboundSourceIssueError } from '@open-mercato/core/modules/communication_channels/lib/inbound-sources'

type ChannelRow = {
  id: string
  providerKey: string
  channelType: string
  displayName: string
  externalIdentifier: string | null
  isPrimary: boolean
  /** `shared` = a team mailbox: teammates can read the CRM email it ingests. */
  visibility: 'private' | 'shared'
  /** Version token for the share toggle's optimistic-lock header. */
  updatedAt: string | null
  isActive: boolean
  status: 'connected' | 'requires_reauth' | 'error' | 'disconnected'
  lastError: string | null
  pollIntervalSeconds: number | null
  lastPolledAt: string | null
  /** Spec C — push delivery state (null when provider doesn't support push). */
  pushStatus: 'active' | 'inactive' | 'failed' | null
  /** When the provider-side push subscription lapses (Gmail watch expiry). */
  pushExpiresAt: string | null
  /** `true` when `pushStatus` is still 'active' but the subscription has expired. */
  pushExpired: boolean
  lastPushError: { code: string | null; message: string | null; at: string | null } | null
  /**
   * `true` when the adapter declares real-time push, so the hub's poll worker
   * skips this channel entirely — inbound arrives over the provider connection.
   */
  supportsRealtimePush: boolean
  /** `true` when the adapter implements `registerPush` (Gmail-style subscriptions). */
  supportsPushRegistration: boolean
  /** Selected IMAP folders / Gmail labels; `null` reads INBOX. */
  inboundSources?: string[] | null
  /** Version token of `inboundSources` for its optimistic-lock header. */
  inboundSourcesVersion?: string | null
  /** `true` when the adapter can read selected inbound sources. */
  supportsInboundSources?: boolean
  createdAt: string | null
}

const PROFILE_CHANNELS_MUTATION_CONTEXT_ID = 'communication-channels-profile'
const IMPORT_HISTORY_MUTATION_CONTEXT_ID = 'communication-channels-import-history'
const DISCONNECT_MUTATION_CONTEXT_ID = 'communication-channels-disconnect'

type ChannelMutationContext = {
  formId: string
  resourceKind: string
  resourceId: string
  retryLastMutation: () => Promise<boolean>
}

export default function ProfileCommunicationChannelsPage() {
  const t = useT()
  const locale = useLocale()
  const router = useRouter()
  const searchParams = useSearchParams()
  const flashType = searchParams?.get(OAUTH_RESULT_QUERY_PARAM)
  const flashCode = searchParams?.get('code')
  const flashProvider = searchParams?.get('provider')

  const [rows, setRows] = React.useState<ChannelRow[]>([])
  const [isLoading, setIsLoading] = React.useState(true)
  const [errorMessage, setErrorMessage] = React.useState<string | null>(null)
  const [setupError, setSetupError] = React.useState<{ providerKey?: string } | null>(null)
  const [reloadKey, setReloadKey] = React.useState(0)
  const [automaticSyncEnabled, setAutomaticSyncEnabled] = React.useState(true)
  const [importChannel, setImportChannel] = React.useState<ChannelRow | null>(null)
  const [disconnectChannel, setDisconnectChannel] = React.useState<ChannelRow | null>(null)
  const [sourcesChannel, setSourcesChannel] = React.useState<ChannelRow | null>(null)
  const { runMutation, retryLastMutation } = useGuardedMutation<ChannelMutationContext>({
    contextId: PROFILE_CHANNELS_MUTATION_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })
  // Sharing a mailbox is privacy-consequential, so the widening direction is
  // confirmed. Escape cancels and Cmd/Ctrl+Enter submits (ConfirmDialog owns both).
  const { confirm, ConfirmDialogElement } = useConfirmDialog()

  React.useEffect(() => {
    if (flashType === 'connected') {
      setSetupError(null)
      const providerLabel = flashProvider
        ? t(`communication_channels.channel.providers.${flashProvider}`, '')
        : ''
      flash(
        providerLabel
          ? t('communication_channels.profile.flash.connectedWithProvider', 'Channel connected ({provider}).', {
              provider: providerLabel,
            })
          : t('communication_channels.profile.flash.connected', 'Channel connected.'),
        'success',
      )
    } else if (flashType === 'error' && flashCode === 'oauth_client_not_configured') {
      setSetupError({ providerKey: flashProvider ?? undefined })
    } else if (flashType === 'error') {
      setSetupError(null)
      flash(
        flashCode === 'mailbox_already_connected'
          ? t(
              'communication_channels.profile.connect.mailboxAlreadyConnected',
              'This mailbox is already connected through another provider. Disconnect it first to reconnect it with a different one.',
            )
          : flashCode === 'replay'
            ? t(
                'communication_channels.profile.flash.replayedState',
                'This connection link was already used — please start the connection again.',
              )
            : flashCode === 'state_store_unavailable'
              ? t(
                  'communication_channels.profile.flash.stateStoreUnavailable',
                  'A server error prevented completing the connection. Please try again in a moment.',
                )
              : t('communication_channels.profile.flash.error', 'Failed to connect channel.'),
        'error',
      )
    } else {
      return
    }
    router.replace(stripOAuthResultParams(window.location.href), { scroll: false })
  }, [flashType, flashCode, flashProvider, router, t])

  React.useEffect(() => {
    let cancelled = false
    async function load() {
      setIsLoading(true)
      setErrorMessage(null)
      const response = await apiCall<{ items?: ChannelRow[]; automaticSyncEnabled?: boolean }>(
        '/api/communication_channels/me/channels',
      ).catch((err: unknown) => ({
        ok: false,
        result: { error: err instanceof Error ? err.message : 'Failed to load channels' },
      }))
      if (cancelled) return
      if (!response.ok) {
        const body = response.result as { error?: string } | undefined
        setErrorMessage(
          body?.error ?? t('communication_channels.errors.loadList', 'Failed to load channels'),
        )
        setRows([])
      } else {
        const data = (response.result ?? {}) as { items?: ChannelRow[]; automaticSyncEnabled?: boolean }
        setRows(Array.isArray(data.items) ? data.items : [])
        setAutomaticSyncEnabled(data.automaticSyncEnabled !== false)
      }
      setIsLoading(false)
    }
    void load()
    return () => {
      cancelled = true
    }
  }, [reloadKey, t])

  // Filter calendar-only channels out of Communication Channels at the
  // presentation boundary — they are managed in their own dedicated hub.
  const visibleRows = React.useMemo(
    () => rows.filter((row) => !isCalendarOnlyChannelType(row.channelType)),
    [rows],
  )
  const hasCalendarChannels = React.useMemo(
    () => rows.some((row) => isCalendarOnlyChannelType(row.channelType)),
    [rows],
  )
  const profileNoticeSpotId = extensionPoints.hosts.profileNotice.spotId
  const profileNoticeContext = React.useMemo(() => ({ hasCalendarChannels }), [hasCalendarChannels])
  const reauthRows = visibleRows.filter((r) => r.status === 'requires_reauth')
  const showAutomaticSyncOff = !automaticSyncEnabled && visibleRows.some((r) => !r.supportsRealtimePush)
  const hasConnectedEmail = visibleRows.some((row) => row.channelType === 'email' && row.isActive && row.status === 'connected')

  const reloadChannels = React.useCallback(() => setReloadKey((k) => k + 1), [])

  const onSetVisibility = React.useCallback(
    async (channel: ChannelRow, nextShared: boolean) => {
      // Only the widening direction needs a confirmation; making a mailbox
      // private again is the safe direction and stays one click.
      if (nextShared) {
        const confirmed = await confirm({
          title: t(
            'communication_channels.profile.share.confirm.title',
            'Share this mailbox with your team?',
          ),
          text: t(
            'communication_channels.profile.share.confirm.text',
            'Colleagues will be able to read the CRM email this mailbox handles, including messages already received. You stay the only person who can manage the connection, and you can stop sharing at any time.',
          ),
          confirmText: t('communication_channels.profile.share.confirm.cta', 'Share with team'),
        })
        if (!confirmed) return
      }

      const nextVisibility = nextShared ? 'shared' : 'private'
      let response
      try {
        response = await runMutation({
          operation: () => withScopedApiRequestHeaders(
            buildOptimisticLockHeader(channel.updatedAt),
            () => apiCall(
              `/api/communication_channels/channels/${encodeURIComponent(channel.id)}/visibility`,
              {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ visibility: nextVisibility }),
              },
            ),
          ),
          context: {
            formId: PROFILE_CHANNELS_MUTATION_CONTEXT_ID,
            resourceKind: 'communication_channels.channel',
            resourceId: channel.id,
            retryLastMutation,
          },
          mutationPayload: { visibility: nextVisibility },
        })
      } catch (err) {
        if (surfaceRecordConflict(err, t)) return
        flash(
          err instanceof Error
            ? err.message
            : t('communication_channels.profile.share.failed', 'Failed to update sharing'),
          'error',
        )
        return
      }
      if (!response.ok) {
        if (surfaceRecordConflict(
          { status: response.status, body: response.result },
          t,
          { onRefresh: () => setReloadKey((k) => k + 1) },
        )) return
        const body = response.result as { error?: string } | undefined
        flash(
          body?.error ?? t('communication_channels.profile.share.failed', 'Failed to update sharing'),
          'error',
        )
        return
      }
      flash(
        nextShared
          ? t('communication_channels.profile.share.sharedSuccess', 'Mailbox shared with your team.')
          : t('communication_channels.profile.share.privateSuccess', 'Mailbox is private again.'),
        'success',
      )
      setReloadKey((k) => k + 1)
    },
    [runMutation, retryLastMutation, confirm, t],
  )

  const onSetPrimary = React.useCallback(
    async (channelId: string) => {
      let response
      try {
        response = await runMutation({
          operation: () => apiCall(
            `/api/communication_channels/channels/${encodeURIComponent(channelId)}/set-primary`,
            { method: 'POST' },
          ),
          context: {
            formId: PROFILE_CHANNELS_MUTATION_CONTEXT_ID,
            resourceKind: 'communication_channels.channel',
            resourceId: channelId,
            retryLastMutation,
          },
          mutationPayload: { isPrimary: true },
        })
      } catch (err) {
        flash(err instanceof Error ? err.message : t('communication_channels.profile.actions.setPrimaryFailed', 'Failed to set as primary'), 'error')
        return
      }
      if (!response.ok) {
        const body = response.result as { error?: string } | undefined
        flash(
          body?.error ?? t('communication_channels.profile.actions.setPrimaryFailed', 'Failed to set as primary'),
          'error',
        )
        return
      }
      flash(
        t('communication_channels.profile.actions.setPrimarySuccess', 'Marked as primary.'),
        'success',
      )
      setReloadKey((k) => k + 1)
    },
    [retryLastMutation, runMutation, t],
  )

  const onRegisterPush = React.useCallback(
    async (channelId: string) => {
      let response
      try {
        response = await runMutation({
          operation: () => apiCall<{ pushStatus?: string; error?: { code: string; message: string } }>(
            `/api/communication_channels/channels/${encodeURIComponent(channelId)}/push/register`,
            { method: 'POST' },
          ),
          context: {
            formId: PROFILE_CHANNELS_MUTATION_CONTEXT_ID,
            resourceKind: 'communication_channels.channel',
            resourceId: channelId,
            retryLastMutation,
          },
          mutationPayload: { action: 'push-register' },
        })
      } catch (err) {
        flash(err instanceof Error ? err.message : t('communication_channels.push.button.reregister', 'Re-register push'), 'error')
        return
      }
      if (!response.ok) {
        const body = response.result as { error?: string } | undefined
        flash(body?.error ?? t('communication_channels.push.flash.registerFailed', 'Failed to register push'), 'error')
        return
      }
      const result = (response.result ?? {}) as { pushStatus?: string }
      if (result.pushStatus === 'active') {
        flash(t('communication_channels.push.status.active', 'Push active'), 'success')
      } else {
        flash(
          t(
            'communication_channels.push.status.failed',
            'Push registration returned a non-active status — falling back to polling.',
          ),
          'error',
        )
      }
      setReloadKey((k) => k + 1)
    },
    [retryLastMutation, runMutation, t],
  )

  const onPollNow = React.useCallback(
    async (channelId: string) => {
      let response
      try {
        response = await runMutation({
          operation: () => apiCall(
            `/api/communication_channels/channels/${encodeURIComponent(channelId)}/poll-now`,
            { method: 'POST' },
          ),
          context: {
            formId: PROFILE_CHANNELS_MUTATION_CONTEXT_ID,
            resourceKind: 'communication_channels.channel',
            resourceId: channelId,
            retryLastMutation,
          },
          mutationPayload: { action: 'poll-now' },
        })
      } catch (err) {
        flash(err instanceof Error ? err.message : t('communication_channels.profile.actions.pollNowFailed', 'Failed to trigger poll'), 'error')
        return
      }
      if (!response.ok) {
        const body = response.result as { error?: string } | undefined
        flash(
          body?.error ?? t('communication_channels.profile.actions.pollNowFailed', 'Failed to trigger poll'),
          'error',
        )
        return
      }
      flash(
        t(
          'communication_channels.profile.actions.pollNowSuccess',
          'Channel sync queued.',
        ),
        'success',
      )
      // Give the worker a moment to fetch + ingest, then refetch our channel list
      // so `lastPolledAt` updates in the UI.
      setTimeout(() => setReloadKey((k) => k + 1), 1500)
    },
    [retryLastMutation, runMutation, t],
  )

  const columns = React.useMemo<ColumnDef<ChannelRow>[]>(
    () => [
      {
        header: t('communication_channels.columns.displayName', 'Channel'),
        accessorKey: 'displayName',
      },
      {
        header: t('communication_channels.columns.provider', 'Provider'),
        accessorKey: 'providerKey',
        cell: ({ row }) => (
          <Tag variant="info">
            {t(
              `communication_channels.channel.providers.${row.original.providerKey}`,
              row.original.providerKey,
            )}
          </Tag>
        ),
      },
      {
        header: t('communication_channels.columns.identifier', 'Email / username'),
        accessorKey: 'externalIdentifier',
        cell: ({ row }) => row.original.externalIdentifier ?? '—',
        meta: { truncate: true, maxWidth: 240 },
      },
      {
        header: t('communication_channels.profile.columns.primary', 'Primary'),
        accessorKey: 'isPrimary',
        // Status only — "Set as primary" lives in the row actions menu.
        cell: ({ row }) =>
          row.original.isPrimary ? (
            <Tag variant="success" dot>
              {t('communication_channels.profile.primary', 'Primary')}
            </Tag>
          ) : (
            <span className="text-xs text-muted-foreground">—</span>
          ),
      },
      {
        header: t('communication_channels.profile.columns.sharing', 'Team access'),
        accessorKey: 'visibility',
        // Status only — the share/unshare flip lives in the row actions menu.
        //
        // Only email ingestion writes customer_interactions, so on an SMS or push
        // channel a share would flip the flag and flash success while changing
        // nothing anyone can observe. The menu applies the same email-only rule.
        cell: ({ row }) =>
          row.original.channelType !== 'email' ? (
            <span className="text-xs text-muted-foreground">—</span>
          ) : row.original.visibility === 'shared' ? (
            <Tag variant="info" dot>
              {t('communication_channels.profile.share.shared', 'Shared')}
            </Tag>
          ) : (
            <span className="text-xs text-muted-foreground">
              {t('communication_channels.profile.share.private', 'Only you')}
            </span>
          ),
      },
      {
        header: t('communication_channels.columns.status', 'Status'),
        accessorKey: 'status',
        meta: { truncate: false },
        cell: ({ row }) => {
          const channel = row.original
          const sourceIssues = parseInboundSourceIssueError(channel.lastError)
          const showMailboxError = channel.channelType === 'email'
            && channel.isActive
            && (channel.status === 'error' || (channel.status === 'connected' && channel.lastError))
          if (sourceIssues.length === 0 && !showMailboxError) return statusTag(channel.status, t)
          return (
            <div className="flex flex-col items-start gap-1">
              {statusTag(channel.status, t)}
              {sourceIssues.length > 0 ? (
                <Tag variant="warning" shape="square" className="h-auto min-h-6 max-w-60 whitespace-normal py-1">
                  {t(
                    'communication_channels.profile.inboundSources.unavailable',
                    'Source not found or unreadable: {sources}. Update the inbound sources.',
                    { sources: sourceIssues.join(', ') },
                  )}
                </Tag>
              ) : (
                <Tag variant={channel.status === 'error' ? 'error' : 'warning'} shape="square" className="h-auto min-h-6 max-w-60 whitespace-normal py-1">
                  {mailboxSyncIssue(channel.lastError, t)}
                </Tag>
              )}
            </div>
          )
        },
      },
      {
        id: 'pushStatus',
        // Its own key: sharing `push.status.active` made the header render
        // "Push active" over a column whose rows say "Polling only" (#4980).
        header: t('communication_channels.profile.columns.push', 'Push'),
        // A computed column has no accessor value, so DataTable's default 150px
        // truncation clipped long tags mid-word with no tooltip (#9802). Opt out
        // and let the bounded tags wrap instead.
        meta: { truncate: false },
        cell: ({ row }) => {
          const ps = row.original.pushStatus
          const errorTitle = row.original.lastPushError?.message ?? undefined
          // Derived from the adapter's declared capabilities, never from the
          // provider name: `supportsPushRegistration` means push subscriptions
          // can be (re-)registered from here, `supportsRealtimePush` means the
          // hub's poll worker skips the channel because the provider connection
          // delivers inbound itself (#4980).
          if (!row.original.supportsPushRegistration) {
            if (!row.original.supportsRealtimePush) {
              return (
                <span className="text-xs text-muted-foreground">
                  {t('communication_channels.push.status.inactive', 'Polling only')}
                </span>
              )
            }
            if (ps === 'failed') {
              return (
                <Tag variant="error" dot title={errorTitle} className="h-auto min-h-6 max-w-60 whitespace-normal py-1">
                  {t('communication_channels.push.status.pushDrivenFailed', 'Push connection failed')}
                </Tag>
              )
            }
            // The "why is there no Poll now action?" explanation used to live on
            // the disabled Sync button's aria-label. That button is gone, so the
            // reason moves here rather than being lost.
            return (
              <Tag
                variant="success"
                dot
                className="h-auto min-h-6 max-w-60 whitespace-normal py-1"
                title={t(
                  'communication_channels.profile.actions.pollNowPushDriven',
                  'This channel is push-driven — inbound messages arrive over the provider connection, so polling does not apply.',
                )}
              >
                {t('communication_channels.push.status.pushDriven', 'Push-driven')}
              </Tag>
            )
          }
          if (ps === 'active' && row.original.pushExpired) {
            return (
              <Tag variant="warning" dot className="h-auto min-h-6 max-w-60 whitespace-normal py-1">
                {t('communication_channels.push.status.expired', 'Push expired — re-register to resume delivery')}
              </Tag>
            )
          }
          if (ps === 'active') {
            return (
              <Tag variant="success" dot className="h-auto min-h-6 max-w-60 whitespace-normal py-1">
                {t('communication_channels.push.status.active', 'Push active')}
              </Tag>
            )
          }
          if (ps === 'failed') {
            return (
              <Tag variant="error" dot title={errorTitle} className="h-auto min-h-6 max-w-60 whitespace-normal py-1">
                {t('communication_channels.push.status.failed', 'Push failed — using polling')}
              </Tag>
            )
          }
          // null or 'inactive' — the provider can register push but has not yet.
          // Only a hub-polled channel falls back to polling meanwhile; for a
          // push-driven one nothing is delivering inbound at all, so claiming
          // "Polling only" would repeat the defect this issue is about (#4980).
          return (
            <span className="text-xs text-muted-foreground">
              {row.original.supportsRealtimePush
                ? t('communication_channels.push.status.notRegistered', 'Push not registered')
                : t('communication_channels.push.status.inactive', 'Polling only')}
            </span>
          )
        },
      },
      {
        header: t('communication_channels.profile.columns.lastPolled', 'Last synced'),
        accessorKey: 'lastPolledAt',
        cell: ({ row }) =>
          formatDisplayDateTime(row.original.lastPolledAt, locale) ?? '—',
      },
    ],
    [locale, t],
  )

  /**
   * Every per-row action, in one menu. The table previously carried five action
   * columns, which pushed the row past the viewport and clipped the trailing
   * buttons.
   *
   * Passed as DataTable's `rowActions` rather than as a hand-rolled column so the
   * table can merge row actions injected by other modules into this same menu
   * (`extensionTableId` below) instead of rendering a second one, and so the
   * actions cell keeps the table's own header, alignment and sticky behaviour.
   *
   * `RowActionItem` has no disabled state, so an unavailable action is OMITTED
   * rather than greyed out. The reason stays visible in the row: the Status and
   * Push columns already say why a channel cannot be polled or needs reconnecting.
   */
  const rowActions = React.useCallback(
    (channel: ChannelRow) => {
      const items: RowActionItem[] = []

      if (!channel.isPrimary && channel.status !== 'disconnected') {
        items.push({
          id: 'set-primary',
          label: t('communication_channels.profile.actions.setPrimary', 'Set as primary'),
          onSelect: () => { void onSetPrimary(channel.id) },
        })
      }

      // Email only, for the reason the Team access column documents: on a
      // non-email channel the flip would change nothing anyone can observe.
      if (channel.channelType === 'email') {
        items.push(
          channel.visibility === 'shared'
            ? {
                id: 'make-private',
                label: t('communication_channels.profile.share.makePrivate', 'Make private'),
                onSelect: () => { void onSetVisibility(channel, false) },
              }
            : {
                id: 'share-with-team',
                label: t('communication_channels.profile.share.shareCta', 'Share with team'),
                onSelect: () => { void onSetVisibility(channel, true) },
              },
        )
      }

      // Offered only when the adapter can register push AND it is not already
      // active — re-registering a healthy subscription is a no-op. An expired
      // subscription still stores 'active', so it is offered there too (#8943).
      if (channel.supportsPushRegistration && (channel.pushStatus !== 'active' || channel.pushExpired)) {
        items.push({
          id: 'register-push',
          label: t('communication_channels.push.button.reregister', 'Re-register push'),
          onSelect: () => { void onRegisterPush(channel.id) },
        })
      }

      if (
        channel.supportsInboundSources &&
        channel.isActive &&
        (channel.status === 'connected' || channel.status === 'error')
      ) {
        items.push({
          id: 'inbound-sources',
          label: channel.providerKey === 'gmail'
            ? t('communication_channels.profile.actions.inboundLabels', 'Inbound labels')
            : t('communication_channels.profile.actions.inboundFolders', 'Inbound folders'),
          onSelect: () => setSourcesChannel(channel),
        })
      }

      // Same eligibility the History column enforced.
      if (channel.isActive && channel.status === 'connected' && channel.channelType === 'email') {
        items.push({
          id: 'import-history',
          label: t('communication_channels.profile.actions.importHistory', 'Import history'),
          onSelect: () => setImportChannel(channel),
        })
      }

      // Same eligibility the Sync column enforced: allowed from 'connected'
      // AND 'error' (so a stuck channel can be recovered without a
      // reconnect), never for a push-driven channel the worker skips (#4980).
      const pollable =
        channel.isActive &&
        !channel.supportsRealtimePush &&
        (channel.status === 'connected' || channel.status === 'error')
      if (pollable) {
        items.push({
          id: 'poll-now',
          label:
            channel.status === 'error'
              ? t('communication_channels.profile.actions.retryPoll', 'Retry')
              : t('communication_channels.profile.actions.pollNow', 'Poll now'),
          onSelect: () => { void onPollNow(channel.id) },
        })
      }

      const disconnected = channel.status === 'disconnected'
      items.push({
        id: disconnected ? 'remove' : 'disconnect',
        label: disconnected
          ? t('communication_channels.profile.remove.confirm', 'Remove channel')
          : t('communication_channels.profile.actions.disconnect', 'Disconnect'),
        destructive: true,
        onSelect: () => setDisconnectChannel(channel),
      })

      return <RowActions items={items} />
    },
    [onSetPrimary, onSetVisibility, onPollNow, onRegisterPush, t],
  )

  return (
    <Page>
      <PageBody>
        <header className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold">
              {t('communication_channels.profile.title', 'My communication channels')}
            </h1>
            <p className="text-sm text-muted-foreground">
              {t(
                'communication_channels.profile.subtitle',
                'Manage the accounts you use for sending and receiving messages in Open Mercato.',
              )}
            </p>
          </div>
          {/* Provider connect entry points injected by each channel-* package
              (channel-gmail, channel-imap) via UMES. They stack inside one
              dropdown so the header does not widen per installed provider. */}
          <ConnectChannelMenu onConnected={reloadChannels} />
        </header>

        {setupError ? (
          <Alert
            status="error"
            className="mb-4"
            dismissible
            dismissAriaLabel={t('common.close', 'Close')}
            onDismiss={() => setSetupError(null)}
          >
            <AlertDescription>
              <OAuthProviderSetupHint providerKey={setupError.providerKey} verifyProvider />
            </AlertDescription>
          </Alert>
        ) : null}

        {showAutomaticSyncOff ? (
          <Alert status="warning" className="mb-4">
            <AlertDescription>
              {t(
                'communication_channels.profile.alerts.automaticSyncOff',
                'Automatic sync is off: no scheduled job polls your channels, so new messages arrive only when you click "Poll now". Ask an administrator to enable the scheduler module and seed its schedules.',
              )}
            </AlertDescription>
          </Alert>
        ) : null}

        {reauthRows.length > 0 ? (
          <Alert status="warning" className="mb-4">
            <AlertDescription>
              {t(
                'communication_channels.profile.alerts.requiresReauth',
                '{count} channel(s) need reconnection. Click "Reconnect" on the affected channel below.',
                { count: reauthRows.length },
              )}
            </AlertDescription>
          </Alert>
        ) : null}

        {hasConnectedEmail ? (
          <Alert status="information" className="mb-4">
            <AlertDescription>{t('communication_channels.profile.alerts.emailSync')}</AlertDescription>
          </Alert>
        ) : null}

        <InjectionSpot spotId={profileNoticeSpotId} context={profileNoticeContext} data={{}} />

        <DataTable<ChannelRow>
          title={t('communication_channels.profile.tableTitle', 'Your channels')}
          titleHeadingLevel={2}
          extensionTableId={extensionPoints.hosts.profileChannelsTable.tableId}
          columns={columns}
          rowActions={rowActions}
          // Pinned because this table is wider than a laptop viewport: at 1280px
          // the row runs out well before the actions cell, and since Primary,
          // Team access and Push are status-only there is no other control in
          // view. Unpinned, reaching ⋯ meant scrolling to the far end, which
          // scrolls the Channel column away — so you could no longer see which
          // channel the open menu belonged to (#6717).
          stickyActionsColumn
          data={visibleRows}
          isLoading={isLoading}
          error={errorMessage}
          emptyState={t(
            'communication_channels.profile.empty',
            'You have no connected channels yet. Add one using the menu at the top of this page.',
          )}
        />
        <ImportHistoryDialog
          channel={importChannel}
          onClose={() => setImportChannel(null)}
          onQueued={() => {
            setImportChannel(null)
            router.refresh()
          }}
        />
        <InboundSourcesDialog
          channel={sourcesChannel}
          onClose={() => setSourcesChannel(null)}
          onSaved={() => {
            setSourcesChannel(null)
            setReloadKey((k) => k + 1)
          }}
        />
        <DisconnectChannelDialog
          channel={disconnectChannel}
          onClose={() => setDisconnectChannel(null)}
          onDisconnected={() => {
            setDisconnectChannel(null)
            setReloadKey((k) => k + 1)
          }}
        />
        {ConfirmDialogElement}
      </PageBody>
    </Page>
  )
}

type ImportHistoryDialogProps = {
  channel: ChannelRow | null
  onClose: () => void
  onQueued: () => void
}

function ImportHistoryDialog({ channel, onClose, onQueued }: ImportHistoryDialogProps): React.JSX.Element {
  const t = useT()
  const importLimits = React.useMemo(() => getImportHistoryLimits(channel?.providerKey), [channel?.providerKey])
  const [sinceDays, setSinceDays] = React.useState('30')
  const [contactEmails, setContactEmails] = React.useState('')
  const [maxMessages, setMaxMessages] = React.useState('500')
  const [fieldErrors, setFieldErrors] = React.useState<Record<string, string>>({})
  const [submitting, setSubmitting] = React.useState(false)
  const { runMutation, retryLastMutation } = useGuardedMutation<ChannelMutationContext>({
    contextId: IMPORT_HISTORY_MUTATION_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  React.useEffect(() => {
    if (channel) {
      setSinceDays('30')
      setContactEmails('')
      setMaxMessages('500')
      setFieldErrors({})
      setSubmitting(false)
    }
  }, [channel?.id])

  const handleSubmit = React.useCallback(async () => {
    if (!channel || submitting) return
    const sinceNum = Number.parseInt(sinceDays, 10)
    const maxNum = Number.parseInt(maxMessages, 10)
    const errors: Record<string, string> = {}
    if (!Number.isFinite(sinceNum) || sinceNum < 1 || sinceNum > importLimits.maxSinceDays) {
      errors.sinceDays = t(
        'communication_channels.profile.importHistory.errors.sinceDays',
        'Choose a number between 1 and {max} days.',
        { max: importLimits.maxSinceDays },
      )
    }
    if (!Number.isFinite(maxNum) || maxNum < 1 || maxNum > importLimits.maxMessages) {
      errors.maxMessages = t(
        'communication_channels.profile.importHistory.errors.maxMessages',
        'Choose a number between 1 and {max} messages.',
        { max: importLimits.maxMessages },
      )
    }
    const parsedEmails = contactEmails
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
    if (parsedEmails.length > 0 && parsedEmails.some((s) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s))) {
      errors.contactEmails = t(
        'communication_channels.profile.importHistory.errors.contactEmails',
        'One or more entries is not a valid email address.',
      )
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors)
      return
    }
    setFieldErrors({})
    setSubmitting(true)
    const mutationPayload = {
      sinceDays: sinceNum,
      maxMessages: maxNum,
      ...(parsedEmails.length > 0 ? { contactEmails: parsedEmails } : {}),
    }
    let response
    try {
      response = await runMutation({
        operation: () => apiCall<{ progressJobId?: string }>(
          `/api/communication_channels/channels/${encodeURIComponent(channel.id)}/import-history`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(mutationPayload),
          },
        ),
        context: {
          formId: IMPORT_HISTORY_MUTATION_CONTEXT_ID,
          resourceKind: 'communication_channels.channel',
          resourceId: channel.id,
          retryLastMutation,
        },
        mutationPayload,
      })
    } catch (err) {
      setSubmitting(false)
      flash(
        err instanceof Error
          ? err.message
          : t('communication_channels.profile.importHistory.flash.error', 'Failed to queue history import.'),
        'error',
      )
      return
    }
    setSubmitting(false)
    if (!response.ok) {
      const body = response.result as { error?: string; fieldErrors?: Record<string, string> } | undefined
      if (body?.fieldErrors && Object.keys(body.fieldErrors).length > 0) {
        setFieldErrors(body.fieldErrors)
        return
      }
      flash(
        body?.error ??
          t(
            'communication_channels.profile.importHistory.flash.error',
            'Failed to queue history import.',
          ),
        'error',
      )
      return
    }
    flash(
      t(
        'communication_channels.profile.importHistory.flash.success',
        'History import queued — track progress in the top bar.',
      ),
      'success',
    )
    onQueued()
  }, [channel, sinceDays, maxMessages, contactEmails, submitting, t, onQueued, retryLastMutation, runMutation, importLimits])

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        void handleSubmit()
      }
    },
    [handleSubmit],
  )

  return (
    <Dialog open={channel !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>
            {t('communication_channels.profile.importHistory.title', 'Import channel history')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'communication_channels.profile.importHistory.description',
              'Pull older messages this channel never observed at connect-time. Filters narrow the search server-side.',
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1">
            <Label htmlFor="import-history-since">
              {t('communication_channels.profile.importHistory.fields.sinceDays', 'Look back (days)')}
            </Label>
            <Input
              id="import-history-since"
              type="number"
              min={1}
              max={importLimits.maxSinceDays}
              value={sinceDays}
              onChange={(e) => setSinceDays(e.target.value)}
              aria-invalid={Boolean(fieldErrors.sinceDays)}
            />
            {fieldErrors.sinceDays ? (
              <p className="text-xs text-status-error-text">{fieldErrors.sinceDays}</p>
            ) : null}
          </div>

          <div className="space-y-1">
            <Label htmlFor="import-history-emails">
              {t(
                'communication_channels.profile.importHistory.fields.contactEmails',
                'Filter by sender (optional)',
              )}
            </Label>
            <Textarea
              id="import-history-emails"
              rows={3}
              value={contactEmails}
              onChange={(e) => setContactEmails(e.target.value)}
              placeholder={t(
                'communication_channels.profile.importHistory.fields.contactEmailsPlaceholder',
                'alice@example.com, bob@example.com',
              )}
              aria-invalid={Boolean(fieldErrors.contactEmails)}
            />
            {fieldErrors.contactEmails ? (
              <p className="text-xs text-status-error-text">{fieldErrors.contactEmails}</p>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t(
                  'communication_channels.profile.importHistory.fields.contactEmailsHint',
                  'Leave empty to scan all senders in the window.',
                )}
              </p>
            )}
          </div>

          <div className="space-y-1">
            <Label htmlFor="import-history-max">
              {t('communication_channels.profile.importHistory.fields.maxMessages', 'Maximum messages')}
            </Label>
            <Input
              id="import-history-max"
              type="number"
              min={1}
              max={importLimits.maxMessages}
              value={maxMessages}
              onChange={(e) => setMaxMessages(e.target.value)}
              aria-invalid={Boolean(fieldErrors.maxMessages)}
            />
            {fieldErrors.maxMessages ? (
              <p className="text-xs text-status-error-text">{fieldErrors.maxMessages}</p>
            ) : null}
          </div>

          {fieldErrors.channelId ? (
            <Alert status="warning">
              <AlertDescription>{fieldErrors.channelId}</AlertDescription>
            </Alert>
          ) : null}
        </div>

        <DialogFooter>
          <span className="mr-auto text-xs text-muted-foreground">
            <KbdShortcut keys={['⌘', 'Enter']} />
          </span>
          <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
            {t('communication_channels.profile.importHistory.cancel', 'Cancel')}
          </Button>
          <Button type="button" onClick={() => void handleSubmit()} disabled={submitting}>
            {submitting
              ? t('communication_channels.profile.importHistory.submitting', 'Queueing…')
              : t('communication_channels.profile.importHistory.submit', 'Start import')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

type DisconnectChannelDialogProps = {
  channel: ChannelRow | null
  onClose: () => void
  onDisconnected: () => void
}

function DisconnectChannelDialog({
  channel,
  onClose,
  onDisconnected,
}: DisconnectChannelDialogProps): React.JSX.Element {
  const t = useT()
  const [submitting, setSubmitting] = React.useState(false)
  const removing = channel?.status === 'disconnected'
  const failureMessage = removing
    ? t('communication_channels.profile.remove.failed', 'Failed to remove channel.')
    : t('communication_channels.profile.actions.disconnectFailed', 'Failed to disconnect channel')
  const { runMutation, retryLastMutation } = useGuardedMutation<ChannelMutationContext>({
    contextId: DISCONNECT_MUTATION_CONTEXT_ID,
    blockedMessage: t('ui.forms.flash.saveBlocked', 'Save blocked by validation'),
  })

  React.useEffect(() => {
    if (channel) setSubmitting(false)
  }, [channel?.id])

  const handleConfirm = React.useCallback(async () => {
    if (!channel || submitting) return
    setSubmitting(true)
    let response
    try {
      response = await runMutation({
        // optimistic-lock-exempt: self-service connect/disconnect of the
        // signed-in operator's OWN communication channel (an integration link),
        // not a shared multi-editor record. Disconnect is a terminal action
        // keyed by channel id; there is no concurrent-edit lost-update window to
        // guard, and the row carries no client-surfaced `updatedAt` round-trip.
        operation: () => apiCall(
          `/api/communication_channels/channels/${encodeURIComponent(channel.id)}${removing ? '' : '/disconnect'}`,
          { method: removing ? 'DELETE' : 'POST' },
        ),
        context: {
          formId: DISCONNECT_MUTATION_CONTEXT_ID,
          resourceKind: 'communication_channels.channel',
          resourceId: channel.id,
          retryLastMutation,
        },
        mutationPayload: { action: removing ? 'remove' : 'disconnect' },
      })
    } catch (err) {
      setSubmitting(false)
      flash(
        err instanceof Error ? err.message : failureMessage,
        'error',
      )
      return
    }
    setSubmitting(false)
    if (!response.ok) {
      const body = response.result as { error?: string } | undefined
      flash(
        body?.error ?? failureMessage,
        'error',
      )
      return
    }
    flash(
      removing
        ? t('communication_channels.profile.remove.success', 'Channel removed.')
        : t('communication_channels.profile.actions.disconnectSuccess', 'Channel disconnected. You can reconnect it anytime.'),
      'success',
    )
    onDisconnected()
  }, [channel, failureMessage, removing, submitting, runMutation, retryLastMutation, t, onDisconnected])

  const handleKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        void handleConfirm()
      }
    },
    [handleConfirm],
  )

  return (
    <Dialog open={channel !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>
            {removing
              ? t('communication_channels.profile.remove.confirm', 'Remove channel')
              : t('communication_channels.profile.disconnect.title', 'Disconnect channel')}
          </DialogTitle>
          <DialogDescription>
            {removing
              ? t('communication_channels.profile.remove.description', 'Removing this channel takes its shared emails off your team’s timelines.')
              : t(
                  'communication_channels.profile.disconnect.description',
                  'This removes the connection and stops syncing. Emails already imported stay on your timelines. You can reconnect anytime, but mail received while disconnected may not be imported automatically.',
                )}
          </DialogDescription>
        </DialogHeader>

        {channel ? (
          <p className="text-sm font-medium">{channel.externalIdentifier ?? channel.displayName}</p>
        ) : null}

        <DialogFooter>
          <span className="mr-auto text-xs text-muted-foreground">
            <KbdShortcut keys={['⌘', 'Enter']} />
          </span>
          <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
            {t('communication_channels.profile.disconnect.cancel', 'Cancel')}
          </Button>
          <Button type="button" variant="destructive-solid" onClick={() => void handleConfirm()} disabled={submitting}>
            {removing
              ? submitting
                ? t('communication_channels.profile.remove.submitting', 'Removing…')
                : t('communication_channels.profile.remove.confirm', 'Remove channel')
              : submitting
                ? t('communication_channels.profile.disconnect.submitting', 'Disconnecting…')
                : t('communication_channels.profile.disconnect.confirm', 'Disconnect')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function mailboxSyncIssue(lastError: string | null, t: (key: string) => string): string {
  const reason = lastError ?? ''
  if (/api.*(?:is disabled|has not been used)/i.test(reason)) {
    return t('communication_channels.profile.syncIssue.apiDisabled')
  }
  if (/\btimed?\s*out\b|\btimeout\b/i.test(reason)) {
    return t('communication_channels.profile.syncIssue.timeout')
  }
  if (/rate.?limit|too many requests/i.test(reason)) {
    return t('communication_channels.profile.syncIssue.rateLimited')
  }
  if (/permission|insufficient.*scope|forbidden/i.test(reason)) {
    return t('communication_channels.profile.syncIssue.permission')
  }
  return t('communication_channels.profile.syncIssue.failed')
}

function statusTag(
  status: ChannelRow['status'],
  t: (key: string, fallback?: string) => string,
): React.ReactNode {
  switch (status) {
    case 'connected':
      return (
        <Tag variant="success" dot>
          {t('communication_channels.status.connected', 'Connected')}
        </Tag>
      )
    case 'requires_reauth':
      return (
        <Tag variant="warning" dot>
          {t('communication_channels.status.requiresReauth', 'Needs reconnection')}
        </Tag>
      )
    case 'error':
      return (
        <Tag variant="error" dot>
          {t('communication_channels.status.error', 'Error')}
        </Tag>
      )
    case 'disconnected':
      return <Tag variant="neutral">{t('communication_channels.status.disconnected', 'Disconnected')}</Tag>
    default:
      return <Tag variant="neutral">{status}</Tag>
  }
}
