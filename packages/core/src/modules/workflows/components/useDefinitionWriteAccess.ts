'use client'

import { useEffect, useState } from 'react'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { hasFeature } from '@open-mercato/shared/security/features'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

export function useDefinitionWriteAccess(editing: boolean): boolean | null {
  const scope = useOrganizationScopeVersion()
  const feature = editing ? 'workflows.definitions.edit' : 'workflows.definitions.create'
  const [access, setAccess] = useState<{ scope: typeof scope; feature: string; granted: boolean } | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void apiCall<{ granted?: string[] }>('/api/auth/feature-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ features: [feature] }),
      signal,
    }).then((response) => {
      if (!signal.aborted) {
        setAccess({ scope, feature, granted: response.ok && hasFeature(response.result?.granted ?? [], feature) })
      }
    }).catch(() => {
      if (!signal.aborted) setAccess({ scope, feature, granted: false })
    })
    return () => controller.abort()
  }, [scope, feature])
  return access?.scope === scope && access.feature === feature ? access.granted : null
}
