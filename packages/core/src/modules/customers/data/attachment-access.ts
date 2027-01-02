import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { AttachmentAccessInput, AttachmentAccessResolver, ProtectedAttachmentTarget } from '@open-mercato/core/modules/attachments'
import { createRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { buildAccessSubject } from '@open-mercato/shared/lib/access/subject'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { listGrantsForViewer, listSharedChannelIds } from '../lib/conversationShares'
import { CUSTOMER_INTERACTION_ENTITY_ID } from '../lib/interactionCompatibility'
import { buildEmailVisibilityMikroFilter } from '../lib/visibilityFilter'
import { CustomerDeal, CustomerEntity, CustomerInteraction } from './entities'

const recordIdSchema = z.string().uuid()
const notFound = { ok: false, status: 404, reason: 'customer_record_not_found' } as const
const manageRequired = { ok: false, status: 403, reason: 'customer_manage_required' } as const
const allowed = { ok: true } as const
const INTERACTIONS_VIEW_FEATURE = 'customers.interactions.view'
type OwnerScope = { tenantId: string; organizationId: string }
type CustomerAttachmentResolver = AttachmentAccessResolver & { targetEntity: string }
type KindFeatures = { view: string; manage: string }

function hasFeature(input: AttachmentAccessInput, feature: string): boolean {
  return authorizeFeatures([feature], {
    grantedFeatures: input.subject.userFeatures,
    unrestricted: input.subject.isSuperAdmin,
  })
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
      // The last check before a write must see the current rows, not the ones of the earlier check.
      const cache = input.commitBoundary ? new Map<string, unknown>() : input.cache
      const keyFor = (id: string) => JSON.stringify([input.subject.auth.sub, tenantId, organizationId, id])
      const missing = ids.filter((id) => !cache.has(keyFor(id)))
      if (missing.length > 0) {
        const em = input.em ?? input.container.resolve<EntityManager>('em')
        const owners = await readOwners(em, scope, missing, input)
        if (input.signal.aborted) return denied
        for (const id of missing) cache.set(keyFor(id), owners.get(id) ?? null)
      }

      return ids.every((id) => {
        const kind = cache.get(keyFor(id))
        return typeof kind === 'string' && allowedKinds.has(kind)
      }) ? allowed : denied
    },
  }
}

/** The interactions the interactions list shows to this caller. */
async function readListedInteractions(
  em: EntityManager,
  scope: OwnerScope,
  ids: string[],
  input: AttachmentAccessInput,
): Promise<Map<string, string>> {
  const { auth } = input.subject
  const viewerUserId = auth.isApiKey ? null : auth.sub
  const [sharedConversations, sharedChannelIds] = await Promise.all([
    listGrantsForViewer(em, scope, viewerUserId),
    listSharedChannelIds(em, scope, viewerUserId),
  ])
  const interactions = await findWithDecryption(
    em,
    CustomerInteraction,
    {
      ...scope,
      id: { $in: ids },
      deletedAt: null,
      ...buildEmailVisibilityMikroFilter({
        currentUserId: viewerUserId,
        userFeatures: undefined,
        sharedConversations,
        sharedChannelIds,
      }),
    },
    { fields: ['id'] },
    scope,
  )
  const recordAccess = createRecordReadGuard(input.container, () => buildAccessSubject({
    auth,
    requiredFeatures: [INTERACTIONS_VIEW_FEATURE],
    effectiveOrganizationId: scope.organizationId,
  }))
  const listedIds = await recordAccess.filterIds(CUSTOMER_INTERACTION_ENTITY_ID, interactions.map(({ id }) => id))
  return new Map(listedIds.map((id) => [id, 'interaction']))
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
  ]), async (em, scope, ids) => {
    const deals = await findWithDecryption(
      em, CustomerDeal, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id'] }, scope,
    )
    return new Map(deals.map((deal) => [deal.id, 'deal']))
  }),
  ownerResolver('customers.interaction-attachments', CUSTOMER_INTERACTION_ENTITY_ID, new Map([
    ['interaction', { view: INTERACTIONS_VIEW_FEATURE, manage: 'customers.interactions.manage' }],
  ]), readListedInteractions),
]

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = attachmentAccessResolvers.map((resolver) => ({
  resolverId: resolver.id,
  targetPartition: '*',
  targetEntity: resolver.targetEntity,
}))
