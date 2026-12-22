"use client"

import * as React from 'react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import type { EmbedHostSpot } from '../../../lib/embed-spots'

/** Declared record-page embed hosts (`GET /api/reports/embeds/hosts`). */
export function useEmbedHosts(): { hosts: EmbedHostSpot[]; loading: boolean } {
  const [state, setState] = React.useState<{ hosts: EmbedHostSpot[]; loading: boolean }>({ hosts: [], loading: true })
  React.useEffect(() => {
    let cancelled = false
    apiCall<{ items?: EmbedHostSpot[] }>('/api/reports/embeds/hosts', undefined, { fallback: { items: [] } })
      .then((call) => {
        if (cancelled) return
        setState({ hosts: call.ok && Array.isArray(call.result?.items) ? call.result!.items! : [], loading: false })
      })
      .catch(() => {
        if (!cancelled) setState({ hosts: [], loading: false })
      })
    return () => { cancelled = true }
  }, [])
  return state
}
