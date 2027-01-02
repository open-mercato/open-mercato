import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  AttachmentAccessInput,
  AttachmentAccessPrefetchInput,
  AttachmentAccessResolver,
  ProtectedAttachmentTarget,
} from '@open-mercato/core/modules/attachments'
import { createRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { buildAccessSubject } from '@open-mercato/shared/lib/access/subject'
import { isGuidShape } from '@open-mercato/shared/lib/crud/ids'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { listGrantsForViewer, listSharedChannelIds } from '../lib/conversationShares'
import { CUSTOMER_INTERACTION_ENTITY_ID } from '../lib/interactionCompatibility'
import { buildEmailVisibilityMikroFilter } from '../lib/visibilityFilter'
import { CustomerActivity, CustomerDeal, CustomerEntity, CustomerInteraction } from './entities'

type OwnerScope = { tenantId: string; organizationId: string }
type CustomerAttachmentResolver = AttachmentAccessResolver & { targetEntity: string }
type OwnerCache = Map<string, unknown>
type OwnerLookup = { em: EntityManager; scope: OwnerScope; ids: string[]; viewerUserId: string | null; cache: OwnerCache }
type EmailShares = [Awaited<ReturnType<typeof listGrantsForViewer>>, Awaited<ReturnType<typeof listSharedChannelIds>>]

type OwnerKind = {
  view: string
  manage: string
  /** Entity whose record access rules apply to this kind. */
  recordEntity?: string
}

type OwnerRule = {
  id: string
  targetEntity: string
  kinds: ReadonlyMap<string, OwnerKind>
  /** Passes ids that are not UUIDs to `readOwners` instead of denying them. */
  acceptsAnyId?: boolean
  readOwners(lookup: OwnerLookup): Promise<Map<string, string>>
}

const CONTACT_ENTITY_ID = 'customers:customer_entity'
const DEAL_ENTITY_ID = 'customers:customer_deal'
const ACTIVITY_ENTITY_ID = 'customers:customer_activity'
const WRITE_ACTIONS: ReadonlySet<AttachmentAccessInput['action']> = new Set(['create', 'reassign', 'delete'])
const notFound = { ok: false, status: 404, reason: 'customer_record_not_found' } as const
const manageRequired = { ok: false, status: 403, reason: 'customer_manage_required' } as const
const allowed = { ok: true } as const

function ownerScope(input: AttachmentAccessPrefetchInput): OwnerScope | null {
  const { tenantId, organizationId } = input.subject
  return tenantId && organizationId ? { tenantId, organizationId } : null
}

function resolveAllowedKinds(input: AttachmentAccessPrefetchInput, kinds: OwnerRule['kinds']): Set<string> {
  const feature = WRITE_ACTIONS.has(input.action) ? 'manage' : 'view'
  return new Set([...kinds].filter(([, kind]) => authorizeFeatures([kind[feature]], {
    grantedFeatures: input.subject.userFeatures,
    unrestricted: input.subject.isSuperAdmin,
  })).map(([name]) => name))
}

/** Keeps the owners that the detail route of their kind opens for this caller. */
async function filterReadableOwners(
  input: AttachmentAccessPrefetchInput,
  scope: OwnerScope,
  kinds: OwnerRule['kinds'],
  owners: Map<string, string>,
): Promise<Map<string, string>> {
  const readable = new Map<string, string>()
  const feature = WRITE_ACTIONS.has(input.action) ? 'manage' : 'view'
  for (const [name, { recordEntity, ...features }] of kinds) {
    const ids = [...owners].filter(([, kind]) => kind === name).map(([id]) => id)
    if (ids.length === 0) continue
    const readableIds = recordEntity
      ? await createRecordReadGuard(input.container, () => buildAccessSubject({
        auth: input.subject.auth,
        requiredFeatures: [features[feature]],
        effectiveOrganizationId: scope.organizationId,
      })).filterIds(recordEntity, ids)
      : ids
    for (const id of readableIds) readable.set(id, name)
  }
  return readable
}

function ownerResolver(rule: OwnerRule): CustomerAttachmentResolver {
  const keyFor = (input: AttachmentAccessPrefetchInput, scope: OwnerScope, id: string) => (
    JSON.stringify(['owner', WRITE_ACTIONS.has(input.action), input.subject.auth.sub, scope.tenantId, scope.organizationId, id])
  )
  const isOwnerId = (id: string) => rule.acceptsAnyId === true || isGuidShape(id)
  const ownerIds = (input: AttachmentAccessPrefetchInput) => [...new Set(
    input.targets
      .filter((target) => target.entityId === rule.targetEntity)
      .map((target) => target.recordId.toLowerCase()),
  )]

  async function loadOwners(
    input: AttachmentAccessPrefetchInput,
    scope: OwnerScope,
    ids: string[],
    cache: OwnerCache,
  ): Promise<void> {
    const missing = ids.filter((id) => !cache.has(keyFor(input, scope, id)))
    if (missing.length === 0) return
    const { auth } = input.subject
    const owners = await rule.readOwners({
      em: input.em ?? input.container.resolve<EntityManager>('em'),
      scope,
      ids: missing,
      viewerUserId: auth.isApiKey ? null : auth.sub,
      cache,
    })
    const readable = await filterReadableOwners(input, scope, rule.kinds, owners)
    for (const id of missing) cache.set(keyFor(input, scope, id), readable.get(id) ?? null)
  }

  return {
    id: rule.id,
    targetEntity: rule.targetEntity,
    targetPartition: '*',
    async resolve(input) {
      const denied = WRITE_ACTIONS.has(input.action) ? manageRequired : notFound
      const scope = ownerScope(input)
      const ids = ownerIds(input)
      if (!scope || ids.length === 0 || !ids.every(isOwnerId)) return denied
      const allowedKinds = resolveAllowedKinds(input, rule.kinds)
      if (allowedKinds.size === 0 || input.signal.aborted) return denied

      // The last check before a write must see the current rows, not the ones of the earlier check.
      const cache: OwnerCache = input.commitBoundary ? new Map() : input.cache
      await loadOwners(input, scope, ids, cache)
      if (input.signal.aborted) return denied

      return ids.every((id) => {
        const kind = cache.get(keyFor(input, scope, id))
        return typeof kind === 'string' && allowedKinds.has(kind)
      }) ? allowed : denied
    },
    async prefetch(input) {
      const scope = ownerScope(input)
      const ids = ownerIds(input).filter(isOwnerId)
      if (!scope || ids.length === 0 || resolveAllowedKinds(input, rule.kinds).size === 0) return
      await loadOwners(input, scope, ids, input.cache)
    },
  }
}

async function loadEmailShares({ em, scope, viewerUserId, cache }: OwnerLookup): Promise<EmailShares> {
  const key = JSON.stringify(['shares', viewerUserId, scope.tenantId, scope.organizationId])
  const cached = cache.get(key) as EmailShares | undefined
  if (cached) return cached
  const shares = await Promise.all([
    listGrantsForViewer(em, scope, viewerUserId),
    listSharedChannelIds(em, scope, viewerUserId),
  ])
  cache.set(key, shares)
  return shares
}

/** The interactions the interactions list shows to this caller, before record access rules. */
async function readListedInteractions(lookup: OwnerLookup): Promise<Map<string, string>> {
  const { em, scope, ids, viewerUserId } = lookup
  const [sharedConversations, sharedChannelIds] = await loadEmailShares(lookup)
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
  return new Map(interactions.map(({ id }) => [id, 'interaction']))
}

/**
 * Activities became interactions that keep their files under the former entity id. A record id needs a listed
 * interaction or a stored activity, so the files of a removed record stay hidden.
 */
async function readActivityOwners(lookup: OwnerLookup): Promise<Map<string, string>> {
  const { em, scope, ids } = lookup
  const recordIds = ids.filter(isGuidShape)
  const owners = recordIds.length > 0 ? await readListedInteractions({ ...lookup, ids: recordIds }) : new Map<string, string>()
  const unlistedIds = recordIds.filter((id) => !owners.has(id))
  const activities = unlistedIds.length > 0
    ? await findWithDecryption(em, CustomerActivity, { ...scope, id: { $in: unlistedIds } }, { fields: ['id'] }, scope)
    : []
  const activityIds = activities.map(({ id }) => id)
  // An activity that became an interaction follows that interaction, also when it is deleted or moved.
  const migrated = activityIds.length > 0
    ? await findWithDecryption(
      em, CustomerInteraction, { tenantId: scope.tenantId, id: { $in: activityIds } }, { fields: ['id'] }, scope,
    )
    : []
  const migratedIds = new Set(migrated.map(({ id }) => id))
  const plainIds = [...ids.filter((id) => !isGuidShape(id)), ...activityIds.filter((id) => !migratedIds.has(id))]
  for (const id of plainIds) owners.set(id, 'activity')
  return owners
}

export const attachmentAccessResolvers: CustomerAttachmentResolver[] = [
  ownerResolver({
    id: 'customers.contact-attachments',
    targetEntity: CONTACT_ENTITY_ID,
    kinds: new Map([
      ['person', { view: 'customers.people.view', manage: 'customers.people.manage', recordEntity: CONTACT_ENTITY_ID }],
      ['company', { view: 'customers.companies.view', manage: 'customers.companies.manage', recordEntity: CONTACT_ENTITY_ID }],
    ]),
    async readOwners({ em, scope, ids }) {
      const contacts = await findWithDecryption(
        em, CustomerEntity, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id', 'kind'] }, scope,
      )
      return new Map(contacts.map((contact) => [contact.id, contact.kind]))
    },
  }),
  ownerResolver({
    id: 'customers.deal-attachments',
    targetEntity: DEAL_ENTITY_ID,
    kinds: new Map([
      ['deal', { view: 'customers.deals.view', manage: 'customers.deals.manage', recordEntity: DEAL_ENTITY_ID }],
    ]),
    async readOwners({ em, scope, ids }) {
      const deals = await findWithDecryption(
        em, CustomerDeal, { ...scope, id: { $in: ids }, deletedAt: null }, { fields: ['id'] }, scope,
      )
      return new Map(deals.map((deal) => [deal.id, 'deal']))
    },
  }),
  ownerResolver({
    id: 'customers.interaction-attachments',
    targetEntity: CUSTOMER_INTERACTION_ENTITY_ID,
    kinds: new Map([
      ['interaction', {
        view: 'customers.interactions.view',
        manage: 'customers.interactions.manage',
        recordEntity: CUSTOMER_INTERACTION_ENTITY_ID,
      }],
    ]),
    readOwners: readListedInteractions,
  }),
  ownerResolver({
    id: 'customers.activity-attachments',
    targetEntity: ACTIVITY_ENTITY_ID,
    kinds: new Map<string, OwnerKind>([
      ['interaction', {
        view: 'customers.activities.view',
        manage: 'customers.activities.manage',
        recordEntity: CUSTOMER_INTERACTION_ENTITY_ID,
      }],
      ['activity', { view: 'customers.activities.view', manage: 'customers.activities.manage' }],
    ]),
    acceptsAnyId: true,
    readOwners: readActivityOwners,
  }),
]

export const protectedAttachmentTargets: ProtectedAttachmentTarget[] = attachmentAccessResolvers.map((resolver) => ({
  resolverId: resolver.id,
  targetPartition: '*',
  targetEntity: resolver.targetEntity,
}))
