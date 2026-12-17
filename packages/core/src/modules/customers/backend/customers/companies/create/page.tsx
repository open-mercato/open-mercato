"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { LoadingMessage } from '@open-mercato/ui/backend/detail/LoadingMessage'
import { Page } from '@open-mercato/ui/backend/Page'

const CreateCompanyForm = React.lazy(() => import('./CreateCompanyForm'))

export default function CreateCompanyPage() {
  const t = useT()
  return (
    <Page>
      <React.Suspense fallback={<LoadingMessage label={t('customers.companies.detail.sectionLoading')} />}>
        <CreateCompanyForm />
      </React.Suspense>
    </Page>
  )
}
