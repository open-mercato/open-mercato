'use client'

import * as React from 'react'
<<<<<<< HEAD
import { apiCall, readApiResultOrThrow } from '@open-mercato/ui/backend/utils/apiCall'
import type { MfaMethod, MfaProvider } from '../../types'
=======
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { MfaMethod, MfaProvider } from '../../types'
import { buildMfaApiPath, useMfaApiBase } from '../mfa-api-context'
import { useMfaMutation } from './useMfaMutation'
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))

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
  removeMethod: (methodId: string) => Promise<void>
  regenerateRecoveryCodes: () => Promise<void>
  setRecoveryCodes: (codes: string[]) => void
}

<<<<<<< HEAD
export function useMfaStatus(): UseMfaStatusResult {
=======
export function useMfaStatus(providerType?: string): UseMfaStatusResult {
  const apiBase = useMfaApiBase()
  const mutateMfa = useMfaMutation(providerType === undefined ? undefined : `security-mfa-provider:${providerType || 'unknown'}`)
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
  const [loading, setLoading] = React.useState(true)
  const [saving, setSaving] = React.useState(false)
  const [methods, setMethods] = React.useState<MfaMethod[]>([])
  const [providers, setProviders] = React.useState<MfaProvider[]>([])
  const [recoveryCodes, setRecoveryCodes] = React.useState<string[]>([])

  const reload = React.useCallback(async () => {
    setLoading(true)
    try {
      const [methodsResult, providersResult] = await Promise.all([
        apiCall<MfaMethodsResponse>('/api/security/mfa/methods'),
        apiCall<MfaProvidersResponse>('/api/security/mfa/providers'),
      ])

      setMethods(Array.isArray(methodsResult.result?.methods) ? methodsResult.result?.methods ?? [] : [])
      setProviders(Array.isArray(providersResult.result?.providers) ? providersResult.result?.providers ?? [] : [])
    } finally {
      setLoading(false)
    }
  }, [])

  React.useEffect(() => {
    void reload()
  }, [reload])

  const removeMethod = React.useCallback(async (methodId: string) => {
    setSaving(true)
    try {
<<<<<<< HEAD
      await readApiResultOrThrow<{ ok: true }>(
        `/api/security/mfa/methods/${encodeURIComponent(methodId)}`,
        { method: 'DELETE' },
=======
      await mutateMfa<{ ok: true }>(
        buildMfaApiPath(apiBase, 'methods', methodId),
        body
          ? { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
          : { method: 'DELETE' },
        providerType === undefined ? undefined : { providerType, methodId },
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
      )
      await reload()
    } finally {
      setSaving(false)
    }
<<<<<<< HEAD
  }, [reload])
=======
  }, [apiBase, mutateMfa, providerType, reload])
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))

  const regenerateRecoveryCodes = React.useCallback(async () => {
    setSaving(true)
    try {
<<<<<<< HEAD
      const result = await readApiResultOrThrow<RecoveryResponse>(
        '/api/security/mfa/recovery-codes/regenerate',
=======
      const result = await mutateMfa<RecoveryResponse>(
        buildMfaApiPath(apiBase, 'recovery-codes/regenerate'),
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        },
      )
      const codes = Array.isArray(result?.recoveryCodes) ? result.recoveryCodes : []
      setRecoveryCodes(codes)
    } finally {
      setSaving(false)
    }
<<<<<<< HEAD
  }, [])
=======
  }, [apiBase, mutateMfa])
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))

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
