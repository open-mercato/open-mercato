'use client'

import * as React from 'react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { hasAllFeatures } from '@open-mercato/shared/security/features'
import { useOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/useOrganizationScope'
import type { EntityMergeKind } from './entityMerge'

export function useEntityMergePermission(kind: EntityMergeKind): boolean {
  const scopeVersion = useOrganizationScopeVersion()
  const [permission, setPermission] = React.useState<{ kind: EntityMergeKind; scopeVersion: number; granted: boolean } | null>(null)
  React.useEffect(() => {
    const controller = new AbortController()
    const required = [`customers.${kind}.manage`, `customers.${kind}.merge`]
    void apiCall<{ granted?: string[] }>('/api/auth/feature-check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ features: required }),
      signal: controller.signal,
    }).then((result) => {
      if (!controller.signal.aborted) setPermission({ kind, scopeVersion, granted: result.ok && hasAllFeatures(result.result?.granted ?? [], required) })
    }).catch(() => {
      if (!controller.signal.aborted) setPermission({ kind, scopeVersion, granted: false })
    })
    return () => controller.abort()
  }, [kind, scopeVersion])
  return permission?.kind === kind && permission.scopeVersion === scopeVersion && permission.granted
}
