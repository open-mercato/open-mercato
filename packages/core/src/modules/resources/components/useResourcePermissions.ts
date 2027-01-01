"use client"

import * as React from 'react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'

type Permissions = { ok?: boolean; userId?: string }

export function useResourcePermissions() {
  const scopeVersion = useOrganizationScopeVersion()
  const [permissions, setPermissions] = React.useState<{ version: number; canManage: boolean; userId: string | null }>()
  React.useEffect(() => {
    let cancelled = false
    async function load() {
      try {
        const { ok, result } = await apiCall<Permissions>('/api/auth/feature-check', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ features: ['resources.manage_resources'] }),
        })
        if (!cancelled) setPermissions({ version: scopeVersion, canManage: ok && result?.ok === true, userId: result?.userId ?? null })
      } catch (error) {
        reportTelemetryError(error, { module: 'resources', code: 'resources.permissions_failed' })
        if (!cancelled) setPermissions(undefined)
      }
    }
    void load()
    return () => { cancelled = true }
  }, [scopeVersion])
  return permissions?.version === scopeVersion ? permissions : { canManage: false, userId: null }
}
