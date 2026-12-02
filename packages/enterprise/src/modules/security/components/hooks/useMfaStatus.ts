'use client'

import * as React from 'react'
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import type { MfaMethod, MfaProvider } from '../../types'
import { buildMfaApiPath, useMfaApiBase } from '../mfa-api-context'

type MfaMethodsResponse = {
  methods?: MfaMethod[]
}

type MfaProvidersResponse = {
  providers?: MfaProvider[]
}

type RecoveryResponse = {
  recoveryCodes?: string[]
}

type UseMfaStatusResult = {
  loading: boolean
  saving: boolean
  methods: MfaMethod[]
  providers: MfaProvider[]
  recoveryCodes: string[]
  reload: () => Promise<void>
  removeMethod: (methodId: string, body?: Record<string, unknown>) => Promise<void>
  regenerateRecoveryCodes: (body?: Record<string, unknown>) => Promise<void>
  setRecoveryCodes: (codes: string[]) => void
}

export function useMfaStatus(): UseMfaStatusResult {
  const apiBase = useMfaApiBase()
  const [loading, setLoading] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const [methods, setMethods] = React.useState<MfaMethod[]>([])
  const [providers, setProviders] = React.useState<MfaProvider[]>([])
  const [recoveryCodes, setRecoveryCodes] = React.useState<string[]>([])

  const reload = React.useCallback(async () => {
    setLoading(true)
    try {
      const [methodsResult, providersResult] = await Promise.all([
        apiCall<MfaMethodsResponse>(buildMfaApiPath(apiBase, 'methods')),
        apiCall<MfaProvidersResponse>(buildMfaApiPath(apiBase, 'providers')),
      ])

      setMethods(Array.isArray(methodsResult.result?.methods) ? methodsResult.result?.methods ?? [] : [])
      setProviders(Array.isArray(providersResult.result?.providers) ? providersResult.result?.providers ?? [] : [])
    } finally {
      setLoading(false)
    }
  }, [apiBase])

  React.useEffect(() => {
    void reload()
  }, [reload])

  const removeMethod = React.useCallback(async (methodId: string, body?: Record<string, unknown>) => {
    setSaving(true)
    try {
      await readApiResultOrThrow<{ ok: true }>(
        buildMfaApiPath(apiBase, 'methods', methodId),
        body
          ? { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
          : { method: 'DELETE' },
      )
      await reload()
    } finally {
      setSaving(false)
    }
  }, [apiBase, reload])

  const regenerateRecoveryCodes = React.useCallback(async (body?: Record<string, unknown>) => {
    setSaving(true)
    try {
      const result = await readApiResultOrThrow<RecoveryResponse>(
        buildMfaApiPath(apiBase, 'recovery-codes/regenerate'),
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        },
      )
      const codes = Array.isArray(result?.recoveryCodes) ? result.recoveryCodes : []
      setRecoveryCodes(codes)
    } finally {
      setSaving(false)
    }
  }, [apiBase])

  return {
    loading,
    saving,
    methods,
    providers,
    recoveryCodes,
    reload,
    removeMethod,
    regenerateRecoveryCodes,
    setRecoveryCodes,
  }
}
