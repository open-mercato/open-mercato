'use client'

import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'

export function useEudrPermissions() {
  const { isReady, payload } = useBackendChrome()
  const grants = isReady ? payload?.grantedFeatures : undefined
  return {
    canManageSubmissions: hasFeature(grants, 'eudr.submissions.manage'),
    canManageRisk: hasFeature(grants, 'eudr.risk.manage'),
    canManageStatements: hasFeature(grants, 'eudr.statements.manage'),
    canManagePlots: hasFeature(grants, 'eudr.plots.manage'),
  }
}
