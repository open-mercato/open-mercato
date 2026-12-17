'use client'

import * as React from 'react'
import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ErrorMessage, LoadingMessage } from '@open-mercato/ui/backend/detail'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { readJsonSafe } from '@open-mercato/ui/backend/utils/serverErrors'
import { Button } from '@open-mercato/ui/primitives/button'
import { Input } from '@open-mercato/ui/primitives/input'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'

type TeamsSetup = {
  configured: boolean
  enabled: boolean
  messagingEndpoint: string
  appPackageFileName: string
  links: { active: number; pending: number; blocked: number }
}

type LoadState = { kind: 'loading' } | { kind: 'error'; message: string | null } | { kind: 'ready'; setup: TeamsSetup }

export default function TeamsSetupWidget(
  _props: InjectionWidgetComponentProps<Record<string, unknown>, Record<string, unknown>>,
) {
  const t = useT()
  const endpointId = React.useId()
  const [state, setState] = React.useState<LoadState>({ kind: 'loading' })
  const [downloading, setDownloading] = React.useState(false)

  const load = React.useCallback(async () => {
    const call = await apiCall<TeamsSetup & { error?: string }>('/api/channel_teams/setup').catch(() => null)
    setState(
      call?.ok && call.result
        ? { kind: 'ready', setup: call.result }
        : { kind: 'error', message: call?.result?.error ?? null },
    )
  }, [])

  React.useEffect(() => {
    void load()
  }, [load])

  const reload = () => {
    setState({ kind: 'loading' })
    void load()
  }

  const copyEndpoint = async (endpoint: string) => {
    try {
      await navigator.clipboard.writeText(endpoint)
      flash(t('channel_teams.integration.setup.copied', 'Messaging endpoint copied.'), 'success')
    } catch {
      flash(t('channel_teams.integration.setup.copyFailed', 'Could not copy. Select the address and copy it manually.'), 'error')
    }
  }

  const downloadPackage = async (fileName: string) => {
    const failed = t('channel_teams.integration.setup.downloadFailed', 'Could not download the Teams app package.')
    setDownloading(true)
    try {
      const call = await apiCall<Blob>('/api/channel_teams/app-package', undefined, {
        parse: async (response) => (response.ok ? response.blob() : null),
      })
      if (!call.ok || !call.result) {
        const body = await readJsonSafe<{ error?: string }>(call.response, null)
        flash(body?.error ?? failed, 'error')
        return
      }
      const url = URL.createObjectURL(call.result)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = fileName
      anchor.click()
      URL.revokeObjectURL(url)
    } catch {
      flash(failed, 'error')
    } finally {
      setDownloading(false)
    }
  }

  if (state.kind === 'loading') {
    return <LoadingMessage label={t('channel_teams.integration.setup.loading', 'Loading Teams setup…')} />
  }
  if (state.kind === 'error') {
    return (
      <ErrorMessage
        label={state.message ?? t('channel_teams.integration.setup.loadFailed', 'Could not load the Teams setup details.')}
        action={
          <Button type="button" variant="outline" size="sm" onClick={reload}>
            {t('channel_teams.connect.retry', 'Retry')}
          </Button>
        }
      />
    )
  }

  const { configured, enabled, messagingEndpoint, appPackageFileName, links } = state.setup
  const counters = [
    { id: 'active', variant: 'success' as const, label: t('channel_teams.integration.setup.links.active', 'Connected'), value: links.active },
    { id: 'pending', variant: 'info' as const, label: t('channel_teams.integration.setup.links.pending', 'Pending'), value: links.pending },
    { id: 'blocked', variant: 'warning' as const, label: t('channel_teams.integration.setup.links.blocked', 'Blocked'), value: links.blocked },
  ]

  return (
    <div className="space-y-4" data-testid="teams-setup">
      <div className="space-y-1">
        <label htmlFor={endpointId} className="text-sm font-medium">
          {t('channel_teams.integration.setup.messagingEndpoint', 'Messaging endpoint')}
        </label>
        <div className="flex gap-2">
          <Input id={endpointId} readOnly value={messagingEndpoint} data-testid="teams-setup-endpoint" />
          <Button type="button" variant="outline" onClick={() => void copyEndpoint(messagingEndpoint)}>
            {t('channel_teams.integration.setup.copy', 'Copy')}
          </Button>
        </div>
      </div>
      <ol className="list-decimal space-y-1 pl-5 text-sm">
        <li>{t('channel_teams.integration.setup.steps.registerBot', 'Register a single-tenant Azure Bot and save its credentials on this page.')}</li>
        <li>{t('channel_teams.integration.setup.steps.endpoint', 'Set the messaging endpoint of the bot to the address above.')}</li>
        <li>{t('channel_teams.integration.setup.steps.teamsChannel', 'Enable the Microsoft Teams channel on the bot.')}</li>
        <li>{t('channel_teams.integration.setup.steps.download', 'Download the Teams app package.')}</li>
        <li>{t('channel_teams.integration.setup.steps.upload', 'Upload it in the Teams admin center to your organization app catalog.')}</li>
        <li>{t('channel_teams.integration.setup.steps.enableIntegration', 'Turn on the integration on this page. While it is off the bot rejects messages and nothing is delivered.')}</li>
        <li>{t('channel_teams.integration.setup.steps.enableTypes', 'Enable the Teams channel for each notification type in Settings → Notification Delivery.')}</li>
      </ol>
      {configured && !enabled ? (
        <Alert status="warning" data-testid="teams-setup-disabled">
          <AlertDescription>
            {t(
              'channel_teams.integration.setup.disabled',
              'The integration is turned off. The bot rejects messages, users cannot connect or send a test, and no notifications are delivered until you enable it.',
            )}
          </AlertDescription>
        </Alert>
      ) : null}
      {configured ? null : (
        <p className="text-sm text-muted-foreground">
          {t('channel_teams.integration.setup.notConfigured', 'Save the bot credentials first, then refresh to download the package.')}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={!configured || downloading} onClick={() => void downloadPackage(appPackageFileName)}>
          {t('channel_teams.integration.setup.download', 'Download app package')}
        </Button>
        <Button type="button" variant="outline" onClick={reload}>
          {t('channel_teams.connect.refresh', 'Refresh status')}
        </Button>
      </div>
      <dl className="flex flex-wrap gap-4">
        {counters.map((counter) => (
          <div key={counter.id} className="flex items-center gap-2">
            <dt>
              <StatusBadge variant={counter.variant} dot>{counter.label}</StatusBadge>
            </dt>
            <dd className="text-sm font-medium" data-testid={`teams-setup-links-${counter.id}`}>{counter.value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}
