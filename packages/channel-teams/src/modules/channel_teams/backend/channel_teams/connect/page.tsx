'use client'

import * as React from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { apiCall, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'

type LinkPreview = {
  linkId: string
  displayName: string | null
  expiresAt: string
  updatedAt: string
}

type PageState =
  | { kind: 'loading' }
  | { kind: 'missingToken' }
  | { kind: 'invalid' }
  | { kind: 'conflict' }
  | { kind: 'error' }
  | { kind: 'ready'; preview: LinkPreview }
  | { kind: 'success' }

const PROFILE_HREF = '/backend/profile/communication-channels'

export default function ConnectTeamsAccountPage() {
  const t = useT()
  const token = useSearchParams()?.get('token') ?? null
  const [state, setState] = React.useState<PageState>({ kind: 'loading' })
  const [confirming, setConfirming] = React.useState(false)
  const { runMutation, retryLastMutation } = useGuardedMutation({
    contextId: 'channel-teams-link-confirm',
    blockedMessage: t('channel_teams.connect.mutationBlocked', 'The change was blocked by validation.'),
  })
  const mutationContext = React.useMemo(
    () => ({ resourceKind: 'channel_teams.user_link', retryLastMutation }),
    [retryLastMutation],
  )

  const load = React.useCallback(async () => {
    if (!token) {
      setState({ kind: 'missingToken' })
      return
    }
    setState({ kind: 'loading' })
    const call = await apiCall<LinkPreview>(`/api/channel_teams/link?token=${encodeURIComponent(token)}`).catch(() => null)
    if (call?.ok && call.result) setState({ kind: 'ready', preview: call.result })
    else setState({ kind: call?.status === 404 ? 'invalid' : 'error' })
  }, [token])

  React.useEffect(() => {
    void load()
  }, [load])

  const preview = state.kind === 'ready' ? state.preview : null

  const confirmLink = React.useCallback(async () => {
    if (!preview || !token || confirming) return
    const failed = t('channel_teams.link.failed', 'Could not connect the Teams account. Try again.')
    setConfirming(true)
    try {
      const call = await runMutation({
        context: mutationContext,
        operation: () =>
          withScopedApiRequestHeaders(buildOptimisticLockHeader(preview.updatedAt), () =>
            apiCall<{ error?: string; code?: string }>('/api/channel_teams/link/confirm', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ token }),
            }),
          ),
      })
      if (call.ok) {
        flash(t('channel_teams.link.success', 'Microsoft Teams connected.'), 'success')
        setState({ kind: 'success' })
      } else if (call.status === 404) {
        setState({ kind: 'invalid' })
      } else if (call.status === 409 && call.result?.error === 'already_linked') {
        setState({ kind: 'conflict' })
      } else if (call.status === 409 && call.result?.code === 'integration_disabled') {
        flash(
          t(
            'channel_teams.api.errors.integrationDisabled',
            'Microsoft Teams is turned off for this organization. An administrator must enable the integration.',
          ),
          'error',
        )
      } else if (surfaceRecordConflict({ status: call.status, body: call.result }, t, { onRefresh: () => void load() })) {
        await load()
      } else {
        flash(failed, 'error')
      }
    } catch {
      flash(failed, 'error')
    } finally {
      setConfirming(false)
    }
  }, [confirming, load, mutationContext, preview, runMutation, t, token])

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
      event.preventDefault()
      void confirmLink()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [confirmLink])

  const profileLink = (label: string) => (
    <Button asChild variant="outline">
      <Link href={PROFILE_HREF}>{label}</Link>
    </Button>
  )
  const backLabel = t('channel_teams.link.back', 'Go to my communication channels')

  const renderBody = () => {
    switch (state.kind) {
      case 'loading':
        return <LoadingMessage label={t('channel_teams.link.loading', 'Checking the connect link…')} />
      case 'missingToken':
        return (
          <ErrorMessage
            label={t('channel_teams.link.missingToken', 'This address has no connect token. Open the link from your Teams chat again. If you just signed in, the same link still works until it expires.')}
            action={profileLink(backLabel)}
          />
        )
      case 'invalid':
        return (
          <ErrorMessage
            label={t('channel_teams.link.invalid', 'This connect link is invalid, expired or already used. Send any message to the bot in Teams to get a new one.')}
            action={profileLink(backLabel)}
          />
        )
      case 'conflict':
        return (
          <ErrorMessage
            label={t('channel_teams.link.alreadyLinked', 'This Teams account is already connected to another user. Disconnect it there first.')}
            action={profileLink(backLabel)}
          />
        )
      case 'error':
        return (
          <ErrorMessage
            label={t('channel_teams.link.loadFailed', 'Could not check the connect link.')}
            action={
              <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
                {t('channel_teams.connect.retry', 'Retry')}
              </Button>
            }
          />
        )
      case 'success':
        return (
          <div className="space-y-3" data-testid="teams-link-success">
            <p className="text-sm" role="status">
              {t('channel_teams.link.successDetail', 'Your Teams account is connected. You can close this page.')}
            </p>
            {profileLink(backLabel)}
          </div>
        )
      case 'ready': {
        const name = state.preview.displayName ?? t('channel_teams.link.unknownUser', 'Unknown Teams user')
        return (
          <div className="max-w-xl space-y-4" data-testid="teams-link-preview">
            <p className="text-sm">
              {t('channel_teams.link.question', 'Connect the Teams account below to your Open Mercato account?')}
            </p>
            <p className="text-lg font-semibold" data-testid="teams-link-display-name">{name}</p>
            <Alert status="warning">
              <AlertDescription>
                {t('channel_teams.link.warning', 'After you confirm, your own Open Mercato notifications are sent to this Teams account. Confirm only a link that you requested yourself in your own Teams chat.')}
              </AlertDescription>
            </Alert>
            <p className="text-xs text-muted-foreground">
              {t('channel_teams.link.expiresAt', 'The link expires at {time}.', {
                time: new Date(state.preview.expiresAt).toLocaleString(),
              })}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" disabled={confirming} onClick={() => void confirmLink()}>
                {t('channel_teams.link.confirm', 'Confirm connection')}
              </Button>
              {profileLink(t('channel_teams.link.cancel', 'Cancel'))}
            </div>
          </div>
        )
      }
    }
  }

  return (
    <Page>
      <PageHeader title={t('channel_teams.link.title', 'Connect Microsoft Teams')} />
      <PageBody>{renderBody()}</PageBody>
    </Page>
  )
}
