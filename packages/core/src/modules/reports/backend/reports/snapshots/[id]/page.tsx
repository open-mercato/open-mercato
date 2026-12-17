"use client"

import * as React from 'react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { SnapshotForm, type SnapshotRecord } from '../components/SnapshotForm'

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; snapshot: SnapshotRecord }
  | { status: 'not-found' }
  | { status: 'error' }

export default function SnapshotEditPage({ params }: { params?: { id?: string } }) {
  const t = useT()
  const id = params?.id ?? ''
  const [state, setState] = React.useState<LoadState>({ status: 'loading' })

  React.useEffect(() => {
    let cancelled = false
    setState({ status: 'loading' })
    apiCall<{ items?: SnapshotRecord[] }>(`/api/reports/snapshots?id=${encodeURIComponent(id)}&pageSize=1`, undefined, { fallback: { items: [] } })
      .then((call) => {
        if (cancelled) return
        if (!call.ok) {
          setState(call.status === 404 ? { status: 'not-found' } : { status: 'error' })
          return
        }
        const snapshot = call.result?.items?.[0]
        setState(snapshot && snapshot.id === id ? { status: 'ready', snapshot } : { status: 'not-found' })
      })
      .catch(() => { if (!cancelled) setState({ status: 'error' }) })
    return () => { cancelled = true }
  }, [id])

  return (
    <Page>
      <PageBody>
        {state.status === 'loading' ? <LoadingMessage label={t('reports.snapshots.form.loading', 'Loading snapshot…')} /> : null}
        {state.status === 'not-found' ? <ErrorMessage label={t('reports.snapshots.form.notFound', 'Snapshot not found or you cannot edit it.')} /> : null}
        {state.status === 'error' ? <ErrorMessage label={t('reports.snapshots.form.loadError', 'Failed to load the snapshot.')} /> : null}
        {state.status === 'ready' ? <SnapshotForm mode="edit" snapshot={state.snapshot} /> : null}
      </PageBody>
    </Page>
  )
}
