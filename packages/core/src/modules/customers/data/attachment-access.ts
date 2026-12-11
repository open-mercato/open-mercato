import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AttachmentAccessInput, AttachmentAccessResolver, ProtectedAttachmentTarget } from '@open-mercato/core/modules/attachments'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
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
  featuresByKind: ReadonlyMap<string, string>,
  readOwners: (em: EntityManager, scope: OwnerScope, ids: string[]) => Promise<Map<string, string>>,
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

      const allowedKinds = new Set([...featuresByKind].filter(([, feature]) => canRead(input, feature)).map(([kind]) => kind))
      if (allowedKinds.size === 0 || input.signal.aborted) return notFound

      const scope = { tenantId, organizationId }
      const ids = [...new Set(targets.map((target) => target.recordId))]
      const keyFor = (id: string) => JSON.stringify([input.action, tenantId, organizationId, id])
      const missing = ids.filter((id) => !input.cache.has(keyFor(id)))
      if (missing.length > 0) {
        const em = input.em ?? input.container.resolve<EntityManager>('em')
        const owners = await readOwners(em, scope, missing)
        if (input.signal.aborted) return notFound
        for (const id of missing) input.cache.set(keyFor(id), owners.get(id) ?? null)
      }

      return ids.every((id) => {
        const kind = input.cache.get(keyFor(id))
        return typeof kind === 'string' && allowedKinds.has(kind)
      }) ? allowed : notFound
    },
  }
}

export const attachmentAccessResolvers: CustomerAttachmentResolver[] = [
  ownerResolver('customers.contact-attachments', 'customers:customer_entity', new Map([
    ['person', 'customers.people.view'],
    ['company', 'customers.companies.view'],
  ]), async (em, scope, ids) => {
    const contacts = await findWithDecryption(
      em, CustomerEntity, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id', 'kind'] }, scope,
    )
    return new Map(contacts.map((contact) => [contact.id, contact.kind]))
  }),
  ownerResolver('customers.deal-attachments', 'customers:customer_deal', new Map([
    ['deal', 'customers.deals.view'],
  ]), async (em, scope, ids) => {
    const deals = await findWithDecryption(
      em, CustomerDeal, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id'] }, scope,
    )
    return new Map(deals.map((deal) => [deal.id, 'deal']))
  }),
]

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = attachmentAccessResolvers.map((resolver) => ({
  resolverId: resolver.id,
  targetPartition: '*',
  targetEntity: resolver.targetEntity,
}))
