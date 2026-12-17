"use client"

import * as React from 'react'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { lazyCompanySection } from '../../../../components/detail/lazyCompanySection'

const CreateCompanyForm = lazyCompanySection(async () => (await import('./CreateCompanyForm')).default)

export default function CreateCompanyPage() {
  return (
    <Page>
      <PageBody>
        <CreateCompanyForm />
      </PageBody>
    </Page>
  )
}
