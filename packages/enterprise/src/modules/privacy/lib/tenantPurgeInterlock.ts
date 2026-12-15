import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type {
  TenantLifecycleAction,
  TenantPurgeInterlock,
} from '@open-mercato/core/modules/directory/lib/tenantLifecycleLock'
import { PrivacyGovernanceOperation } from '../data/entities'

const BLOCKING_PURGE_STATUSES = ['queued', 'running', 'incomplete'] as const

/**
 * Blocks directory tenant restore / lifecycle mutations while a `tenant_purge`
 * governance operation is queued, running, or incomplete (partially purged).
 *
 * Called inside the same PostgreSQL transaction that holds
 * `directory_tenant_lifecycle:<tenantId>` advisory lock so concurrent purge
 * and restore strictly serialize without overlap.
 */
export function createPrivacyTenantPurgeInterlock(): TenantPurgeInterlock {
  return {
    async assertCanMutateTenant(
      tx: EntityManager,
      tenantId: string,
      _action: TenantLifecycleAction,
    ): Promise<void> {
      const normalized = typeof tenantId === 'string' ? tenantId.trim() : ''
      if (!normalized) return

      const blocking = await tx.getRepository(PrivacyGovernanceOperation).findOne(
        {
          tenantId: normalized,
          kind: 'tenant_purge',
          status: { $in: [...BLOCKING_PURGE_STATUSES] },
        },
        { orderBy: { createdAt: 'desc' } },
      )

      if (blocking) {
        throw new CrudHttpError(409, {
          error:
            'Cannot restore or modify this tenant while a tenant purge operation is active or incomplete.',
          code: 'tenant_purge_in_progress',
          operationId: blocking.id,
          status: blocking.status,
        })
      }
    },
  }
}
