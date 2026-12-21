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
import { buildOptimisticLockHeader } from '@open-mercato/ui/backend/utils/optimisticLock'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'
import { Button } from '@open-mercato/ui/primitives/button'

type Kind = 'order' | 'quote' | 'product'
type Source = { proposalId: string; actionId: string; kind: Kind }
type Draft = {
  id: string
  proposalId: string
  actionType: string
  status: string
  updatedAt: string
  organizationId: string
  tenantId: string
  payload: Record<string, unknown>
  createdEntityId?: string
  executionError?: string
  metadata?: { externalReservation?: boolean }
}
type Receipt = { createdEntityId: string; expectedUpdatedAt: string; reservationId?: string }
export type InboxFormDraft = {
  actionId: string
  proposalId: string
  proposalHref: string
  payload: Record<string, unknown>
  beforeCreate: () => Promise<void>
  createFailed: (error: unknown, rolledBack?: boolean) => Promise<void>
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

function readReservation(key: string) {
  try { return sessionStorage.getItem(`${key}:reservation`) } catch { return null }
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
  const [unconfirmed, setUnconfirmed] = React.useState(false)
  const reservation = React.useRef<string | null>(null)
  const back = proposalId ? `/backend/inbox-ops/proposals/${encodeURIComponent(proposalId)}` : '/backend/inbox-ops'
  const backLabel = t('inbox_ops.proposal.backToList', 'Back to inbox')

  React.useEffect(() => {
    let active = true
    loadDraft({ actionId, proposalId, kind }).then((draft) => {
      if (!active) return
      if (draft) {
        const key = receiptKey(draft)
        const saved = readReceipt(key)
        reservation.current = readReservation(key)
        setReceipt(saved)
        setUnconfirmed(kind === 'product' && Boolean(reservation.current && !saved && draft.metadata?.externalReservation))
      }
      setAction(draft)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [actionId, proposalId, kind])

  if (failed) return <Page><PageBody><ErrorMessage label={t('inbox_ops.flash.load_failed', 'Failed to load proposal')} /></PageBody></Page>
  if (action === undefined) return <Page><PageBody><LoadingMessage label={t('inbox_ops.loading_proposal', 'Loading proposal...')} /></PageBody></Page>
  if (!action) return <Page><PageBody><RecordNotFoundState label={t('inbox_ops.proposal.notFound', 'Proposal not found.')} backHref={back} backLabel={backLabel} /></PageBody></Page>

  const key = receiptKey(action)
  const reserved = action.status === 'processing' && action.metadata?.externalReservation && reservation.current
  const editable = action.status === 'pending' || action.status === 'failed' || Boolean(reserved)
  const stale = t('inbox_ops.action.stale', 'This action has changed. Return to the proposal and review it again.')
  const endpoint = `/api/inbox_ops/proposals/${encodeURIComponent(proposalId)}/actions/${encodeURIComponent(actionId)}/complete`
  const update = (body: Record<string, unknown>) => runMutation({
    operation: () => apiCall<{ ok: boolean; resumed?: boolean; error?: string }>(
      endpoint, {
        method: 'PATCH',
        headers: buildOptimisticLockHeader(typeof body.expectedUpdatedAt === 'string' ? body.expectedUpdatedAt : action.updatedAt),
        body: JSON.stringify(body),
      },
    ),
    context: {},
  })
  const clearReservation = () => {
    reservation.current = null
    try { sessionStorage.removeItem(`${key}:reservation`) } catch { /* Storage is optional. */ }
  }
  const release = async () => {
    if (!reservation.current) return false
    const response = await update({
      operation: 'release', reservationId: reservation.current, expectedUpdatedAt: action.updatedAt,
    }).catch(() => null)
    if (!response?.ok || !response.result?.ok) return false
    clearReservation()
    return true
  }
  const complete = async (saved: Receipt) => {
    try {
      const response = await update({ ...saved, createdEntityType: kind === 'product' ? 'catalog_product' : `sales_${kind}` })
      if (response?.ok && response.result?.ok) {
        clearReservation()
        try { sessionStorage.removeItem(key) } catch { /* Storage is optional. */ }
        return true
      }
    } catch { /* A lost response must also offer a link-only retry. */ }
    setReceipt(saved)
    return false
  }

  if (unconfirmed) {
    return (
      <Page><PageBody>
        <div className="space-y-3">
          <ErrorMessage label={t('inbox_ops.action.verify_product', 'Product creation could not be confirmed. Check Catalog before releasing this action.')} />
          <Button type="button" className="h-auto max-w-full whitespace-normal py-2" disabled={retrying} onClick={async () => {
            setRetrying(true)
            if (await release()) router.push(back)
            setRetrying(false)
          }}>
            {t('inbox_ops.action.release_product', 'I verified that no product was created')}
          </Button>
          <div><Link className="underline" href={back}>{backLabel}</Link></div>
        </div>
      </PageBody></Page>
    )
  }
  if (receipt || !editable) {
    const sameEntity = action.status === 'executed' && action.createdEntityId === receipt?.createdEntityId
    const linked = sameEntity && !action.executionError
    return (
      <Page><PageBody>
        <div className="space-y-3">
          {receipt && !linked ? (
            <>
              <ErrorMessage label={t('inbox_ops.flash.created_link_failed', 'Record {id} was created, but linking it to the inbox failed.').replace('{id}', receipt.createdEntityId)} />
              {(sameEntity || (editable && action.updatedAt === receipt.expectedUpdatedAt)) && (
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
    actionId, proposalId, proposalHref: back, payload: action.payload,
    beforeCreate: async () => {
      if (readReceipt(key)) throw createCrudFormError(stale)
      reservation.current ??= crypto.randomUUID()
      try { sessionStorage.setItem(`${key}:reservation`, reservation.current) } catch { /* Keep in memory. */ }
      const response = await update({
        operation: 'reserve', reservationId: reservation.current, expectedUpdatedAt: action.updatedAt,
      }).catch(() => null)
      if (!response?.ok || !response.result?.ok) {
        throw createCrudFormError(response?.status === 422 ? t('inbox_ops.action.accept_blocked', 'Resolve errors before accepting') : stale)
      }
      // Sales has a server-side creation key. A missing Catalog receipt may mean a lost create response.
      if (kind === 'product' && response.result.resumed) {
        setUnconfirmed(true)
        throw createCrudFormError(stale)
      }
    },
    createFailed: async (error, rolledBack) => {
      const status = (error as { status?: number } | null)?.status
      if (rolledBack || (rolledBack === undefined && status && status >= 400 && status < 500 && status !== 408)) {
        if (await release()) return
      }
      if (kind === 'product') setUnconfirmed(true)
    },
    complete: async (createdEntityId) => {
      const saved = { createdEntityId, expectedUpdatedAt: action.updatedAt, reservationId: reservation.current ?? undefined }
      try { sessionStorage.setItem(key, JSON.stringify(saved)) } catch { /* Keep in memory if storage is unavailable. */ }
      return complete(saved)
    },
  })
}

function receiptKey(action: Draft) {
  return `inbox_ops.link:${action.tenantId}:${action.organizationId}:${action.proposalId}:${action.id}`
}
