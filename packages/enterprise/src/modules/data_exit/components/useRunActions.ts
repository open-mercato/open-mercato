'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { apiCallOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { useConfirmDialog } from '@open-mercato/ui/backend/confirm-dialog'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'

export function useRunActions(contextId: string, onChanged: () => void) {
  const t = useT()
  const { confirm, ConfirmDialogElement } = useConfirmDialog()
  const { runMutation, retryLastMutation } = useGuardedMutation<Record<string, unknown>>({ contextId })

  const transition = React.useCallback(
    async (runId: string, action: 'cancel' | 'resume') => {
      const fallback =
        action === 'cancel'
          ? t('data_exit.actions.cancelFailed', 'Could not cancel the data exit.')
          : t('data_exit.actions.resumeFailed', 'Could not resume the data exit.')
      try {
        await runMutation({
          operation: () =>
            apiCallOrThrow(`/api/data_exit/runs/${encodeURIComponent(runId)}/${action}`, { method: 'POST' }, { errorMessage: fallback }),
          mutationPayload: { id: runId, action },
          context: { retryLastMutation },
        })
      } catch (error) {
        flash(error instanceof Error && error.message ? error.message : fallback, 'error')
        return
      }
      flash(
        action === 'cancel'
          ? t('data_exit.actions.cancelRequested', 'Cancellation requested.')
          : t('data_exit.actions.resumed', 'The data exit was queued to resume.'),
        'success',
      )
      onChanged()
    },
    [onChanged, retryLastMutation, runMutation, t],
  )

  const cancelRun = React.useCallback(
    async (runId: string) => {
      const confirmed = await confirm({
        title: t('data_exit.actions.cancelTitle', 'Cancel this data exit?'),
        text: t('data_exit.actions.cancelText', 'Archive parts already sealed stay downloadable until they expire. You can resume the data exit later.'),
        confirmText: t('data_exit.actions.cancel', 'Cancel data exit'),
        variant: 'destructive',
      })
      if (confirmed) await transition(runId, 'cancel')
    },
    [confirm, t, transition],
  )

  const resumeRun = React.useCallback((runId: string) => transition(runId, 'resume'), [transition])

  return { cancelRun, resumeRun, ConfirmDialogElement }
}
