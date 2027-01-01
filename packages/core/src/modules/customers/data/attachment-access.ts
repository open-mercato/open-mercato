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

async function filterRecordAccessIds(
  em: EntityManager,
  scope: OwnerScope,
  entityId: string,
  features: KindFeatures,
  ids: string[],
  input: AttachmentAccessInput,
  isManageAction: boolean,
): Promise<string[]> {
  if (ids.length === 0) return []
  if (!input.container || typeof input.container.resolve !== 'function') return ids
  const recordAccess = getRecordAccess(input.container)
  const queryHook = recordAccess.queryHook as WriteCapableQueryHook | null
  if (!queryHook || !queryHook.governs(entityId)) return ids
  const subject = buildAccessSubject({
    auth: input.subject.auth,
    requiredFeatures: [isManageAction ? features.manage : features.view],
    effectiveOrganizationId: scope.organizationId,
  })
  const runIdQuery = createKyselyIdQueryRunner(() => em)
  const readableIds = await createRecordAccess({ queryHook, runIdQuery }).filterReadableIds(entityId, subject, ids)
  if (!isManageAction || typeof queryHook.decideWrite !== 'function') return readableIds
  const writeHook: AccessScopeQueryHook = {
    governs: (target) => queryHook.governs(target),
    decide: (target, nextSubject) => queryHook.decideWrite!(target, nextSubject),
  }
  return createRecordAccess({ queryHook: writeHook, runIdQuery }).filterReadableIds(entityId, subject, readableIds)
}

const CONTACT_ENTITY = 'customers:customer_entity'
const DEAL_ENTITY = 'customers:customer_deal'
const DEAL_FEATURES: KindFeatures = { view: 'customers.deals.view', manage: 'customers.deals.manage' }
const CONTACT_FEATURES = new Map<string, KindFeatures>([
  ['person', { view: 'customers.people.view', manage: 'customers.people.manage' }],
  ['company', { view: 'customers.companies.view', manage: 'customers.companies.manage' }],
])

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
  ownerResolver('customers.contact-attachments', CONTACT_ENTITY, CONTACT_FEATURES, async (em, scope, ids, input, isManageAction) => {
    const contacts = await findWithDecryption(
      em, CustomerEntity, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id', 'kind'] }, scope,
    )
    const allowed = new Map<string, string>()
    for (const [kind, features] of CONTACT_FEATURES) {
      const kindIds = contacts.filter((contact) => contact.kind === kind).map((contact) => contact.id)
      const allowedIds = await filterRecordAccessIds(em, scope, CONTACT_ENTITY, features, kindIds, input, isManageAction)
      for (const id of allowedIds) allowed.set(id, kind)
    }
    return allowed
  }),
  ownerResolver('customers.deal-attachments', DEAL_ENTITY, new Map([['deal', DEAL_FEATURES]]), async (em, scope, ids, input, isManageAction) => {
    const deals = await findWithDecryption(
      em, CustomerDeal, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id'] }, scope,
    )
    const allowedIds = await filterRecordAccessIds(
      em,
      scope,
      DEAL_ENTITY,
      DEAL_FEATURES,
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
