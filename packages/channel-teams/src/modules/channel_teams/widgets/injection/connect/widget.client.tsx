'use client'

import * as React from 'react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@open-mercato/ui/primitives/dialog'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'

type LinkStatus = 'none' | 'pending' | 'active' | 'blocked' | 'uninstalled'

type TeamsConnection = {
  configured: boolean
  enabled: boolean
  status: LinkStatus
  linkId: string | null
  displayName: string | null
  linkedAt: string | null
  updatedAt: string | null
  botChatUrl: string | null
}

type LoadState = { kind: 'loading' } | { kind: 'error' } | { kind: 'ready'; connection: TeamsConnection }

const ENDPOINT = '/api/channel_teams/me'

const STATUS_BADGES: Record<LinkStatus, { variant: StatusBadgeVariant; key: string; fallback: string }> = {
  none: { variant: 'neutral', key: 'channel_teams.connect.status.none', fallback: 'Not connected' },
  pending: { variant: 'info', key: 'channel_teams.connect.status.pending', fallback: 'Waiting for confirmation' },
  active: { variant: 'success', key: 'channel_teams.connect.status.active', fallback: 'Connected' },
  blocked: { variant: 'warning', key: 'channel_teams.connect.status.blocked', fallback: 'Blocked' },
  uninstalled: { variant: 'warning', key: 'channel_teams.connect.status.uninstalled', fallback: 'App removed' },
}

export default function ConnectTeamsWidget(
  _props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>,
) {
  const t = useT()
  const [open, setOpen] = React.useState(false)
  const [state, setState] = React.useState<LoadState>({ kind: 'loading' })
  const [busy, setBusy] = React.useState(false)
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: 'channel-teams-connection',
    blockedMessage: t('channel_teams.connect.mutationBlocked', 'The change was blocked by validation.'),
  })
  const mutationContext = React.useMemo(
    () => ({ resourceKind: 'channel_teams.user_link', retryLastMutation }),
    [retryLastMutation],
  )

  const load = React.useCallback(async () => {
    const call = await apiCall<TeamsConnection>(ENDPOINT).catch(() => null)
    setState(call?.ok && call.result ? { kind: 'ready', connection: call.result } : { kind: 'error' })
  }, [])

  const openDialog = React.useCallback(() => {
    setState({ kind: 'loading' })
    setOpen(true)
    void load()
  }, [load])

  const connection = state.kind === 'ready' ? state.connection : null
  const canSendTest = connection?.enabled === true && connection.status === 'active'

  const sendTest = React.useCallback(async () => {
    const failed = t('channel_teams.connect.testFailed', 'The test message could not be sent.')
    setBusy(true)
    try {
      const call = await runMutation({
        context: mutationContext,
        operation: () => apiCall<{ ok?: boolean; error?: string }>(`${ENDPOINT}/test`, { method: 'POST' }),
      })
      if (call.ok) flash(t('channel_teams.connect.testSent', 'Test message sent. Check your Teams chat.'), 'success')
      else flash(call.result?.error ?? failed, 'error')
    } catch {
      flash(failed, 'error')
    } finally {
      await load()
      setBusy(false)
    }
  }, [load, mutationContext, runMutation, t])

  const disconnect = React.useCallback(async () => {
    if (!connection) return
    const confirmed = await confirm({
      title: t('channel_teams.connect.disconnectTitle', 'Disconnect Microsoft Teams?'),
      text: t('channel_teams.connect.disconnectConfirm', 'You will stop receiving notifications in Teams.'),
      confirmText: t('channel_teams.connect.disconnect', 'Disconnect'),
      variant: 'destructive',
    })
    if (!confirmed) return
    const failed = t('channel_teams.connect.disconnectFailed', 'Could not disconnect Microsoft Teams.')
    setBusy(true)
    try {
      await runMutation({
        context: mutationContext,
        operation: () =>
          withScopedApiRequestHeaders(buildOptimisticLockHeader(connection.updatedAt), () =>
            apiCallOrThrow(ENDPOINT, { method: 'DELETE' }, { errorMessage: failed }),
          ),
      })
      flash(t('channel_teams.connect.disconnected', 'Microsoft Teams disconnected.'), 'success')
    } catch (error) {
      if (!surfaceRecordConflict(error, t, { onRefresh: () => void load() })) {
        flash(error instanceof Error && error.message ? error.message : failed, 'error')
      }
    } finally {
      await load()
      setBusy(false)
    }
  }, [confirm, connection, load, mutationContext, runMutation, t])

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
    // The confirm dialog is portalled out of this element but its React events still bubble here.
    if (!event.currentTarget.contains(event.target as Node) || busy) return
    event.preventDefault()
    if (canSendTest) void sendTest()
    else void load()
  }

  const howTo = (url: string | null) => (
    <div className="space-y-3">
      <ol className="list-decimal space-y-1 pl-5 text-sm">
        <li>{t('channel_teams.connect.howTo.install', 'Ask your administrator to install the app in Microsoft Teams, if you do not see it yet.')}</li>
        <li>{t('channel_teams.connect.howTo.openChat', 'Open the chat with the bot in Teams.')}</li>
        <li>{t('channel_teams.connect.howTo.sendMessage', 'Send any message. The bot replies with a one-time connect link.')}</li>
        <li>{t('channel_teams.connect.howTo.confirm', 'Open the link and confirm the connection.')}</li>
      </ol>
      {url ? (
        <Button asChild variant="outline">
          <a href={url} target="_blank" rel="noopener noreferrer">
            {t('channel_teams.connect.openChat', 'Open chat with the bot')}
          </a>
        </Button>
      ) : null}
    </div>
  )

  const renderBody = () => {
    if (state.kind === 'loading') {
      return <LoadingMessage label={t('channel_teams.connect.loading', 'Loading Teams connection…')} />
    }
    if (state.kind === 'error') {
      return (
        <ErrorMessage
          label={t('channel_teams.connect.loadFailed', 'Could not load your Teams connection.')}
          action={
            <Button type="button" variant="outline" size="sm" onClick={() => { setState({ kind: 'loading' }); void load() }}>
              {t('channel_teams.connect.retry', 'Retry')}
            </Button>
          }
        />
      )
    }
    const { configured, enabled, status, displayName, botChatUrl } = state.connection
    if (!configured) {
      return (
        <p className="text-sm text-muted-foreground" data-testid="teams-connection-not-configured">
          {t('channel_teams.connect.notConfigured', 'Microsoft Teams is not set up for your organization yet. Ask your administrator.')}
        </p>
      )
    }
    const badge = STATUS_BADGES[status]
    return (
      <div className="space-y-3" data-testid={`teams-connection-${status}`}>
        <StatusBadge variant={badge.variant} dot>{t(badge.key, badge.fallback)}</StatusBadge>
        {enabled ? null : (
          <p className="text-sm text-muted-foreground" data-testid="teams-connection-disabled">
            {t('channel_teams.connect.disabled', 'Microsoft Teams is turned off for your organization, so no notifications are delivered there. Ask your administrator to enable it.')}
          </p>
        )}
        {status === 'active' && enabled ? (
          <p className="text-sm">
            {t('channel_teams.connect.connectedAs', 'Notifications are delivered to {name}.', {
              name: displayName ?? t('channel_teams.link.unknownUser', 'Unknown Teams user'),
            })}
          </p>
        ) : null}
        {status === 'pending' ? (
          <p className="text-sm">
            {t('channel_teams.connect.pending', 'The connection is not confirmed yet. Open the latest link the bot sent you.')}
          </p>
        ) : null}
        {status === 'blocked' || status === 'uninstalled' ? (
          <Alert status="warning">
            <AlertDescription>
              {status === 'blocked'
                ? t('channel_teams.connect.blocked', 'Teams blocked messages from the bot. Unblock or re-add the app in Teams, then reconnect.')
                : t('channel_teams.connect.uninstalled', 'The app was removed from your Teams. Add it again, then reconnect.')}
            </AlertDescription>
          </Alert>
        ) : null}
        {status === 'active' || !enabled ? null : howTo(botChatUrl)}
      </div>
    )
  }

  return (
    <>
      <Button type="button" variant="outline" onClick={openDialog}>
        {t('channel_teams.connect.button', 'Connect Microsoft Teams')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent onKeyDown={onKeyDown}>
          <DialogHeader>
            <DialogTitle>{t('channel_teams.connect.title', 'Microsoft Teams notifications')}</DialogTitle>
            <DialogDescription>
              {t('channel_teams.connect.description', 'Receive your Open Mercato notifications as Teams chat messages.')}
            </DialogDescription>
          </DialogHeader>
          {renderBody()}
          {connection ? (
            <DialogFooter>
              {connection.status !== 'none' ? (
                <Button type="button" variant="destructive-outline" disabled={busy} onClick={() => void disconnect()}>
                  {t('channel_teams.connect.disconnect', 'Disconnect')}
                </Button>
              ) : null}
              <Button type="button" variant="outline" disabled={busy} onClick={() => void load()}>
                {t('channel_teams.connect.refresh', 'Refresh status')}
              </Button>
              {canSendTest ? (
                <Button type="button" disabled={busy} onClick={() => void sendTest()}>
                  {t('channel_teams.connect.sendTest', 'Send test')}
                </Button>
              ) : null}
            </DialogFooter>
          ) : null}
          {ConfirmDialogElement}
        </DialogContent>
      </Dialog>
    </>
  )
}
