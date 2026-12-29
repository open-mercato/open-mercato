import type { EntityManager } from '@mikro-orm/postgresql'
import type { CustomerUser } from '../data/entities'

type CustomerScopeDatabase = {
  customer_users: { id: string; tenant_id: string; organization_id: string }
}

export async function lockCustomerForPasswordChange(em: EntityManager, user: CustomerUser): Promise<boolean> {
  const owner = await em.getKysely<CustomerScopeDatabase>()
    .selectFrom('customer_users')
    .select('id')
    .where('id', '=', user.id)
    .where('tenant_id', '=', user.tenantId)
    .where('organization_id', '=', user.organizationId)
    .forUpdate()
    .executeTakeFirst()
  return Boolean(owner)
}
