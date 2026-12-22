import type { EntityName } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { RoleAcl, User } from '@open-mercato/core/modules/auth/data/entities'
import { isRoleEffectivelySuperAdmin, listSuperAdminUserIds } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { resolveOrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { isOrmBackedSystemEntityId } from '@open-mercato/shared/lib/data/engine'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { getModules } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'

export type AccessSubject = {
  kind: 'principal'
  userId: string
  tenantId: string
  apiKeyId: string | null
  effectiveOrganizationId: string | null
  requiredFeatures: readonly string[]
}

export type RecordAccessFieldHook = {
  entityIds?: readonly string[]
  governs?: (entityId: string) => boolean
  validateQuery?: (...args: unknown[]) => Promise<void> | void
  projectRows?: <T extends Record<string, unknown>>(entityId: string, subject: AccessSubject, rows: T[]) => Promise<T[]> | T[]
}

export type AccessScopeQueryHook = {
  governs: (entityId: string) => boolean
  decide: (entityId: string, subject: AccessSubject) => Promise<{ kind: string; terms?: unknown[]; [key: string]: unknown }> | { kind: string; terms?: unknown[]; [key: string]: unknown }
}

export type RecordAccessIdQuery = {
  entityId: string
  ids: string[]
  decision: { kind: string; terms?: unknown[]; [key: string]: unknown }
}

export type RecordAccessIdQueryRunner = (query: RecordAccessIdQuery) => Promise<string[]>

export type RecordAccess = {
  queryHook?: AccessScopeQueryHook | null
  fieldHook?: RecordAccessFieldHook | null
  assertReadable: (entityId: string, subject: AccessSubject, ids: readonly string[]) => Promise<boolean>
  projectRecord: <T extends Record<string, unknown>>(entityId: string, subject: AccessSubject, record: T) => Promise<T>
  projectRows: <T extends Record<string, unknown>>(entityId: string, subject: AccessSubject, rows: T[]) => Promise<T[]>
}

export function fieldHookAppliesTo(fieldHook: RecordAccessFieldHook, entityId: string): boolean {
  if (typeof fieldHook.governs === 'function') return fieldHook.governs(entityId)
  if (Array.isArray(fieldHook.entityIds)) return fieldHook.entityIds.includes(entityId)
  return true
}

export function createRecordAccess(options?: {
  queryHook?: AccessScopeQueryHook | null
  fieldHook?: RecordAccessFieldHook | null
  runIdQuery?: RecordAccessIdQueryRunner
}): RecordAccess {
  const queryHook = options?.queryHook ?? null
  const fieldHook = options?.fieldHook ?? null
  const runIdQuery = options?.runIdQuery
  const projectRows = async <T extends Record<string, unknown>>(
    entityId: string,
    subject: AccessSubject,
    rows: T[],
  ): Promise<T[]> => {
    if (!fieldHook || rows.length === 0 || !fieldHookAppliesTo(fieldHook, entityId) || !fieldHook.projectRows) return rows
    return await fieldHook.projectRows(entityId, subject, rows)
  }
  return {
    queryHook,
    fieldHook,
    async assertReadable(entityId: string, subject: AccessSubject, ids: readonly string[]): Promise<boolean> {
      const candidates = Array.from(new Set(ids.filter((id) => typeof id === 'string' && id.length > 0)))
      if (!candidates.length) return false
      if (!queryHook || !queryHook.governs(entityId)) return true
      const decision = await queryHook.decide(entityId, subject)
      if (decision.kind === 'unrestricted' || decision.kind === 'allow') return true
      if (decision.kind === 'deny') return false
      if (decision.kind === 'terms') {
        if (typeof runIdQuery !== 'function') return false
        const matched = await runIdQuery({ entityId, ids: candidates, decision })
        return candidates.every((id) => matched.includes(id))
      }
      return false
    },
    async projectRecord<T extends Record<string, unknown>>(entityId: string, subject: AccessSubject, record: T): Promise<T> {
      const [projected] = await projectRows(entityId, subject, [record])
      return projected ?? record
    },
    projectRows,
  }
}

function buildAccessSubject(input: {
  auth: { sub: string; tenantId: string; orgId: string | null }
  effectiveOrganizationId: string | null
  requiredFeatures: readonly string[]
}): AccessSubject {
  return {
    kind: 'principal',
    userId: input.auth.sub,
    tenantId: input.auth.tenantId,
    apiKeyId: null,
    effectiveOrganizationId: input.effectiveOrganizationId,
    requiredFeatures: [...input.requiredFeatures],
  }
}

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
  inheritedOrganizations?: boolean
  ownerFeatures?: string[]
}

export type RecordLockReadAccessFactory = (em: EntityManager) => RecordAccess

const leaveRequestPolicy: ReadPolicy = {
  entity: 'StaffLeaveRequest',
  feature: 'staff.leave_requests.manage',
  ownerFeatures: ['staff.leave_requests.send', 'staff.my_leave_requests.send', 'staff.my_leave_requests.view'],
}

const priceKindPolicy: ReadPolicy = {
  entity: 'CatalogPriceKind',
  feature: 'catalog.settings.manage',
  tenantOnly: true,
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
  'dictionaries.dictionary': { entity: 'Dictionary', feature: 'dictionaries.view', inheritedOrganizations: true },
  'dictionaries.entry': { entity: 'DictionaryEntry', feature: 'dictionaries.view' },
  'directory.organization': { entity: 'Organization', feature: 'directory.organizations.view' },
  'entities.record': { entity: 'CustomEntityStorage', feature: 'entities.records.view' },
  'feature_toggles.feature_toggle_override': { entity: 'FeatureToggleOverride', feature: 'feature_toggles.view', tenantOnly: true },
  'resources.resourceType': { entity: 'ResourcesResourceType', feature: 'resources.view' },
  'resources.resource_type': { entity: 'ResourcesResourceType', feature: 'resources.view' },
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

function targetReadScope(policy: ReadPolicy, input: Omit<ReadTarget, 'userId'>) {
  return {
    tenantId: input.tenantId,
    organizationId: policy.entity === 'Organization' ? input.resourceId : input.organizationId ?? null,
  }
}

const uuid = z.string().uuid()

function readDeclaredCustomEntities(): Map<string, boolean> | null {
  try {
    const map = new Map<string, boolean>()
    const mods = getModules() as Array<{ customEntities?: Array<{ id?: string; accessRestricted?: boolean }> }>
    for (const mod of mods ?? []) {
      for (const spec of mod?.customEntities ?? []) {
        if (spec?.id) map.set(spec.id, spec.accessRestricted === true)
      }
    }
    return map
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'record_locks',
      code: 'record_locks.module_registry_failed',
    })
    return null
  }
}

async function classifyCustomEntity(
  readEm: EntityManager,
  entityType: string,
  scope: { tenantId: string; organizationId: string | null },
): Promise<{ kind: 'system' | 'custom' | 'unknown'; restricted: boolean }> {
  if (isOrmBackedSystemEntityId(readEm, entityType)) return { kind: 'system', restricted: false }
  const declared = readDeclaredCustomEntities()
  if (!declared) return { kind: 'unknown', restricted: true }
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

export async function canReadRecordLockTarget(
  em: EntityManager,
  rbac: Pick<RbacService, 'loadAclWithEntityManager'> | null,
  input: ReadTarget,
  resolveRecordAccess: RecordLockReadAccessFactory = () => createRecordAccess(),
): Promise<boolean> {
  const policy = policies.get(input.resourceKind)
  const { tenantId, resourceId, userId } = input
  const organizationId = input.organizationId ?? null
  if (!rbac || !policy || ![tenantId, resourceId, userId].every((id) => uuid.safeParse(id).success)) return false
  if (organizationId !== null && !uuid.safeParse(organizationId).success) return false

  try {
    // Isolated read EM avoids mutating or leaking into the caller's unit of work.
    const readEm = em.fork()
    const metadata = readEm.getMetadata().getByClassName(policy.entity, false)
    if (!metadata) return false
    const entity = metadata.class as EntityName<Record<string, unknown>>

    const principal = await findOneWithDecryption(readEm, User, {
      id: userId,
      tenantId,
      deletedAt: null,
      isConfirmed: true,
    }, { fields: ['id', 'organizationId'] }, { tenantId, organizationId })
    if (!principal) return false

    const targetScope = targetReadScope(policy, input)
    const acl = await rbac.loadAclWithEntityManager(readEm, userId, targetScope)
    if (!acl) return false
    const grants = { grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin }
    if (!authorizeFeatures(['record_locks.view'], grants)) return false
    const canManage = authorizeFeatures([policy.feature], grants)
    if (!canManage && !policy.ownerFeatures?.some((feature) => authorizeFeatures([feature], grants))) return false

    const resolveScope = (selectedId: string | null) => resolveOrganizationScope({
      em: readEm,
      rbac: { loadAcl: async () => acl },
      auth: { sub: userId, tenantId, orgId: principal.organizationId ?? null },
      selectedId: selectedId ?? undefined,
    })
    const scope = await resolveScope(targetScope.organizationId)
    if (scope.selectionRejected || isExplicitlyEmptyOrganizationScope(scope)) return false
    if (policy.entity === 'Organization' && organizationId !== null && organizationId !== resourceId) {
      const viewScope = await resolveScope(organizationId)
      if (viewScope.selectionRejected || !viewScope.filterIds?.includes(resourceId)) return false
    }

    const recordAccess = resolveRecordAccess(readEm)
    const subject = buildAccessSubject({
      auth: { sub: userId, tenantId, orgId: principal.organizationId ?? null },
      effectiveOrganizationId: targetScope.organizationId,
      requiredFeatures: policy.ownerFeatures ? [] : [policy.feature],
    })
    const entityId = `${input.resourceKind.split('.')[0]}:${policy.entity.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()}`

    if (policy.entity === 'CustomEntityStorage') {
      const records = await findWithDecryption(readEm, entity,
        { entityId: resourceId, tenantId, organizationId, deletedAt: null },
        { fields: ['id', 'entityType'], limit: 2 }, targetScope)
      const entityType = records[0]?.entityType
      if (records.length !== 1 || typeof entityType !== 'string') return false
      const classification = await classifyCustomEntity(readEm, entityType, targetScope)
      return classification.kind === 'custom' && (
        !classification.restricted || authorizeFeatures([`entities.records.${entityType}.view`], grants)
      ) && await recordAccess.assertReadable(entityType, subject, [resourceId])
    }

    const where: Record<string, unknown> = {
      id: resourceId,
      [policy.entity === 'Organization' ? 'tenant' : 'tenantId']: tenantId,
      ...policy.filters,
    }
    if (!policy.tenantOnly && policy.entity !== 'Organization') where.organizationId = organizationId
    if ('deletedAt' in metadata.properties) where.deletedAt = null
    if (policy.inheritedOrganizations) {
      const candidateIds = organizationId ? [organizationId] : scope.filterIds
      const organizations = await findWithDecryption(readEm, Organization, {
        tenant: tenantId,
        deletedAt: null,
        ...(candidateIds ? { id: { $in: candidateIds } } : {}),
      }, { fields: ['id', 'ancestorIds'] }, { tenantId, organizationId: null })
      const readableIds = [...new Set(organizations.flatMap((organization) => [organization.id, ...(organization.ancestorIds ?? [])]))]
      if (!readableIds.length) return false
      where.organizationId = { $in: readableIds }
    }

    if (policy.ownerFeatures && !canManage) {
      const memberMetadata = readEm.getMetadata().getByClassName('StaffTeamMember', false)
      if (!memberMetadata || !organizationId) return false
      const member = await findOneWithDecryption(readEm, memberMetadata.class as EntityName<Record<string, unknown>>, {
        userId,
        tenantId,
        organizationId,
        deletedAt: null,
      }, { fields: ['id'] }, targetScope)
      if (!member?.id) return false
      where.member = member.id
    }

    if (policy.entity === 'CustomerInteraction') {
      const [{ listGrantsForViewer, listSharedChannelIds }, { isEmailHiddenFrom }] = await Promise.all([
        import('@open-mercato/core/modules/customers/lib/conversationShares'),
        import('@open-mercato/core/modules/customers/lib/visibilityFilter'),
      ])
      const [sharedConversations, sharedChannelIds] = await Promise.all([
        listGrantsForViewer(readEm, targetScope, userId),
        listSharedChannelIds(readEm, targetScope, userId),
      ])
      const record = await findOneWithDecryption(readEm, entity, where, {
        fields: ['id', 'interactionType', 'visibility', 'authorUserId', 'channelId', 'entity'],
      }, targetScope)
      if (!record || typeof record.interactionType !== 'string') return false
      const parent = record.entity
      const personEntityId = typeof parent === 'string' ? parent
        : parent && typeof parent === 'object' && 'id' in parent && typeof parent.id === 'string' ? parent.id : null
      const textOrNull = (value: unknown) => typeof value === 'string' ? value : null
      if (isEmailHiddenFrom({
        interactionType: record.interactionType,
        visibility: textOrNull(record.visibility),
        authorUserId: textOrNull(record.authorUserId),
        channelId: textOrNull(record.channelId),
        currentUserId: userId,
        personEntityId,
        sharedConversations,
        sharedChannelIds,
      })) return false
      return recordAccess.assertReadable(entityId, subject, [resourceId])
    }

    if (!acl.isSuperAdmin && policy.entity === 'Role') {
      where.name = { $ne: 'superadmin' }
      if (await isRoleEffectivelySuperAdmin(readEm, resourceId)) return false
    }
    if (!acl.isSuperAdmin && policy.entity === 'User') {
      if ((await listSuperAdminUserIds(readEm, tenantId)).has(resourceId)) return false
    }
    if (policy.entity === 'RoleAcl') {
      const target = await findOneWithDecryption(readEm, RoleAcl, {
        id: resourceId,
        tenantId,
        deletedAt: null,
        role: { tenantId, deletedAt: null },
      }, { fields: ['id', 'role'] }, targetScope)
      if (!target) return false
      if (!acl.isSuperAdmin && await isRoleEffectivelySuperAdmin(readEm, target.role.id)) return false
      return recordAccess.assertReadable(entityId, subject, [resourceId])
    }

    const exists = Boolean(await findOneWithDecryption(readEm, entity, where, { fields: ['id'] }, targetScope))
    return exists && await recordAccess.assertReadable(entityId, subject, [resourceId])
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, { module: 'record_locks', code: 'record_locks.read_access_failed' })
    return false
  }
}
