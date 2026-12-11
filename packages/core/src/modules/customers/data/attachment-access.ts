import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AttachmentAccessInput, AttachmentAccessResolver, ProtectedAttachmentTarget } from '@open-mercato/core/modules/attachments'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { CustomerDeal, CustomerEntity } from './entities'

const recordIdSchema = z.string().uuid()
const notFound = { ok: false, status: 404, reason: 'customer_record_not_found' } as const
const allowed = { ok: true } as const
type OwnerScope = { tenantId: string; organizationId: string }
type CustomerAttachmentResolver = AttachmentAccessResolver & { targetEntity: string }

function canRead(input: AttachmentAccessInput, feature: string): boolean {
  return authorizeFeatures([feature], {
    grantedFeatures: input.subject.userFeatures,
    unrestricted: input.subject.isSuperAdmin,
  })
}

function ownerResolver(
  id: string,
  targetEntity: string,
  readOwner: (input: AttachmentAccessInput, em: EntityManager, scope: OwnerScope, id: string) => Promise<boolean>,
): CustomerAttachmentResolver {
  return {
    id,
    targetEntity,
    targetPartition: '*',
    async resolve(input) {
      const { tenantId, organizationId } = input.subject
      if (!tenantId || !organizationId) return notFound
      const targets = input.targets.filter((target) => target.entityId === targetEntity)
      if (!targets.length || targets.some((target) => !recordIdSchema.safeParse(target.recordId).success)) return notFound

      const em = input.em ?? input.container.resolve<EntityManager>('em')
      const scope = { tenantId, organizationId }
      for (const target of targets) {
        if (input.signal.aborted) return notFound
        if (!(await readOwner(input, em, scope, target.recordId))) return notFound
      }
      return allowed
    },
  }
}

export const attachmentAccessResolvers: CustomerAttachmentResolver[] = [
  ownerResolver('customers.contact-attachments', 'customers:customer_entity', async (input, em, scope, id) => {
    const canReadPeople = canRead(input, 'customers.people.view')
    const canReadCompanies = canRead(input, 'customers.companies.view')
    if (!canReadPeople && !canReadCompanies) return false
    const contact = await findOneWithDecryption(
      em, CustomerEntity, { ...scope, id, deletedAt: null }, { fields: ['id', 'kind'] }, scope,
    )
    return (contact?.kind === 'person' && canReadPeople) || (contact?.kind === 'company' && canReadCompanies)
  }),
  ownerResolver('customers.deal-attachments', 'customers:customer_deal', async (input, em, scope, id) => {
    if (!canRead(input, 'customers.deals.view')) return false
    return Boolean(await findOneWithDecryption(
      em, CustomerDeal, { ...scope, id, deletedAt: null }, { fields: ['id'] }, scope,
    ))
  }),
]

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = attachmentAccessResolvers.map((resolver) => ({
  resolverId: resolver.id,
  targetPartition: '*',
  targetEntity: resolver.targetEntity,
}))
