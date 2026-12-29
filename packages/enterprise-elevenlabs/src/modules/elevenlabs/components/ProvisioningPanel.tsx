'use client'

import * as React from 'react'
import { RefreshCw, UploadCloud, Unplug } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { LoadingMessage } from '@open-mercato/ui/backend/detail'
import { withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { Alert, AlertDescription, AlertTitle } from '@open-mercato/ui/primitives/alert'
import { Button } from '@open-mercato/ui/primitives/button'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { describeApiError, describePlanError, describeWarning } from './messages'
import { useElevenLabsMutation } from './useElevenLabsMutation'
import type { ApiErrorBody, ProvisioningDiff, ProvisionResponse } from './types'

type Props = {
  bindingId: string
  provisionedTools: Record<string, string>
  pendingToolRemovals?: string[]
  bindingUpdatedAt?: string | null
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
  const retryRemovals = diff.retryRemovals ?? []
  const nothingToDo = diff.create.length === 0 && diff.update.length === 0 && diff.remove.length === 0 && retryRemovals.length === 0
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
      <DiffList title={t('elevenlabs.provisioning.retryRemovals', 'Earlier failed deletions to retry')} items={retryRemovals} />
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
 * before every provisioning run. Every action carries the binding version, so a stale page gets
 * the shared record-conflict bar instead of overwriting a newer provisioning state.
 */
export function ProvisioningPanel({ bindingId, provisionedTools, pendingToolRemovals = [], bindingUpdatedAt, canManage, onChanged }: Props) {
  const t = useT()
  const { post } = useElevenLabsMutation('elevenlabs-provisioning')
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const [diff, setDiff] = React.useState<ProvisioningDiff | null>(null)
  const [pending, setPending] = React.useState<'preview' | 'provision' | 'remove' | null>(null)
  const base = `/api/elevenlabs/bindings/${encodeURIComponent(bindingId)}`
  const provisionedNames = Object.keys(provisionedTools).sort((left, right) => left.localeCompare(right))
  const hasPendingRemovals = pendingToolRemovals.length > 0

  React.useEffect(() => {
    setDiff(null)
  }, [bindingUpdatedAt])

  const send = React.useCallback(
    async (url: string, body: Record<string, unknown>, payload: Record<string, unknown>) => {
      const response = await withScopedApiRequestHeaders(buildOptimisticLockHeader(bindingUpdatedAt), () =>
        post<ProvisionResponse & ApiErrorBody>(url, body, payload),
      )
      const conflict = !response.ok && surfaceRecordConflict({ status: response.status, body: response.result }, t, {
        onRefresh: onChanged ? () => { void onChanged() } : null,
      })
      return { response, conflict }
    },
    [bindingUpdatedAt, onChanged, post, t],
  )

  const preview = React.useCallback(async () => {
    setPending('preview')
    try {
      const { response, conflict } = await send(`${base}/provision-tools`, { dryRun: true }, { bindingId, dryRun: true })
      if (response.ok && response.result) {
        setDiff(response.result.diff)
        return
      }
      if (conflict) return
      if (response.result?.diff) setDiff(response.result.diff)
      flash(describeApiError(response.result, t, 'elevenlabs.provisioning.previewFailed', 'Could not prepare the provisioning preview.'), 'error')
    } finally {
      setPending(null)
    }
  }, [base, bindingId, send, t])

  const provision = React.useCallback(async () => {
    setPending('provision')
    try {
      const { response, conflict } = await send(`${base}/provision-tools`, { dryRun: false }, { bindingId, dryRun: false })
      if (conflict) {
        setDiff(null)
        return
      }
      if (!response.ok || !response.result) {
        if (response.result?.diff) setDiff(response.result.diff)
        flash(describeApiError(response.result, t, 'elevenlabs.provisioning.failed', 'Provisioning failed.'), 'error')
        return
      }
      setDiff(null)
      if (response.result.failedRemovals.length > 0) {
        flash(
          t('elevenlabs.provisioning.partial', 'Provisioned, but {count} old tools could not be removed from ElevenLabs. Their deletion is retried on the next run.', {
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
  }, [base, bindingId, onChanged, send, t])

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
      const { response, conflict } = await send(`${base}/deprovision-tools`, {}, { bindingId })
      if (conflict) return
      if (!response.ok) {
        flash(describeApiError(response.result, t, 'elevenlabs.provisioning.removeFailed', 'Could not remove the tools.'), 'error')
        return
      }
      setDiff(null)
      const failedCount = response.result?.failedRemovals?.length ?? 0
      if (failedCount > 0) {
        flash(
          t('elevenlabs.provisioning.removePartial', 'Tools detached, but {count} could not be deleted from ElevenLabs. Retry the removal later.', {
            count: failedCount,
          }),
          'error',
        )
      } else {
        flash(t('elevenlabs.provisioning.removed', 'Provisioned tools removed.'), 'success')
      }
      await onChanged?.()
    } finally {
      setPending(null)
    }
  }, [base, bindingId, confirm, onChanged, send, t])

  return (
    <div className="space-y-4" data-testid="elevenlabs-provisioning-panel">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge variant={provisionedNames.length > 0 ? 'success' : 'neutral'} dot>
          {provisionedNames.length > 0
            ? t('elevenlabs.provisioning.statusProvisioned', '{count} tools provisioned', { count: provisionedNames.length })
            : t('elevenlabs.provisioning.statusNone', 'Not provisioned')}
        </StatusBadge>
      </div>
      {hasPendingRemovals ? (
        <Alert status="warning" data-testid="elevenlabs-pending-removals">
          <AlertTitle>{t('elevenlabs.provisioning.pendingRemovalsTitle', 'Some tools could not be deleted from ElevenLabs')}</AlertTitle>
          <AlertDescription>
            {t('elevenlabs.provisioning.pendingRemovalsText', '{count} tools are detached from the agent but still exist in ElevenLabs. They are deleted again on the next provisioning or removal.', {
              count: pendingToolRemovals.length,
            })}
          </AlertDescription>
        </Alert>
      ) : null}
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
          {provisionedNames.length > 0 || hasPendingRemovals ? (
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
