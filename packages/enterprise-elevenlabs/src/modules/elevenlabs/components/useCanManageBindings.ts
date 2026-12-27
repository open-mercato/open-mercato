'use client'

import * as React from 'react'
import { hasAllFeatures } from '@open-mercato/shared/lib/auth/featureMatch'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

const MANAGE_FEATURES = ['elevenlabs.bindings.manage', 'integrations.credentials.manage']

type FeatureCheckResponse = { ok: boolean; granted: string[] }

/** UI hint only; every write route enforces the same features on the server. */
export function useCanManageBindings() {
  const [state, setState] = React.useState({ canManageBindings: false, canManageCredentials: false, loading: true })
  React.useEffect(() => {
    let cancelled = false
    apiCall<FeatureCheckResponse>('/api/auth/feature-check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ features: MANAGE_FEATURES }),
    })
      .then((response) => {
        if (cancelled) return
        const granted = response.result?.granted ?? []
        const canManageBindings = hasAllFeatures(['elevenlabs.bindings.manage'], granted)
        setState({
          canManageBindings,
          canManageCredentials: canManageBindings && hasAllFeatures(['integrations.credentials.manage'], granted),
          loading: false,
        })
      })
      .catch(() => {
        if (!cancelled) setState({ canManageBindings: false, canManageCredentials: false, loading: false })
      })
    return () => { cancelled = true }
  }, [])
  return state
}
