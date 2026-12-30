import type { EntityManager } from '@mikro-orm/postgresql'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import type { EntityName } from '@mikro-orm/core'
import { z } from 'zod'
import { runOnPrimary } from '@open-mercato/shared/lib/db/read-routing'
import { createRecordAccess, type RecordAccess } from '@open-mercato/shared/lib/access/facade'
import { fieldHookAppliesTo } from '@open-mercato/shared/lib/access/types'
import { buildAccessSubject } from '@open-mercato/shared/lib/access/subject'
import type { ConversationVisibilityInputs } from '@open-mercato/core/modules/customers/lib/conversationShares'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { RoleAcl, User } from '@open-mercato/core/modules/auth/data/entities'
import { isRoleEffectivelySuperAdmin, listSuperAdminUserIds } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveOrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isOrmBackedSystemEntityId } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getModules } from '@open-mercato/shared/lib/i18n/server'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

export type ReadTarget = {
  resourceKind: string
  resourceId: string
  tenantId: string
  organizationId?: string | null
  userId: string
}

type RelatedProjectionPolicy = {
  entity: string
  entityId: string
  foreignKey: string
}

type ReadPolicy = {
  entity: string
  feature: string
  filters?: Record<string, unknown>
  tenantOnly?: boolean
  superAdminOnly?: boolean
  inheritedOrganizations?: boolean
  ownerFeatures?: string[]
  ownerField?: 'member' | 'staffMemberId'
  snapshotPrefix?: string
  relatedPrefixes?: Record<string, RelatedProjectionPolicy>
}

export type RecordLockReadAccessFactory = (em: EntityManager) => RecordAccess

const leaveRequestPolicy: ReadPolicy = {
  entity: 'StaffLeaveRequest',
  feature: 'staff.leave_requests.manage',
  ownerFeatures: ['staff.leave_requests.send', 'staff.my_leave_requests.send', 'staff.my_leave_requests.view'],
}

const timeEntryPolicy: ReadPolicy = {
  entity: 'StaffTimeEntry',
  feature: 'staff.timesheets.manage_all',
  ownerFeatures: ['staff.timesheets.view', 'staff.timesheets.manage_own'],
  ownerField: 'staffMemberId',
}

const priceKindPolicy = { entity: 'CatalogPriceKind', feature: 'catalog.settings.manage', tenantOnly: true }

const personPolicy: ReadPolicy = {
  entity: 'CustomerEntity',
  feature: 'customers.people.view',
  filters: { kind: 'person' },
  snapshotPrefix: 'entity',
  relatedPrefixes: {
    profile: { entity: 'CustomerPersonProfile', entityId: 'customers:customer_person_profile', foreignKey: 'entity' },
  },
}

const policies: ReadonlyMap<string, ReadPolicy> = new Map(Object.entries({
  'auth.user': { entity: 'User', feature: 'auth.users.list' },
  'auth.role': { entity: 'Role', feature: 'auth.roles.list', tenantOnly: true },
  'auth.role_acl': { entity: 'RoleAcl', feature: 'auth.acl.manage', tenantOnly: true },
  'business_rules.ruleSet': { entity: 'RuleSet', feature: 'business_rules.view' },
  'business_rules.rule_set': { entity: 'RuleSet', feature: 'business_rules.view' },
  'business_rules.rule': { entity: 'BusinessRule', feature: 'business_rules.view' },
  'catalog.category': { entity: 'CatalogProductCategory', feature: 'catalog.categories.view' },
  'catalog.product_category': { entity: 'CatalogProductCategory', feature: 'catalog.categories.view' },
  'catalog.price.kind': priceKindPolicy,
  'catalog.price_kind': priceKindPolicy,
  'catalog.priceKind': priceKindPolicy,
  'catalog.product': { entity: 'CatalogProduct', feature: 'catalog.products.view' },
  'catalog.product_variant': { entity: 'CatalogProductVariant', feature: 'catalog.products.view' },
  'catalog.variant': { entity: 'CatalogProductVariant', feature: 'catalog.products.view' },
  'checkout.link': { entity: 'CheckoutLink', feature: 'checkout.view' },
  'checkout.template': { entity: 'CheckoutLinkTemplate', feature: 'checkout.view' },
  'checkout.link_template': { entity: 'CheckoutLinkTemplate', feature: 'checkout.view' },
  'currencies.currency': { entity: 'Currency', feature: 'currencies.view' },
  'currencies.exchange_rate': { entity: 'ExchangeRate', feature: 'currencies.rates.view' },
  'customers.activity': { entity: 'CustomerActivity', feature: 'customers.activities.view' },
  'customers.comment': { entity: 'CustomerComment', feature: 'customers.activities.view' },
  'customers.company': {
    entity: 'CustomerEntity',
    feature: 'customers.companies.view',
    filters: { kind: 'company' },
    snapshotPrefix: 'entity',
    relatedPrefixes: {
      profile: { entity: 'CustomerCompanyProfile', entityId: 'customers:customer_company_profile', foreignKey: 'entity' },
    },
  },
  'customers.contact_point': { entity: 'CustomerContactPoint', feature: 'record_locks.view' },
  'customers.deal': { entity: 'CustomerDeal', feature: 'customers.deals.view', snapshotPrefix: 'deal' },
  'customers.interaction': { entity: 'CustomerInteraction', feature: 'customers.interactions.view' },
  'customers.person': personPolicy,
  'customers.people': personPolicy,
  'customers.pipeline': { entity: 'CustomerPipeline', feature: 'customers.pipelines.view' },
  'customers.pipelineStage': { entity: 'CustomerPipelineStage', feature: 'customers.pipelines.view' },
  'customers.pipeline_stage': { entity: 'CustomerPipelineStage', feature: 'customers.pipelines.view' },
  'customers.tag': { entity: 'CustomerTag', feature: 'customers.activities.view' },
  'data_sync.schedule': { entity: 'SyncSchedule', feature: 'data_sync.configure' },
  'dictionaries.dictionary': { entity: 'Dictionary', feature: 'dictionaries.view', inheritedOrganizations: true },
  'dictionaries.dictionary_entry': { entity: 'DictionaryEntry', feature: 'dictionaries.view' },
  'dictionaries.entry': { entity: 'DictionaryEntry', feature: 'dictionaries.view' },
  'directory.organization': { entity: 'Organization', feature: 'directory.organizations.view' },
  'directory.tenant': { entity: 'Tenant', feature: 'directory.tenants.view', tenantOnly: true, superAdminOnly: true },
  'entities.record': { entity: 'CustomEntityStorage', feature: 'entities.records.view' },
  'feature_toggles.feature_toggle_override': { entity: 'FeatureToggleOverride', feature: 'feature_toggles.view', tenantOnly: true },
  'resources.resource.type': { entity: 'ResourcesResourceType', feature: 'resources.view' },
  'resources.resourceType': { entity: 'ResourcesResourceType', feature: 'resources.view' },
  'resources.resource_type': { entity: 'ResourcesResourceType', feature: 'resources.view' },
  'resources.resource': { entity: 'ResourcesResource', feature: 'resources.view' },
  'sales.channel': { entity: 'SalesChannel', feature: 'sales.channels.view' },
  'sales.order': { entity: 'SalesOrder', feature: 'sales.orders.view', snapshotPrefix: 'order' },
  'sales.payment': { entity: 'SalesPayment', feature: 'sales.orders.view' },
  'sales.quote': { entity: 'SalesQuote', feature: 'sales.quotes.view', snapshotPrefix: 'quote' },
  'sales.shipment': { entity: 'SalesShipment', feature: 'sales.orders.view' },
  'staff.leaveRequest': leaveRequestPolicy,
  'staff.leave_request': leaveRequestPolicy,
  'staff.teamMember': { entity: 'StaffTeamMember', feature: 'staff.view' },
  'staff.team_member': { entity: 'StaffTeamMember', feature: 'staff.view' },
  'staff.teamRole': { entity: 'StaffTeamRole', feature: 'staff.view' },
  'staff.team_role': { entity: 'StaffTeamRole', feature: 'staff.view' },
  'staff.team': { entity: 'StaffTeam', feature: 'staff.view' },
  'staff.timesheets.time_entry': timeEntryPolicy,
  'staff.timesheets.time.entry': timeEntryPolicy,
  'webhooks.endpoint': { entity: 'WebhookEntity', feature: 'webhooks.view' },
  'workflows.definition': { entity: 'WorkflowDefinition', feature: 'workflows.definitions.view' },
}))

function targetReadScope(policy: ReadPolicy, input: Omit<ReadTarget, 'userId'>) {
  if (policy.entity === 'Tenant') return { tenantId: input.tenantId, organizationId: null }
  return { tenantId: input.tenantId, organizationId: policy.entity === 'Organization' ? input.resourceId : input.organizationId ?? null }
}

const uuid = z.string().uuid()

function readDeclaredCustomEntities(): Map<string, boolean> {
  const map = new Map<string, boolean>()
  try {
    const mods = getModules() as Array<{ customEntities?: Array<{ id?: string; accessRestricted?: boolean }> }>
    for (const mod of mods ?? []) {
      for (const spec of mod?.customEntities ?? []) {
        if (spec?.id) map.set(spec.id, spec.accessRestricted === true)
      }
    }
  } catch {
    // Module registry unavailable in isolated unit tests; fall through to DB classification.
  }
  return map
}

async function classifyCustomEntity(
  readEm: EntityManager,
  entityType: string,
  scope: { tenantId: string; organizationId: string | null },
): Promise<{ kind: 'system' | 'custom' | 'unknown'; restricted: boolean }> {
  if (isOrmBackedSystemEntityId(readEm, entityType)) return { kind: 'system', restricted: false }
  const declared = readDeclaredCustomEntities()
  if (declared.get(entityType) === true) return { kind: 'custom', restricted: true }

  const customEntityMeta = readEm.getMetadata().getByClassName('CustomEntity', false)
  if (customEntityMeta) {
    const customEntity = customEntityMeta.class as EntityName<Record<string, unknown>>
    const registrationScopes = [{ tenantId: scope.tenantId }, { tenantId: null, organizationId: null }]
    const restricted = await findOneWithDecryption(readEm, customEntity, {
      entityId: entityType,
      accessRestricted: true,
      isActive: true,
      deletedAt: null,
      $or: registrationScopes,
    }, { fields: ['id', 'accessRestricted'] }, { tenantId: scope.tenantId, organizationId: null })
    if (restricted?.accessRestricted === true) return { kind: 'custom', restricted: true }
    if (declared.has(entityType)) return { kind: 'custom', restricted: false }

    const candidates: Array<Record<string, unknown>> = [
      { entityId: entityType, organizationId: scope.organizationId, tenantId: scope.tenantId },
      { entityId: entityType, organizationId: null, tenantId: scope.tenantId },
      { entityId: entityType, organizationId: null, tenantId: null },
    ]
    const seen = new Set<string>()
    for (const where of candidates) {
      const key = JSON.stringify(where)
      if (seen.has(key)) continue
      seen.add(key)
      const row = await findOneWithDecryption(
        readEm,
        customEntity,
        where,
        { fields: ['id', 'accessRestricted'] },
        {
          tenantId: typeof where.tenantId === 'string' ? where.tenantId : null,
          organizationId: typeof where.organizationId === 'string' ? where.organizationId : null,
        },
      )
      if (row) return { kind: 'custom', restricted: row.accessRestricted === true }
    }

    const historical = await findOneWithDecryption(readEm, customEntity, {
      entityId: entityType,
      tenantId: scope.tenantId,
    }, { fields: ['id'] }, { tenantId: scope.tenantId, organizationId: null })
    if (historical) return { kind: 'custom', restricted: false }
  } else if (declared.has(entityType)) {
    return { kind: 'custom', restricted: false }
  }

  return { kind: 'unknown', restricted: false }
}

type ReadAcl = Awaited<ReturnType<RbacService['loadAclWithEntityManager']>>

type ReadBatchContext = {
  em: EntityManager
  principals: Map<string, { id: string; organizationId?: string | null }>
  acls: Map<string, ReadAcl>
  scopes: Map<string, Promise<OrganizationScope>>
  targets: Map<string, Promise<boolean>>
  access: RecordAccess
  scopeEm: EntityManager
  members: Map<string, string>
  ambiguousMembers: Set<string>
  organizations: Organization[]
  checks: Map<string, Promise<boolean>>
  superAdminUsers?: Promise<Set<string>>
  contactParent?: Promise<{ id: string; feature: string } | null>
  ownerTarget?: Promise<Record<string, unknown> | null>
  customTarget?: Promise<{ entityType: string; classification: Awaited<ReturnType<typeof classifyCustomEntity>> } | null>
  conversationInputs?: Promise<Map<string, ConversationVisibilityInputs>>
  interactionTarget?: Promise<Record<string, unknown> | null>
  roleAclTarget?: Promise<{ roleId: string } | null>
}

export function filterRecordLockTargetReaders(
  em: EntityManager,
  rbac: Pick<RbacService, 'loadAclWithEntityManager' | 'loadAclsForUsersWithEntityManager'> | null,
  input: Omit<ReadTarget, 'userId'>,
  userIds: readonly string[],
  resolveRecordAccess: RecordLockReadAccessFactory = () => createRecordAccess(),
): Promise<string[]> {
  return runOnPrimary(() => filterTargetReaders(em, rbac, input, userIds, resolveRecordAccess))
}

async function filterTargetReaders(
  em: EntityManager,
  rbac: Pick<RbacService, 'loadAclWithEntityManager' | 'loadAclsForUsersWithEntityManager'> | null,
  input: Omit<ReadTarget, 'userId'>,
  userIds: readonly string[],
  resolveRecordAccess: RecordLockReadAccessFactory = () => createRecordAccess(),
): Promise<string[]> {
  const ids = [...new Set(userIds)].filter((id) => uuid.safeParse(id).success)
  const policy = policies.get(input.resourceKind)
  if (!rbac || !ids.length || !policy) return []
  if (![input.tenantId, input.resourceId].every((id) => uuid.safeParse(id).success)) return []
  const organizationId = input.organizationId ?? null
  if (organizationId !== null && !uuid.safeParse(organizationId).success) return []
  try {
    const readEm = em.fork()
    const principals = await findWithDecryption(readEm, User, {
      id: { $in: ids }, tenantId: input.tenantId, deletedAt: null, isConfirmed: true,
    }, { fields: ['id', 'organizationId'] }, { tenantId: input.tenantId, organizationId })
    const acls = await rbac.loadAclsForUsersWithEntityManager(readEm, principals.map((principal) => principal.id), targetReadScope(policy, input))
    const candidateOrganizationIds = [...new Set([
      organizationId, input.resourceKind === 'directory.organization' ? input.resourceId : null,
      ...principals.map((principal) => principal.organizationId),
      ...[...acls.values()].flatMap((acl) => acl.organizations ?? []),
    ].filter((id): id is string => typeof id === 'string' && uuid.safeParse(id).success))]
    const organizations = candidateOrganizationIds.length ? await findWithDecryption(readEm, Organization, {
      id: { $in: candidateOrganizationIds }, tenant: input.tenantId, deletedAt: null,
    }, {}, { tenantId: input.tenantId, organizationId: null }) : []
    const missingDescendants = [...new Set(organizations.flatMap((organization) => organization.descendantIds ?? []))]
      .filter((id) => !candidateOrganizationIds.includes(id))
    if (missingDescendants.length) organizations.push(...await findWithDecryption(readEm, Organization, {
      id: { $in: missingDescendants }, tenant: input.tenantId, deletedAt: null,
    }, {}, { tenantId: input.tenantId, organizationId: null }))
    const scopeEm = new Proxy(readEm, {
      get(manager, key) {
        if (key !== 'find') return Reflect.get(manager, key, manager)
        return (entity: unknown, where: { id?: { $in?: string[] } }) => {
          if (entity !== Organization || !Array.isArray(where.id?.$in)) {
            throw new Error('[internal] unexpected record-lock organization-scope query')
          }
          const ids = new Set(where.id.$in)
          return Promise.resolve(organizations.filter((organization) => ids.has(organization.id)))
        }
      },
    })
    const members = new Map<string, string>()
    const ambiguousMembers = new Set<string>()
    if (policies.get(input.resourceKind)?.ownerFeatures) {
      const metadata = readEm.getMetadata().getByClassName('StaffTeamMember', false)
      if (!metadata || !organizationId) return []
      const rows = await findWithDecryption(readEm, metadata.class as EntityName<Record<string, unknown>>, {
        userId: { $in: principals.map((principal) => principal.id) },
        tenantId: input.tenantId, organizationId, deletedAt: null,
      }, { fields: ['id', 'userId'] }, { tenantId: input.tenantId, organizationId })
      for (const member of rows) {
        if (typeof member.id === 'string' && typeof member.userId === 'string') {
          if (members.has(member.userId)) ambiguousMembers.add(member.userId)
          else members.set(member.userId, member.id)
        }
      }
    }
    const batch: ReadBatchContext = {
      em: readEm, principals: new Map(principals.map((principal) => [principal.id, principal])),
      acls, scopes: new Map(), targets: new Map(), access: resolveRecordAccess(readEm),
      scopeEm, members, ambiguousMembers, organizations, checks: new Map(),
    }
    const allowed = await Promise.all(ids.map(async (userId) => (
      await canReadTarget(em, rbac, { ...input, userId }, resolveRecordAccess, batch) ? userId : null
    )))
    return allowed.filter((userId): userId is string => userId !== null)
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'record_locks', code: 'record_locks.read_access_failed' })
    return []
  }
}

export async function canReadRecordLockTarget(
  em: EntityManager,
  rbac: Pick<RbacService, 'loadAclWithEntityManager'> | null,
  input: ReadTarget,
  resolveRecordAccess: RecordLockReadAccessFactory = () => createRecordAccess(),
): Promise<boolean> {
  return runOnPrimary(() => canReadTarget(em, rbac, input, resolveRecordAccess))
}

async function canReadTarget(
  em: EntityManager,
  rbac: Pick<RbacService, 'loadAclWithEntityManager'> | null,
  input: ReadTarget,
  resolveRecordAccess: RecordLockReadAccessFactory,
  batch?: ReadBatchContext,
): Promise<boolean> {
  const policy = policies.get(input.resourceKind)
  const { tenantId, resourceId, userId } = input
  const organizationId = input.organizationId ?? null
  if (!rbac || !policy || ![tenantId, resourceId, userId].every((id) => uuid.safeParse(id).success)) return false
  if (organizationId !== null && !uuid.safeParse(organizationId).success) return false

  try {
    // Isolated read EM avoids mutating or leaking into the caller's unit of work.
    const readEm = batch?.em ?? em.fork()
    const metadata = readEm.getMetadata().getByClassName(policy.entity, false)
    if (!metadata) return false
    const entity = metadata.class as EntityName<Record<string, unknown>>

    const principal = batch ? batch.principals.get(userId) : await findOneWithDecryption(readEm, User, {
      id: userId, tenantId, deletedAt: null, isConfirmed: true,
    }, { fields: ['id', 'organizationId'] }, { tenantId, organizationId })
    if (!principal) return false

    const targetScope = targetReadScope(policy, input)
    const acl = batch ? batch.acls.get(userId) : await rbac.loadAclWithEntityManager(readEm, userId, targetScope)
    if (!acl) return false
    if (policy.superAdminOnly && !acl.isSuperAdmin) return false
    const grants = { grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin }
    if (!authorizeFeatures(['record_locks.view'], grants)) return false
    const canManage = authorizeFeatures([policy.feature], grants)
    if (!canManage && policy.ownerFeatures && batch?.ambiguousMembers.has(userId)) {
      return canReadTarget(em, rbac, input, resolveRecordAccess)
    }
    if (!canManage && !policy.ownerFeatures?.some((feature) => authorizeFeatures([feature], grants))) return false

    const resolveScope = (selectedId: string | null) => {
      const key = JSON.stringify([selectedId, principal.organizationId, acl.isSuperAdmin, acl.organizations])
      const existing = batch?.scopes.get(key)
      if (existing) return existing
      const pending = resolveOrganizationScope({
        em: batch?.scopeEm ?? readEm, rbac: { loadAcl: async () => acl },
        auth: { sub: userId, tenantId, orgId: principal.organizationId ?? null },
        selectedId: selectedId ?? undefined,
      })
      batch?.scopes.set(key, pending)
      return pending
    }
    const scope = await resolveScope(targetScope.organizationId)
    if (scope.selectionRejected || isExplicitlyEmptyOrganizationScope(scope)) return false
    if (policy.entity === 'Organization' && organizationId !== null && organizationId !== resourceId) {
      const viewScope = await resolveScope(organizationId)
      if (viewScope.selectionRejected || !viewScope.filterIds?.includes(resourceId)) return false
    }

    const recordAccess = batch?.access ?? resolveRecordAccess(readEm)
    if (policy.entity === 'CustomerContactPoint') {
      if (!organizationId) return false
      const loadParent = async () => {
        const parentMetadata = readEm.getMetadata().getByClassName('CustomerEntity', false)
        if (!parentMetadata) return null
        const liveScope = { tenantId, organizationId, deletedAt: null }
        const point = await findOneWithDecryption(readEm, entity, {
          ...liveScope, id: resourceId,
        }, { fields: ['id', 'entity'] }, targetScope)
        const relation = point?.entity
        const parentId = uuid.safeParse(relation && typeof relation === 'object' && 'id' in relation ? relation.id : null)
        if (!parentId.success) return null
        const parent = await findOneWithDecryption(readEm, parentMetadata.class as EntityName<Record<string, unknown>>, {
          ...liveScope, id: parentId.data,
        }, { fields: ['id', 'kind'] }, targetScope)
        if (parent?.kind !== 'person' && parent?.kind !== 'company') return null
        const feature = policies.get(`customers.${parent.kind}`)?.feature
        return feature ? { id: parentId.data, feature } : null
      }
      const pending = batch?.contactParent ?? loadParent()
      if (batch) batch.contactParent = pending
      const parent = await pending
      if (!parent || !authorizeFeatures([parent.feature], grants)) return false
      const contactSubject = buildAccessSubject({
        auth: { sub: userId, tenantId, orgId: principal.organizationId ?? null },
        effectiveOrganizationId: organizationId,
        requiredFeatures: [parent.feature],
      })
      return await recordAccess.assertReadable('customers:customer_entity', contactSubject, [parent.id])
        && await recordAccess.assertReadable('customers:customer_contact_point', contactSubject, [resourceId])
    }
    const subject = buildAccessSubject({
      auth: { sub: userId, tenantId, orgId: principal.organizationId ?? null },
      effectiveOrganizationId: targetScope.organizationId,
      requiredFeatures: policy.ownerFeatures ? [] : [policy.feature],
    })
    const entityId = `${input.resourceKind.split('.')[0]}:${policy.entity.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`

    if (policy.entity === 'CustomEntityStorage') {
      const loadCustomTarget = async () => {
        const records = await findWithDecryption(readEm, entity,
          { entityId: resourceId, tenantId, organizationId, deletedAt: null },
          { fields: ['id', 'entityType'], limit: 2 }, targetScope)
        const entityType = records[0]?.entityType
        if (records.length !== 1 || typeof entityType !== 'string') return null
        return { entityType, classification: await classifyCustomEntity(readEm, entityType, targetScope) }
      }
      const pending = batch?.customTarget ?? loadCustomTarget()
      if (batch) batch.customTarget = pending
      const target = await pending
      if (!target) return false
      return target.classification.kind === 'custom' && (
        !target.classification.restricted || authorizeFeatures([`entities.records.${target.entityType}.view`], grants)
      ) && await recordAccess.assertReadable(target.entityType, subject, [resourceId])
    }

    const where: Record<string, unknown> = {
      id: resourceId,
      ...(policy.entity === 'Tenant' ? {} : { [policy.entity === 'Organization' ? 'tenant' : 'tenantId']: tenantId }),
      ...policy.filters,
    }
    if (!policy.tenantOnly && policy.entity !== 'Organization') where.organizationId = organizationId
    if ('deletedAt' in metadata.properties) where.deletedAt = null
    if (policy.inheritedOrganizations) {
      const candidateIds = organizationId ? [organizationId] : scope.filterIds
      const organizations = batch && candidateIds !== null
        ? batch.organizations.filter((organization) => candidateIds.includes(organization.id))
        : await findWithDecryption(readEm, Organization, {
          tenant: tenantId, deletedAt: null, ...(candidateIds ? { id: { $in: candidateIds } } : {}),
        }, { fields: ['id', 'ancestorIds'] }, { tenantId, organizationId: null })
      const readableIds = [...new Set(organizations.flatMap((organization) => [organization.id, ...(organization.ancestorIds ?? [])]))]
      if (!readableIds.length) return false
      where.organizationId = { $in: readableIds }
    }

    if (policy.ownerFeatures && !canManage) {
      const memberMetadata = readEm.getMetadata().getByClassName('StaffTeamMember', false)
      if (!memberMetadata || !organizationId) return false
      const member = batch ? { id: batch.members.get(userId) } : await findOneWithDecryption(readEm, memberMetadata.class as EntityName<Record<string, unknown>>, {
        userId, tenantId, organizationId, deletedAt: null,
      }, { fields: ['id'] }, targetScope)
      if (!member?.id) return false
      const ownerField = policy.ownerField ?? 'member'
      if (batch) {
        batch.ownerTarget ??= findOneWithDecryption(readEm, entity, where, { fields: ['id', ownerField] }, targetScope)
        const record = await batch.ownerTarget
        const owner = record?.[ownerField]
        const memberId = typeof owner === 'string' ? owner
          : owner && typeof owner === 'object' && 'id' in owner ? owner.id : null
        if (memberId !== member.id) return false
      } else {
        where[ownerField] = member.id
      }
    }

    if (policy.entity === 'CustomerInteraction') {
      const [{ listGrantsForViewer, listSharedChannelIds, loadConversationVisibilityForViewers }, { isEmailHiddenFrom }] = await Promise.all([
        import('@open-mercato/core/modules/customers/lib/conversationShares'),
        import('@open-mercato/core/modules/customers/lib/visibilityFilter'),
      ])
      let visibility: ConversationVisibilityInputs | undefined
      if (batch) {
        batch.conversationInputs ??= loadConversationVisibilityForViewers(readEm, targetScope, [...batch.principals.keys()])
        visibility = (await batch.conversationInputs).get(userId)
        batch.interactionTarget ??= findOneWithDecryption(readEm, entity, where, {
          fields: ['id', 'interactionType', 'visibility', 'authorUserId', 'channelId', 'entity'],
        }, targetScope)
      } else {
        const [sharedConversations, sharedChannelIds] = await Promise.all([
          listGrantsForViewer(readEm, targetScope, userId), listSharedChannelIds(readEm, targetScope, userId),
        ])
        visibility = { sharedConversations, sharedChannelIds }
      }
      const record = batch ? await batch.interactionTarget : await findOneWithDecryption(readEm, entity, where, {
        fields: ['id', 'interactionType', 'visibility', 'authorUserId', 'channelId', 'entity'],
      }, targetScope)
      if (!record || typeof record.interactionType !== 'string') return false
      const parent = record.entity
      const personEntityId = typeof parent === 'string' ? parent
        : parent && typeof parent === 'object' && 'id' in parent && typeof parent.id === 'string' ? parent.id : null
      const textOrNull = (value: unknown) => typeof value === 'string' ? value : null
      if (isEmailHiddenFrom({
        interactionType: record.interactionType, visibility: textOrNull(record.visibility),
        authorUserId: textOrNull(record.authorUserId), channelId: textOrNull(record.channelId),
        currentUserId: userId, personEntityId, ...visibility,
      })) return false
      return recordAccess.assertReadable(entityId, subject, [resourceId])
    }

    if (!acl.isSuperAdmin && policy.entity === 'Role') {
      where.name = { $ne: 'superadmin' }
      const key = `role:${resourceId}`
      const check = batch?.checks.get(key) ?? isRoleEffectivelySuperAdmin(readEm, resourceId)
      batch?.checks.set(key, check)
      if (await check) return false
    }
    if (!acl.isSuperAdmin && policy.entity === 'User') {
      const check = batch?.superAdminUsers ?? listSuperAdminUserIds(readEm, tenantId)
      if (batch) batch.superAdminUsers = check
      if ((await check).has(resourceId)) return false
    }
    if (policy.entity === 'RoleAcl') {
      const loadRoleAcl = async () => {
        const target = await findOneWithDecryption(readEm, RoleAcl, {
          id: resourceId, tenantId, deletedAt: null, role: { tenantId, deletedAt: null },
        }, { fields: ['id', 'role'] }, targetScope)
        return target ? { roleId: target.role.id } : null
      }
      const pending = batch?.roleAclTarget ?? loadRoleAcl()
      if (batch) batch.roleAclTarget = pending
      const target = await pending
      if (!target) return false
      if (!acl.isSuperAdmin) {
        const key = `role:${target.roleId}`
        const check = batch?.checks.get(key) ?? isRoleEffectivelySuperAdmin(readEm, target.roleId)
        batch?.checks.set(key, check)
        if (await check) return false
      }
      return recordAccess.assertReadable(entityId, subject, [resourceId])
    }

    const targetKey = JSON.stringify([policy.entity, where])
    let targetExists = batch?.targets.get(targetKey)
    if (!targetExists) {
      targetExists = findOneWithDecryption(readEm, entity, where, { fields: ['id'] }, targetScope).then(Boolean)
      batch?.targets.set(targetKey, targetExists)
    }
    return await targetExists && await recordAccess.assertReadable(entityId, subject, [resourceId])
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'record_locks', code: 'record_locks.read_access_failed' })
    return false
  }
}


export type RecordLockNotificationChanges = { changedFields: string; changedRowsJson: string }

const FORBIDDEN_FIELD_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype'])

const notificationChangeFieldKey = z.string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/)
  .refine((value) => !value.split('.').some((segment) => FORBIDDEN_FIELD_SEGMENTS.has(segment)))

const notificationChangeRow = z.object({
  field: z.string(),
  fieldKey: notificationChangeFieldKey,
  current: z.string(),
  incoming: z.string(),
})

const notificationChangeRows = z.array(z.unknown()).max(12)

type ResolvedNotificationChangeRow = {
  field: string
  source: 'primary' | string
  key: string
}

function resolveNotificationChangeRow(
  policy: ReadPolicy,
  row: z.infer<typeof notificationChangeRow>,
): ResolvedNotificationChangeRow | null {
  if (!row.fieldKey.includes('.')) {
    return { field: row.field, source: 'primary', key: row.fieldKey }
  }
  const segments = row.fieldKey.split('.')
  if (segments.length !== 2) return null
  const [prefix, key] = segments
  if (policy.snapshotPrefix && prefix === policy.snapshotPrefix) {
    return { field: row.field, source: 'primary', key }
  }
  if (policy.relatedPrefixes && Object.hasOwn(policy.relatedPrefixes, prefix)) {
    return { field: row.field, source: prefix, key }
  }
  return null
}

function formatProjectedNotificationValue(value: unknown): string | null {
  if (value === null) return '-'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : '-'
  }
  if (typeof value === 'object') {
    return '-'
  }
  return null
}

export function projectRecordLockNotificationChanges(
  em: EntityManager,
  input: Omit<ReadTarget, 'userId'>,
  userIds: readonly string[],
  changes: RecordLockNotificationChanges,
  resolveRecordAccess: RecordLockReadAccessFactory = () => createRecordAccess(),
): Promise<Map<string, RecordLockNotificationChanges>> {
  return runOnPrimary(() => projectNotificationChanges(em, input, userIds, changes, resolveRecordAccess))
}

async function projectNotificationChanges(
  em: EntityManager,
  input: Omit<ReadTarget, 'userId'>,
  userIds: readonly string[],
  changes: RecordLockNotificationChanges,
  resolveRecordAccess: RecordLockReadAccessFactory,
): Promise<Map<string, RecordLockNotificationChanges>> {
  const suppressed = { changedFields: '-', changedRowsJson: '' }
  const result = new Map(userIds.map((id) => [id, suppressed]))
  const policy = policies.get(input.resourceKind)
  if (!policy || policy.entity === 'CustomerContactPoint') return result
  const targetScope = targetReadScope(policy, input)
  try {
    const readEm = em.fork()
    const access = resolveRecordAccess(readEm)
    if (!access.fieldHook) return new Map(userIds.map((id) => [id, changes]))
    let entityId = `${input.resourceKind.split('.')[0]}:${policy.entity.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`
    if (policy.entity === 'CustomEntityStorage') {
      const metadata = readEm.getMetadata().getByClassName(policy.entity, false)
      if (!metadata) return result
      const record = await findOneWithDecryption(readEm, metadata.class as EntityName<Record<string, unknown>>, {
        entityId: input.resourceId, tenantId: input.tenantId, organizationId: input.organizationId ?? null, deletedAt: null,
      }, { fields: ['entityType'] }, { tenantId: input.tenantId, organizationId: input.organizationId ?? null })
      if (typeof record?.entityType !== 'string') return result
      entityId = record.entityType
    }
    const primaryGoverned = fieldHookAppliesTo(access.fieldHook, entityId)
    const anyRelatedGoverned = Object.values(policy.relatedPrefixes ?? {})
      .some((related) => fieldHookAppliesTo(access.fieldHook!, related.entityId))
    if (!primaryGoverned && !anyRelatedGoverned) return new Map(userIds.map((id) => [id, changes]))

    const rawParsed = notificationChangeRows.safeParse(JSON.parse(changes.changedRowsJson || '[]'))
    if (!rawParsed.success) return result
    const resolvedRows = rawParsed.data.flatMap((entry) => {
      const parsedRow = notificationChangeRow.safeParse(entry)
      if (!parsedRow.success) return []
      const resolved = resolveNotificationChangeRow(policy, parsedRow.data)
      return resolved ? [resolved] : []
    })
    if (!resolvedRows.length) return result

    const metadata = readEm.getMetadata().getByClassName(policy.entity, false)
    if (!metadata) return result
    const context = await findOneWithDecryption(readEm, metadata.class as EntityName<Record<string, unknown>>, {
      [policy.entity === 'CustomEntityStorage' ? 'entityId' : 'id']: input.resourceId,
      ...(policy.entity === 'Tenant' ? {} : { [policy.entity === 'Organization' ? 'tenant' : 'tenantId']: input.tenantId }),
      ...(!policy.tenantOnly && policy.entity !== 'Organization' ? { organizationId: input.organizationId ?? null } : {}),
      ...('deletedAt' in metadata.properties ? { deletedAt: null } : {}),
      ...policy.filters,
    }, {}, targetScope)
    if (!context) return result
    const neededRelatedPrefixes = new Set(
      resolvedRows.filter((row) => row.source !== 'primary').map((row) => row.source),
    )
    const relatedContexts = new Map<string, {
      entityId: string
      context: Record<string, unknown>
      properties: Record<string, { hidden?: boolean }>
    }>()
    for (const prefix of neededRelatedPrefixes) {
      const related = policy.relatedPrefixes?.[prefix]
      if (!related) continue
      const relatedMetadata = readEm.getMetadata().getByClassName(related.entity, false)
      if (!relatedMetadata) continue
      const relatedContext = await findOneWithDecryption(readEm, relatedMetadata.class as EntityName<Record<string, unknown>>, {
        [related.foreignKey]: input.resourceId,
        tenantId: input.tenantId,
        ...(!policy.tenantOnly ? { organizationId: input.organizationId ?? null } : {}),
        ...('deletedAt' in relatedMetadata.properties ? { deletedAt: null } : {}),
      }, {}, targetScope)
      if (relatedContext) {
        relatedContexts.set(prefix, {
          entityId: related.entityId,
          context: relatedContext,
          properties: relatedMetadata.properties as Record<string, { hidden?: boolean }>,
        })
      }
    }

    for (const userId of userIds) {
      const subject = buildAccessSubject({
        auth: { sub: userId, tenantId: input.tenantId, orgId: targetScope.organizationId },
        effectiveOrganizationId: targetScope.organizationId,
        requiredFeatures: policy.ownerFeatures ? [] : [policy.feature],
      })
      const [current] = primaryGoverned
        ? await access.projectRows(entityId, subject, [{ ...context }])
        : [{ ...context }]
      if (!current) continue
      const projectedRelated = new Map<string, Record<string, unknown> | undefined>()
      for (const [prefix, related] of relatedContexts.entries()) {
        const [projected] = fieldHookAppliesTo(access.fieldHook, related.entityId)
          ? await access.projectRows(related.entityId, subject, [{ ...related.context }])
          : [{ ...related.context }]
        projectedRelated.set(prefix, projected)
      }
      const rows = resolvedRows.flatMap((row) => {
        const sourceRow = row.source === 'primary' ? current : projectedRelated.get(row.source)
        const properties = row.source === 'primary'
          ? (metadata.properties as Record<string, { hidden?: boolean }>)
          : relatedContexts.get(row.source)?.properties
        if (!sourceRow || properties?.[row.key]?.hidden || !Object.hasOwn(sourceRow, row.key)) return []
        const formatted = formatProjectedNotificationValue(sourceRow[row.key])
        if (formatted === null) return []
        return [{ field: row.field, current: formatted, incoming: '-' }]
      })
      result.set(userId, {
        changedFields: rows.map((row) => row.field).join(', ') || '-',
        changedRowsJson: rows.length ? JSON.stringify(rows) : '',
      })
    }
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'record_locks', code: 'record_locks.notification_projection_failed' })
  }
  return result
}
