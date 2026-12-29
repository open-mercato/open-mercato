'use client'

import * as React from 'react'
import Link from 'next/link'
import { KeyRound, Webhook } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { Alert, AlertDescription } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { describeApiError } from './messages'
import { useElevenLabsMutation } from './useElevenLabsMutation'
import type { ApiErrorBody, StatusResponse } from './types'

type Props = {
  status: StatusResponse
  canManage: boolean
  onChanged: () => void | Promise<void>
}

function StatusRow({ label, ok, okLabel, missingLabel }: { label: string; ok: boolean; okLabel: string; missingLabel: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-sm">{label}</span>
      <StatusBadge variant={ok ? 'success' : 'warning'} dot>
        {ok ? okLabel : missingLabel}
      </StatusBadge>
    </div>
  )
}

/** Shows which ElevenLabs secrets exist (never their values) and generates the OM-managed ones. */
export function ConfigurationPanel({ status, canManage, onChanged }: Props) {
  const t = useT()
  const { post } = useElevenLabsMutation('elevenlabs-configuration')
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [pending, setPending] = React.useState(false)
  const configured = t('elevenlabs.config.configured', 'Configured')
  const missing = t('elevenlabs.config.missing', 'Missing')

  const generateToolSecret = React.useCallback(async () => {
    if (status.toolSecretConfigured) {
      const confirmed = await confirm({
        title: t('elevenlabs.config.rotateConfirmTitle', 'Rotate the tool secret?'),
        text: t('elevenlabs.config.rotateConfirmText', 'The previous secret keeps working for 24 hours. Re-provision every agent so it sends the new one.'),
        confirmText: t('elevenlabs.config.rotateConfirmAction', 'Rotate'),
        cancelText: t('elevenlabs.common.cancel', 'Cancel'),
      })
      if (!confirmed) return
    }
    setPending(true)
    try {
      const response = await post<{ ok: boolean; rotated: boolean } & ApiErrorBody>('/api/elevenlabs/credentials/tool-secret', {})
      if (!response.ok) {
        flash(describeApiError(response.result, t, 'elevenlabs.config.toolSecretFailed', 'Could not generate the tool secret.'), 'error')
        return
      }
      flash(
        response.result?.rotated
          ? t('elevenlabs.config.toolSecretRotated', 'Tool secret rotated. Re-provision your agents.')
          : t('elevenlabs.config.toolSecretGenerated', 'Tool secret generated.'),
        'success',
      )
      await onChanged()
    } finally {
      setPending(false)
    }
  }, [confirm, onChanged, post, status.toolSecretConfigured, t])

  const createWebhook = React.useCallback(async () => {
    setPending(true)
    try {
      const response = await post<{ ok: boolean; created: boolean } & ApiErrorBody>('/api/elevenlabs/credentials/post-call-webhook', {})
      if (!response.ok) {
        flash(describeApiError(response.result, t, 'elevenlabs.config.webhookFailed', 'Could not create the post-call webhook.'), 'error')
        return
      }
      flash(
        response.result?.created
          ? t('elevenlabs.config.webhookCreated', 'Post-call webhook created in ElevenLabs.')
          : t('elevenlabs.config.webhookExists', 'The post-call webhook already exists.'),
        'success',
      )
      await onChanged()
    } finally {
      setPending(false)
    }
  }, [onChanged, post, t])

  return (
    <div className="space-y-3" data-testid="elevenlabs-configuration-panel">
      {!status.integrationEnabled ? (
        <Alert status="warning">
          <AlertDescription>{t('elevenlabs.errors.integrationDisabled', 'Enable the ElevenLabs integration first.')}</AlertDescription>
        </Alert>
      ) : null}
      <StatusRow label={t('elevenlabs.config.apiKey', 'API key')} ok={status.apiKeyConfigured} okLabel={configured} missingLabel={missing} />
      <StatusRow label={t('elevenlabs.config.toolSecret', 'Tool secret')} ok={status.toolSecretConfigured} okLabel={configured} missingLabel={missing} />
      <StatusRow
        label={t('elevenlabs.config.postCallWebhook', 'Post-call webhook')}
        ok={status.postCallWebhookSecretConfigured}
        okLabel={status.postCallWebhookManagedByOm ? t('elevenlabs.config.managedByOm', 'Managed by Open Mercato') : t('elevenlabs.config.manual', 'Configured by hand')}
        missingLabel={missing}
      />
      <div className="space-y-1">
        <p className="text-sm">{t('elevenlabs.config.webhookUrl', 'Post-call webhook URL')}</p>
        {status.postCallWebhookUrl ? (
          <code className="block break-all rounded-md border bg-muted px-2 py-1 text-xs" data-testid="elevenlabs-webhook-url">
            {status.postCallWebhookUrl}
          </code>
        ) : (
          <p className="text-sm text-muted-foreground">
            {status.publicBaseUrl
              ? t('elevenlabs.config.webhookUrlNeedsKey', 'Add the API key to see the webhook URL.')
              : t('elevenlabs.errors.publicUrlMissing', 'Set OM_ELEVENLABS_PUBLIC_BASE_URL (or APP_URL) so ElevenLabs can reach Open Mercato.')}
          </p>
        )}
      </div>
      {!status.writesEnabled ? (
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <span>
            {t('elevenlabs.config.writesInactive', 'Write tools stay inactive until mutations are enabled for external runtimes.')}
          </span>
          <Button asChild variant="link" size="sm" className="h-auto p-0">
            <Link href="/backend/config/ai-assistant/mcp-tools">
              {t('elevenlabs.config.manageMcpTools', 'Configure in MCP Tools')}
            </Link>
          </Button>
        </div>
      ) : null}
      {canManage ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => void generateToolSecret()} disabled={pending || !status.integrationEnabled}>
            <KeyRound className="size-4" />
            {status.toolSecretConfigured
              ? t('elevenlabs.config.rotateToolSecret', 'Rotate tool secret')
              : t('elevenlabs.config.generateToolSecret', 'Generate tool secret')}
          </Button>
          {!status.postCallWebhookSecretConfigured ? (
            <Button
              type="button"
              variant="outline"
              onClick={() => void createWebhook()}
              disabled={pending || !status.integrationEnabled || !status.apiKeyConfigured || !status.publicBaseUrl}
            >
              <Webhook className="size-4" />
              {t('elevenlabs.config.createWebhook', 'Create post-call webhook')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {ConfirmDialogElement}
    </div>
  )
}

export default ConfigurationPanel
