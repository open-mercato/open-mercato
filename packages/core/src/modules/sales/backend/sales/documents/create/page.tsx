"use client"

import { InboxActionHandoff, type InboxFormDraft } from '@open-mercato/core/helpers/inbox/InboxActionHandoff'
import * as React from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { SalesDocumentForm } from '../../../../components/documents/SalesDocumentForm'

export default function CreateSalesDocumentPage() {
  const requestedKind = useSearchParams().get('kind')
  const initialKind = requestedKind === 'order' ? 'order' : requestedKind === 'quote' ? 'quote' : undefined
  return (
    <InboxActionHandoff kind={initialKind ?? 'quote'}>
      {(draft) => <CreateDocument initialKind={initialKind} inboxDraft={draft} />}
    </InboxActionHandoff>
  )
}

function CreateDocument({ initialKind, inboxDraft }: { initialKind?: 'order' | 'quote'; inboxDraft: InboxFormDraft | null }) {
  const router = useRouter()
  const inboxPreFill = React.useMemo(() => {
    if (!inboxDraft) return undefined
    const p = inboxDraft.payload
    return {
      creationKey: `inbox-ops:${inboxDraft.actionId}`,
      beforeCreate: inboxDraft.beforeCreate,
      createFailed: inboxDraft.createFailed,
      customerEntityId: typeof p.customerEntityId === 'string' ? p.customerEntityId : undefined,
      currencyCode: typeof p.currencyCode === 'string' ? p.currencyCode : undefined,
      channelId: typeof p.channelId === 'string' ? p.channelId : undefined,
      comments: typeof p.notes === 'string' ? p.notes : undefined,
      lineItems: Array.isArray(p.lineItems) ? (p.lineItems as Record<string, unknown>[]) : undefined,
    }
  }, [inboxDraft])

  const handleCreated = React.useCallback(async ({ id, kind }: { id: string; kind: 'order' | 'quote' }) => {
    if (inboxDraft && !await inboxDraft.complete(id)) return
    const target = `/backend/sales/documents/${encodeURIComponent(id)}?kind=${kind}`
    router.push(target)
  }, [inboxDraft, router])

  return (
    <Page>
      <PageBody>
        {/* A different ?kind= is a different document: remount so the form values and the
            kind the form tracks for its lines card reset together. */}
        <SalesDocumentForm
          key={initialKind ?? 'quote'}
          onCreated={handleCreated}
          isSubmitting={false}
          initialKind={initialKind}
          inboxPreFill={inboxPreFill}
        />

      </PageBody>
    </Page>
  )
}
