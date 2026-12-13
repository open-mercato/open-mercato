import crypto from 'node:crypto'
import { z } from 'zod'
import type { Module } from '@open-mercato/shared/modules/registry'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

export const ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID = 'auth'
export const ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME = 'role_acl_sync_fingerprint'
export const ROLE_ACL_SYNC_FINGERPRINT_VERSION = 1

export type RoleAclSyncFingerprintModule = Pick<Module, 'id' | 'setup'>

const fingerprintRecordSchema = z.object({
  version: z.number().int().positive(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  includeSuperadminRole: z.boolean(),
  syncedAt: z.string().min(1),
  tenantCount: z.number().int().nonnegative(),
})

export type RoleAclSyncFingerprintRecord = z.infer<typeof fingerprintRecordSchema>

export type RoleAclSyncStateStore = {
  getRecord(
    moduleId: string,
    name: string,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<{ value: unknown; source?: string } | null>
  setValue(
    moduleId: string,
    name: string,
    value: unknown,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<unknown>
  invalidate?(
    moduleId: string,
    name?: string,
    scope?: { tenantId?: string | null; organizationId?: string | null },
  ): Promise<void>
}

function compareCodePoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function normalizeRoleFeaturesMap(
  raw: Record<string, unknown> | undefined,
  options: { trim: boolean },
): Record<string, string[]> {
  if (!raw || typeof raw !== 'object') return {}
  const merged = new Map<string, Set<string>>()
  for (const [rawRole, rawFeatures] of Object.entries(raw)) {
    const role = options.trim ? rawRole.trim() : rawRole
    if (!role || !Array.isArray(rawFeatures)) continue
    let bucket = merged.get(role)
    for (const rawFeature of rawFeatures) {
      if (typeof rawFeature !== 'string') continue
      const feature = options.trim ? rawFeature.trim() : rawFeature
      if (!feature) continue
      if (!bucket) {
        bucket = new Set<string>()
        merged.set(role, bucket)
      }
      bucket.add(feature)
    }
  }
  const sortedRoles = Array.from(merged.keys()).sort(compareCodePoints)
  const normalized: Record<string, string[]> = {}
  for (const role of sortedRoles) {
    const features = Array.from(merged.get(role) ?? []).sort(compareCodePoints)
    if (features.length > 0) normalized[role] = features
  }
  return normalized
}

/**
 * Computes a deterministic SHA-256 fingerprint over all enabled module IDs,
 * their declared `defaultRoleFeatures` and `defaultCustomerRoleFeatures`,
 * and the `includeSuperadminRole` flag.
 */
export function computeRoleAclSyncFingerprint(
  modules: readonly RoleAclSyncFingerprintModule[],
  options: { includeSuperadminRole?: boolean } = {},
): string {
  const includeSuperadminRole = options.includeSuperadminRole ?? true
  const byModuleId = new Map<
    string,
    {
      defaultRoleFeatures: Map<string, Set<string>>
      defaultCustomerRoleFeatures: Map<string, Set<string>>
    }
  >()

  for (const mod of modules) {
    if (!mod?.id) continue
    let entry = byModuleId.get(mod.id)
    if (!entry) {
      entry = {
        defaultRoleFeatures: new Map(),
        defaultCustomerRoleFeatures: new Map(),
      }
      byModuleId.set(mod.id, entry)
    }
    const staff = normalizeRoleFeaturesMap(
      mod.setup?.defaultRoleFeatures as Record<string, unknown> | undefined,
      { trim: false },
    )
    for (const [role, features] of Object.entries(staff)) {
      let bucket = entry.defaultRoleFeatures.get(role)
      if (!bucket) {
        bucket = new Set<string>()
        entry.defaultRoleFeatures.set(role, bucket)
      }
      for (const feature of features) bucket.add(feature)
    }
    const customer = normalizeRoleFeaturesMap(
      mod.setup?.defaultCustomerRoleFeatures as Record<string, unknown> | undefined,
      { trim: true },
    )
    for (const [role, features] of Object.entries(customer)) {
      let bucket = entry.defaultCustomerRoleFeatures.get(role)
      if (!bucket) {
        bucket = new Set<string>()
        entry.defaultCustomerRoleFeatures.set(role, bucket)
      }
      for (const feature of features) bucket.add(feature)
    }
  }

  const canonicalModules = Array.from(byModuleId.keys())
    .sort(compareCodePoints)
    .map((id) => {
      const entry = byModuleId.get(id)!
      const defaultRoleFeatures: Record<string, string[]> = {}
      for (const role of Array.from(entry.defaultRoleFeatures.keys()).sort(compareCodePoints)) {
        const features = Array.from(entry.defaultRoleFeatures.get(role) ?? []).sort(compareCodePoints)
        if (features.length > 0) defaultRoleFeatures[role] = features
      }
      const defaultCustomerRoleFeatures: Record<string, string[]> = {}
      for (const role of Array.from(entry.defaultCustomerRoleFeatures.keys()).sort(compareCodePoints)) {
        const features = Array.from(entry.defaultCustomerRoleFeatures.get(role) ?? []).sort(compareCodePoints)
        if (features.length > 0) defaultCustomerRoleFeatures[role] = features
      }
      return {
        id,
        defaultRoleFeatures,
        defaultCustomerRoleFeatures,
      }
    })

  const payload = JSON.stringify({
    version: ROLE_ACL_SYNC_FINGERPRINT_VERSION,
    includeSuperadminRole,
    modules: canonicalModules,
  })
  return crypto.createHash('sha256').update(payload).digest('hex')
}

function isRoleAclSyncStateStore(value: unknown): value is RoleAclSyncStateStore {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<RoleAclSyncStateStore>
  return typeof candidate.getRecord === 'function' && typeof candidate.setValue === 'function'
}

export function resolveRoleAclSyncStateStore(
  resolve: (name: string) => unknown,
): RoleAclSyncStateStore | null {
  try {
    const service = resolve('moduleConfigService')
    return isRoleAclSyncStateStore(service) ? service : null
  } catch {
    return null
  }
}

export async function readStoredRoleAclSyncFingerprint(
  store: RoleAclSyncStateStore,
): Promise<RoleAclSyncFingerprintRecord | null> {
  if (typeof store.invalidate === 'function') {
    try {
      await store.invalidate(
        ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID,
        ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME,
        { tenantId: null, organizationId: null },
      )
    } catch (error) {
      getTelemetryRuntime()?.reportError(error, {
        module: 'auth',
        code: 'auth.sync_role_acls_fingerprint_cache_invalidation_failed',
      })
    }
  }
  const record = await store.getRecord(
    ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID,
    ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME,
    { tenantId: null, organizationId: null },
  )
  if (!record || record.source === 'tenant') return null
  const parsed = fingerprintRecordSchema.safeParse(record.value)
  return parsed.success ? parsed.data : null
}

export async function writeStoredRoleAclSyncFingerprint(
  store: RoleAclSyncStateStore,
  record: RoleAclSyncFingerprintRecord,
): Promise<void> {
  await store.setValue(
    ROLE_ACL_SYNC_FINGERPRINT_MODULE_ID,
    ROLE_ACL_SYNC_FINGERPRINT_CONFIG_NAME,
    record,
    { tenantId: null, organizationId: null },
  )
}
