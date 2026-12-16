'use client'

import * as React from 'react'
import { RefreshCw, UploadCloud, Unplug } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { describeApiError, describePlanError, describeWarning } from './messages'
import { useElevenLabsMutation } from './useElevenLabsMutation'
import type { ApiErrorBody, ProvisioningDiff, ProvisionResponse } from './types'

type Props = {
  bindingId: string
  provisionedTools: Record<string, string>
  canManage: boolean
  onChanged?: () => void | Promise<void>
}

function DiffList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null
  return (
    <div className="space-y-1">
      <p className="text-sm font-medium">{title}</p>
      <ul className="flex flex-wrap gap-2">
        {items.map((item) => (
          <li key={item}>
            <code className="rounded-md border bg-muted px-2 py-0.5 text-xs">{item}</code>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** Renders a provisioning plan returned by the dry-run endpoint. */
export function ProvisioningDiffView({ diff }: { diff: ProvisioningDiff }) {
  const t = useT()
  const nothingToDo = diff.create.length === 0 && diff.update.length === 0 && diff.remove.length === 0
  return (
    <div className="space-y-3" data-testid="elevenlabs-provisioning-diff">
      {diff.errors.length > 0 ? (
        <Alert status="error">
          <AlertTitle>{t('elevenlabs.provisioning.blockedTitle', 'Provisioning is blocked')}</AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-1 pl-4">
              {diff.errors.map((entry) => (
                <li key={`${entry.code}:${entry.toolName ?? ''}`}>{describePlanError(entry, t)}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
      {diff.warnings.length > 0 ? (
        <Alert status="warning">
          <AlertDescription>
            <ul className="list-disc space-y-1 pl-4">
              {diff.warnings.map((code) => (
                <li key={code}>{describeWarning(code, t)}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}
      <DiffList title={t('elevenlabs.provisioning.create', 'Tools to create')} items={diff.create} />
      <DiffList title={t('elevenlabs.provisioning.update', 'Tools to update')} items={diff.update} />
      <DiffList title={t('elevenlabs.provisioning.remove', 'Tools to remove')} items={diff.remove} />
      {nothingToDo ? (
        <p className="text-sm text-muted-foreground">{t('elevenlabs.provisioning.noToolChanges', 'No tool changes.')}</p>
      ) : null}
      <ul className="space-y-1 text-sm">
        <li>
          {diff.enableAuth
            ? t('elevenlabs.provisioning.enableAuth', 'Require signed conversation tokens on the agent.')
            : t('elevenlabs.provisioning.authAlreadyOn', 'Signed conversation tokens are already required.')}
        </li>
        {diff.overridesToDisable.length > 0 ? (
          <li>
            {t('elevenlabs.provisioning.disableOverrides', 'Turn off caller overrides: {overrides}', {
              overrides: diff.overridesToDisable.join(', '),
            })}
          </li>
        ) : null}
        <li>
          {diff.webhook === 'create'
            ? t('elevenlabs.provisioning.webhookCreate', 'Create the post-call webhook and attach it to the agent.')
            : diff.webhook === 'reuse'
              ? t('elevenlabs.provisioning.webhookReuse', 'Attach the existing post-call webhook to the agent.')
              : t('elevenlabs.provisioning.webhookManual', 'Leave the post-call webhook as configured by hand in ElevenLabs.')}
        </li>
        {diff.keptForeignToolCount > 0 ? (
          <li>
            {t('elevenlabs.provisioning.foreignTools', '{count} tools not managed by Open Mercato stay on the agent.', {
              count: diff.keptForeignToolCount,
            })}
          </li>
        ) : null}
      </ul>
    </div>
  )
}

/**
 * Status of the tools Open Mercato pushed to the ElevenLabs agent, with a dry-run preview
 * before every provisioning run.
 */
export function ProvisioningPanel({ bindingId, provisionedTools, canManage, onChanged }: Props) {
  const t = useT()
  const { post } = useElevenLabsMutation('elevenlabs-provisioning')
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [diff, setDiff] = React.useState<ProvisioningDiff | null>(null)
  const [pending, setPending] = React.useState<'preview' | 'provision' | 'remove' | null>(null)
  const base = `/api/elevenlabs/bindings/${encodeURIComponent(bindingId)}`
  const provisionedNames = Object.keys(provisionedTools).sort((left, right) => left.localeCompare(right))

  const preview = React.useCallback(async () => {
    setPending('preview')
    try {
      const response = await post<ProvisionResponse & ApiErrorBody>(`${base}/provision-tools`, { dryRun: true }, { bindingId, dryRun: true })
      if (response.ok && response.result) {
        setDiff(response.result.diff)
        return
      }
      if (response.result?.diff) setDiff(response.result.diff)
      flash(describeApiError(response.result, t, 'elevenlabs.provisioning.previewFailed', 'Could not prepare the provisioning preview.'), 'error')
    } finally {
      setPending(null)
    }
  }, [base, bindingId, post, t])

  const provision = React.useCallback(async () => {
    setPending('provision')
    try {
      const response = await post<ProvisionResponse & ApiErrorBody>(`${base}/provision-tools`, { dryRun: false }, { bindingId, dryRun: false })
      if (!response.ok || !response.result) {
        if (response.result?.diff) setDiff(response.result.diff)
        flash(describeApiError(response.result, t, 'elevenlabs.provisioning.failed', 'Provisioning failed.'), 'error')
        return
      }
      setDiff(null)
      if (response.result.failedRemovals.length > 0) {
        flash(
          t('elevenlabs.provisioning.partial', 'Provisioned, but {count} old tools could not be removed from ElevenLabs.', {
            count: response.result.failedRemovals.length,
          }),
          'error',
        )
      } else {
        flash(t('elevenlabs.provisioning.done', 'Tools provisioned on the ElevenLabs agent.'), 'success')
      }
      await onChanged?.()
    } finally {
      setPending(null)
    }
  }, [base, bindingId, onChanged, post, t])

  const deprovision = React.useCallback(async () => {
    const confirmed = await confirm({
      title: t('elevenlabs.provisioning.removeConfirmTitle', 'Remove provisioned tools?'),
      text: t('elevenlabs.provisioning.removeConfirmText', 'Open Mercato tools are removed from the ElevenLabs agent and the post-call webhook is detached.'),
      confirmText: t('elevenlabs.provisioning.removeConfirmAction', 'Remove tools'),
      cancelText: t('elevenlabs.common.cancel', 'Cancel'),
      variant: 'destructive',
    })
    if (!confirmed) return
    setPending('remove')
    try {
      const response = await post<ProvisionResponse & ApiErrorBody>(`${base}/deprovision-tools`, {}, { bindingId })
      if (!response.ok) {
        flash(describeApiError(response.result, t, 'elevenlabs.provisioning.removeFailed', 'Could not remove the tools.'), 'error')
        return
      }
      setDiff(null)
      flash(t('elevenlabs.provisioning.removed', 'Provisioned tools removed.'), 'success')
      await onChanged?.()
    } finally {
      setPending(null)
    }
  }, [base, bindingId, confirm, onChanged, post, t])

  return (
    <div className="space-y-4" data-testid="elevenlabs-provisioning-panel">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge variant={provisionedNames.length > 0 ? 'success' : 'neutral'} dot>
          {provisionedNames.length > 0
            ? t('elevenlabs.provisioning.statusProvisioned', '{count} tools provisioned', { count: provisionedNames.length })
            : t('elevenlabs.provisioning.statusNone', 'Not provisioned')}
        </StatusBadge>
      </div>
      {provisionedNames.length > 0 ? (
        <ul className="space-y-1 text-sm">
          {provisionedNames.map((name) => (
            <li key={name} className="flex flex-wrap items-center gap-2">
              <code className="text-xs">{name}</code>
              <span className="text-muted-foreground">{provisionedTools[name]}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {canManage ? (
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => void preview()} disabled={pending !== null}>
            <RefreshCw className="size-4" />
            {t('elevenlabs.provisioning.preview', 'Preview changes')}
          </Button>
          {diff && diff.errors.length === 0 ? (
            <Button type="button" onClick={() => void provision()} disabled={pending !== null} data-testid="elevenlabs-provision-apply">
              <UploadCloud className="size-4" />
              {t('elevenlabs.provisioning.apply', 'Provision tools')}
            </Button>
          ) : null}
          {provisionedNames.length > 0 ? (
            <Button type="button" variant="destructive-outline" onClick={() => void deprovision()} disabled={pending !== null}>
              <Unplug className="size-4" />
              {t('elevenlabs.provisioning.removeAction', 'Remove tools')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {pending === 'preview' ? <LoadingMessage label={t('elevenlabs.provisioning.previewing', 'Preparing preview…')} /> : null}
      {diff ? <ProvisioningDiffView diff={diff} /> : null}
      {ConfirmDialogElement}
    </div>
  )
}

export default ProvisioningPanel
