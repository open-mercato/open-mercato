"use client"

import * as React from 'react'
import { hasAllFeatures } from '@open-mercato/shared/lib/auth/featureMatch'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

type FeatureCheckResponse = { granted?: unknown }

export type GrantedFeatures = {
  loading: boolean
  has: (feature: string) => boolean
}

export function useGrantedFeatures(features: readonly string[]): GrantedFeatures {
  const featureKey = features.join('|')
  const [granted, setGranted] = React.useState<string[]>([])
  const [loading, setLoading] = React.useState(true)

  React.useEffect(() => {
    let cancelled = false
    const requested = featureKey ? featureKey.split('|') : []
    setLoading(true)
    void (async () => {
      try {
        const call = await apiCall<FeatureCheckResponse>('/api/auth/feature-check', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ features: requested }),
        })
        if (cancelled) return
        const list = Array.isArray(call.result?.granted) ? call.result.granted.map((item) => String(item)) : []
        setGranted(call.ok ? list : [])
      } catch {
        if (!cancelled) setGranted([])
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [featureKey])

  const has = React.useCallback((feature: string) => hasAllFeatures([feature], granted), [granted])
  return { loading, has }
}
