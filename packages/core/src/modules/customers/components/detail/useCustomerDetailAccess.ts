'use client'

import { hasFeature } from '@open-mercato/shared/security/features'
import { useBackendChrome } from '@open-mercato/ui/backend/BackendChromeProvider'
import { useRecordAccess } from '@open-mercato/ui/backend/access/useRecordAccess'

export function useCustomerDetailAccess(kind: 'people' | 'companies', record: unknown) {
  const { payload, isReady } = useBackendChrome()
  const recordAccess = useRecordAccess(record)
  const granted = (feature: string) => isReady && hasFeature(payload?.grantedFeatures ?? [], feature)
  return {
    isReady,
    canEdit: recordAccess.canEdit && granted(`customers.${kind}.manage`),
    canCompose: granted('messages.compose'),
    canViewActivities: granted('customers.activities.view'),
    canManageActivities: granted('customers.activities.manage'),
    canViewTasks: granted('customers.interactions.view'),
    canManageTasks: granted('customers.interactions.manage'),
    canViewDeals: granted('customers.deals.view'),
    canManageDeals: granted('customers.deals.manage'),
  }
}
