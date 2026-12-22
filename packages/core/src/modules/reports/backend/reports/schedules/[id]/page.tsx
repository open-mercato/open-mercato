"use client"

import * as React from 'react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { LoadingMessage, ErrorMessage } from '@open-mercato/ui/backend/detail'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { ScheduleForm, type ScheduleRecord } from '../components/ScheduleForm'

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; schedule: ScheduleRecord }
  | { status: 'not-found' }
  | { status: 'error' }

export default function ScheduleEditPage({ params }: { params?: { id?: string } }) {
  const t = useT()
  const id = params?.id ?? ''
  const [state, setState] = React.useState<LoadState>({ status: 'loading' })

  React.useEffect(() => {
    let cancelled = false
    setState({ status: 'loading' })
    apiCall<{ items?: ScheduleRecord[] }>(`/api/reports/schedules?id=${encodeURIComponent(id)}&pageSize=1`, undefined, { fallback: { items: [] } })
      .then((call) => {
        if (cancelled) return
        if (!call.ok) {
          setState(call.status === 404 ? { status: 'not-found' } : { status: 'error' })
          return
        }
        const schedule = call.result?.items?.[0]
        setState(schedule && schedule.id === id ? { status: 'ready', schedule } : { status: 'not-found' })
      })
      .catch(() => { if (!cancelled) setState({ status: 'error' }) })
    return () => { cancelled = true }
  }, [id])

  return (
    <Page>
      <PageBody>
        {state.status === 'loading' ? <LoadingMessage label={t('reports.schedules.form.loading', 'Loading schedule…')} /> : null}
        {state.status === 'not-found' ? <ErrorMessage label={t('reports.schedules.form.notFound', 'Schedule not found or you cannot edit it.')} /> : null}
        {state.status === 'error' ? <ErrorMessage label={t('reports.schedules.form.loadError', 'Failed to load the schedule.')} /> : null}
        {state.status === 'ready' ? <ScheduleForm mode="edit" schedule={state.schedule} /> : null}
      </PageBody>
    </Page>
  )
}
