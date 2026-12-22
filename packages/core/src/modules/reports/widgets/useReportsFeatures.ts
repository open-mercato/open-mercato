"use client"

import * as React from 'react'
import { hasFeature } from '@open-mercato/shared/security/features'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'

const REPORTS_UI_FEATURES = ['reports.author', 'reports.export', 'reports.schedule', 'reports.admin', 'reports.materialize', 'reports.dashboard.run_as', 'reports.dashboard.view_as'] as const

export type ReportsFeatureFlags = {
  isLoading: boolean
  canAuthor: boolean
  canExport: boolean
  canSchedule: boolean
  isAdmin: boolean
  canMaterialize: boolean
  canSetDashboardRunAs: boolean
  canViewDashboardAs: boolean
}

type FeatureCheckResponse = { granted?: string[] }

const LOADING: ReportsFeatureFlags = { isLoading: true, canAuthor: false, canExport: false, canSchedule: false, isAdmin: false, canMaterialize: false, canSetDashboardRunAs: false, canViewDashboardAs: false }

export function readReportsFeatureFlags(granted: readonly string[] | undefined): ReportsFeatureFlags {
  return {
    isLoading: false,
    canAuthor: hasFeature(granted, 'reports.author'),
    canExport: hasFeature(granted, 'reports.export'),
    canSchedule: hasFeature(granted, 'reports.schedule'),
    isAdmin: hasFeature(granted, 'reports.admin'),
    canMaterialize: hasFeature(granted, 'reports.materialize'),
    canSetDashboardRunAs: hasFeature(granted, 'reports.dashboard.run_as'),
    canViewDashboardAs: hasFeature(granted, 'reports.dashboard.view_as'),
  }
}

/** Live reports feature grants of the signed-in user (via `/api/auth/feature-check`). */
export function useReportsFeatures(): ReportsFeatureFlags {
  const [flags, setFlags] = React.useState<ReportsFeatureFlags>(LOADING)
  React.useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const call = await apiCall<FeatureCheckResponse>('/api/auth/feature-check', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ features: REPORTS_UI_FEATURES }),
        })
        if (!cancelled) setFlags(readReportsFeatureFlags(call.ok ? call.result?.granted : []))
      } catch {
        if (!cancelled) setFlags(readReportsFeatureFlags([]))
      }
    })()
    return () => { cancelled = true }
  }, [])
  return flags
}
