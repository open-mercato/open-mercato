import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'

/**
 * Optional DI hook registered by Enterprise Privacy (`privacy`) so tenant
 * restore / lifecycle mutations in `directory` cannot overlap an active or
 * incomplete tenant purge. Core `directory` resolves this softly without any
 * static dependency on `@open-mercato/enterprise`.
 */
export const TENANT_PURGE_INTERLOCK_DI_KEY = 'tenantPurgeInterlock'

export const TENANT_LIFECYCLE_LOCK_PREFIX = 'directory_tenant_lifecycle'

export type TenantLifecycleAction = 'restore' | 'update' | 'delete'

export type TenantPurgeInterlock = {
  assertCanMutateTenant(
    tx: EntityManager,
    tenantId: string,
    action: TenantLifecycleAction,
  ): Promise<void>
}

export function buildTenantLifecycleLockKey(tenantId: string): string {
  return `${TENANT_LIFECYCLE_LOCK_PREFIX}:${tenantId.trim().toLowerCase()}`
}

/**
 * Acquires the per-tenant PostgreSQL transaction-scoped advisory lock shared
 * between `directory` tenant lifecycle mutations (delete / restore / update)
 * and Enterprise `privacy` tenant purge claim / pre-write gates.
 */
export async function acquireTenantLifecycleLock(
  tx: EntityManager,
  tenantId: string,
): Promise<void> {
  if (typeof (tx as { execute?: unknown }).execute === 'function') {
    await tx.execute('select pg_advisory_xact_lock(hashtext(?))', [
      buildTenantLifecycleLockKey(tenantId),
    ])
  }
}

export async function assertTenantPurgeInterlock(
  container: AwilixContainer,
  tx: EntityManager,
  tenantId: string,
  action: TenantLifecycleAction,
): Promise<void> {
  const registry = container as AwilixContainer & { hasRegistration?: (name: string) => boolean }
  let interlock: TenantPurgeInterlock | undefined
  if (typeof registry.hasRegistration === 'function') {
    if (!registry.hasRegistration(TENANT_PURGE_INTERLOCK_DI_KEY)) return
    interlock = tryResolve<TenantPurgeInterlock>(container, TENANT_PURGE_INTERLOCK_DI_KEY)
  } else {
    try {
      interlock = tryResolve<TenantPurgeInterlock>(container, TENANT_PURGE_INTERLOCK_DI_KEY)
    } catch {
      return
    }
  }
  if (!interlock || typeof interlock.assertCanMutateTenant !== 'function') return
  await interlock.assertCanMutateTenant(tx, tenantId, action)
}
