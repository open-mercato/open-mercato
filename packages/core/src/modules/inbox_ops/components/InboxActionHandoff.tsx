'use client'

import * as React from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { ErrorMessage, LoadingMessage, RecordNotFoundState } from '@open-mercato/ui/backend/detail'
import { useGuardedMutation } from '@open-mercato/ui/backend/injection/useGuardedMutation'
import { useModuleEnabled } from '@open-mercato/ui/backend/modules/useModuleEnabled'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Button } from '@open-mercato/ui/primitives/button'
import type { ActionDetail } from './proposals/types'

type Kind = 'order' | 'quote' | 'product'
type Source = { proposalId: string; actionId: string; kind: Kind }
type Draft = ActionDetail & { updatedAt: string; organizationId: string; tenantId: string }
type Receipt = { createdEntityId: string; expectedUpdatedAt: string }
export type InboxFormDraft = {
  actionId: string
  proposalId: string
  payload: Record<string, unknown>
  beforeCreate: () => Promise<void>
  complete: (id: string) => Promise<boolean>
}

async function loadDraft({ proposalId, actionId, kind }: Source): Promise<Draft | null> {
  if (!proposalId || !actionId) return null
  const { ok, result, status } = await apiCall<{ actions: Draft[] }>(
    `/api/inbox_ops/proposals/${encodeURIComponent(proposalId)}`, { cache: 'no-store' },
  )
  if (status === 404) return null
  if (!ok) throw new Error('[internal] Could not load the inbox proposal')
  const action = result?.actions.find((item) => item.id === actionId && item.proposalId === proposalId)
  if (!action?.updatedAt || action.actionType !== `create_${kind}`) return null
  return action
}

// Only retain the link to an already-created entity. Never reuse draft content from browser storage.
function readReceipt(key: string): Receipt | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    return typeof saved?.createdEntityId === 'string' && typeof saved.expectedUpdatedAt === 'string' ? saved : null
  } catch {
    return null
  }
}

type RenderForm = (draft: InboxFormDraft | null) => React.ReactNode

export function InboxActionHandoff({ kind, children }: { kind: Kind; children: RenderForm }) {
  const params = useSearchParams()
  const enabled = useModuleEnabled('inbox_ops')
  const scope = useOrganizationScopeVersion()
  const actionId = params.get('fromInboxAction')
  const proposalId = params.get('fromInboxProposal') ?? ''
  if (actionId == null && !proposalId) return children(null)
  return (
    <LinkedForm
      key={JSON.stringify([scope, proposalId, actionId, kind, enabled])}
      source={{ proposalId, actionId: enabled === false ? '' : actionId ?? '', kind }}
    >
      {children}
    </LinkedForm>
  )
}

function LinkedForm({ source, children }: { source: Source; children: RenderForm }) {
  const { actionId, proposalId, kind } = source
  const t = useT()
  const router = useRouter()
  const { runMutation } = useGuardedMutation<Record<string, unknown>>({ contextId: 'inbox-ops-complete' })
  const [action, setAction] = React.useState<Draft | null>()
  const [failed, setFailed] = React.useState(false)
  const [receipt, setReceipt] = React.useState<Receipt | null>(null)
  const [retrying, setRetrying] = React.useState(false)
  const back = proposalId ? `/backend/inbox-ops/proposals/${encodeURIComponent(proposalId)}` : '/backend/inbox-ops'
  const backLabel = t('inbox_ops.proposal.backToList', 'Back to inbox')

  React.useEffect(() => {
    let active = true
    loadDraft({ actionId, proposalId, kind }).then((draft) => {
      if (!active) return
      if (draft) setReceipt(readReceipt(receiptKey(draft)))
      setAction(draft)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [actionId, proposalId, kind])

  if (failed) return <Page><PageBody><ErrorMessage label={t('inbox_ops.flash.load_failed', 'Failed to load proposal')} /></PageBody></Page>
  if (action === undefined) return <Page><PageBody><LoadingMessage label={t('inbox_ops.loading_proposal', 'Loading proposal...')} /></PageBody></Page>
  if (!action) return <Page><PageBody><RecordNotFoundState label={t('inbox_ops.proposal.notFound', 'Proposal not found.')} backHref={back} backLabel={backLabel} /></PageBody></Page>

  const key = receiptKey(action)
  const editable = action.status === 'pending' || action.status === 'failed'
  const stale = t('inbox_ops.action.stale', 'This action has changed. Return to the proposal and review it again.')
  const complete = async (saved: Receipt) => {
    try {
      const response = await runMutation({
        operation: () => apiCall<{ ok: boolean }>(
          `/api/inbox_ops/proposals/${encodeURIComponent(proposalId)}/actions/${encodeURIComponent(actionId)}/complete`,
          {
            method: 'PATCH',
            body: JSON.stringify({ ...saved, createdEntityType: kind === 'product' ? 'catalog_product' : `sales_${kind}` }),
          },
        ),
        context: {},
      })
      if (response?.ok && response.result?.ok) {
        try { sessionStorage.removeItem(key) } catch { /* Storage is optional. */ }
        return true
      }
    } catch { /* A lost response must also offer a link-only retry. */ }
    setReceipt(saved)
    return false
  }

  if (receipt || !editable) {
    const linked = receipt && action.status === 'executed' && action.createdEntityId === receipt.createdEntityId
    return (
      <Page><PageBody>
        <div className="space-y-3">
          {receipt && !linked ? (
            <>
              <ErrorMessage label={t('inbox_ops.flash.complete_failed', 'Record {id} was created, but linking it to the inbox failed.').replace('{id}', receipt.createdEntityId)} />
              {editable && action.updatedAt === receipt.expectedUpdatedAt && (
                <Button type="button" disabled={retrying} onClick={async () => {
                  setRetrying(true)
                  if (await complete(receipt)) router.push(back)
                  setRetrying(false)
                }}>
                  {t('inbox_ops.action.retry_link', 'Retry linking')}
                </Button>
              )}
            </>
          ) : <p>{stale}</p>}
          <div><Link className="underline" href={back}>{backLabel}</Link></div>
        </div>
      </PageBody></Page>
    )
  }
  return children({
    actionId, proposalId, payload: action.payload,
    beforeCreate: async () => {
      const current = await loadDraft(source).catch(() => null)
      if (!current || current.updatedAt !== action.updatedAt || current.status !== action.status ||
          current.organizationId !== action.organizationId || current.tenantId !== action.tenantId || readReceipt(key)) {
        throw createCrudFormError(stale)
      }
    },
    complete: async (createdEntityId) => {
      const saved = { createdEntityId, expectedUpdatedAt: action.updatedAt }
      try { sessionStorage.setItem(key, JSON.stringify(saved)) } catch { /* Keep in memory if storage is unavailable. */ }
      return complete(saved)
    },
  })
}

function receiptKey(action: Draft) {
  return `inbox_ops.link:${action.tenantId}:${action.organizationId}:${action.proposalId}:${action.id}`
}
