"use client"

import * as React from 'react'
import { useSearchParams } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { SnapshotForm } from '../components/SnapshotForm'

export default function SnapshotsNewPage() {
  const searchParams = useSearchParams()
  return (
    <Page>
      <PageBody>
        <SnapshotForm mode="create" initialReportId={searchParams?.get('reportId') ?? ''} />
      </PageBody>
    </Page>
  )
}
