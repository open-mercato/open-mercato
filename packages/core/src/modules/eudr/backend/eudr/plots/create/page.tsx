"use client"

import * as React from 'react'
import { useRouter } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { PlotCreateForm } from '../../../../components/PlotCreateForm'

export default function CreateEudrPlotPage() {
  const router = useRouter()
  return (
    <Page>
      <PageBody>
        <PlotCreateForm onCreated={() => router.push('/backend/eudr/plots')} />
      </PageBody>
    </Page>
  )
}
