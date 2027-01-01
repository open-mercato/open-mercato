"use client"

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { hasFeature } from '@open-mercato/shared/security/features'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { ReportingCapsForm } from '../../../components/ReportingCapsForm'

export default function AccessScopeHierarchyPage() {
  const t = useT()
  const { payload } = useBackendChrome()
  const canManage = hasFeature(payload?.grantedFeatures, 'access_scopes.hierarchy.manage')
  return (
    <Page>
      <PageHeader
        title={t('access_scopes.hierarchy.title', 'Reporting hierarchy')}
        description={t('access_scopes.hierarchy.description', 'Managers see the records of their subordinates when a visibility policy includes subordinates. Set each user\'s manager on the user edit page.')}
      />
      <PageBody>
        <ReportingCapsForm canManage={canManage} />
      </PageBody>
    </Page>
  )
}
