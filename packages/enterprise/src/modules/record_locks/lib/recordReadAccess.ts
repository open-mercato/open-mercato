import type { EntityManager } from '@mikro-orm/postgresql'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import type { EntityName } from '@mikro-orm/core'
import { z } from 'zod'
import { runOnPrimary } from '@open-mercato/shared/lib/db/read-routing'
import { createRecordAccess, type RecordAccess } from '@open-mercato/shared/lib/access/facade'
import { buildAccessSubject } from '@open-mercato/shared/lib/access/subject'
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

type ReadPolicy = {
  entity: string
  feature: string
  filters?: Record<string, unknown>
  tenantOnly?: boolean
  ownerFeatures?: string[]
}

export type RecordLockReadAccessFactory = (em: EntityManager) => RecordAccess

const leaveRequestPolicy: ReadPolicy = {
  entity: 'StaffLeaveRequest',
  feature: 'staff.leave_requests.manage',
  ownerFeatures: ['staff.leave_requests.send', 'staff.my_leave_requests.send', 'staff.my_leave_requests.view'],
}

const priceKindPolicy = { entity: 'CatalogPriceKind', feature: 'catalog.settings.manage', tenantOnly: true }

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
  'customers.activity': { entity: 'CustomerActivity', feature: 'customers.activities.view' },
  'customers.comment': { entity: 'CustomerComment', feature: 'customers.activities.view' },
  'customers.company': { entity: 'CustomerEntity', feature: 'customers.companies.view', filters: { kind: 'company' } },
  'customers.deal': { entity: 'CustomerDeal', feature: 'customers.deals.view' },
  'customers.interaction': { entity: 'CustomerInteraction', feature: 'customers.interactions.view' },
  'customers.person': { entity: 'CustomerEntity', feature: 'customers.people.view', filters: { kind: 'person' } },
  'customers.people': { entity: 'CustomerEntity', feature: 'customers.people.view', filters: { kind: 'person' } },
  'customers.pipeline': { entity: 'CustomerPipeline', feature: 'customers.pipelines.view' },
  'customers.pipelineStage': { entity: 'CustomerPipelineStage', feature: 'customers.pipelines.view' },
  'customers.pipeline_stage': { entity: 'CustomerPipelineStage', feature: 'customers.pipelines.view' },
  'customers.tag': { entity: 'CustomerTag', feature: 'customers.activities.view' },
  'data_sync.schedule': { entity: 'SyncSchedule', feature: 'data_sync.configure' },
  'dictionaries.entry': { entity: 'DictionaryEntry', feature: 'dictionaries.view' },
  'directory.organization': { entity: 'Organization', feature: 'directory.organizations.view' },
  'entities.record': { entity: 'CustomEntityStorage', feature: 'entities.records.view' },
  'feature_toggles.feature_toggle_override': { entity: 'FeatureToggleOverride', feature: 'feature_toggles.view', tenantOnly: true },
  'resources.resource': { entity: 'ResourcesResource', feature: 'resources.view' },
  'sales.channel': { entity: 'SalesChannel', feature: 'sales.channels.view' },
  'sales.order': { entity: 'SalesOrder', feature: 'sales.orders.view' },
  'sales.payment': { entity: 'SalesPayment', feature: 'sales.orders.view' },
  'sales.quote': { entity: 'SalesQuote', feature: 'sales.quotes.view' },
  'sales.shipment': { entity: 'SalesShipment', feature: 'sales.orders.view' },
  'staff.leaveRequest': leaveRequestPolicy,
  'staff.leave_request': leaveRequestPolicy,
  'staff.teamMember': { entity: 'StaffTeamMember', feature: 'staff.view' },
  'staff.team_member': { entity: 'StaffTeamMember', feature: 'staff.view' },
  'staff.teamRole': { entity: 'StaffTeamRole', feature: 'staff.view' },
  'staff.team_role': { entity: 'StaffTeamRole', feature: 'staff.view' },
  'staff.team': { entity: 'StaffTeam', feature: 'staff.view' },
  'webhooks.endpoint': { entity: 'WebhookEntity', feature: 'webhooks.view' },
  'workflows.definition': { entity: 'WorkflowDefinition', feature: 'workflows.definitions.view' },
}))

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
  checks: Map<string, Promise<boolean>>
  superAdminUsers?: Promise<Set<string>>
  leaveTarget?: Promise<Record<string, unknown> | null>
  customTarget?: Promise<{ entityType: string; classification: Awaited<ReturnType<typeof classifyCustomEntity>> } | null>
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
  if (!rbac || !ids.length || !policies.has(input.resourceKind)) return []
  if (![input.tenantId, input.resourceId].every((id) => uuid.safeParse(id).success)) return []
  const organizationId = input.organizationId ?? null
  if (organizationId !== null && !uuid.safeParse(organizationId).success) return []
  try {
    const readEm = em.fork()
    const principals = await findWithDecryption(readEm, User, {
      id: { $in: ids }, tenantId: input.tenantId, deletedAt: null, isConfirmed: true,
    }, { fields: ['id', 'organizationId'] }, { tenantId: input.tenantId, organizationId })
    const acls = await rbac.loadAclsForUsersWithEntityManager(readEm, principals.map((principal) => principal.id), {
      tenantId: input.tenantId,
      organizationId: input.resourceKind === 'directory.organization' ? input.resourceId : organizationId,
    })
    const candidateOrganizationIds = [...new Set([
      organizationId, input.resourceKind === 'directory.organization' ? input.resourceId : null,
      ...principals.map((principal) => principal.organizationId),
      ...[...acls.values()].flatMap((acl) => acl.organizations ?? []),
    ].filter((id): id is string => typeof id === 'string' && uuid.safeParse(id).success))]
    const organizations = candidateOrganizationIds.length ? await findWithDecryption(readEm, Organization, {
      id: { $in: candidateOrganizationIds }, tenant: input.tenantId, deletedAt: null,
    }, {}, { tenantId: input.tenantId, organizationId: null }) : []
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
    if (policies.get(input.resourceKind)?.ownerFeatures) {
      const metadata = readEm.getMetadata().getByClassName('StaffTeamMember', false)
      if (!metadata || !organizationId) return []
      const rows = await findWithDecryption(readEm, metadata.class as EntityName<Record<string, unknown>>, {
        userId: { $in: principals.map((principal) => principal.id) },
        tenantId: input.tenantId, organizationId, deletedAt: null,
      }, { fields: ['id', 'userId'] }, { tenantId: input.tenantId, organizationId })
      for (const member of rows) {
        if (typeof member.id === 'string' && typeof member.userId === 'string') members.set(member.userId, member.id)
      }
    }
    const batch: ReadBatchContext = {
      em: readEm, principals: new Map(principals.map((principal) => [principal.id, principal])),
      acls, scopes: new Map(), targets: new Map(), access: resolveRecordAccess(readEm),
      scopeEm, members, checks: new Map(),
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

    const targetScope = { tenantId, organizationId: policy.entity === 'Organization' ? resourceId : organizationId }
    const acl = batch ? batch.acls.get(userId) : await rbac.loadAclWithEntityManager(readEm, userId, targetScope)
    if (!acl) return false
    const grants = { grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin }
    if (!authorizeFeatures(['record_locks.view'], grants)) return false
    const canManage = authorizeFeatures([policy.feature], grants)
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
      [policy.entity === 'Organization' ? 'tenant' : 'tenantId']: tenantId,
      ...policy.filters,
    }
    if (!policy.tenantOnly && policy.entity !== 'Organization') where.organizationId = organizationId
    if ('deletedAt' in metadata.properties) where.deletedAt = null
    if (policy.ownerFeatures && !canManage) {
      const memberMetadata = readEm.getMetadata().getByClassName('StaffTeamMember', false)
      if (!memberMetadata || !organizationId) return false
      const member = batch ? { id: batch.members.get(userId) } : await findOneWithDecryption(readEm, memberMetadata.class as EntityName<Record<string, unknown>>, {
        userId, tenantId, organizationId, deletedAt: null,
      }, { fields: ['id'] }, targetScope)
      if (!member?.id) return false
      if (batch) {
        batch.leaveTarget ??= findOneWithDecryption(readEm, entity, where, { fields: ['id', 'member'] }, targetScope)
        const record = await batch.leaveTarget
        const owner = record?.member
        const memberId = typeof owner === 'string' ? owner
          : owner && typeof owner === 'object' && 'id' in owner ? owner.id : null
        if (memberId !== member.id) return false
      } else {
        where.member = member.id
      }
    }

    if (policy.entity === 'CustomerInteraction') {
      const [{ listGrantsForViewer, listSharedChannelIds }, { buildEmailVisibilityMikroFilter }] = await Promise.all([
        import('@open-mercato/core/modules/customers/lib/conversationShares'),
        import('@open-mercato/core/modules/customers/lib/visibilityFilter'),
      ])
      const [sharedConversations, sharedChannelIds] = await Promise.all([
        listGrantsForViewer(readEm, targetScope, userId),
        listSharedChannelIds(readEm, targetScope, userId),
      ])
      Object.assign(where, buildEmailVisibilityMikroFilter({
        currentUserId: userId, userFeatures: acl.features, sharedConversations, sharedChannelIds,
      }))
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
