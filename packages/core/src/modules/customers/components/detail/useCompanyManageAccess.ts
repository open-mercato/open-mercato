"use client"

import * as React from 'react'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasFeature } from '@open-mercato/shared/security/features'

export type CompanyManageAccess = {
  canManageCompanies: boolean
  isReady: boolean
}

export function useCompanyManageAccess(): CompanyManageAccess {
  const { payload, isReady } = useBackendChrome()
  const canManageCompanies = React.useMemo(
    () => hasFeature(payload?.grantedFeatures ?? [], 'customers.companies.manage'),
    [payload?.grantedFeatures],
  )
  return { canManageCompanies, isReady }
}
