import type { EntityManager } from '@mikro-orm/postgresql'
import { isEncryptedReadEnabled } from './readGate'
import { isEncryptionUnavailableError } from './encryptionUnavailableError'
import { decryptCustomFieldValue } from './customFieldValues'
import { resolveCustomFieldKind, type CustomFieldKindMap } from '../custom-fields/kinds'
import type { KyselyPolicyExecutor } from './policyMemo'
import type { DecryptStatus, TenantDataEncryptionService } from './tenantDataEncryptionService'

export type IndexDocScope = {
  tenantId: string | null
  organizationId?: string | null
  em?: EntityManager
  trx?: KyselyPolicyExecutor
}

async function decryptValue(
  value: unknown,
  scope: IndexDocScope,
  service: TenantDataEncryptionService | null,
  cache: Map<string | null, string | null> | undefined,
  kind: string | null,
  status?: DecryptStatus,
): Promise<unknown> {
  if (Array.isArray(value)) {
    return Promise.all(
      value.map((entry) => decryptCustomFieldValue(entry, scope.tenantId, service, cache, { kind, status })),
    )
  }
  return decryptCustomFieldValue(value, scope.tenantId, service, cache, { kind, status })
}

export async function decryptIndexDocCustomFields(
  doc: Record<string, unknown>,
  scope: IndexDocScope,
  service: TenantDataEncryptionService | null,
  cache?: Map<string | null, string | null>,
  kinds?: CustomFieldKindMap | null,
  status?: DecryptStatus,
): Promise<Record<string, unknown>> {
  // HybridQueryEngine aliases cf keys as `cf_<key>` (sanitized), while index docs use `cf:<key>`.
  // Support both shapes to keep decryption consistent across query paths.
  const keys = Object.keys(doc).filter((key) => key.startsWith('cf:') || key.startsWith('cf_'))
  if (!keys.length) return doc

  const working: Record<string, unknown> = { ...doc }
  await Promise.all(
    keys.map(async (key) => {
      try {
        // Without the field's kind, `decryptCustomFieldValue` falls back to `JSON.parse` and
        // retypes string-typed values whose plaintext looks like JSON — `"123"` becomes 123
        // and `"true"` becomes true (issue #5968). An unresolved kind keeps the legacy path.
        working[key] = await decryptValue(working[key], scope, service, cache, resolveCustomFieldKind(kinds, key), status)
      } catch (err) {
        if (isEncryptionUnavailableError(err)) throw err
        if (status) status.readKeyAvailable = false
      }
    }),
  )
  return working
}

function resolveParentCustomerEntityId(doc: Record<string, unknown>): string | null {
  const candidate = doc.entity_id ?? doc.entityId
  if (candidate === null || candidate === undefined) return null
  const text = String(candidate).trim()
  return text.length > 0 ? text : null
}

export async function decryptIndexDocForSearch(
  entityId: string,
  doc: Record<string, unknown>,
  scope: IndexDocScope,
  service: TenantDataEncryptionService | null,
  cache?: Map<string | null, string | null>,
  kinds?: CustomFieldKindMap | null,
  status?: DecryptStatus,
): Promise<Record<string, unknown>> {
  if (!service || typeof service.decryptEntityPayload !== 'function') {
    return decryptIndexDocCustomFields(doc, scope, service, cache, kinds, status)
  }
  if (!isEncryptedReadEnabled(service)) {
    return decryptIndexDocCustomFields(doc, scope, service, cache, kinds, status)
  }

  let working: Record<string, unknown> = doc
  const decryptOptions = status || scope.em || scope.trx
    ? {
        ...(status ? { status } : {}),
        ...(scope.em ? { em: scope.em } : {}),
        ...(scope.trx ? { trx: scope.trx } : {}),
      }
    : undefined
  const decryptEntity = async (targetEntityId: string, recordIdOverride?: string | null) => {
    const args = [targetEntityId, working, scope.tenantId ?? null, scope.organizationId ?? null] as const
    const effectiveOptions = recordIdOverride
      ? { ...(decryptOptions ?? {}), recordId: recordIdOverride }
      : decryptOptions
    const decrypted = effectiveOptions
      ? await service.decryptEntityPayload(...args, effectiveOptions)
      : await service.decryptEntityPayload(...args)
    working = { ...working, ...decrypted }
  }

  await decryptEntity(entityId)
  if (entityId === 'customers:customer_person_profile' || entityId === 'customers:customer_company_profile') {
    await decryptEntity('customers:customer_entity', resolveParentCustomerEntityId(working))
  }

  return decryptIndexDocCustomFields(working, scope, service, cache, kinds, status)
}

export async function encryptIndexDocForStorage(
  entityId: string,
  doc: Record<string, unknown>,
  scope: IndexDocScope,
  service: TenantDataEncryptionService | null,
): Promise<Record<string, unknown>> {
  if (!service || typeof service.encryptEntityPayload !== 'function') return doc

  let working: Record<string, unknown> = doc
  const encryptOptions = scope.em || scope.trx
    ? {
        ...(scope.em ? { em: scope.em } : {}),
        ...(scope.trx ? { trx: scope.trx } : {}),
      }
    : undefined
  const encryptEntity = async (targetEntityId: string, recordIdOverride?: string | null) => {
    const args = [targetEntityId, working, scope.tenantId ?? null, scope.organizationId ?? null] as const
    const effectiveOptions = recordIdOverride
      ? { ...(encryptOptions ?? {}), recordId: recordIdOverride }
      : encryptOptions
    const encrypted = effectiveOptions
      ? await service.encryptEntityPayload(...args, effectiveOptions)
      : await service.encryptEntityPayload(...args)
    working = { ...working, ...encrypted }
  }

  await encryptEntity(entityId)
  if (entityId === 'customers:customer_person_profile' || entityId === 'customers:customer_company_profile') {
    await encryptEntity('customers:customer_entity', resolveParentCustomerEntityId(working))
  }

  return working
}
