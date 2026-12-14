import { redactRestoredNextInteractionName } from '../lib/interactionProjection'
import { readAddressCustomValues } from '@open-mercato/core/modules/entities/lib/addressCustomFields'
import { sealCustomerAddressCustomValues } from '../lib/addressCustomValues'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import {
  parseWithCustomFields,
  setCustomFieldsIfAny,
  emitCrudSideEffects,
  emitCrudUndoSideEffects,
  requireId,
  snapshotsEqual,
} from '@open-mercato/shared/lib/commands/helpers'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LoadStrategy, LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import {
  CustomerAddress,
  CustomerComment,
  CustomerCompanyProfile,
  CustomerCompanyRelationshipType,
  CustomerDeal,
  CustomerDealCompanyLink,
  CustomerLabelAssignment,
  CustomerActivity,
  CustomerInteraction,
  CustomerTodoLink,
  CustomerEntity,
  CustomerPersonCompanyLink,
  CustomerPersonProfile,
} from '../data/entities'
import {
  captureInteractionRestoreDetails,
  omitInteractionRestoreDetails,
  restoreInteractionRestoreDetails,
  type InteractionRestoreDetails,
} from './interactionRestoreDetails'
import {
  labelAssignmentIndexEntries,
  removeEntityLabelAssignments,
  restoreEntityLabelAssignments,
  type LabelAssignmentRestoreSnapshot,
} from './entityLabelAssignments'
import { emitEntityChildDeleteEffects, loadEntityChildIndexEntries, removeEntityChildren, requireEntityCleanupAccess } from './entityChildren'
import {
  removeCustomerDeleteDependencies,
  restoreCustomerDeleteDependencies,
  type CustomerDeleteDependenciesSnapshot,
} from './entityDeleteDependencies'
import {
  companyCreateSchema,
  companyUpdateSchema,
  type CompanyCreateInput,
  type CompanyUpdateInput,
} from '../data/validators'
import {
  findScopedCustomerCommandRecord,
  findScopedCustomerCommandTarget,
  ensureOrganizationBelongsToTenant,
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  CUSTOMER_ENTITY_UNDO_DATE_OPTIONS,
  syncEntityTags,
  loadEntityTagIds,
  shouldBumpOptimisticLockVersion,
  resolveCreatorUserId,
  emitQueryIndexDeleteEvents,
  emitQueryIndexUpsertEvents,
  type QueryIndexEventEntry,
} from './shared'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  loadCustomFieldSnapshot,
  buildCustomFieldResetMap,
} from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { E } from '#generated/entities.ids.generated'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CUSTOMER_ENTITY_ID, resolveCompanyCustomFieldRouting } from '../lib/customFieldRouting'
import { CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import {
  canonicalizeCompanyRelationshipTypes,
  loadCompanyRelationshipTypeRows,
  resolveAssignableCompanyRelationshipTypes,
  stageCompanyRelationshipTypeReplacement,
  stageCompanyRelationshipTypeRestore,
  type CompanyRelationshipTypeRow,
} from '../lib/companyRelationshipTypes'
import { normalizeCompanyRelationshipToken } from '../lib/companyRelationshipTypeConstants'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { reviveSnapshotDates } from '@open-mercato/shared/lib/commands/undo'
import { resolveExactDecimal, withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { assertValidCompanyParent, lockCompanyHierarchy } from '../lib/companyHierarchy'
import { companyCrudEvents, companyCrudIndexer, customerEntityIndexEntry } from './customerEntitySideEffects'
import {
  assertAbsentParentUpdateUndoable,
  createParentContactPoints,
  finishLegacyUpdate,
  hasLegacyProjectionKeys,
  parentContactLog,
  prepareLegacyUpdate,
  rememberParentContactLog,
  resolveLegacyUpdateReplay,
  stripUnchangedProjectionKeys,
  undoLegacyUpdate,
  writeLegacyUpdateProjections,
  withParentContactTransaction,
  type LegacyNormalizer,
  type LegacyUpdateLog,
  type LegacyUpdateReplay,
  type ParentContactLog,
  type PreparedLegacyUpdate,
} from '../lib/contactPoints/bridge'
import {
  assertCreateUndoSafe,
  assertDeleteRedoSafe,
  assertParentRestorable,
  authorizeAbsentParentRestore,
  removeParentContactPoints,
  rethrowParentContactRestoreError,
  restoreAbsentParentContactPoints,
  snapshotParentContactPoints,
} from '../lib/contactPoints/parentSnapshots'
import { lockCompanyHierarchyThenParent } from '../lib/contactPoints/lock'
import { assertContactProjectionReadable } from '../lib/contactPoints/reconcile'
import { emitContactPointEvents } from '../lib/contactPoints/events'
import type { ContactPointSnapshot } from '../lib/contactPoints/types'

const COMPANY_ENTITY_ID = 'customers:customer_company_profile'
const INTERACTION_ENTITY_ID = 'customers:customer_interaction'

type CompanyDeleteBlockerCounts = {
  personLinks: number
  dealLinks: number
  directPeople: number
  childCompanies: number
}

function buildCompanyHasDependentsError(
  translate: (key: string, fallback?: string, params?: Record<string, string | number>) => string,
  counts: CompanyDeleteBlockerCounts,
): CrudHttpError {
  const blockers: string[] = []
  if (counts.personLinks > 0) {
    blockers.push(
      translate('customers.companies.delete.blockers.persons', 'linked persons ({{count}})', { count: counts.personLinks }),
    )
  }
  if (counts.dealLinks > 0) {
    blockers.push(
      translate('customers.companies.delete.blockers.deals', 'linked deals ({{count}})', { count: counts.dealLinks }),
    )
  }
  if (counts.directPeople > 0) {
    blockers.push(
      translate('customers.companies.delete.blockers.directPeople', 'persons whose primary company is this one ({{count}})', { count: counts.directPeople }),
    )
  }
  if (counts.childCompanies > 0) {
    blockers.push(
      translate('customers.companies.delete.blockers.childCompanies', 'child companies ({{count}})', { count: counts.childCompanies }),
    )
  }
  const summary = blockers.join(', ')
  const message = translate(
    'customers.companies.delete.blocked',
    'Cannot delete company: {{blockers}}. Please unlink or reassign first.',
    { blockers: summary },
  )
  return new CrudHttpError(422, { error: message, code: 'COMPANY_HAS_DEPENDENTS' })
}

async function assertCompanyHasNoBlockingDependents(
  em: EntityManager,
  company: CustomerEntity,
  undoContext?: CommandRuntimeContext,
): Promise<void> {
  const scope = { tenantId: company.tenantId, organizationId: company.organizationId }
  const personLinks = await em.count(CustomerPersonCompanyLink, { company, deletedAt: null, ...scope })
  const dealLinks = await em.count(CustomerDealCompanyLink, { company })
  const directPeople = await em.count(CustomerPersonProfile, { company, ...scope })
  const childCompanies = await countChildCompanies(em, company)
  if (personLinks > 0 || dealLinks > 0 || directPeople > 0 || childCompanies > 0) {
    if (undoContext) await requireEntityCleanupAccess(em, company, undoContext, 'customers.companies.manage')
    const { translate } = await resolveTranslations()
    throw buildCompanyHasDependentsError(translate, { personLinks, dealLinks, directPeople, childCompanies })
  }
}

type CompanyAddressSnapshot = {
  id: string
  name: string | null
  recipientName: string | null
  phone: string | null
  purpose: string | null
  companyName?: string | null
  addressLine1: string
  addressLine2: string | null
  buildingNumber?: string | null
  flatNumber?: string | null
  city: string | null
  region: string | null
  postalCode: string | null
  country: string | null
  latitude: number | null
  longitude: number | null
  isPrimary: boolean
  addressCustomValues?: CustomerAddress['customValues']
}

type CompanyCommentSnapshot = {
  id: string
  body: string
  authorUserId: string | null
  dealId: string | null
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
  appearanceIcon: string | null
  appearanceColor: string | null
}

type CompanyActivitySnapshot = {
  id: string
  activityType: string
  subject: string | null
  body: string | null
  occurredAt: Date | null
  authorUserId: string | null
  appearanceIcon: string | null
  appearanceColor: string | null
  dealId: string | null
  createdAt: Date
  updatedAt: Date
}

type CompanyTodoSnapshot = {
  id: string
  todoId: string
  todoSource: string
  createdAt: Date
  createdByUserId: string | null
}

type CompanyInteractionSnapshot = {
  id: string
  interactionType: string
  title: string | null
  body: string | null
  status: string
  scheduledAt: Date | null
  timezone?: string | null
  occurredAt: Date | null
  priority: number | null
  authorUserId: string | null
  ownerUserId: string | null
  appearanceIcon: string | null
  appearanceColor: string | null
  source: string | null
  dealId: string | null
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
  custom?: Record<string, unknown>
} & InteractionRestoreDetails

type CompanyUpdateSnapshot = {
  entity: {
    id: string
    organizationId: string
    tenantId: string
    displayName: string
    description: string | null
    ownerUserId: string | null
    createdByUserId: string | null
    primaryEmail: string | null
    primaryPhone: string | null
    status: string | null
    lifecycleStage: string | null
    source: string | null
    temperature: string | null
    renewalQuarter: string | null
    nextInteractionAt: Date | null
    nextInteractionName: string | null
    nextInteractionRefId: string | null
    nextInteractionIcon: string | null
    nextInteractionColor: string | null
    isActive: boolean
  }
  profile: {
    id: string
    parentCompanyId?: string | null
    legalName: string | null
    brandName: string | null
    domain: string | null
    websiteUrl: string | null
    industry: string | null
    sizeBucket: string | null
    taxId: string | null
    annualRevenue: string | null
  }
  tagIds: string[]
  relationshipTypes?: CompanyRelationshipTypeRow[]
  custom?: Record<string, unknown>
  deals: Array<{
    id: string
    dealId: string
    createdAt: Date
  }>
  members: Array<{
    profileId: string
  }>
}

type CompanySnapshot = Omit<CompanyUpdateSnapshot, 'members'> & {
  members: Array<{
    profileId: string
    personEntityId: string
  }>
  addresses: CompanyAddressSnapshot[]
  comments: CompanyCommentSnapshot[]
  activities: CompanyActivitySnapshot[]
  todos: CompanyTodoSnapshot[]
  interactions: CompanyInteractionSnapshot[]
}

type CompanyRelationshipTypeChange = ReturnType<typeof stageCompanyRelationshipTypeReplacement>
type CompanyUpdateResult = { entityId: string; updatedAt: Date; relationshipTypes?: CompanyRelationshipTypeChange }

type CompanyUpdateUndoPayload = {
  contactPoints?: ParentContactLog
  before?: CompanyUpdateSnapshot | null
  after?: CompanyUpdateSnapshot | null
  relationshipTypes?: CompanyRelationshipTypeChange
}

type CompanyUndoPayload = {
  before?: CompanySnapshot | null
  after?: CompanySnapshot | null
  labelAssignments?: LabelAssignmentRestoreSnapshot[]
  dependencies?: CustomerDeleteDependenciesSnapshot
  contactPoints?: ParentContactLog
  relationshipTypes?: CompanyRelationshipTypeChange
}

async function loadCompanySnapshot(
  em: EntityManager,
  id: string,
  ctx: CommandRuntimeContext,
  options: { updateOnly: true },
): Promise<CompanyUpdateSnapshot | null>
async function loadCompanySnapshot(
  em: EntityManager,
  id: string,
  ctx: CommandRuntimeContext,
  options?: { includeRestoreDetails?: boolean },
): Promise<CompanySnapshot | null>
async function loadCompanySnapshot(
  em: EntityManager,
  id: string,
  ctx: CommandRuntimeContext,
  options: { includeRestoreDetails?: boolean; updateOnly?: boolean } = {},
): Promise<CompanySnapshot | CompanyUpdateSnapshot | null> {
  const entity = await findScopedCustomerCommandTarget(em, CustomerEntity, { id, deletedAt: null }, {
    populate: ['companyProfile'],
    strategy: LoadStrategy.JOINED,
  }, ctx)
  if (!entity || entity.kind !== 'company') return null
  ensureTenantScope(ctx, entity.tenantId)
  ensureOrganizationScope(ctx, entity.organizationId)
  const scope = { tenantId: entity.tenantId, organizationId: entity.organizationId }
  const populatedProfile = entity.companyProfile
  if (populatedProfile && (populatedProfile.tenantId !== entity.tenantId || populatedProfile.organizationId !== entity.organizationId)) return null
  const profile = populatedProfile ?? await findOneWithDecryption(em, CustomerCompanyProfile, { entity, ...scope }, undefined, scope)
  if (!profile) return null
  const tagIds = await loadEntityTagIds(em, entity)
  const deals = await findWithDecryption(
    em,
    CustomerDealCompanyLink,
    { company: entity, deal: scope },
    { orderBy: { createdAt: 'asc' }, populate: ['deal'] },
    scope,
  )
  const members = await findWithDecryption(
    em,
    CustomerPersonProfile,
    { company: entity, ...scope },
    { orderBy: { createdAt: 'asc' }, populate: ['entity'] },
    scope,
  )
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: COMPANY_ENTITY_ID,
    recordId: profile.id,
    tenantId: entity.tenantId,
    organizationId: entity.organizationId,
  })
  const snapshot = {
    entity: {
      id: entity.id,
      organizationId: entity.organizationId,
      tenantId: entity.tenantId,
      displayName: entity.displayName,
      description: entity.description ?? null,
      ownerUserId: entity.ownerUserId ?? null,
      createdByUserId: entity.createdByUserId ?? null,
      primaryEmail: entity.primaryEmail ?? null,
      primaryPhone: entity.primaryPhone ?? null,
      status: entity.status ?? null,
      lifecycleStage: entity.lifecycleStage ?? null,
      source: entity.source ?? null,
      temperature: entity.temperature ?? null,
      renewalQuarter: entity.renewalQuarter ?? null,
      nextInteractionAt: entity.nextInteractionAt ?? null,
      nextInteractionName: entity.nextInteractionName ?? null,
      nextInteractionRefId: entity.nextInteractionRefId ?? null,
      nextInteractionIcon: entity.nextInteractionIcon ?? null,
      nextInteractionColor: entity.nextInteractionColor ?? null,
      isActive: entity.isActive,
    },
    profile: {
      id: profile.id,
      parentCompanyId: profile.parentCompanyId ?? null,
      legalName: profile.legalName ?? null,
      brandName: profile.brandName ?? null,
      domain: profile.domain ?? null,
      websiteUrl: profile.websiteUrl ?? null,
      industry: profile.industry ?? null,
      sizeBucket: profile.sizeBucket ?? null,
      taxId: profile.taxId ?? null,
      annualRevenue: profile.annualRevenue ?? null,
    },
    tagIds,
    custom,
    deals: deals
      .filter((link) => link.deal)
      .map((link) => ({
        id: link.id,
        dealId: link.deal.id,
        createdAt: link.createdAt,
      })),
  } satisfies Omit<CompanyUpdateSnapshot, 'members'>
  if (options.updateOnly) {
    return {
      ...snapshot,
      members: members.filter((member) => member.entity).map((member) => ({ profileId: member.id })),
    }
  }

  const addresses = await findWithDecryption(
    em,
    CustomerAddress,
    { entity, ...scope },
    {
      orderBy: { createdAt: 'asc' },
      ...(options.includeRestoreDetails && ctx.transactionalEm ? { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } : {}),
    },
    scope,
  )
  const comments = await findWithDecryption(
    em,
    CustomerComment,
    { entity, ...scope },
    { orderBy: { createdAt: 'asc' }, populate: ['deal'] },
    scope,
  )
  const activities = await findWithDecryption(
    em,
    CustomerActivity,
    { entity, ...scope },
    { orderBy: { createdAt: 'asc' }, populate: ['deal'] },
    scope,
  )
  const todoLinks = await em.find(CustomerTodoLink, { entity, ...scope }, { orderBy: { createdAt: 'asc' } })
  const interactions = await findWithDecryption(
    em,
    CustomerInteraction,
    { entity, ...scope },
    { orderBy: { createdAt: 'asc' } },
    scope,
  )
  return {
    ...snapshot,
    members: members
      .filter((member) => member.entity)
      .map((member) => ({
        profileId: member.id,
        personEntityId: typeof member.entity === 'string' ? member.entity : member.entity.id,
      })),
    addresses: addresses.map((address) => ({
      id: address.id,
      name: address.name ?? null,
      recipientName: address.recipientName ?? null,
      phone: address.phone ?? null,
      purpose: address.purpose ?? null,
      companyName: address.companyName ?? null,
      addressLine1: address.addressLine1,
      addressLine2: address.addressLine2 ?? null,
      buildingNumber: address.buildingNumber ?? null,
      flatNumber: address.flatNumber ?? null,
      city: address.city ?? null,
      region: address.region ?? null,
      postalCode: address.postalCode ?? null,
      country: address.country ?? null,
      latitude: address.latitude ?? null,
      longitude: address.longitude ?? null,
      isPrimary: address.isPrimary,
      ...(options.includeRestoreDetails && address.customValues != null ? { addressCustomValues: readAddressCustomValues(address.customValues) } : {}),
    })),
    comments: comments.map((comment) => ({
      id: comment.id,
      body: comment.body,
      authorUserId: comment.authorUserId ?? null,
      dealId: comment.deal
        ? typeof comment.deal === 'string'
          ? comment.deal
          : comment.deal.id
        : null,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
      deletedAt: comment.deletedAt ?? null,
      appearanceIcon: comment.appearanceIcon ?? null,
      appearanceColor: comment.appearanceColor ?? null,
    })),
    activities: activities.map((activity) => ({
      id: activity.id,
      activityType: activity.activityType,
      subject: activity.subject ?? null,
      body: activity.body ?? null,
      occurredAt: activity.occurredAt ?? null,
      authorUserId: activity.authorUserId ?? null,
      appearanceIcon: activity.appearanceIcon ?? null,
      appearanceColor: activity.appearanceColor ?? null,
      dealId: activity.deal
        ? typeof activity.deal === 'string'
          ? activity.deal
          : activity.deal.id
        : null,
      createdAt: activity.createdAt,
      updatedAt: activity.updatedAt,
    })),
    todos: todoLinks.map((todo) => ({
      id: todo.id,
      todoId: todo.todoId,
      todoSource: todo.todoSource,
      createdAt: todo.createdAt,
      createdByUserId: todo.createdByUserId ?? null,
    })),
    interactions: await Promise.all(
      interactions.map(async (interaction) => ({
        id: interaction.id,
        interactionType: interaction.interactionType,
        title: interaction.title ?? null,
        body: interaction.body ?? null,
        status: interaction.status,
        scheduledAt: interaction.scheduledAt ?? null,
        timezone: interaction.timezone ?? null,
        occurredAt: interaction.occurredAt ?? null,
        priority: interaction.priority ?? null,
        authorUserId: interaction.authorUserId ?? null,
        ownerUserId: interaction.ownerUserId ?? null,
        appearanceIcon: interaction.appearanceIcon ?? null,
        appearanceColor: interaction.appearanceColor ?? null,
        source: interaction.source ?? null,
        dealId: interaction.dealId ?? null,
        createdAt: interaction.createdAt,
        updatedAt: interaction.updatedAt,
        deletedAt: interaction.deletedAt ?? null,
        ...(options.includeRestoreDetails ? captureInteractionRestoreDetails(interaction) : {}),
        custom: await loadCustomFieldSnapshot(em, {
          entityId: INTERACTION_ENTITY_ID,
          recordId: interaction.id,
          tenantId: entity.tenantId,
          organizationId: entity.organizationId,
        }),
      })),
    ),
  }
}

async function setCompanyCustomFields(
  ctx: CommandRuntimeContext,
  entityId: string,
  profileId: string,
  organizationId: string,
  tenantId: string,
  values: Record<string, unknown>,
  transactionalEm?: EntityManager,
) {
  if (!values || !Object.keys(values).length) return
  const em = transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
  const routing = await resolveCompanyCustomFieldRouting(em, tenantId, organizationId)
  const entityScoped: Record<string, unknown> = {}
  const profileScoped: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    const target = routing.get(key) ?? COMPANY_ENTITY_ID
    if (target === CUSTOMER_ENTITY_ID) entityScoped[key] = value
    else profileScoped[key] = value
  }

  const de = (ctx.container.resolve('dataEngine') as DataEngine)
  if (Object.keys(entityScoped).length) {
    await setCustomFieldsIfAny({
      dataEngine: de,
      entityId: CUSTOMER_ENTITY_ID,
      recordId: entityId,
      organizationId,
      tenantId,
      values: entityScoped,
      transactionalEm,
      notify: false,
    })
  }
  if (Object.keys(profileScoped).length) {
    await setCustomFieldsIfAny({
      dataEngine: de,
      entityId: COMPANY_ENTITY_ID,
      recordId: profileId,
      organizationId,
      tenantId,
      values: profileScoped,
      transactionalEm,
      notify: false,
    })
  }
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length ? trimmed : null
}

function normalizeHexColor(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return /^#([0-9a-f]{6})$/.test(trimmed) ? trimmed : null
}

async function applyCompanyParent(
  em: EntityManager,
  profile: CustomerCompanyProfile,
  company: { id: string | null; tenantId: string; organizationId: string },
  parentId: string | null | undefined,
  restoring = false,
  hierarchyLocked = false,
): Promise<void> {
  if (parentId === undefined || parentId === (profile.parentCompanyId ?? null)) return
  if (parentId !== null) {
    const { translate } = await resolveTranslations()
    const scope = { tenantId: company.tenantId, organizationId: company.organizationId }
    if (!hierarchyLocked) await lockCompanyHierarchy(em, scope, translate)
    await assertValidCompanyParent(em, { ...scope, childId: company.id, parentId, translate, restoring })
  }
  profile.parentCompanyId = parentId
}

const normalizeCompanyProjection: LegacyNormalizer = (_kind, value) => normalizeOptionalString(value)

async function companyNotFound() {
  return notFound((await resolveTranslations()).translate('customers.errors.company_not_found', 'Company not found'))
}

async function lockCompanyForProjection(
  em: EntityManager,
  company: Pick<CustomerEntity, 'id' | 'tenantId' | 'organizationId'>,
  parentChanged: boolean,
  includeDeleted = false,
) {
  const scope = { tenantId: company.tenantId, organizationId: company.organizationId }
  if (parentChanged && !includeDeleted) return lockCompanyHierarchyThenParent(em, { parentId: company.id, ...scope })
  if (parentChanged) {
    const { translate } = await resolveTranslations()
    await lockCompanyHierarchy(em, scope, translate)
  }
  return findOneWithDecryption(em, CustomerEntity, { id: company.id, ...scope, kind: 'company', ...(!includeDeleted && { deletedAt: null }) },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
}

function countChildCompanies(em: EntityManager, company: CustomerEntity): Promise<number> {
  return em.count(CustomerCompanyProfile, {
    parentCompanyId: company.id,
    tenantId: company.tenantId,
    organizationId: company.organizationId,
  })
}

async function restoreCompanyRows(em: EntityManager, snapshot: CompanySnapshot, rows: readonly ContactPointSnapshot[]) {
  const { id, tenantId, organizationId, createdByUserId, ...entityFields } = snapshot.entity
  const scope = { tenantId, organizationId }
  const hierarchyLocked = typeof snapshot.profile.parentCompanyId === 'string'
  const existing = await lockCompanyForProjection(em, { id, ...scope }, hierarchyLocked, true)
  await assertParentRestorable(existing, rows)
  const existingProfile = existing
    ? await findOneWithDecryption(em, CustomerCompanyProfile, { entity: existing, ...scope }, undefined, scope)
    : null
  const entity = existing ?? em.create(CustomerEntity, {
    id, ...scope, ...entityFields, kind: 'company', createdByUserId: createdByUserId ?? null,
  })
  const { id: profileId, parentCompanyId, ...profileFields } = snapshot.profile
  const profile = existingProfile ?? em.create(CustomerCompanyProfile, { id: profileId, entity, ...scope, ...profileFields })
  await applyCompanyParent(em, profile, entity, parentCompanyId, true, hierarchyLocked)
  Object.assign(entity, entityFields, { deletedAt: null })
  Object.assign(profile, profileFields)
  em.persist(entity)
  em.persist(profile)
  return { entity, profile }
}

async function restoreCompanyTransaction(
  em: EntityManager, ctx: CommandRuntimeContext, snapshot: CompanySnapshot, rows: ContactPointSnapshot[],
  phases: Array<(company: { entity: CustomerEntity; profile: CustomerCompanyProfile }) => Promise<void>>,
) {
  let company!: { entity: CustomerEntity; profile: CustomerCompanyProfile }
  try {
    await withAtomicFlush(em, [
      async () => {
        await authorizeAbsentParentRestore(em, ctx, {
          parentKind: 'company', tenantId: snapshot.entity.tenantId, organizationId: snapshot.entity.organizationId,
          hasContactRows: rows.length > 0,
        })
        await redactRestoredNextInteractionName(em, snapshot.entity)
        company = await restoreCompanyRows(em, snapshot, rows)
      },
      async () => {
        const changes = await restoreAbsentParentContactPoints(em, rows, company.entity)
        emitContactPointEvents(em, ctx, changes)
      },
      () => syncEntityTags(em, company.entity, snapshot.tagIds, { ignoreMissing: true }),
      async () => {
        if (snapshot.relationshipTypes) await restoreCompanyRelationshipTypes(em, company.entity, snapshot.relationshipTypes)
      },
      ...phases.map((phase) => () => phase(company)),
    ], { transaction: true })
  } catch (error) {
    return rethrowParentContactRestoreError(error, rows)
  }
  return company
}

async function validateCompanyRelationshipTypes(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  scope: { tenantId: string; organizationId: string },
  requested: string[],
  current: CompanyRelationshipTypeRow[],
): Promise<string[]> {
  const assigned = new Set(current.map((row) => row.value))
  const unassigned = [...new Set(requested.map(normalizeCompanyRelationshipToken))].filter((token) => !assigned.has(token))
  const assignable = unassigned.length
    ? await resolveAssignableCompanyRelationshipTypes(em, ctx.container, scope, unassigned)
    : new Map()
  const { tokens, unknown } = canonicalizeCompanyRelationshipTypes(requested, assignable, current)
  if (unknown.length) {
    const { translate } = await resolveTranslations()
    const error = translate('customers.companies.relationshipTypes.errors.unknown')
    throw new CrudHttpError(400, { error, fieldErrors: { relationshipType: error } })
  }
  return tokens
}

async function restoreCompanyRelationshipTypes(
  em: EntityManager,
  company: CustomerEntity,
  target: CompanyRelationshipTypeRow[],
): Promise<void> {
  const current = await loadCompanyRelationshipTypeRows(em, {
    companyEntityId: company.id, tenantId: company.tenantId, organizationId: company.organizationId,
  })
  const targetIds = new Set(target.map((row) => row.id))
  const retained = current.filter((row) => targetIds.has(row.id))
  if (retained.length !== current.length) {
    stageCompanyRelationshipTypeRestore(em, company, retained, current)
    await em.flush()
  }
  stageCompanyRelationshipTypeRestore(em, company, target, retained)
}

const createCompanyCommand: CommandHandler<
  CompanyCreateInput,
  { entityId: string; companyId: string; relationshipTypes: CompanyRelationshipTypeChange }
> = {
  id: 'customers.companies.create',
  async execute(rawInput, ctx) {
    const { parsed: parsedInput, custom } = parseWithCustomFields(companyCreateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, ['annualRevenue'] as const)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await ensureOrganizationBelongsToTenant(em, parsed)

    const nextInteractionName = parsed.nextInteraction?.name ? parsed.nextInteraction.name.trim() : null
    const nextInteractionRefId = normalizeOptionalString(parsed.nextInteraction?.refId)
    const nextInteractionIcon = normalizeOptionalString(parsed.nextInteraction?.icon)
    const nextInteractionColor = normalizeHexColor(parsed.nextInteraction?.color)
    const primaryPhone = normalizeOptionalString(parsed.primaryPhone)
    const createdByUserId = resolveCreatorUserId(ctx, { tenantId: parsed.tenantId })
    const entity = em.create(CustomerEntity, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      kind: 'company',
      displayName: parsed.displayName,
      description: parsed.description ?? null,
      ownerUserId: parsed.ownerUserId ?? null,
      createdByUserId,
      primaryEmail: parsed.primaryEmail ?? null,
      primaryPhone,
      status: parsed.status ?? null,
      lifecycleStage: parsed.lifecycleStage ?? null,
      source: parsed.source ?? null,
      nextInteractionAt: parsed.nextInteraction?.at ?? null,
      nextInteractionName,
      nextInteractionRefId,
      nextInteractionIcon,
      nextInteractionColor,
      isActive: parsed.isActive ?? true,
      temperature: parsed.temperature ?? null,
      renewalQuarter: parsed.renewalQuarter ?? null,
    })

    const profile = em.create(CustomerCompanyProfile, {
      organizationId: parsed.organizationId,
      tenantId: parsed.tenantId,
      entity,
      legalName: parsed.legalName ?? null,
      brandName: parsed.brandName ?? null,
      domain: parsed.domain ?? null,
      websiteUrl: parsed.websiteUrl ?? null,
      industry: parsed.industry ?? null,
      sizeBucket: parsed.sizeBucket ?? null,
      taxId: parsed.taxId ?? null,
      annualRevenue:
        parsed.annualRevenue !== undefined && parsed.annualRevenue !== null
          ? resolveExactDecimal(parsed.annualRevenueExact, parsed.annualRevenue)
          : null,
    })

    let created: ContactPointSnapshot[] = []
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    let tokens: string[] = []
    let relationshipTypes: CompanyRelationshipTypeChange = { before: [], after: [], changed: false }
    await withAtomicFlush(em, [
      async () => {
        if (parsed.relationshipType?.length) {
          tokens = await validateCompanyRelationshipTypes(em, ctx, scope, parsed.relationshipType, [])
        }
        await applyCompanyParent(em, profile, { id: null, ...scope }, parsed.parentCompanyId)
      },
      () => {
        em.persist(entity)
        em.persist(profile)
      },
      async () => {
        const points = await createParentContactPoints(em, entity, { email: parsed.primaryEmail ?? null, phone: primaryPhone })
        created = points.created
        emitContactPointEvents(em, ctx, points.changes)
      },
      async () => {
        await syncEntityTags(em, entity, parsed.tags)
        if (tokens.length) relationshipTypes = stageCompanyRelationshipTypeReplacement(em, entity, tokens, [])
      },
      () => setCompanyCustomFields(ctx, entity.id, profile.id, entity.organizationId, entity.tenantId, custom, em),
    ], { transaction: true })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity,
      identifiers: {
        id: profile.id ?? entity.id,
        organizationId: entity.organizationId,
        tenantId: entity.tenantId,
      },
      indexer: companyCrudIndexer,
      events: companyCrudEvents,
    })
    await emitQueryIndexUpsertEvents(ctx, [customerEntityIndexEntry(entity)])

    return rememberParentContactLog({ entityId: entity.id, companyId: profile.id, relationshipTypes }, { version: 1, created })
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadCompanySnapshot(em, result.entityId, ctx)
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const captured = snapshots.after as CompanySnapshot | undefined
    const snapshot = captured && { ...captured, relationshipTypes: result.relationshipTypes.after }
    return {
      actionLabel: translate('customers.audit.companies.create', 'Create company'),
      resourceKind: 'customers.company',
      resourceId: result.entityId,
      tenantId: snapshot?.entity.tenantId ?? null,
      organizationId: snapshot?.entity.organizationId ?? null,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot,
          contactPoints: parentContactLog(result),
          relationshipTypes: result.relationshipTypes,
        } satisfies CompanyUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CompanyUndoPayload>(logEntry) ?? null
    const entityId = logEntry?.resourceId
    if (!entityId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    let removed: { entity: CustomerEntity; profileId: string; indexDeletes: QueryIndexEventEntry[] } | undefined
    const target = await findScopedCustomerCommandRecord(em, CustomerEntity, { id: entityId, kind: 'company' }, undefined, ctx)
    if (!target) return
    const { translate } = await resolveTranslations()
    await withAtomicFlush(em, [async () => {
      await lockCompanyHierarchy(em, { tenantId: target.tenantId, organizationId: target.organizationId }, translate)
      const entity = await findScopedCustomerCommandRecord(
        em, CustomerEntity, { id: entityId, kind: 'company' }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, ctx,
      )
      if (!entity) return
      const scope = { tenantId: entity.tenantId, organizationId: entity.organizationId }
      const deletedPersonLinks = { company: entity, deletedAt: { $ne: null }, ...scope }
      await assertCompanyHasNoBlockingDependents(em, entity, ctx)
      const created = payload?.contactPoints && 'created' in payload.contactPoints ? payload.contactPoints.created : []
      await assertCreateUndoSafe(em, entity, created)
      const changes = await removeParentContactPoints(em, entity, created)
      emitContactPointEvents(em, ctx, changes)
      const indexDeletes = await loadEntityChildIndexEntries(em, entity)
      if (indexDeletes.length || await em.count(CustomerLabelAssignment, { entity, ...scope })
        || await em.count(CustomerPersonCompanyLink, deletedPersonLinks)) {
        await requireEntityCleanupAccess(em, entity, ctx, 'customers.companies.manage')
      }
      const profile = await findOneWithDecryption(em, CustomerCompanyProfile, { entity, ...scope }, undefined, scope)
      const labels = await removeEntityLabelAssignments(em, entity)
      await removeEntityChildren(em, entity)
      await em.nativeDelete(CustomerPersonCompanyLink, deletedPersonLinks)
      await em.nativeDelete(CustomerCompanyRelationshipType, { company: entity.id, ...scope })
      await em.nativeDelete(CustomerCompanyProfile, { entity, ...scope })
      em.remove(entity)
      removed = {
        entity,
        profileId: payload?.after?.profile.id ?? profile?.id ?? entity.id,
        indexDeletes: [...indexDeletes, ...labelAssignmentIndexEntries(entity, labels)],
      }
    }], { transaction: true })
    if (!removed) return
    const { entity, profileId, indexDeletes } = removed

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity,
      identifiers: { id: profileId, organizationId: entity.organizationId, tenantId: entity.tenantId },
      indexer: companyCrudIndexer,
      events: companyCrudEvents,
    })
    await emitQueryIndexDeleteEvents(ctx, [customerEntityIndexEntry(entity)])
    await emitEntityChildDeleteEffects(ctx, entity, indexDeletes)
  },
  redo: async ({ logEntry, ctx }) => {
    const redoSnapshot = resolveRedoSnapshot<CompanySnapshot>(logEntry)
    if (!redoSnapshot) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for company create' })
    }
    const after: CompanySnapshot = {
      ...redoSnapshot,
      entity: reviveSnapshotDates(redoSnapshot.entity, ['nextInteractionAt']),
      relationshipTypes: redoSnapshot.relationshipTypes?.map((row) => reviveSnapshotDates(row, ['createdAt'])),
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const payload = extractUndoPayload<CompanyUndoPayload>(logEntry)
    const created = payload?.contactPoints && 'created' in payload.contactPoints ? payload.contactPoints.created : []
    const { entity: restoredEntity, profile: restoredProfile } = await restoreCompanyTransaction(em, ctx, after, created, [
      async ({ entity, profile }) => {
        const values = buildCustomFieldResetMap(after.custom, undefined)
        await setCompanyCustomFields(ctx, entity.id, profile.id, entity.organizationId, entity.tenantId, values, em)
      },
    ])

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: restoredEntity,
      identifiers: {
        id: restoredProfile.id ?? restoredEntity.id,
        organizationId: restoredEntity.organizationId,
        tenantId: restoredEntity.tenantId,
      },
      indexer: companyCrudIndexer,
      events: companyCrudEvents,
    })
    await emitQueryIndexUpsertEvents(ctx, [customerEntityIndexEntry(restoredEntity)])

    const restoredTypes = after.relationshipTypes
    return rememberParentContactLog({
      entityId: restoredEntity.id,
      companyId: restoredProfile.id,
      relationshipTypes: { before: [], after: restoredTypes ?? [], changed: Boolean(restoredTypes?.length) },
    }, { version: 1, created })
  },
}

const updateCompanyCommand = {
  id: 'customers.companies.update',
  async prepare(rawInput, ctx) {
    const { parsed } = parseWithCustomFields(companyUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadCompanySnapshot(em, parsed.id, ctx, { updateOnly: true })
    return snapshot ? { before: snapshot } : {}
  },
  async execute(
    rawInput: CompanyUpdateInput,
    ctx: CommandRuntimeContext,
    ignoreMissingTags = false,
    replay?: LegacyUpdateReplay,
  ): Promise<CompanyUpdateResult> {
    const { parsed: parsedInput, custom } = parseWithCustomFields(companyUpdateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, ['annualRevenue'] as const)
    const hasProjection = hasLegacyProjectionKeys(parsed)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const entity = await findScopedCustomerCommandTarget(
      em,
      CustomerEntity,
      { id: parsed.id, deletedAt: null },
      hasProjection ? { fields: ['id', 'tenantId', 'organizationId'] } : undefined,
      ctx,
    )
    if (!entity) throw await companyNotFound()
    let record = entity
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    const scope = { tenantId: record.tenantId, organizationId: record.organizationId }
    const profile = await findOneWithDecryption(em, CustomerCompanyProfile, { entity: record, ...scope }, undefined, scope)
    if (!profile) throw notFound('Company profile not found')

    const parentChanged = parsed.parentCompanyId !== undefined && parsed.parentCompanyId !== (profile.parentCompanyId ?? null)
    const requested = parsed.relationshipType
    let tokens: string[] = []
    let current: CompanyRelationshipTypeRow[] = []
    let relationshipTypes: CompanyRelationshipTypeChange | undefined
    let relationshipTypesChanged = false
    let prepared: PreparedLegacyUpdate | undefined
    let contactPoints: LegacyUpdateLog | undefined
    await withAtomicFlush(em, [
      ...(hasProjection || requested !== undefined ? [async () => {
        let version: Date | string
        if (hasProjection) {
          const locked = await lockCompanyForProjection(em, record, parentChanged)
          if (!locked) throw await companyNotFound()
          record = locked
          version = locked.updatedAt
        } else {
          const { translate } = await resolveTranslations()
          if (parentChanged && parsed.parentCompanyId != null) await lockCompanyHierarchy(em, scope, translate)
          const [locked] = await em.execute<{ updated_at: Date | string }[]>(
            `select updated_at from customer_entities where id = ? and tenant_id = ? and organization_id = ?
             and kind = 'company' and deleted_at is null for update`,
            [record.id, scope.tenantId, scope.organizationId],
          )
          if (!locked) throw notFound(translate('customers.errors.company_not_found', 'Company not found'))
          version = locked.updated_at
        }
        if (requested !== undefined) {
          await enforceCommandOptimisticLockWithGuards(ctx.container, {
            resourceKind: 'customers.company', resourceId: record.id, current: version, request: ctx.request ?? null,
          })
          current = await loadCompanyRelationshipTypeRows(em, { companyEntityId: record.id, ...scope })
          tokens = await validateCompanyRelationshipTypes(em, ctx, scope, requested, current)
          relationshipTypesChanged = tokens.length !== current.length || tokens.some((token, index) => token !== current[index].value)
        }
        if (hasProjection) prepared = await prepareLegacyUpdate(em, record, parsed, normalizeCompanyProjection, replay)
      }] : []),
      async () => {
        await applyCompanyParent(em, profile, record, parsed.parentCompanyId, false, parentChanged && (hasProjection || requested !== undefined))
        if (parsed.displayName !== undefined) record.displayName = parsed.displayName
        if (parsed.description !== undefined) record.description = parsed.description ?? null
        if (parsed.ownerUserId !== undefined) record.ownerUserId = parsed.ownerUserId ?? null
        if (prepared) writeLegacyUpdateProjections(record, prepared)
        if (parsed.status !== undefined) record.status = parsed.status ?? null
        if (parsed.lifecycleStage !== undefined) record.lifecycleStage = parsed.lifecycleStage ?? null
        if (parsed.source !== undefined) record.source = parsed.source ?? null
        if (parsed.isActive !== undefined) record.isActive = parsed.isActive
        if (parsed.temperature !== undefined) record.temperature = parsed.temperature ?? null
        if (parsed.renewalQuarter !== undefined) record.renewalQuarter = parsed.renewalQuarter ?? null

        if (parsed.nextInteraction) {
          record.nextInteractionAt = parsed.nextInteraction.at
          record.nextInteractionName = parsed.nextInteraction.name.trim()
          record.nextInteractionRefId = normalizeOptionalString(parsed.nextInteraction.refId) ?? null
          record.nextInteractionIcon = normalizeOptionalString(parsed.nextInteraction.icon)
          record.nextInteractionColor = normalizeHexColor(parsed.nextInteraction.color)
        } else if (parsed.nextInteraction === null) {
          record.nextInteractionAt = null
          record.nextInteractionName = null
          record.nextInteractionRefId = null
          record.nextInteractionIcon = null
          record.nextInteractionColor = null
        }

        if (parsed.legalName !== undefined) profile.legalName = parsed.legalName ?? null
        if (parsed.brandName !== undefined) profile.brandName = parsed.brandName ?? null
        if (parsed.domain !== undefined) profile.domain = parsed.domain ?? null
        if (parsed.websiteUrl !== undefined) profile.websiteUrl = parsed.websiteUrl ?? null
        if (parsed.industry !== undefined) profile.industry = parsed.industry ?? null
        if (parsed.sizeBucket !== undefined) profile.sizeBucket = parsed.sizeBucket ?? null
        if (parsed.taxId !== undefined) profile.taxId = parsed.taxId ?? null
        if (parsed.annualRevenue !== undefined) {
          profile.annualRevenue = parsed.annualRevenue !== null && parsed.annualRevenue !== undefined
            ? resolveExactDecimal(parsed.annualRevenueExact, parsed.annualRevenue)
            : null
        }

        const profileFieldsUpdated = [
          parsed.legalName, parsed.brandName, parsed.domain, parsed.websiteUrl,
          parsed.industry, parsed.sizeBucket, parsed.annualRevenue, parsed.taxId,
        ].some((value) => value !== undefined)
        if (shouldBumpOptimisticLockVersion(profileFieldsUpdated || parentChanged || relationshipTypesChanged, custom, parsed.tags)) {
          record.updatedAt = new Date()
        }
      },
      ...(hasProjection ? [async () => {
        if (!prepared) return
        const update = await finishLegacyUpdate(em, record, prepared)
        contactPoints = update.log
        emitContactPointEvents(em, ctx, update.changes)
      }] : []),
      () => syncEntityTags(em, record, parsed.tags, { ignoreMissing: ignoreMissingTags }),
      ...(requested === undefined ? [] : [() => {
        relationshipTypes = stageCompanyRelationshipTypeReplacement(em, record, tokens, current)
      }]),
      () => setCompanyCustomFields(ctx, record.id, profile.id, record.organizationId, record.tenantId, custom, em),
    ], { transaction: true })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: record,
      identifiers: {
        id: profile.id ?? record.id,
        organizationId: record.organizationId,
        tenantId: record.tenantId,
      },
      indexer: companyCrudIndexer,
      events: companyCrudEvents,
    })
    await emitQueryIndexUpsertEvents(ctx, [customerEntityIndexEntry(record)])

    // Expose the freshly-bumped updatedAt so the CRUD update response can hand it to
    // inline-edit detail pages for sequential-save lock-token refresh (#2055).
    const result = { entityId: record.id, updatedAt: record.updatedAt, ...(relationshipTypes ? { relationshipTypes } : {}) }
    return contactPoints ? rememberParentContactLog(result, contactPoints) : result
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadCompanySnapshot(em, result.entityId, ctx, { updateOnly: true })
  },
  buildLog: async ({ snapshots, result }) => {
    const { translate } = await resolveTranslations()
    const capturedBefore = snapshots.before as CompanyUpdateSnapshot | undefined
    if (!capturedBefore) return null
    const capturedAfter = snapshots.after as CompanyUpdateSnapshot | undefined
    const relationshipTypes = result?.relationshipTypes
    const before = relationshipTypes ? { ...capturedBefore, relationshipTypes: relationshipTypes.before } : capturedBefore
    const afterSnapshot = capturedAfter && (relationshipTypes ? { ...capturedAfter, relationshipTypes: relationshipTypes.after } : capturedAfter)
    const contactPoints = parentContactLog(result)
    if (!relationshipTypes?.changed && afterSnapshot && snapshotsEqual(before, afterSnapshot) && !(contactPoints && 'kinds' in contactPoints && Object.keys(contactPoints.kinds).length)) {
      return { skipLog: true }
    }
    return {
      actionLabel: translate('customers.audit.companies.update', 'Update company'),
      resourceKind: 'customers.company',
      resourceId: before.entity.id,
      tenantId: before.entity.tenantId,
      organizationId: before.entity.organizationId,
      snapshotBefore: before,
      snapshotAfter: afterSnapshot ?? null,
      payload: {
        undo: {
          before,
          after: afterSnapshot ?? null,
          ...(contactPoints ? { contactPoints } : {}),
          ...(relationshipTypes ? { relationshipTypes } : {}),
        } satisfies CompanyUpdateUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx, input }) => {
    const payload = extractUndoPayload<CompanyUpdateUndoPayload>(logEntry, CUSTOMER_ENTITY_UNDO_DATE_OPTIONS)
    const before = payload?.before
    if (!before) return
    const baseEm = (ctx.container.resolve('em') as EntityManager).fork()
    const contactLog = payload.contactPoints
    const replay = resolveLegacyUpdateReplay(contactLog && 'kinds' in contactLog ? contactLog : undefined,
      before.entity, payload.after?.entity, input ?? logEntry.commandPayload, normalizeCompanyProjection)
    const { entity, profile } = await withParentContactTransaction(baseEm, async (em, eventEm) => {
      const scope = { tenantId: before.entity.tenantId, organizationId: before.entity.organizationId }
      const hierarchyLocked = typeof before.profile.parentCompanyId === 'string'
      let entity = await lockCompanyForProjection(em, before.entity, hierarchyLocked, true)
      if (!entity) await assertAbsentParentUpdateUndoable(replay)
      let profile = entity
        ? await findOneWithDecryption(em, CustomerCompanyProfile, { entity: entity.id, ...scope }, { refresh: true }, scope)
        : null
      await redactRestoredNextInteractionName(em, before.entity)
      const changes = entity ? await undoLegacyUpdate(em, entity, replay) : []
      if (!entity) {
        entity = em.create(CustomerEntity, {
          id: before.entity.id,
          organizationId: before.entity.organizationId,
          tenantId: before.entity.tenantId,
          kind: 'company',
          displayName: before.entity.displayName,
          description: before.entity.description,
          ownerUserId: before.entity.ownerUserId,
          createdByUserId: before.entity.createdByUserId ?? null,
          primaryEmail: before.entity.primaryEmail,
          primaryPhone: before.entity.primaryPhone,
          status: before.entity.status,
          lifecycleStage: before.entity.lifecycleStage,
          source: before.entity.source,
          temperature: before.entity.temperature,
          renewalQuarter: before.entity.renewalQuarter,
          nextInteractionAt: before.entity.nextInteractionAt,
          nextInteractionName: before.entity.nextInteractionName,
          nextInteractionRefId: before.entity.nextInteractionRefId,
          nextInteractionIcon: before.entity.nextInteractionIcon,
          nextInteractionColor: before.entity.nextInteractionColor,
          isActive: before.entity.isActive,
        })
        em.persist(entity)
      } else {
        entity.displayName = before.entity.displayName
        entity.description = before.entity.description
        entity.ownerUserId = before.entity.ownerUserId
        entity.status = before.entity.status
        entity.lifecycleStage = before.entity.lifecycleStage
        entity.source = before.entity.source
        entity.temperature = before.entity.temperature
        entity.renewalQuarter = before.entity.renewalQuarter
        entity.nextInteractionAt = before.entity.nextInteractionAt
        entity.nextInteractionName = before.entity.nextInteractionName
        entity.nextInteractionRefId = before.entity.nextInteractionRefId
        entity.nextInteractionIcon = before.entity.nextInteractionIcon
        entity.nextInteractionColor = before.entity.nextInteractionColor
        entity.isActive = before.entity.isActive
        // Undo may only restore profile/custom fields, which never dirty the entity;
        // advance the optimistic-lock version so a stale tab cannot overwrite it (#7033).
        entity.updatedAt = new Date()
      }

      if (!profile) {
        profile = em.create(CustomerCompanyProfile, {
          id: before.profile.id,
          organizationId: before.entity.organizationId,
          tenantId: before.entity.tenantId,
          entity,
          legalName: before.profile.legalName,
          brandName: before.profile.brandName,
          domain: before.profile.domain,
          websiteUrl: before.profile.websiteUrl,
          industry: before.profile.industry,
          sizeBucket: before.profile.sizeBucket,
          taxId: before.profile.taxId,
          annualRevenue: before.profile.annualRevenue,
        })
        em.persist(profile)
      } else {
        profile.legalName = before.profile.legalName
        profile.brandName = before.profile.brandName
        profile.domain = before.profile.domain
        profile.websiteUrl = before.profile.websiteUrl
        profile.industry = before.profile.industry
        profile.sizeBucket = before.profile.sizeBucket
        profile.taxId = before.profile.taxId
        profile.annualRevenue = before.profile.annualRevenue
      }

      await em.flush()
      await applyCompanyParent(em, profile, entity, before.profile.parentCompanyId, true, hierarchyLocked)
      await em.flush()
      await syncEntityTags(em, entity, before.tagIds, { ignoreMissing: true })
      await em.flush()
      if (payload.relationshipTypes?.changed === true) {
        await restoreCompanyRelationshipTypes(em, entity, payload.relationshipTypes.before)
        await em.flush()
      }

      await em.nativeDelete(CustomerDealCompanyLink, { company: entity })
      if (before.deals?.length) {
        const dealIds = before.deals.map((link) => link.dealId)
        const deals = await findWithDecryption(
          em,
          CustomerDeal,
          {
            id: { $in: dealIds },
            organizationId: entity.organizationId,
            tenantId: entity.tenantId,
          },
          undefined,
          { tenantId: entity.tenantId, organizationId: entity.organizationId },
        )
        const dealMap = new Map(deals.map((deal) => [deal.id, deal]))
        for (const link of before.deals) {
          const deal = dealMap.get(link.dealId)
          if (!deal) continue
          const restoredLink = em.create(CustomerDealCompanyLink, {
            id: link.id,
            deal,
            company: entity,
            createdAt: link.createdAt,
          })
          em.persist(restoredLink)
        }
        await em.flush()
      }

      if (before.members?.length) {
        const memberIds = before.members.map((member) => member.profileId)
        const profiles = await findWithDecryption(
          em,
          CustomerPersonProfile,
          {
            id: { $in: memberIds },
            organizationId: entity.organizationId,
            tenantId: entity.tenantId,
          },
          undefined,
          { tenantId: entity.tenantId, organizationId: entity.organizationId },
        )
        const profileMap = new Map(profiles.map((profile) => [profile.id, profile]))
        for (const member of before.members) {
          const profile = profileMap.get(member.profileId)
          if (!profile) continue
          profile.company = entity
        }
        await em.flush()
      }

      await setCompanyCustomFields(ctx, entity.id, profile.id, entity.organizationId, entity.tenantId,
        buildCustomFieldResetMap(before.custom, payload?.after?.custom), em)
      emitContactPointEvents(eventEm, ctx, changes)
      return { entity, profile }
    })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity,
      identifiers: {
        id: profile.id ?? entity.id,
        organizationId: entity.organizationId,
        tenantId: entity.tenantId,
      },
      indexer: companyCrudIndexer,
      events: companyCrudEvents,
    })
    await emitQueryIndexUpsertEvents(ctx, [customerEntityIndexEntry(entity)])
  },
  redo({ input, ctx, logEntry }): Promise<CompanyUpdateResult> {
    const payload = extractUndoPayload<CompanyUpdateUndoPayload>(logEntry)
    const contactLog = payload?.contactPoints
    const replay = resolveLegacyUpdateReplay(contactLog && 'kinds' in contactLog ? contactLog : undefined,
      payload?.before?.entity, payload?.after?.entity, input, normalizeCompanyProjection)
    return updateCompanyCommand.execute(stripUnchangedProjectionKeys(input, replay), ctx, true, replay)
  },
} satisfies CommandHandler<CompanyUpdateInput, CompanyUpdateResult>

const companiesDeleteSnapshots = new WeakMap<EntityManager, CompanySnapshot>()

type DeleteCompanyInput = { body?: Record<string, unknown>; query?: Record<string, unknown> }
type DeleteCompanyResult = { entityId: string; relationshipTypes: CompanyRelationshipTypeChange; labelAssignments?: LabelAssignmentRestoreSnapshot[]; dependencies?: CustomerDeleteDependenciesSnapshot }
type CompanyDeleteContactLog = Extract<ParentContactLog, { rows: ContactPointSnapshot[] }>

const deleteCompanyCommand = {
    id: 'customers.companies.delete',
    prepareSnapshotInsideTransaction: true,
    async prepare(input, ctx) {
      const id = requireId(input, 'Company id required')
      const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em')
      const snapshot = await loadCompanySnapshot(em, id, ctx, { includeRestoreDetails: true })
      if (snapshot && ctx.transactionalEm) companiesDeleteSnapshots.set(ctx.transactionalEm, snapshot)
      return snapshot ? { before: snapshot } : {}
    },
    async execute(input: DeleteCompanyInput, ctx: CommandRuntimeContext, replay?: CompanyDeleteContactLog): Promise<DeleteCompanyResult> {
      const id = requireId(input, 'Company id required')
      const baseEm = (ctx.container.resolve('em') as EntityManager).fork()
      const target = await findScopedCustomerCommandTarget(baseEm, CustomerEntity, { id, kind: 'company', deletedAt: null }, {
        fields: ['id', 'tenantId', 'organizationId'],
      }, ctx)

      const { record, profile, labelAssignments, dependencies, relationshipTypes, contactPoints, snapshot } = await withParentContactTransaction(baseEm, async (em, eventEm) => {
        if (!target) throw await companyNotFound()
        const record = await lockCompanyHierarchyThenParent(em, {
          parentId: id, tenantId: target.tenantId, organizationId: target.organizationId,
        })
        if (!record) throw await companyNotFound()
        ensureTenantScope(ctx, record.tenantId)
        ensureOrganizationScope(ctx, record.organizationId)

        const dependentScope = {
          organizationId: record.organizationId,
          tenantId: record.tenantId,
        }
        const verifiedRows = replay ? await assertDeleteRedoSafe(em, record, replay) : undefined
        await assertCompanyHasNoBlockingDependents(em, record)
        await ctx.beforeTransactionalWrite?.(em, input)
        const snapshot = companiesDeleteSnapshots.get(em) ?? await loadCompanySnapshot(em, id, ctx)
        await assertContactProjectionReadable(record, 'email')
        await assertContactProjectionReadable(record, 'phone')
        const rows = verifiedRows ?? await snapshotParentContactPoints(em, record)
        const projection = { email: record.primaryEmail ?? null, phone: record.primaryPhone ?? null }
        const changes = await removeParentContactPoints(em, record, rows)
        emitContactPointEvents(eventEm, ctx, changes)
        const typeRows = await loadCompanyRelationshipTypeRows(em, { companyEntityId: record.id, ...dependentScope })
        const relationshipTypes = { before: typeRows, after: [], changed: typeRows.length > 0 }

        const profile = await findOneWithDecryption(em, CustomerCompanyProfile, { entity: record, tenantId: record.tenantId, organizationId: record.organizationId }, undefined, {
          tenantId: record.tenantId,
          organizationId: record.organizationId,
        })

        await em.nativeUpdate(CustomerPersonProfile, { company: record }, { company: null })
        // Soft-deleted person links keep their `company_entity_id` foreign key, so the hard
        // delete below would violate it. The guard above already proved no active link
        // remains, and restricting the filter to `deletedAt != null` keeps that guarantee.
        await em.nativeDelete(CustomerPersonCompanyLink, {
          company: record,
          deletedAt: { $ne: null },
          ...dependentScope,
        })
        await em.nativeDelete(CustomerDealCompanyLink, { company: record })
        if (typeRows.length) await em.nativeDelete(CustomerCompanyRelationshipType, { company: record.id, ...dependentScope })
        await em.nativeDelete(CustomerCompanyProfile, { entity: record, organizationId: record.organizationId, tenantId: record.tenantId })
        await removeEntityChildren(em, record)
        if (profile) {
          await em.nativeDelete(CustomFieldValue, { entityId: COMPANY_ENTITY_ID, recordId: profile.id })
        }
        await em.nativeDelete(CustomFieldValue, { entityId: CUSTOMER_ENTITY_ID, recordId: record.id })
        const labelAssignments = await removeEntityLabelAssignments(em, record)
        const dependencies = await removeCustomerDeleteDependencies(em, record)
        const txEntity = await findOneWithDecryption(
          em,
          CustomerEntity,
          { id: record.id, tenantId: record.tenantId, organizationId: record.organizationId },
          undefined,
          { tenantId: record.tenantId, organizationId: record.organizationId },
        )
        if (txEntity) em.remove(txEntity)
        return { record, profile, labelAssignments, dependencies, relationshipTypes, snapshot, contactPoints: { version: 1 as const, rows, projection } }
      })

      const indexDeletes: QueryIndexEventEntry[] = []
      const memberUpserts: QueryIndexEventEntry[] = []
      const dealUpserts: QueryIndexEventEntry[] = []
      if (snapshot) {
        for (const activity of snapshot.activities ?? []) {
          indexDeletes.push({
            entityType: E.customers.customer_activity,
            recordId: activity.id,
            tenantId: record.tenantId,
            organizationId: record.organizationId,
          })
        }
        for (const comment of snapshot.comments ?? []) {
          indexDeletes.push({
            entityType: E.customers.customer_comment,
            recordId: comment.id,
            tenantId: record.tenantId,
            organizationId: record.organizationId,
          })
        }
        for (const address of snapshot.addresses ?? []) {
          indexDeletes.push({
            entityType: E.customers.customer_address,
            recordId: address.id,
            tenantId: record.tenantId,
            organizationId: record.organizationId,
          })
        }
        for (const todo of snapshot.todos ?? []) {
          indexDeletes.push({
            entityType: E.customers.customer_todo_link,
            recordId: todo.id,
            tenantId: record.tenantId,
            organizationId: record.organizationId,
          })
        }
        for (const interaction of snapshot.interactions ?? []) {
          indexDeletes.push({
            entityType: E.customers.customer_interaction,
            recordId: interaction.id,
            tenantId: record.tenantId,
            organizationId: record.organizationId,
          })
        }
        for (const member of snapshot.members ?? []) {
          if (member.profileId) {
            memberUpserts.push({
              entityType: E.customers.customer_person_profile,
              recordId: member.profileId,
              tenantId: record.tenantId,
              organizationId: record.organizationId,
            })
          }
        }
        for (const deal of snapshot.deals ?? []) {
          if (deal.dealId) {
            dealUpserts.push({
              entityType: E.customers.customer_deal,
              recordId: deal.dealId,
              tenantId: record.tenantId,
              organizationId: record.organizationId,
            })
          }
        }
      }

      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      await emitCrudSideEffects({
        dataEngine: de,
        action: 'deleted',
        entity: record,
        identifiers: {
          id: profile?.id ?? record.id,
          organizationId: record.organizationId,
          tenantId: record.tenantId,
        },
        indexer: companyCrudIndexer,
        events: companyCrudEvents,
      })

      await emitQueryIndexDeleteEvents(ctx, [customerEntityIndexEntry(record)])
      await emitQueryIndexDeleteEvents(ctx, indexDeletes)
      await emitQueryIndexDeleteEvents(ctx, labelAssignmentIndexEntries(record, labelAssignments))
      await emitQueryIndexUpsertEvents(ctx, memberUpserts)
      await emitQueryIndexUpsertEvents(ctx, dealUpserts)
      return rememberParentContactLog({ entityId: record.id, labelAssignments, relationshipTypes, ...(dependencies && { dependencies }) }, contactPoints)
    },
    buildLog: async ({ result, snapshots }) => {
      const captured = snapshots.before as CompanySnapshot | undefined
      if (!captured) return null
      const relationshipTypes = result?.relationshipTypes
      const before = relationshipTypes ? { ...captured, relationshipTypes: relationshipTypes.before } : captured
      const { translate } = await resolveTranslations()
      return {
        actionLabel: translate('customers.audit.companies.delete', 'Delete company'),
        resourceKind: 'customers.company',
        resourceId: before.entity.id,
        tenantId: before.entity.tenantId,
        organizationId: before.entity.organizationId,
        snapshotBefore: omitInteractionRestoreDetails(before),
        payload: {
          undo: {
            before,
            labelAssignments: result?.labelAssignments,
            dependencies: result?.dependencies,
            contactPoints: parentContactLog(result),
            ...(relationshipTypes ? { relationshipTypes } : {}),
          } satisfies CompanyUndoPayload,
        },
      }
    },
    undo: async ({ logEntry, ctx }) => {
      const payload = extractUndoPayload<CompanyUndoPayload>(logEntry, CUSTOMER_ENTITY_UNDO_DATE_OPTIONS)
      const before = payload?.before
      if (!before) return
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const logged = payload.contactPoints
      const contacts = logged && 'rows' in logged ? logged : undefined
      const rows = contacts?.rows ?? []
      const restoredTypes = payload.relationshipTypes?.before ?? before.relationshipTypes
      const restoreSnapshot = {
        ...before,
        relationshipTypes: restoredTypes,
        entity: contacts ? { ...before.entity, primaryEmail: contacts.projection.email, primaryPhone: contacts.projection.phone } : before.entity,
      }
      const beforeDeals = before.deals ?? []
      const beforeMembers = before.members ?? []
      const beforeActivities = (before as { activities?: CompanyActivitySnapshot[] }).activities ?? []
      const beforeComments = (before as { comments?: CompanyCommentSnapshot[] }).comments ?? []
      const beforeAddresses = (before as { addresses?: CompanyAddressSnapshot[] }).addresses ?? []
      const addressCustomValues = new Map(await Promise.all(beforeAddresses.map(async (address) => [
        address.id,
        await sealCustomerAddressCustomValues(ctx.container, before.entity, address.addressCustomValues),
      ] as const)))
      const beforeTodos = (before as { todos?: CompanyTodoSnapshot[] }).todos ?? []
      const beforeInteractions = (before as { interactions?: CompanyInteractionSnapshot[] }).interactions ?? []

      let dealMap = new Map<string, CustomerDeal>()
      let restoredLabelAssignments: LabelAssignmentRestoreSnapshot[] = []
      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      const { entity, profile } = await restoreCompanyTransaction(em, ctx, restoreSnapshot, rows, [
        async ({ entity }) => {
          const relatedDealIds = new Set<string>()
          for (const link of beforeDeals) relatedDealIds.add(link.dealId)
          for (const activity of beforeActivities) {
            if (activity.dealId) relatedDealIds.add(activity.dealId)
          }
          for (const comment of beforeComments) {
            if (comment.dealId) relatedDealIds.add(comment.dealId)
          }
          if (relatedDealIds.size) {
            const deals = await findWithDecryption(
              em,
              CustomerDeal,
              {
                id: { $in: Array.from(relatedDealIds) },
                organizationId: entity.organizationId,
                tenantId: entity.tenantId,
              },
              undefined,
              { tenantId: entity.tenantId, organizationId: entity.organizationId },
            )
            dealMap = new Map(deals.map((deal) => [deal.id, deal]))
          }

          await em.nativeDelete(CustomerDealCompanyLink, { company: entity })
          for (const link of beforeDeals) {
            const deal = dealMap.get(link.dealId)
            if (!deal) continue
            const restoredLink = em.create(CustomerDealCompanyLink, {
              id: link.id,
              deal,
              company: entity,
              createdAt: link.createdAt,
            })
            em.persist(restoredLink)
          }

          if (beforeMembers.length) {
            const memberIds = beforeMembers.map((member) => member.profileId)
            const profiles = await findWithDecryption(
              em,
              CustomerPersonProfile,
              {
                id: { $in: memberIds },
                organizationId: entity.organizationId,
                tenantId: entity.tenantId,
              },
              undefined,
              { tenantId: entity.tenantId, organizationId: entity.organizationId },
            )
            const profileMap = new Map(profiles.map((profile) => [profile.id, profile]))
            for (const member of beforeMembers) {
              const memberProfile = profileMap.get(member.profileId)
              if (!memberProfile) continue
              memberProfile.company = entity
            }
          }

          await em.nativeDelete(CustomerActivity, { entity, organizationId: entity.organizationId, tenantId: entity.tenantId })
          for (const activity of beforeActivities) {
            const restoredActivity = em.create(CustomerActivity, {
              id: activity.id,
              organizationId: entity.organizationId,
              tenantId: entity.tenantId,
              entity,
              activityType: activity.activityType,
              subject: activity.subject,
              body: activity.body,
              occurredAt: activity.occurredAt,
              authorUserId: activity.authorUserId,
              appearanceIcon: activity.appearanceIcon,
              appearanceColor: activity.appearanceColor,
              deal: activity.dealId ? dealMap.get(activity.dealId) ?? null : null,
              createdAt: activity.createdAt,
              updatedAt: activity.updatedAt,
            })
            em.persist(restoredActivity)
          }

          await em.nativeDelete(CustomerComment, { entity, organizationId: entity.organizationId, tenantId: entity.tenantId })
          for (const comment of beforeComments) {
            const restoredComment = em.create(CustomerComment, {
              id: comment.id,
              organizationId: entity.organizationId,
              tenantId: entity.tenantId,
              entity,
              body: comment.body,
              authorUserId: comment.authorUserId,
              appearanceIcon: comment.appearanceIcon,
              appearanceColor: comment.appearanceColor,
              deal: comment.dealId ? dealMap.get(comment.dealId) ?? null : null,
              createdAt: comment.createdAt,
              updatedAt: comment.updatedAt,
              deletedAt: comment.deletedAt,
            })
            em.persist(restoredComment)
          }

          await em.nativeDelete(CustomerAddress, { entity, organizationId: entity.organizationId, tenantId: entity.tenantId })
          for (const address of beforeAddresses) {
            const restoredAddress = em.create(CustomerAddress, {
              id: address.id,
              organizationId: entity.organizationId,
              tenantId: entity.tenantId,
              entity,
              name: address.name,
              recipientName: address.recipientName ?? null,
              phone: address.phone ?? null,
              purpose: address.purpose,
              companyName: address.companyName ?? null,
              addressLine1: address.addressLine1,
              addressLine2: address.addressLine2,
              buildingNumber: address.buildingNumber ?? null,
              flatNumber: address.flatNumber ?? null,
              city: address.city,
              region: address.region,
              postalCode: address.postalCode,
              country: address.country,
              latitude: address.latitude,
              longitude: address.longitude,
              isPrimary: address.isPrimary,
              customValues: addressCustomValues.get(address.id) ?? undefined,
            })
            em.persist(restoredAddress)
          }

          await em.nativeDelete(CustomerTodoLink, { entity, organizationId: entity.organizationId, tenantId: entity.tenantId })
          for (const todo of beforeTodos) {
            const restoredTodo = em.create(CustomerTodoLink, {
              id: todo.id,
              organizationId: entity.organizationId,
              tenantId: entity.tenantId,
              entity,
              todoId: todo.todoId,
              todoSource: todo.todoSource,
              createdAt: todo.createdAt,
              createdByUserId: todo.createdByUserId,
            })
            em.persist(restoredTodo)
          }

          await em.nativeDelete(CustomerInteraction, { entity, organizationId: entity.organizationId, tenantId: entity.tenantId })
          for (const interaction of beforeInteractions) {
            const restoredInteraction = em.create(CustomerInteraction, {
              id: interaction.id,
              organizationId: entity.organizationId,
              tenantId: entity.tenantId,
              entity,
              interactionType: interaction.interactionType,
              title: interaction.title,
              body: interaction.body,
              status: interaction.status,
              scheduledAt: interaction.scheduledAt,
              timezone: interaction.timezone ?? null,
              occurredAt: interaction.occurredAt,
              priority: interaction.priority,
              authorUserId: interaction.authorUserId,
              ownerUserId: interaction.ownerUserId,
              dealId: interaction.dealId,
              source: interaction.source,
              appearanceIcon: interaction.appearanceIcon,
              appearanceColor: interaction.appearanceColor,
              ...restoreInteractionRestoreDetails(interaction),
              createdAt: interaction.createdAt,
              updatedAt: interaction.updatedAt,
              deletedAt: interaction.deletedAt,
            })
            em.persist(restoredInteraction)
          }
        },
        async ({ entity }) => {
          restoredLabelAssignments = await restoreEntityLabelAssignments(em, entity, payload.labelAssignments)
          await restoreCustomerDeleteDependencies(em, entity, payload.dependencies)
        },
        async ({ entity, profile }) => {
          for (const interaction of beforeInteractions) {
            if (!interaction.custom || !Object.keys(interaction.custom).length) continue
            await setCustomFieldsIfAny({
              dataEngine: de,
              entityId: INTERACTION_ENTITY_ID,
              recordId: interaction.id,
              organizationId: entity.organizationId,
              tenantId: entity.tenantId,
              values: interaction.custom,
              transactionalEm: em,
              notify: false,
            })
          }
          const resetValues = buildCustomFieldResetMap(before.custom, undefined)
          await setCompanyCustomFields(ctx, entity.id, profile.id, entity.organizationId, entity.tenantId, resetValues, em)
        },
      ])

      await emitCrudUndoSideEffects({
        dataEngine: de,
        action: 'created',
        entity,
        identifiers: {
          id: profile.id ?? entity.id,
          organizationId: entity.organizationId,
          tenantId: entity.tenantId,
        },
        indexer: companyCrudIndexer,
        events: companyCrudEvents,
      })

      const childUpserts: QueryIndexEventEntry[] = []
      for (const activity of beforeActivities ?? []) {
        childUpserts.push({
          entityType: E.customers.customer_activity,
          recordId: activity.id,
          tenantId: entity.tenantId,
          organizationId: entity.organizationId,
        })
      }
      for (const comment of beforeComments ?? []) {
        childUpserts.push({
          entityType: E.customers.customer_comment,
          recordId: comment.id,
          tenantId: entity.tenantId,
          organizationId: entity.organizationId,
        })
      }
      for (const address of beforeAddresses ?? []) {
        childUpserts.push({
          entityType: E.customers.customer_address,
          recordId: address.id,
          tenantId: entity.tenantId,
          organizationId: entity.organizationId,
        })
      }
      for (const todo of beforeTodos ?? []) {
        childUpserts.push({
          entityType: E.customers.customer_todo_link,
          recordId: todo.id,
          tenantId: entity.tenantId,
          organizationId: entity.organizationId,
        })
      }
      for (const interaction of beforeInteractions ?? []) {
        childUpserts.push({
          entityType: E.customers.customer_interaction,
          recordId: interaction.id,
          tenantId: entity.tenantId,
          organizationId: entity.organizationId,
        })
      }
      const memberUpserts: QueryIndexEventEntry[] = []
      for (const member of beforeMembers ?? []) {
        if (member.profileId) {
          memberUpserts.push({
            entityType: E.customers.customer_person_profile,
            recordId: member.profileId,
            tenantId: entity.tenantId,
            organizationId: entity.organizationId,
          })
        }
      }
      const dealUpserts: QueryIndexEventEntry[] = []
      for (const deal of beforeDeals ?? []) {
        if (deal.dealId) {
          dealUpserts.push({
            entityType: E.customers.customer_deal,
            recordId: deal.dealId,
            tenantId: entity.tenantId,
            organizationId: entity.organizationId,
          })
        }
      }

      await emitQueryIndexUpsertEvents(ctx, [customerEntityIndexEntry(entity)])
      await emitQueryIndexUpsertEvents(ctx, childUpserts)
      await emitQueryIndexUpsertEvents(ctx, labelAssignmentIndexEntries(entity, restoredLabelAssignments))
      await emitQueryIndexUpsertEvents(ctx, memberUpserts)
      await emitQueryIndexUpsertEvents(ctx, dealUpserts)
    },
    async redo({ input, ctx, logEntry }): Promise<DeleteCompanyResult> {
      const payload = extractUndoPayload<CompanyUndoPayload>(logEntry)
      if (!payload?.before) throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for company delete' })
      const logged = payload.contactPoints
      const { primaryEmail, primaryPhone } = payload.before.entity
      const replay = logged && 'rows' in logged ? logged : {
        version: 1 as const, rows: [], projection: { email: primaryEmail ?? null, phone: primaryPhone ?? null },
      }
      return deleteCompanyCommand.execute(input, ctx, replay)
    },
  } satisfies CommandHandler<DeleteCompanyInput, DeleteCompanyResult>

registerCommand(createCompanyCommand)
registerCommand(updateCompanyCommand)
registerCommand(deleteCompanyCommand)
