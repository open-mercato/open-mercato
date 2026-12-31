"use client"

import * as React from 'react'
import { useSearchParams } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { ScheduleForm } from '../components/ScheduleForm'

export default function SchedulesNewPage() {
  const searchParams = useSearchParams()
  return (
    <Page>
      <PageBody>
        <ScheduleForm mode="create" initialReportId={searchParams?.get('reportId') ?? ''} />
      </PageBody>
    </Page>
  )
}
