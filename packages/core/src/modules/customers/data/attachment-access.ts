import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AttachmentAccessInput, AttachmentAccessResolver, ProtectedAttachmentTarget } from '@open-mercato/core/modules/attachments'
import {
  buildAccessSubject,
  createKyselyIdQueryRunner,
  createRecordAccess,
  getRecordAccess,
  type AccessScopeQueryHook,
  type AccessSubject,
  type RowAccessDecision,
} from '@open-mercato/shared/lib/access'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { CustomerDeal, CustomerEntity } from './entities'

const recordIdSchema = z.string().uuid()
const notFound = { ok: false, status: 404, reason: 'customer_record_not_found' } as const
const manageRequired = { ok: false, status: 403, reason: 'customer_manage_required' } as const
const allowed = { ok: true } as const
type OwnerScope = { tenantId: string; organizationId: string }
type CustomerAttachmentResolver = AttachmentAccessResolver & { targetEntity: string }
type KindFeatures = { view: string; manage: string }
type WriteCapableQueryHook = AccessScopeQueryHook & {
  decideWrite?: (entityId: string, subject: AccessSubject) => Promise<RowAccessDecision>
}

function hasFeature(input: AttachmentAccessInput, feature: string): boolean {
  return authorizeFeatures([feature], {
    grantedFeatures: input.subject.userFeatures,
    unrestricted: input.subject.isSuperAdmin,
  })
}

async function filterRecordAccessDealIds(
  em: EntityManager,
  scope: OwnerScope,
  ids: string[],
  input: AttachmentAccessInput,
  isManageAction: boolean,
): Promise<string[]> {
  if (ids.length === 0) return []
  if (!input.container || typeof input.container.resolve !== 'function') return ids
  const recordAccess = getRecordAccess(input.container)
  const queryHook = recordAccess.queryHook as WriteCapableQueryHook | null
  if (!queryHook || !queryHook.governs('customers:customer_deal')) return ids
  const subject = buildAccessSubject({
    auth: input.subject.auth,
    requiredFeatures: [isManageAction ? 'customers.deals.manage' : 'customers.deals.view'],
    effectiveOrganizationId: scope.organizationId,
  })
  const effectiveHook: AccessScopeQueryHook = isManageAction && typeof queryHook.decideWrite === 'function'
    ? {
      governs: (entityId) => queryHook.governs(entityId),
      decide: (entityId, nextSubject) => queryHook.decideWrite!(entityId, nextSubject),
    }
    : queryHook
  const access = createRecordAccess({
    queryHook: effectiveHook,
    runIdQuery: createKyselyIdQueryRunner(() => em),
  })
  return access.filterReadableIds('customers:customer_deal', subject, ids)
}

function ownerResolver(
  id: string,
  targetEntity: string,
  featuresByKind: ReadonlyMap<string, KindFeatures>,
  readOwners: (
    em: EntityManager,
    scope: OwnerScope,
    ids: string[],
    input: AttachmentAccessInput,
    isManageAction: boolean,
  ) => Promise<Map<string, string>>,
): CustomerAttachmentResolver {
  return {
    id,
    targetEntity,
    targetPartition: '*',
    async resolve(input) {
      const isManageAction = input.action === 'delete' || input.action === 'reassign' || input.action === 'create'
      const denied = isManageAction ? manageRequired : notFound
      const { tenantId, organizationId } = input.subject
      if (!tenantId || !organizationId) return denied
      const targets = input.targets.filter((target) => target.entityId === targetEntity)
      if (!targets.length || targets.some((target) => !recordIdSchema.safeParse(target.recordId).success)) return denied

      const allowedKinds = new Set(
        [...featuresByKind]
          .filter(([, features]) => hasFeature(input, isManageAction ? features.manage : features.view))
          .map(([kind]) => kind),
      )
      if (allowedKinds.size === 0 || input.signal.aborted) return denied

      const scope = { tenantId, organizationId }
      const ids = [...new Set(targets.map((target) => target.recordId))]
      const keyFor = (id: string) => JSON.stringify([tenantId, organizationId, isManageAction ? 'manage' : 'read', id])
      const missing = ids.filter((id) => !input.cache.has(keyFor(id)))
      if (missing.length > 0) {
        const em = input.em ?? input.container.resolve<EntityManager>('em')
        const owners = await readOwners(em, scope, missing, input, isManageAction)
        if (input.signal.aborted) return denied
        for (const id of missing) input.cache.set(keyFor(id), owners.get(id) ?? null)
      }

      return ids.every((id) => {
        const kind = input.cache.get(keyFor(id))
        return typeof kind === 'string' && allowedKinds.has(kind)
      }) ? allowed : denied
    },
  }
}

export const attachmentAccessResolvers: CustomerAttachmentResolver[] = [
  ownerResolver('customers.contact-attachments', 'customers:customer_entity', new Map([
    ['person', { view: 'customers.people.view', manage: 'customers.people.manage' }],
    ['company', { view: 'customers.companies.view', manage: 'customers.companies.manage' }],
  ]), async (em, scope, ids) => {
    const contacts = await findWithDecryption(
      em, CustomerEntity, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id', 'kind'] }, scope,
    )
    return new Map(contacts.map((contact) => [contact.id, contact.kind]))
  }),
  ownerResolver('customers.deal-attachments', 'customers:customer_deal', new Map([
    ['deal', { view: 'customers.deals.view', manage: 'customers.deals.manage' }],
  ]), async (em, scope, ids, input, isManageAction) => {
    const deals = await findWithDecryption(
      em, CustomerDeal, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id'] }, scope,
    )
    const allowedIds = await filterRecordAccessDealIds(
      em,
      scope,
      deals.map((deal) => deal.id),
      input,
      isManageAction,
    )
    return new Map(allowedIds.map((id) => [id, 'deal']))
  }),
]

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = attachmentAccessResolvers.map((resolver) => ({
  resolverId: resolver.id,
  targetPartition: '*',
  targetEntity: resolver.targetEntity,
}))
