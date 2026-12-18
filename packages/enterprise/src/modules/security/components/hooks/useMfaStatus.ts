'use client'

import * as React from 'react'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { MfaMethod, MfaProvider } from '../../types'
import { buildMfaApiPath, useMfaApiBase } from '../mfa-api-context'
import { useMfaMutation } from './useMfaMutation'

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
  loadError: boolean
  saving: boolean
  methods: MfaMethod[]
  providers: MfaProvider[]
  recoveryCodes: string[]
  reload: () => Promise<void>
  removeMethod: (methodId: string, body?: Record<string, unknown>) => Promise<void>
  regenerateRecoveryCodes: (body?: Record<string, unknown>) => Promise<void>
  setRecoveryCodes: (codes: string[]) => void
}

export function useMfaStatus(providerType?: string): UseMfaStatusResult {
  const apiBase = useMfaApiBase()
  const mutateMfa = useMfaMutation(providerType === undefined ? undefined : `security-mfa-provider:${providerType || 'unknown'}`)
  const [loading, setLoading] = React.useState(true)
  const [loadError, setLoadError] = React.useState(false)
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

      if (!methodsResult.ok || !providersResult.ok
        || !Array.isArray(methodsResult.result?.methods)
        || !Array.isArray(providersResult.result?.providers)) {
        setLoadError(true)
        return
      }

      setMethods(methodsResult.result.methods)
      setProviders(providersResult.result.providers)
      setLoadError(false)
    } catch (error) {
      reportTelemetryError(error, { module: 'security', code: 'security.mfa_status_load_failed' })
      setLoadError(true)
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
      await mutateMfa<{ ok: true }>(
        buildMfaApiPath(apiBase, 'methods', methodId),
        body
          ? { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
          : { method: 'DELETE' },
        providerType === undefined ? undefined : { providerType, methodId },
      )
      await reload()
    } finally {
      setSaving(false)
    }
  }, [apiBase, mutateMfa, providerType, reload])

  const regenerateRecoveryCodes = React.useCallback(async (body?: Record<string, unknown>) => {
    setSaving(true)
    try {
      const result = await mutateMfa<RecoveryResponse>(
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
  }, [apiBase, mutateMfa])

  return {
    loading,
    loadError,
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
