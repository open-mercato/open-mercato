import { redactRestoredNextInteractionName } from '../lib/interactionProjection'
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
import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError, forbidden, isCrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import {
  CustomerAddress,
  CustomerComment,
  CustomerCompanyProfile,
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
  ensureOrganizationScope,
  ensureTenantScope,
  extractUndoPayload,
  CUSTOMER_ENTITY_UNDO_DATE_OPTIONS,
  assertFound,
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
import type { CrudIndexerConfig, CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { loadCustomFieldValues } from '@open-mercato/shared/lib/crud/custom-fields'
import { E } from '#generated/entities.ids.generated'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CUSTOMER_ENTITY_ID, resolveCompanyCustomFieldRouting } from '../lib/customFieldRouting'
import { CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { reviveSnapshotDates } from '@open-mercato/shared/lib/commands/undo'
import { resolveExactDecimal, withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import {
  assertCompanyParentAssignable,
  buildCompanyHierarchyConflictError,
  countCompanyChildReferences,
  withCompanyHierarchyLock,
  type CompanyHierarchyScope,
} from '../lib/companyHierarchy'

const COMPANY_ENTITY_ID = 'customers:customer_company_profile'
const INTERACTION_ENTITY_ID = 'customers:customer_interaction'

const companyCrudIndexer: CrudIndexerConfig<CustomerEntity> = {
  entityType: E.customers.customer_company_profile,
}

const companyCrudEvents: CrudEventsConfig<CustomerEntity> = {
  module: 'customers',
  entity: 'company',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    entityId: ctx.entity?.id ?? ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

type CompanyDeleteBlockerCounts = {
  personLinks: number
  dealLinks: number
  directPeople: number
  childCompanies?: number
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
  if ((counts.childCompanies ?? 0) > 0) {
    blockers.push(
      translate('customers.companies.delete.blockers.childCompanies', 'child companies ({{count}})', { count: counts.childCompanies ?? 0 }),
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

function companyEntityIndexEntry(entity: CustomerEntity): QueryIndexEventEntry {
  return {
    entityType: E.customers.customer_entity,
    recordId: entity.id,
    tenantId: entity.tenantId,
    organizationId: entity.organizationId,
  }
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
  const childCompanies = await countCompanyChildReferences(em, scope, company.id)
  if (personLinks > 0 || dealLinks > 0 || directPeople > 0 || childCompanies > 0) {
    if (undoContext) await requireEntityCleanupAccess(em, company, undoContext, 'customers.companies.manage')
    const { translate } = await resolveTranslations()
    throw buildCompanyHasDependentsError(translate, { personLinks, dealLinks, directPeople, childCompanies })
  }
}

type CompanyAddressSnapshot = {
  id: string
  name: string | null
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

type CompanySnapshot = {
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
    legalName: string | null
    brandName: string | null
    domain: string | null
    websiteUrl: string | null
    industry: string | null
    sizeBucket: string | null
    taxId: string | null
    annualRevenue: string | null
    parentCompanyId?: string | null
  }
  tagIds: string[]
  custom?: Record<string, unknown>
  deals: Array<{
    id: string
    dealId: string
    createdAt: Date
  }>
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

type CompanyUndoPayload = {
  before?: CompanySnapshot | null
  after?: CompanySnapshot | null
  labelAssignments?: LabelAssignmentRestoreSnapshot[]
  dependencies?: CustomerDeleteDependenciesSnapshot
}

type LockedCompanySnapshots = {
  before?: CompanySnapshot | null
  after?: CompanySnapshot | null
  restoredParentId?: string | null
}

/**
 * Snapshots captured with the topology lock's EntityManager, keyed by the command result
 * object so `captureAfter`/`buildLog` can use them without serializing them into responses.
 */
const lockedCompanySnapshots = new WeakMap<object, LockedCompanySnapshots>()

function readLockedCompanySnapshots(result: unknown): LockedCompanySnapshots | undefined {
  if (!result || typeof result !== 'object') return undefined
  return lockedCompanySnapshots.get(result)
}

function snapshotCarriesParent(profile: CompanySnapshot['profile'] | undefined): boolean {
  return profile?.parentCompanyId !== undefined
}

function withParent(snapshot: CompanySnapshot, parentCompanyId: string | null): CompanySnapshot {
  return { ...snapshot, profile: { ...snapshot.profile, parentCompanyId } }
}

function withoutParent(snapshot: CompanySnapshot): CompanySnapshot {
  if (!snapshotCarriesParent(snapshot.profile)) return snapshot
  const profile = { ...snapshot.profile }
  delete profile.parentCompanyId
  return { ...snapshot, profile }
}

async function assertReplayParentAssignable(
  em: EntityManager,
  scope: CompanyHierarchyScope,
  companyId: string,
  parentId: string,
): Promise<void> {
  try {
    await assertCompanyParentAssignable(em, scope, companyId, parentId)
  } catch (error) {
    if (isCrudHttpError(error) && [400, 404, 409].includes(error.status)) {
      throw await buildCompanyHierarchyConflictError('replay')
    }
    throw error
  }
}

async function loadCompanySnapshot(
  em: EntityManager,
  id: string,
  ctx: CommandRuntimeContext,
  options: { includeInteractionRestoreDetails?: boolean } = {},
): Promise<CompanySnapshot | null> {
  const entity = await findScopedCustomerCommandTarget(em, CustomerEntity, { id, deletedAt: null }, undefined, ctx)
  if (!entity || entity.kind !== 'company') return null
  ensureTenantScope(ctx, entity.tenantId)
  ensureOrganizationScope(ctx, entity.organizationId)
  const scope = { tenantId: entity.tenantId, organizationId: entity.organizationId }
  const profile = await findOneWithDecryption(em, CustomerCompanyProfile, { entity, ...scope }, undefined, scope)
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
  const addresses = await findWithDecryption(
    em,
    CustomerAddress,
    { entity, ...scope },
    { orderBy: { createdAt: 'asc' } },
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
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: COMPANY_ENTITY_ID,
    recordId: profile.id,
    tenantId: entity.tenantId,
    organizationId: entity.organizationId,
  })
  return {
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
      legalName: profile.legalName ?? null,
      brandName: profile.brandName ?? null,
      domain: profile.domain ?? null,
      websiteUrl: profile.websiteUrl ?? null,
      industry: profile.industry ?? null,
      sizeBucket: profile.sizeBucket ?? null,
      taxId: profile.taxId ?? null,
      annualRevenue: profile.annualRevenue ?? null,
      parentCompanyId: profile.parentCompanyId ?? null,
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
    members: members
      .filter((member) => member.entity)
      .map((member) => ({
        profileId: member.id,
        personEntityId: typeof member.entity === 'string' ? member.entity : member.entity.id,
      })),
    addresses: addresses.map((address) => ({
      id: address.id,
      name: address.name ?? null,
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
    interactions: await mapInteractionsWithCustomFields(em, interactions, scope, (interaction, custom) => ({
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
        ...(options.includeInteractionRestoreDetails ? captureInteractionRestoreDetails(interaction) : {}),
        custom,
      })),
  }
}

async function mapInteractionsWithCustomFields<T>(
  em: EntityManager,
  interactions: CustomerInteraction[],
  scope: { tenantId: string; organizationId: string },
  build: (interaction: CustomerInteraction, custom: Record<string, unknown>) => T,
): Promise<T[]> {
  if (!interactions.length) return []
  const recordIds = interactions.map((interaction) => interaction.id)
  const values = await loadCustomFieldValues({
    em,
    entityId: INTERACTION_ENTITY_ID,
    recordIds,
    tenantIdByRecord: Object.fromEntries(recordIds.map((id) => [id, scope.tenantId])),
    organizationIdByRecord: Object.fromEntries(recordIds.map((id) => [id, scope.organizationId])),
    tenantFallbacks: [scope.tenantId],
  })
  return interactions.map((interaction) => {
    const custom: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(values[interaction.id] ?? {})) {
      if (key.startsWith('cf_')) custom[key.slice(3)] = value
    }
    return build(interaction, custom)
  })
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

const createCompanyCommand: CommandHandler<CompanyCreateInput, { entityId: string; companyId: string }> = {
  id: 'customers.companies.create',
  async execute(rawInput, ctx) {
    const { parsed: parsedInput, custom } = parseWithCustomFields(companyCreateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, ['annualRevenue'] as const)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const organization = await findOneWithDecryption(
      em,
      Organization,
      { id: parsed.organizationId, tenant: parsed.tenantId, deletedAt: null },
      { fields: ['id'] },
      { tenantId: parsed.tenantId, organizationId: parsed.organizationId },
    )
    if (!organization) throw forbidden()

    const nextInteractionName = parsed.nextInteraction?.name ? parsed.nextInteraction.name.trim() : null
    const nextInteractionRefId = normalizeOptionalString(parsed.nextInteraction?.refId)
    const nextInteractionIcon = normalizeOptionalString(parsed.nextInteraction?.icon)
    const nextInteractionColor = normalizeHexColor(parsed.nextInteraction?.color)
    const primaryPhone = normalizeOptionalString(parsed.primaryPhone)
    const createdByUserId = resolveCreatorUserId(ctx, { tenantId: parsed.tenantId })
    const scope: CompanyHierarchyScope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const parentCompanyId = parsed.parentCompanyId ? parsed.parentCompanyId.toLowerCase() : null
    const writeCompany = async (writeEm: EntityManager) => {
      if (parentCompanyId) await assertCompanyParentAssignable(writeEm, scope, null, parentCompanyId)
      const entity = writeEm.create(CustomerEntity, {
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

      const profile = writeEm.create(CustomerCompanyProfile, {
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
        parentCompanyId,
        annualRevenue:
          parsed.annualRevenue !== undefined && parsed.annualRevenue !== null
            ? resolveExactDecimal(parsed.annualRevenueExact, parsed.annualRevenue)
            : null,
      })

      await withAtomicFlush(writeEm, [
        () => {
          writeEm.persist(entity)
          writeEm.persist(profile)
        },
        () => syncEntityTags(writeEm, entity, parsed.tags),
        () => setCompanyCustomFields(ctx, entity.id, profile.id, entity.organizationId, entity.tenantId, custom, writeEm),
      ], { transaction: true })
      const lockedAfter = parentCompanyId ? await loadCompanySnapshot(writeEm, entity.id, ctx) : null
      return { entity, profile, lockedAfter }
    }
    const { entity, profile, lockedAfter } = parentCompanyId
      ? await withCompanyHierarchyLock(em, scope, writeCompany)
      : await writeCompany(em)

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
    await emitQueryIndexUpsertEvents(ctx, [companyEntityIndexEntry(entity)])

    const result = { entityId: entity.id, companyId: profile.id }
    if (lockedAfter) lockedCompanySnapshots.set(result, { after: lockedAfter })
    return result
  },
  captureAfter: async (_input, result, ctx) => {
    const locked = readLockedCompanySnapshots(result)
    if (locked?.after) return locked.after
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadCompanySnapshot(em, result.entityId, ctx)
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const locked = readLockedCompanySnapshots(result)
    const unlockedAfter = snapshots.after as CompanySnapshot | undefined
    const restoredParentId = locked?.restoredParentId
    const snapshot = locked?.after ?? (
      unlockedAfter
        ? restoredParentId !== undefined ? withParent(unlockedAfter, restoredParentId) : withoutParent(unlockedAfter)
        : undefined
    )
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
        } satisfies CompanyUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CompanyUndoPayload>(logEntry) ?? null
    const entityId = logEntry?.resourceId
    if (!entityId) return
    const baseEm = (ctx.container.resolve('em') as EntityManager).fork()
    const target = await findScopedCustomerCommandRecord(baseEm, CustomerEntity, { id: entityId, kind: 'company' }, undefined, ctx)
    if (!target) return
    const hierarchyScope: CompanyHierarchyScope = { tenantId: target.tenantId, organizationId: target.organizationId }
    const removed = await withCompanyHierarchyLock(baseEm, hierarchyScope, async (em) => {
      let result: { entity: CustomerEntity; profileId: string; indexDeletes: QueryIndexEventEntry[] } | undefined
      await withAtomicFlush(em, [async () => {
        const entity = await findScopedCustomerCommandRecord(
          em, CustomerEntity, { id: entityId, kind: 'company' }, { lockMode: LockMode.PESSIMISTIC_WRITE }, ctx,
        )
        if (!entity) return
        const scope = { tenantId: entity.tenantId, organizationId: entity.organizationId }
        const deletedPersonLinks = { company: entity, deletedAt: { $ne: null }, ...scope }
        await assertCompanyHasNoBlockingDependents(em, entity, ctx)
        const indexDeletes = await loadEntityChildIndexEntries(em, entity)
        if (indexDeletes.length || await em.count(CustomerLabelAssignment, { entity, ...scope })
          || await em.count(CustomerPersonCompanyLink, deletedPersonLinks)) {
          await requireEntityCleanupAccess(em, entity, ctx, 'customers.companies.manage')
        }
        const profile = await findOneWithDecryption(em, CustomerCompanyProfile, { entity, ...scope }, undefined, scope)
        const labels = await removeEntityLabelAssignments(em, entity)
        await removeEntityChildren(em, entity)
        await em.nativeDelete(CustomerPersonCompanyLink, deletedPersonLinks)
        await em.nativeDelete(CustomerCompanyProfile, { entity, ...scope })
        em.remove(entity)
        result = {
          entity,
          profileId: payload?.after?.profile.id ?? profile?.id ?? entity.id,
          indexDeletes: [...indexDeletes, ...labelAssignmentIndexEntries(entity, labels)],
        }
      }], { transaction: true })
      return result ?? null
    })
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
    await emitQueryIndexDeleteEvents(ctx, [companyEntityIndexEntry(entity)])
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
    }
    const baseEm = (ctx.container.resolve('em') as EntityManager).fork()
    await redactRestoredNextInteractionName(baseEm, after.entity)
    const scope: CompanyHierarchyScope = { tenantId: after.entity.tenantId, organizationId: after.entity.organizationId }
    const restoredParentId = after.profile.parentCompanyId ?? null
    const restoresParent = snapshotCarriesParent(after.profile)
    const restoreCompany = async (em: EntityManager) => {
      if (restoredParentId) await assertReplayParentAssignable(em, scope, after.entity.id, restoredParentId)
      let entity = await findOneWithDecryption(
        em,
        CustomerEntity,
        { id: after.entity.id, tenantId: after.entity.tenantId, organizationId: after.entity.organizationId },
        undefined,
        { tenantId: after.entity.tenantId, organizationId: after.entity.organizationId },
      )
      if (!entity) {
        entity = em.create(CustomerEntity, {
          id: after.entity.id,
          organizationId: after.entity.organizationId,
          tenantId: after.entity.tenantId,
          kind: 'company',
          displayName: after.entity.displayName,
          description: after.entity.description,
          ownerUserId: after.entity.ownerUserId,
          createdByUserId: after.entity.createdByUserId ?? null,
          primaryEmail: after.entity.primaryEmail,
          primaryPhone: after.entity.primaryPhone,
          status: after.entity.status,
          lifecycleStage: after.entity.lifecycleStage,
          source: after.entity.source,
          temperature: after.entity.temperature,
          renewalQuarter: after.entity.renewalQuarter,
          nextInteractionAt: after.entity.nextInteractionAt,
          nextInteractionName: after.entity.nextInteractionName,
          nextInteractionRefId: after.entity.nextInteractionRefId,
          nextInteractionIcon: after.entity.nextInteractionIcon,
          nextInteractionColor: after.entity.nextInteractionColor,
          isActive: after.entity.isActive,
        })
        em.persist(entity)
      }

      entity.deletedAt = null
      entity.displayName = after.entity.displayName
      entity.description = after.entity.description
      entity.ownerUserId = after.entity.ownerUserId
      entity.primaryEmail = after.entity.primaryEmail
      entity.primaryPhone = after.entity.primaryPhone
      entity.status = after.entity.status
      entity.lifecycleStage = after.entity.lifecycleStage
      entity.source = after.entity.source
      entity.temperature = after.entity.temperature
      entity.renewalQuarter = after.entity.renewalQuarter
      entity.nextInteractionAt = after.entity.nextInteractionAt
      entity.nextInteractionName = after.entity.nextInteractionName
      entity.nextInteractionRefId = after.entity.nextInteractionRefId
      entity.nextInteractionIcon = after.entity.nextInteractionIcon
      entity.nextInteractionColor = after.entity.nextInteractionColor
      entity.isActive = after.entity.isActive

      const restoredEntity = entity
      let profile = await findOneWithDecryption(
        em,
        CustomerCompanyProfile,
        { entity: restoredEntity, tenantId: after.entity.tenantId, organizationId: after.entity.organizationId },
        undefined,
        { tenantId: after.entity.tenantId, organizationId: after.entity.organizationId },
      )
      if (!profile) {
        profile = em.create(CustomerCompanyProfile, {
          id: after.profile.id,
          organizationId: after.entity.organizationId,
          tenantId: after.entity.tenantId,
          entity: restoredEntity,
          legalName: after.profile.legalName,
          brandName: after.profile.brandName,
          domain: after.profile.domain,
          websiteUrl: after.profile.websiteUrl,
          industry: after.profile.industry,
          sizeBucket: after.profile.sizeBucket,
          taxId: after.profile.taxId,
          annualRevenue: after.profile.annualRevenue,
          parentCompanyId: restoredParentId,
        })
        em.persist(profile)
      } else {
        profile.legalName = after.profile.legalName
        profile.brandName = after.profile.brandName
        profile.domain = after.profile.domain
        profile.websiteUrl = after.profile.websiteUrl
        profile.industry = after.profile.industry
        profile.sizeBucket = after.profile.sizeBucket
        profile.taxId = after.profile.taxId
        profile.annualRevenue = after.profile.annualRevenue
        if (restoresParent) profile.parentCompanyId = restoredParentId
      }
      const restoredProfile = profile

      await withAtomicFlush(em, [
        () => syncEntityTags(em, restoredEntity, after.tagIds, { ignoreMissing: true }),
      ], { transaction: true })
      return { restoredEntity, restoredProfile }
    }
    const { restoredEntity, restoredProfile } = restoresParent
      ? await withCompanyHierarchyLock(baseEm, scope, restoreCompany)
      : await restoreCompany(baseEm)

    const restoreValues = buildCustomFieldResetMap(after.custom, undefined)
    if (Object.keys(restoreValues).length) {
      await setCompanyCustomFields(ctx, restoredEntity.id, restoredProfile.id, restoredEntity.organizationId, restoredEntity.tenantId, restoreValues)
    }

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
    await emitQueryIndexUpsertEvents(ctx, [companyEntityIndexEntry(restoredEntity)])

    const result = { entityId: restoredEntity.id, companyId: restoredProfile.id }
    if (restoresParent) lockedCompanySnapshots.set(result, { restoredParentId })
    return result
  },
}

const updateCompanyCommand = {
  id: 'customers.companies.update',
  async prepare(rawInput, ctx) {
    const { parsed } = parseWithCustomFields(companyUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadCompanySnapshot(em, parsed.id, ctx)
    return snapshot ? { before: snapshot } : {}
  },
  async execute(
    rawInput: CompanyUpdateInput,
    ctx: CommandRuntimeContext,
    ignoreMissingTags = false,
    replayExpectedParentId?: string | null,
  ): Promise<{ entityId: string; updatedAt: Date }> {
    const { parsed: parsedInput, custom } = parseWithCustomFields(companyUpdateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, ['annualRevenue'] as const)
    const baseEm = (ctx.container.resolve('em') as EntityManager).fork()
    const parentKeyPresent = parsed.parentCompanyId !== undefined
    const nextParentId = parsed.parentCompanyId ? parsed.parentCompanyId.toLowerCase() : null
    let changesParent = false
    const writeCompany = async (em: EntityManager) => {
      const entity = await findScopedCustomerCommandTarget(
        em,
        CustomerEntity,
        { id: parsed.id, deletedAt: null },
        undefined,
        ctx,
      )
      const record = assertFound(entity, 'Company not found')
      ensureTenantScope(ctx, record.tenantId)
      ensureOrganizationScope(ctx, record.organizationId)
      const profile = await findOneWithDecryption(em, CustomerCompanyProfile, { entity: record, tenantId: record.tenantId, organizationId: record.organizationId }, undefined, {
        tenantId: record.tenantId,
        organizationId: record.organizationId,
      })
      if (!profile) throw notFound('Company profile not found')
      let lockedBefore: CompanySnapshot | null = null
      let parentChanged = false
      if (changesParent) {
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'customers.company',
          resourceId: record.id,
          current: record.updatedAt,
          request: ctx.request ?? null,
        })
        const currentParentId = profile.parentCompanyId ?? null
        if (
          replayExpectedParentId !== undefined &&
          currentParentId !== replayExpectedParentId &&
          currentParentId !== nextParentId
        ) {
          throw await buildCompanyHierarchyConflictError('replay')
        }
        lockedBefore = await loadCompanySnapshot(em, record.id, ctx)
        parentChanged = currentParentId !== nextParentId
        if (parentChanged && nextParentId) {
          await assertCompanyParentAssignable(em, { tenantId: record.tenantId, organizationId: record.organizationId }, record.id, nextParentId)
        }
      }

      await withAtomicFlush(em, [
        () => {
          if (parsed.displayName !== undefined) record.displayName = parsed.displayName
          if (parsed.description !== undefined) record.description = parsed.description ?? null
          if (parsed.ownerUserId !== undefined) record.ownerUserId = parsed.ownerUserId ?? null
          if (parsed.primaryEmail !== undefined) record.primaryEmail = parsed.primaryEmail ?? null
          if (parsed.primaryPhone !== undefined) record.primaryPhone = normalizeOptionalString(parsed.primaryPhone)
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

          if (parentChanged) profile.parentCompanyId = nextParentId

          const profileFieldsUpdated = parentChanged || [
            parsed.legalName, parsed.brandName, parsed.domain, parsed.websiteUrl,
            parsed.industry, parsed.sizeBucket, parsed.annualRevenue, parsed.taxId,
          ].some((value) => value !== undefined)
          if (shouldBumpOptimisticLockVersion(profileFieldsUpdated, custom, parsed.tags)) {
            record.updatedAt = new Date()
          }
        },
        () => syncEntityTags(em, record, parsed.tags, { ignoreMissing: ignoreMissingTags }),
        () => setCompanyCustomFields(ctx, record.id, profile.id, record.organizationId, record.tenantId, custom, em),
      ], { transaction: true })
      const lockedAfter = changesParent ? await loadCompanySnapshot(em, record.id, ctx) : null
      return { record, profile, lockedBefore, lockedAfter }
    }
    let scopeRecord: CustomerEntity | null = null
    if (parentKeyPresent) {
      const candidate = assertFound(
        await findScopedCustomerCommandTarget(baseEm, CustomerEntity, { id: parsed.id, deletedAt: null }, undefined, ctx),
        'Company not found',
      )
      ensureTenantScope(ctx, candidate.tenantId)
      ensureOrganizationScope(ctx, candidate.organizationId)
      const currentProfile = await findOneWithDecryption(
        baseEm,
        CustomerCompanyProfile,
        { entity: candidate, tenantId: candidate.tenantId, organizationId: candidate.organizationId },
        undefined,
        { tenantId: candidate.tenantId, organizationId: candidate.organizationId },
      )
      changesParent = (currentProfile?.parentCompanyId ?? null) !== nextParentId
      if (changesParent) scopeRecord = candidate
    }
    const { record, profile, lockedBefore, lockedAfter } = scopeRecord
      ? await withCompanyHierarchyLock(
          baseEm,
          { tenantId: scopeRecord.tenantId, organizationId: scopeRecord.organizationId },
          writeCompany,
        )
      : await writeCompany(baseEm)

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
    await emitQueryIndexUpsertEvents(ctx, [companyEntityIndexEntry(record)])

    // Expose the freshly-bumped updatedAt so the CRUD update response can hand it to
    // inline-edit detail pages for sequential-save lock-token refresh (#2055).
    const result = { entityId: record.id, updatedAt: record.updatedAt }
    if (lockedBefore || lockedAfter) lockedCompanySnapshots.set(result, { before: lockedBefore, after: lockedAfter })
    return result
  },
  captureAfter: async (_input, result, ctx) => {
    const locked = readLockedCompanySnapshots(result)
    if (locked?.after) return locked.after
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadCompanySnapshot(em, result.entityId, ctx)
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const locked = readLockedCompanySnapshots(result)
    const loggedBefore = (locked?.before ?? snapshots.before) as CompanySnapshot | undefined
    if (!loggedBefore) return null
    const loggedAfter = (locked?.after ?? snapshots.after) as CompanySnapshot | undefined
    const before = locked ? loggedBefore : withoutParent(loggedBefore)
    const afterSnapshot = loggedAfter && !locked ? withoutParent(loggedAfter) : loggedAfter
    if (afterSnapshot && snapshotsEqual(before, afterSnapshot)) {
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
        } satisfies CompanyUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<CompanyUndoPayload>(logEntry, CUSTOMER_ENTITY_UNDO_DATE_OPTIONS)
    const before = payload?.before
    if (!before) return
    const baseEm = (ctx.container.resolve('em') as EntityManager).fork()
    await redactRestoredNextInteractionName(baseEm, before.entity)
    const scope: CompanyHierarchyScope = { tenantId: before.entity.tenantId, organizationId: before.entity.organizationId }
    const restoredParentId = before.profile.parentCompanyId ?? null
    const loggedAfter = payload?.after ?? null
    const expectedParentId = loggedAfter && snapshotCarriesParent(loggedAfter.profile)
      ? loggedAfter.profile.parentCompanyId ?? null
      : undefined
    const carriesParent = snapshotCarriesParent(before.profile)
    const restoresParent = carriesParent && expectedParentId !== restoredParentId
    const needsHierarchyLock = restoresParent || (carriesParent && restoredParentId !== null)
    const restoreCompany = async (em: EntityManager) => {
      if (needsHierarchyLock) {
        const current = await findOneWithDecryption(
          em,
          CustomerCompanyProfile,
          { entity: before.entity.id, tenantId: scope.tenantId, organizationId: scope.organizationId },
          undefined,
          scope,
        )
        const currentParentId = current?.parentCompanyId ?? null
        if (
          restoresParent &&
          current &&
          expectedParentId !== undefined &&
          currentParentId !== expectedParentId &&
          currentParentId !== restoredParentId
        ) {
          throw await buildCompanyHierarchyConflictError('replay')
        }
        const writesParent = restoresParent || !current
        if (writesParent && restoredParentId && currentParentId !== restoredParentId) {
          await assertReplayParentAssignable(em, scope, before.entity.id, restoredParentId)
        }
      }
      let entity = await findOneWithDecryption(em, CustomerEntity, { id: before.entity.id, tenantId: before.entity.tenantId, organizationId: before.entity.organizationId }, undefined, {
        tenantId: before.entity.tenantId,
        organizationId: before.entity.organizationId,
      })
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
        entity.primaryEmail = before.entity.primaryEmail
        entity.primaryPhone = before.entity.primaryPhone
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
      await em.flush()

      let profile = await findOneWithDecryption(em, CustomerCompanyProfile, { entity, tenantId: entity.tenantId, organizationId: entity.organizationId }, undefined, {
        tenantId: entity.tenantId,
        organizationId: entity.organizationId,
      })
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
          parentCompanyId: restoredParentId,
        })
        em.persist(profile)
      } else {
        if (restoresParent) profile.parentCompanyId = restoredParentId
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
      await syncEntityTags(em, entity, before.tagIds, { ignoreMissing: true })
      await em.flush()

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
      return { entity, profile }
    }
    const { entity, profile } = needsHierarchyLock
      ? await withCompanyHierarchyLock(baseEm, scope, restoreCompany)
      : await restoreCompany(baseEm)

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
    await emitQueryIndexUpsertEvents(ctx, [companyEntityIndexEntry(entity)])

    const resetValues = buildCustomFieldResetMap(before.custom, payload?.after?.custom)
    if (Object.keys(resetValues).length) {
      await setCompanyCustomFields(ctx, entity.id, profile.id, entity.organizationId, entity.tenantId, resetValues)
    }
  },
  redo({ input, ctx, logEntry }): Promise<{ entityId: string }> {
    const payload = extractUndoPayload<CompanyUndoPayload>(logEntry, CUSTOMER_ENTITY_UNDO_DATE_OPTIONS)
    const loggedBefore = payload?.before
    const loggedAfter = payload?.after ?? null
    const keptParent = loggedBefore
      ? !snapshotCarriesParent(loggedBefore.profile) || Boolean(
          loggedAfter &&
          snapshotCarriesParent(loggedAfter.profile) &&
          (loggedAfter.profile.parentCompanyId ?? null) === (loggedBefore.profile.parentCompanyId ?? null),
        )
      : false
    if (keptParent) {
      const withoutParentInput = { ...input }
      delete withoutParentInput.parentCompanyId
      return updateCompanyCommand.execute(withoutParentInput, ctx, true)
    }
    const replayExpectedParentId = loggedBefore ? loggedBefore.profile.parentCompanyId ?? null : undefined
    return updateCompanyCommand.execute(input, ctx, true, replayExpectedParentId)
  },
} satisfies CommandHandler<CompanyUpdateInput, { entityId: string }>

const deleteCompanyCommand: CommandHandler<
  { body?: Record<string, unknown>; query?: Record<string, unknown> },
  { entityId: string; labelAssignments?: LabelAssignmentRestoreSnapshot[]; dependencies?: CustomerDeleteDependenciesSnapshot }
> =
  {
    id: 'customers.companies.delete',
    async prepare(input, ctx) {
      const id = requireId(input, 'Company id required')
      const em = (ctx.container.resolve('em') as EntityManager)
      const snapshot = await loadCompanySnapshot(em, id, ctx, { includeInteractionRestoreDetails: true })
      return snapshot ? { before: snapshot } : {}
    },
    async execute(input, ctx) {
      const id = requireId(input, 'Company id required')
      const baseEm = (ctx.container.resolve('em') as EntityManager).fork()
      const target = assertFound(
        await findScopedCustomerCommandTarget(baseEm, CustomerEntity, { id, deletedAt: null }, undefined, ctx),
        'Company not found',
      )
      ensureTenantScope(ctx, target.tenantId)
      ensureOrganizationScope(ctx, target.organizationId)
      const hierarchyScope: CompanyHierarchyScope = { tenantId: target.tenantId, organizationId: target.organizationId }

      const { record, profile, labelAssignments, dependencies, snapshot } = await withCompanyHierarchyLock(baseEm, hierarchyScope, async (em) => {
        // Lock the entity row first, before any dependent check or child
        // cleanup, so a concurrent insert of a child row (label assignment,
        // person link, deal link, direct person, etc.) serializes behind
        // this transaction instead of racing the final delete with a 409
        // FOREIGN_KEY_VIOLATION. See issue #7613.
        const entity = await findScopedCustomerCommandTarget(
          em,
          CustomerEntity,
          { id, deletedAt: null },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
          ctx,
        )
        const record = assertFound(entity, 'Company not found')
        ensureTenantScope(ctx, record.tenantId)
        ensureOrganizationScope(ctx, record.organizationId)

        const dependentScope = {
          organizationId: record.organizationId,
          tenantId: record.tenantId,
        }
        await assertCompanyHasNoBlockingDependents(em, record)
        const snapshot = await loadCompanySnapshot(em, record.id, ctx, { includeInteractionRestoreDetails: true })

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
        await em.flush()
        return { record, profile, labelAssignments, dependencies, snapshot }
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

      await emitQueryIndexDeleteEvents(ctx, [companyEntityIndexEntry(record)])
      await emitQueryIndexDeleteEvents(ctx, indexDeletes)
      await emitQueryIndexDeleteEvents(ctx, labelAssignmentIndexEntries(record, labelAssignments))
      await emitQueryIndexUpsertEvents(ctx, memberUpserts)
      await emitQueryIndexUpsertEvents(ctx, dealUpserts)
      const result = { entityId: record.id, labelAssignments, ...(dependencies && { dependencies }) }
      if (snapshot) lockedCompanySnapshots.set(result, { before: snapshot })
      return result
    },
    buildLog: async ({ result, snapshots }) => {
      const before = (readLockedCompanySnapshots(result)?.before ?? snapshots.before) as CompanySnapshot | undefined
      if (!before) return null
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
          } satisfies CompanyUndoPayload,
        },
      }
    },
    undo: async ({ logEntry, ctx }) => {
      const payload = extractUndoPayload<CompanyUndoPayload>(logEntry, CUSTOMER_ENTITY_UNDO_DATE_OPTIONS)
      const before = payload?.before
      if (!before) return
      const baseEm = (ctx.container.resolve('em') as EntityManager).fork()
      await redactRestoredNextInteractionName(baseEm, before.entity)
      const scope: CompanyHierarchyScope = { tenantId: before.entity.tenantId, organizationId: before.entity.organizationId }
      const restoredParentId = before.profile.parentCompanyId ?? null
      const beforeDeals = before.deals ?? []
      const beforeMembers = before.members ?? []
      const beforeActivities = (before as { activities?: CompanyActivitySnapshot[] }).activities ?? []
      const beforeComments = (before as { comments?: CompanyCommentSnapshot[] }).comments ?? []
      const beforeAddresses = (before as { addresses?: CompanyAddressSnapshot[] }).addresses ?? []
      const beforeTodos = (before as { todos?: CompanyTodoSnapshot[] }).todos ?? []
      const beforeInteractions = (before as { interactions?: CompanyInteractionSnapshot[] }).interactions ?? []
      const restoreCompany = async (em: EntityManager) => {
        if (restoredParentId) await assertReplayParentAssignable(em, scope, before.entity.id, restoredParentId)
        let entity = await findOneWithDecryption(em, CustomerEntity, { id: before.entity.id, tenantId: before.entity.tenantId, organizationId: before.entity.organizationId }, undefined, {
          tenantId: before.entity.tenantId,
          organizationId: before.entity.organizationId,
        })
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
        }

        entity.displayName = before.entity.displayName
        entity.description = before.entity.description
        entity.ownerUserId = before.entity.ownerUserId
        entity.primaryEmail = before.entity.primaryEmail
        entity.primaryPhone = before.entity.primaryPhone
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
        entity.deletedAt = null

        let profile = await findOneWithDecryption(em, CustomerCompanyProfile, { entity, tenantId: entity.tenantId, organizationId: entity.organizationId }, undefined, {
          tenantId: entity.tenantId,
          organizationId: entity.organizationId,
        })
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
            parentCompanyId: restoredParentId,
          })
          em.persist(profile)
        } else {
          if (snapshotCarriesParent(before.profile)) profile.parentCompanyId = restoredParentId
          profile.legalName = before.profile.legalName
          profile.brandName = before.profile.brandName
          profile.domain = before.profile.domain
          profile.websiteUrl = before.profile.websiteUrl
          profile.industry = before.profile.industry
          profile.sizeBucket = before.profile.sizeBucket
          profile.taxId = before.profile.taxId
          profile.annualRevenue = before.profile.annualRevenue
        }


        let dealMap = new Map<string, CustomerDeal>()
        let labelAssignmentsRestored: LabelAssignmentRestoreSnapshot[] = []

        await withAtomicFlush(em, [
          () => syncEntityTags(em, entity, before.tagIds, { ignoreMissing: true }),
          async () => {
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
          async () => {
            labelAssignmentsRestored = await restoreEntityLabelAssignments(em, entity, payload?.labelAssignments)
            await restoreCustomerDeleteDependencies(em, entity, payload?.dependencies)
          },
        ], { transaction: true })
        return { entity, profile, labelAssignmentsRestored }
      }
      const { entity, profile, labelAssignmentsRestored: restoredLabelAssignments } = restoredParentId
        ? await withCompanyHierarchyLock(baseEm, scope, restoreCompany)
        : await restoreCompany(baseEm)

      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      for (const interaction of beforeInteractions) {
        if (!interaction.custom || !Object.keys(interaction.custom).length) continue
        await setCustomFieldsIfAny({
          dataEngine: de,
          entityId: INTERACTION_ENTITY_ID,
          recordId: interaction.id,
          organizationId: entity.organizationId,
          tenantId: entity.tenantId,
          values: interaction.custom,
          notify: false,
        })
      }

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

      const resetValues = buildCustomFieldResetMap(before.custom, undefined)
      if (Object.keys(resetValues).length) {
        await setCompanyCustomFields(ctx, entity.id, profile.id, entity.organizationId, entity.tenantId, resetValues)
      }
      await emitQueryIndexUpsertEvents(ctx, [companyEntityIndexEntry(entity)])
      await emitQueryIndexUpsertEvents(ctx, childUpserts)
      await emitQueryIndexUpsertEvents(ctx, labelAssignmentIndexEntries(entity, restoredLabelAssignments))
      await emitQueryIndexUpsertEvents(ctx, memberUpserts)
      await emitQueryIndexUpsertEvents(ctx, dealUpserts)
    },
  }

registerCommand(createCompanyCommand)
registerCommand(updateCompanyCommand)
registerCommand(deleteCompanyCommand)
