import { useCallback, useState } from 'react'
import { clearVersionedPreference, readVersionedPreference, writeVersionedPreference } from '@open-mercato/shared/lib/browser/versionedPreference'
import { getCurrentOrganizationScopeVersion } from '@open-mercato/shared/lib/frontend/organizationEvents'
import { apiCall } from '@open-mercato/ui/backend/utils/apiCall'
import { createCrudFormError } from '@open-mercato/ui/backend/utils/serverErrors'

type KeyParameters = { epoch: string; issueDate: string; keyRequired: boolean }

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function accountIntentKey(namespace: string | null, payload: object): Promise<string | null> {
  if (!namespace || !crypto.subtle) return null
  const data = new TextEncoder().encode(JSON.stringify(payload))
  const digest = await crypto.subtle.digest('SHA-256', data)
  return `${namespace}:${hex(new Uint8Array(digest))}`
}

export function readPendingKey(slot: string | null): string | null {
  if (!slot) return null
  return readVersionedPreference<string | null>(slot, 1, (value): value is string =>
    typeof value === 'string' && /^[1-9]\d*\.\d{4}-\d{2}-\d{2}\.[a-f0-9]{32}$/.test(value), null)
}

export async function submitAccountIntent<Result>(
  slot: string | null,
  unavailable: string,
  send: (headers: Record<string, string>) => Promise<Result>,
): Promise<Result> {
  let key = readPendingKey(slot)
  if (!key) {
    const version = getCurrentOrganizationScopeVersion()
    const call = await apiCall<KeyParameters>('/api/ledger/idempotency', { cache: 'no-store' }).catch(() => null)
    if (version !== getCurrentOrganizationScopeVersion()) throw new DOMException('[internal] Organization changed', 'AbortError')
    const result = call?.result
    if (!call?.ok || !result?.epoch || !result.issueDate) throw createCrudFormError(unavailable)
    if (!slot) {
      if (!result.keyRequired) return send({})
      throw createCrudFormError(unavailable)
    }
    key = readPendingKey(slot) ?? `${result.epoch}.${result.issueDate}.${hex(crypto.getRandomValues(new Uint8Array(16)))}`
    writeVersionedPreference(slot, 1, key)
    if (readPendingKey(slot) !== key) throw createCrudFormError(unavailable)
  }
  const clear = () => {
    if (slot && readPendingKey(slot) === key) clearVersionedPreference(slot)
  }
  try {
    const result = await send({ 'Idempotency-Key': key })
    clear()
    return result
  } catch (error) {
    const { status, error: code, outcome } = (error ?? {}) as {
      status?: number
      error?: string
      outcome?: { status?: number; reference?: string }
    }
    const refused = (status === 400 || status === 409 || status === 422) &&
      typeof code === 'string' && code !== 'organization_required' && !code.startsWith('idempotency_')
    const rejectedReceipt = status === 409 && code === 'idempotency_key_expired' &&
      typeof outcome?.status === 'number' && outcome.status >= 400 && outcome.status < 500 && outcome.reference
    if (refused || rejectedReceipt) clear()
    throw error
  }
}

export async function reconcileExpiredAccount(error: unknown, organizationId?: string | null, tenantId?: string | null) {
  const failure = error as { error?: string; outcome?: { status?: number; reference?: string } }
  const id = failure?.outcome?.reference
  if (failure?.error !== 'idempotency_key_expired' || failure.outcome?.status !== 201 || !id) throw error
  const lookup = await apiCall<{ items: { id: string; organizationId: string; tenantId: string }[] }>(
    `/api/ledger/accounts?id=${encodeURIComponent(id)}`, { cache: 'no-store' },
  )
  const account = lookup.result?.items?.[0]
  if (!lookup.ok || account?.id !== id || account.organizationId !== organizationId || account.tenantId !== tenantId) throw error
}

type ChartImportResult = { ok: true; createdAccountTypeCount: number; createdAccountCount: number }
type ChartImportFailure = { ok?: false; error?: string; outcome?: { status?: number; reference?: string } }

export function useChartImport(slot: string | null, organizationId: string | null | undefined, unavailable: string) {
  const [loading, setLoading] = useState(false)
  const submit = useCallback(async () => {
    setLoading(true)
    try {
      return await submitAccountIntent(slot, unavailable, async (headers) => {
        const call = await apiCall<ChartImportResult | ChartImportFailure>(
          '/api/ledger/accounts/import-default-chart-of-accounts',
          { method: 'POST', headers },
        )
        const result = call.result
        if (call.ok && result?.ok) return result
        if (call.ok) throw new TypeError('[internal] Incomplete chart import receipt')
        if (call.status === 409 && !result?.ok && result?.error === 'idempotency_key_expired' &&
            result.outcome?.status === 200 && organizationId && result.outcome.reference === organizationId) {
          return null
        }
        throw Object.assign(new Error('[internal] ledger.accounts.importDefaultChartOfAccounts failed'), {
          ...result,
          status: call.status,
        })
      })
    } finally {
      setLoading(false)
    }
  }, [slot, organizationId, unavailable])
  return { loading, submit }
}
