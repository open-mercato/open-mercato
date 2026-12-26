"use client"

import * as React from 'react'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'
import { ReportingLineEditor } from '../../../components/ReportingLineEditor'

type UserReportingLineWidgetProps = {
  context?: { recordId?: string | null }
}

export default function UserReportingLineWidget({ context }: UserReportingLineWidgetProps) {
  const { payload } = useBackendChrome()
  const granted = payload?.grantedFeatures
  const canView = hasFeature(granted, 'access_scopes.hierarchy.view')
  const canManage = canView && hasFeature(granted, 'access_scopes.hierarchy.manage')
  const userId = typeof context?.recordId === 'string' && context.recordId.length ? context.recordId : null
  if (!canView || !userId) return null
  return <ReportingLineEditor userId={userId} canManage={canManage} />
}
