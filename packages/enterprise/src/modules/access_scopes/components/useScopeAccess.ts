"use client"

import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { hasAllFeatures, hasFeature } from '@open-mercato/shared/security/features'

export const ACCESS_SCOPE_VIEW_FEATURES = ['access_scopes.grants.view']
export const ACCESS_SCOPE_MANAGE_FEATURES = ['access_scopes.grants.manage', 'auth.users.edit']

export function useScopeAccess(): { canView: boolean; canManage: boolean } {
  const { payload } = useBackendChrome()
  const granted = payload?.grantedFeatures
  const canView = hasFeature(granted, 'access_scopes.grants.view')
  return { canView, canManage: canView && hasAllFeatures(granted, ACCESS_SCOPE_MANAGE_FEATURES) }
}
