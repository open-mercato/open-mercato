import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CustomerEntity } from '../../data/entities'
import { lockCompanyHierarchy } from '../companyHierarchy'

export function resolveTrustedTenantId(ctx: CommandRuntimeContext): string | null {
  const tenantId = ctx.auth ? ctx.auth.tenantId : ctx.systemActor === true ? ctx.organizationScope?.tenantId : null
  return tenantId || null
}

type ParentLock = { parentId: string; tenantId: string; organizationId: string }

function parentWhere({ parentId, tenantId, organizationId }: ParentLock) {
  return { id: parentId, tenantId, organizationId, kind: { $in: ['person' as const, 'company' as const] }, deletedAt: null }
}

export function lockContactPointParent(em: EntityManager, lock: ParentLock) {
  const { tenantId, organizationId } = lock
  return findOneWithDecryption(em, CustomerEntity, parentWhere(lock), {
    fields: ['id', 'tenantId', 'organizationId', 'kind', 'deletedAt'], lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
  }, { tenantId, organizationId })
}

export function loadLockedContactPointParent(em: EntityManager, lock: ParentLock): Promise<CustomerEntity | null> {
  const { tenantId, organizationId } = lock
  return findOneWithDecryption(em, CustomerEntity, parentWhere(lock), { refresh: true }, { tenantId, organizationId })
}

export async function lockCompanyHierarchyThenParent(
  em: EntityManager,
  { parentId, tenantId, organizationId }: ParentLock,
): Promise<CustomerEntity | null> {
  const scope = { tenantId, organizationId }
  const { translate } = await resolveTranslations()
  await lockCompanyHierarchy(em, scope, translate)
  return findOneWithDecryption(
    em, CustomerEntity, { id: parentId, ...scope, kind: 'company', deletedAt: null },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope,
  )
}
