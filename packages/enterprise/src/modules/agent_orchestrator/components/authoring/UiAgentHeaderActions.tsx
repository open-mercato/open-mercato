"use client"

import * as React from 'react'
import Link from 'next/link'
import { Archive, Pencil, Upload } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { apiCall, apiCallOrThrow, withScopedApiRequestHeaders } from '@open-mercato/ui/backend/utils/apiCall'
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { dismissRecordConflict, surfaceRecordConflict } from '@open-mercato/ui/backend/conflicts'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { flash } from '@open-mercato/ui/backend/FlashMessages'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { OPTIONAL_REQUEST_INIT } from '../optionalRequest'
import type { AgentDefinitionDetailDto } from './types'
import { AuthoringConfirmDialog, type AuthoringConfirmKind } from './AuthoringConfirmDialog'

type UiAgentHeaderActionsProps = {
  agentId: string
  onMutated: () => void
}

export function UiAgentHeaderActions({ agentId, onMutated }: UiAgentHeaderActionsProps) {
  const t = useT()
  const { payload: chromePayload } = useBackendChrome()
  const canAuthor = hasFeature(chromePayload?.grantedFeatures, 'agent_orchestrator.agents.author')
  const [detail, setDetail] = React.useState<AgentDefinitionDetailDto | null>(null)
  const [confirmKind, setConfirmKind] = React.useState<AuthoringConfirmKind | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [reloadKey, setReloadKey] = React.useState(0)

  const { runMutation, retryLastMutation } = useGuardedMutation<{ retryLastMutation: () => Promise<boolean> }>({
    contextId: 'agent_orchestrator.agents.detail.ui_actions',
    blockedMessage: t('agent_orchestrator.proposal.flash.blocked', 'Action blocked'),
  })

  React.useEffect(() => {
    if (!canAuthor) return
    let cancelled = false
    apiCall<AgentDefinitionDetailDto>(
      `/api/agent_orchestrator/agent-definitions/${encodeURIComponent(agentId)}`,
      OPTIONAL_REQUEST_INIT,
    )
      .then((res) => {
        if (cancelled) return
        if (res.ok && res.result) setDetail(res.result)
        else setDetail(null)
      })
      .catch(() => {
        if (!cancelled) setDetail(null)
      })
    return () => {
      cancelled = true
    }
  }, [agentId, canAuthor, reloadKey])

  if (!canAuthor) return null

  const handleConfirm = async (opts: { includeDraft: boolean }) => {
    if (busy || !confirmKind || !detail) return
    setBusy(true)
    try {
      if (confirmKind === 'publish' && detail.draft) {
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(buildOptimisticLockHeader(detail.draft!.updatedAt), () =>
              apiCallOrThrow(`/api/agent_orchestrator/agent-definitions/${encodeURIComponent(agentId)}/publish`, {
                method: 'POST',
              }),
            ),
          context: { retryLastMutation },
        })
        dismissRecordConflict()
        flash(t('agent_orchestrator.agentDetail.uiActions.published', 'Draft published'), 'success')
      } else if (confirmKind === 'archive' && detail.published) {
        await runMutation({
          operation: () =>
            withScopedApiRequestHeaders(buildOptimisticLockHeader(detail.published!.updatedAt), () =>
              apiCallOrThrow(`/api/agent_orchestrator/agent-definitions/${encodeURIComponent(agentId)}/archive`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ includeDraft: opts.includeDraft }),
              }),
            ),
          context: { retryLastMutation },
        })
        dismissRecordConflict()
        flash(t('agent_orchestrator.agentDetail.uiActions.archived', 'Agent archived'), 'success')
      }
      setConfirmKind(null)
      setReloadKey((k) => k + 1)
      onMutated()
    } catch (err) {
      setConfirmKind(null)
      if (
        surfaceRecordConflict(err, t, {
          onRefresh: () => {
            setReloadKey((k) => k + 1)
            onMutated()
          },
        })
      ) {
        setReloadKey((k) => k + 1)
        onMutated()
        return
      }
      flash(err instanceof Error ? err.message : t('agent_orchestrator.authoring.errors.actionFailed', 'Action failed'), 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="ui-agent-header-actions">
      <Button asChild variant="outline" size="sm">
        <Link href={`/backend/agents/${encodeURIComponent(agentId)}/edit`}>
          <Pencil className="mr-1.5 size-4" />
          {t('agent_orchestrator.agentDetail.uiActions.edit', 'Edit')}
        </Link>
      </Button>
      {detail?.draft ? (
        <Button type="button" size="sm" disabled={busy} onClick={() => setConfirmKind('publish')}>
          <Upload className="mr-1.5 size-4" />
          {t('agent_orchestrator.agentDetail.uiActions.publishDraft', 'Publish draft')}
        </Button>
      ) : null}
      {detail?.published ? (
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirmKind('archive')}>
          <Archive className="mr-1.5 size-4" />
          {t('agent_orchestrator.agentDetail.uiActions.archive', 'Archive')}
        </Button>
      ) : null}
      {confirmKind ? (
        <AuthoringConfirmDialog
          open={confirmKind !== null}
          kind={confirmKind}
          agentId={agentId}
          version={detail?.draft?.version}
          hasDraft={Boolean(detail?.draft)}
          busy={busy}
          onOpenChange={(open) => {
            if (!open) setConfirmKind(null)
          }}
          onConfirm={handleConfirm}
        />
      ) : null}
    </div>
  )
}
