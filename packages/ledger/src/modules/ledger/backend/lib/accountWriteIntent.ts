import { clearVersionedPreference, readVersionedPreference, writeVersionedPreference } from '@open-mercato/shared/lib/browser/versionedPreference'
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
    const { ok, result } = await apiCall<KeyParameters>('/api/ledger/idempotency', { cache: 'no-store' })
    if (!ok || !result?.epoch || !result.issueDate) throw createCrudFormError(unavailable)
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
