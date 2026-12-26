import { redactRestoredNextInteractionName } from '../lib/interactionProjection'
import { readAddressCustomValues } from '@open-mercato/core/modules/entities/lib/addressCustomFields'
import { sealCustomerAddressCustomValues } from '../lib/addressCustomValues'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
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
import { FlushMode, LoadStrategy, LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { conflict, CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import {
  CustomerAddress,
  CustomerComment,
  CustomerCompanyIdentifier,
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
  entityRoleDependencyIndexEntries,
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
import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import {
  loadCustomFieldSnapshot,
  buildCustomFieldResetMap,
} from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { E } from '#generated/entities.ids.generated'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CUSTOMER_ENTITY_ID, resolveCompanyCustomFieldRouting } from '../lib/customFieldRouting'
import { CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { loadScopedCustomFieldDefs } from '@open-mercato/core/modules/entities/lib/scoped-field-defs'
import { normalizeCustomFieldOptions } from '@open-mercato/shared/modules/entities/options'
import { applyRelationshipHealth } from '../lib/relationshipHealth'
import { resolveCompanyRelationshipHealthBridge } from '../lib/relationshipHealthBridge'
import { RELATIONSHIP_HEALTH_LEGACY_CF_KEY, normalizeRelationshipHealth } from '../lib/relationshipHealthConstants'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { reviewedCompanyVersion } from './companyLock'
import { afterCompanyCommit, emitCompanyIdentifierEffects } from './companyCommit'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { reviveSnapshotDates } from '@open-mercato/shared/lib/commands/undo'
import { resolveExactDecimal, withExactAmounts } from '@open-mercato/shared/lib/decimal'
import { assertValidCompanyParent, lockCompanyHierarchy } from '../lib/companyHierarchy'
import { identifierConflict, initialCompanyIdentifiers } from '../lib/companyIdentifierValues'
import {
  identifierScope,
  identifierSnapshot,
  removeCompanyIdentifiers,
  requireIdentifierWriteAccess,
  restoreCompanyIdentifiers,
  stageInitialIdentifiers,
  type IdentifierSnapshot,
} from './companyIdentifierRecords'
import { restoreCompanyTaxId, writeCompanyTaxId, type CompanyTaxChange, type CompanyTaxReplay, type CompanyTaxWrite } from './companyIdentifierMirror'
import {
  canonicalizeCompanyRelationshipTypes,
  loadCompanyRelationshipTypeRows,
  resolveAssignableCompanyRelationshipTypes,
  stageCompanyRelationshipTypeReplacement,
  stageCompanyRelationshipTypeRestore,
  type CompanyRelationshipTypeRow,
} from '../lib/companyRelationshipTypes'
import { normalizeCompanyRelationshipToken } from '../lib/companyRelationshipTypeConstants'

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
  encodeParentRestore,
  readParentRestore,
  removeParentContactPoints,
  rethrowParentContactRestoreError,
  restoreAbsentParentContactPoints,
  snapshotParentContactPoints,
} from '../lib/contactPoints/parentSnapshots'
import { assertContactProjectionReadable } from '../lib/contactPoints/reconcile'
import { contactPointGuards } from '../lib/contactPoints/cascadeGuards'
import { emitContactPointEvents } from '../lib/contactPoints/events'
import type { ContactPointSnapshot } from '../lib/contactPoints/types'

const normalizeCompanyProjection: LegacyNormalizer = (_kind, value) => normalizeOptionalString(value)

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
    relationshipHealth?: string | null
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
type CompanyUpdateResult = {
  entityId: string
  updatedAt: Date
  relationshipTypes?: CompanyRelationshipTypeChange
}

const companyIdentifierSnapshots = new WeakMap<{ entityId: string }, IdentifierSnapshot[]>()
const companyTaxChanges = new WeakMap<CompanyUpdateResult, CompanyTaxChange>()
type CompanyHealthState = { relationshipHealth: string | null; storedMirror: unknown }

const companyHealthSnapshots = new WeakMap<{ entityId: string }, (CompanyHealthState & {
  entityScoped: boolean
  after?: CompanyHealthState
}) | null>()

async function emitActiveIdentifierEffects(
  ctx: CommandRuntimeContext, dataEngine: DataEngine, rows: readonly IdentifierSnapshot[], action: 'created' | 'deleted', undo = false,
) {
  for (const row of rows) {
    if (!row.deletedAt) await emitCompanyIdentifierEffects(ctx, dataEngine, row, action, undo)
  }
}

type CompanyUpdateUndoPayload = {
  contactPoints?: ParentContactLog
  taxChange?: CompanyTaxChange | null
  before?: CompanyUpdateSnapshot | null
  after?: CompanyUpdateSnapshot | null
  relationshipTypes?: CompanyRelationshipTypeChange
}

type CompanyUndoPayload = {
  contactPoints?: ParentContactLog
  identifiers?: IdentifierSnapshot[]
  before?: CompanySnapshot | null
  after?: CompanySnapshot | null
  labelAssignments?: LabelAssignmentRestoreSnapshot[]
  relationshipTypes?: CompanyRelationshipTypeChange
  dependencies?: CustomerDeleteDependenciesSnapshot
}

async function loadCompanySnapshot(
  em: EntityManager,
  id: string,
  ctx: CommandRuntimeContext,
  options: { updateOnly: true; healthOnEntity?: boolean },
): Promise<CompanyUpdateSnapshot | null>
async function loadCompanySnapshot(
  em: EntityManager,
  id: string,
  ctx: CommandRuntimeContext,
  options?: { includeRestoreDetails?: boolean; healthOnEntity?: boolean },
): Promise<CompanySnapshot | null>
async function loadCompanySnapshot(
  em: EntityManager,
  id: string,
  ctx: CommandRuntimeContext,
  options: { includeRestoreDetails?: boolean; updateOnly?: boolean; healthOnEntity?: boolean } = {},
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
  const healthOnEntity = options.healthOnEntity ?? (!options.updateOnly &&
    (await resolveCompanyCustomFieldRouting(em, entity.tenantId, entity.organizationId)).get(RELATIONSHIP_HEALTH_LEGACY_CF_KEY) === CUSTOMER_ENTITY_ID)
  if (healthOnEntity) {
    const values = await loadCustomFieldSnapshot(em, { entityId: CUSTOMER_ENTITY_ID, recordId: entity.id, ...scope })
    setHealthMirrorSnapshot(custom, values[RELATIONSHIP_HEALTH_LEGACY_CF_KEY])
  }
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
      relationshipHealth: entity.relationshipHealth ?? null,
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

function setHealthMirrorSnapshot(custom: Record<string, unknown>, value: unknown) {
  if (value === undefined) delete custom[RELATIONSHIP_HEALTH_LEGACY_CF_KEY]
  else custom[RELATIONSHIP_HEALTH_LEGACY_CF_KEY] = value
}

function applyCommittedHealth<Snapshot extends { entity: { relationshipHealth?: string | null }; custom?: Record<string, unknown> }>(
  snapshot: Snapshot,
  after: CompanyHealthState | undefined,
): Snapshot {
  if (!after) return snapshot
  const custom = { ...(snapshot.custom ?? {}) }
  setHealthMirrorSnapshot(custom, after.storedMirror)
  return { ...snapshot, entity: { ...snapshot.entity, relationshipHealth: after.relationshipHealth }, custom }
}

async function captureCompanyHealthAfter(
  em: EntityManager,
  entity: CustomerEntity,
  profileId: string,
  health: NonNullable<Awaited<ReturnType<typeof prepareCompanyRelationshipHealth>>>,
): Promise<CompanyHealthState> {
  const { entityScoped } = health.before
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: entityScoped ? CUSTOMER_ENTITY_ID : COMPANY_ENTITY_ID,
    recordId: entityScoped ? entity.id : profileId,
    tenantId: entity.tenantId,
    organizationId: entity.organizationId,
  })
  return {
    relationshipHealth: health.native.write ? normalizeRelationshipHealth(health.native.value) : health.before.relationshipHealth,
    storedMirror: custom[RELATIONSHIP_HEALTH_LEGACY_CF_KEY],
  }
}

async function prepareCompanyRelationshipHealth(
  em: EntityManager,
  entity: CustomerEntity,
  profileId: string | null,
  nativeValue: string | null | undefined,
  custom: Record<string, unknown>,
) {
  const key = RELATIONSHIP_HEALTH_LEGACY_CF_KEY
  const legacyPresent = Object.hasOwn(custom, key)
  if (nativeValue === undefined && !legacyPresent) return

  const { tenantId, organizationId } = entity
  const routing = await resolveCompanyCustomFieldRouting(em, tenantId, organizationId)
  const entityId = routing.get(key) ?? COMPANY_ENTITY_ID
  const entityScoped = entityId === CUSTOMER_ENTITY_ID
  const scope = { entityId, tenantId, organizationId }
  const storedMirror = profileId === null ? null : (await loadCustomFieldSnapshot(em, {
    ...scope, recordId: entityScoped ? entity.id : profileId,
  }))[key]
  const definition = nativeValue === undefined ? undefined : (await loadScopedCustomFieldDefs(em, scope)).get(key)
  const allowedLegacyOptions = definition?.kind === 'select'
    ? normalizeCustomFieldOptions(definition.configJson?.options).map((option) => option.value)
    : null
  const { native, legacy } = resolveCompanyRelationshipHealthBridge({
    nativePresent: nativeValue !== undefined,
    nativeValue,
    legacyPresent,
    legacyValue: custom[key],
    storedMirror,
    legacyDefinitionPresent: definition !== undefined,
    allowedLegacyOptions,
  })
  if (legacy.action === 'drop') delete custom[key]
  if (legacy.action === 'set') custom[key] = legacy.value
  return { routing, native, before: { entityScoped, relationshipHealth: entity.relationshipHealth ?? null, storedMirror } }
}

async function setCompanyCustomFields(
  ctx: CommandRuntimeContext,
  entityId: string,
  profileId: string,
  organizationId: string,
  tenantId: string,
  values: Record<string, unknown>,
  transactionalEm?: EntityManager,
  resolvedRouting?: Map<string, string>,
) {
  if (!values || !Object.keys(values).length) return
  const em = transactionalEm ?? (ctx.container.resolve('em') as EntityManager)
  const routing = resolvedRouting ?? await resolveCompanyCustomFieldRouting(em, tenantId, organizationId)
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

function countChildCompanies(em: EntityManager, company: CustomerEntity): Promise<number> {
  return em.count(CustomerCompanyProfile, {
    parentCompanyId: company.id,
    tenantId: company.tenantId,
    organizationId: company.organizationId,
  })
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


function companyTransaction<Result>(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  run: (transaction: EntityManager, eventEm: EntityManager) => Promise<Result>,
): Promise<Result> {
  // Atomic replay already owns rollback and the post-commit event lifetime.
  return ctx.transactionalEm
    ? run(ctx.transactionalEm, ctx.transactionalEm)
    : withParentContactTransaction(em, run)
}

async function stageCompanyRestore(ctx: CommandRuntimeContext, em: EntityManager, saved: CompanySnapshot, rows: ContactPointSnapshot[], identifiers?: IdentifierSnapshot[]) {
  const { translate } = await resolveTranslations()
  const scope = { tenantId: saved.entity.tenantId, organizationId: saved.entity.organizationId }
  await authorizeAbsentParentRestore(em, ctx, { parentKind: 'company', ...scope, hasContactRows: rows.length > 0 })
  if (saved.profile.parentCompanyId) await lockCompanyHierarchy(em, scope, translate)
  const current = await findOneWithDecryption(em, CustomerEntity, {
    id: saved.entity.id, kind: 'company', ...scope,
  }, { fields: ['*'], lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
  await assertParentRestorable(current, rows)
  if (current && identifiers !== undefined) throw identifierConflict(translate)
  if (identifiers?.length || saved.profile.taxId) await requireIdentifierWriteAccess(ctx, em, scope)
  const entityValues = {
    displayName: saved.entity.displayName,
    description: saved.entity.description,
    ownerUserId: saved.entity.ownerUserId,
    primaryEmail: saved.entity.primaryEmail,
    primaryPhone: saved.entity.primaryPhone,
    status: saved.entity.status,
    lifecycleStage: saved.entity.lifecycleStage,
    source: saved.entity.source,
    temperature: saved.entity.temperature,
    renewalQuarter: saved.entity.renewalQuarter,
    nextInteractionAt: saved.entity.nextInteractionAt,
    nextInteractionName: saved.entity.nextInteractionName,
    nextInteractionRefId: saved.entity.nextInteractionRefId,
    nextInteractionIcon: saved.entity.nextInteractionIcon,
    nextInteractionColor: saved.entity.nextInteractionColor,
    isActive: saved.entity.isActive,
    deletedAt: null,
  }
  const entity = current ? Object.assign(current, entityValues) : em.create(CustomerEntity, {
    ...scope, ...entityValues, id: saved.entity.id, kind: 'company', createdByUserId: saved.entity.createdByUserId ?? null,
  })
  if (saved.entity.relationshipHealth !== undefined) applyRelationshipHealth(entity, saved.entity.relationshipHealth)
  if (!current) em.persist(entity)
  const existing = current ? await findOneWithDecryption(
    em, CustomerCompanyProfile, { entity, ...scope }, { refresh: true }, scope,
  ) : null
  const profileValues = {
    legalName: saved.profile.legalName,
    brandName: saved.profile.brandName,
    domain: saved.profile.domain,
    websiteUrl: saved.profile.websiteUrl,
    industry: saved.profile.industry,
    sizeBucket: saved.profile.sizeBucket,
    taxId: saved.profile.taxId,
    annualRevenue: saved.profile.annualRevenue,
  }
  const profile = existing ? Object.assign(existing, profileValues) : em.create(CustomerCompanyProfile, {
    ...scope, ...profileValues, id: saved.profile.id, entity,
  })
  if (!existing) em.persist(profile)
  await applyCompanyParent(em, profile, entity, saved.profile.parentCompanyId, true, true)
  return { entity, profile }
}

const createCompanyCommand: CommandHandler<
  CompanyCreateInput,
  { entityId: string; companyId: string; relationshipTypes: CompanyRelationshipTypeChange }
> = {
  id: 'customers.companies.create',
  atomicReplay: true,
  async execute(rawInput, ctx) {
    const { parsed: parsedInput, custom } = parseWithCustomFields(companyCreateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, ['annualRevenue'] as const)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
    await ensureOrganizationBelongsToTenant(em, parsed)
    const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
    const entries = parsed.taxId || parsed.identifiers?.length
      ? initialCompanyIdentifiers(parsed.taxId, parsed.identifiers, scope.organizationId, (await resolveTranslations()).translate)
      : []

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
      taxId: entries.find((entry) => entry.isPrimary)?.value ?? null,
      annualRevenue:
        parsed.annualRevenue !== undefined && parsed.annualRevenue !== null
          ? resolveExactDecimal(parsed.annualRevenueExact, parsed.annualRevenue)
          : null,
    })

    let created: ContactPointSnapshot[] = []
    let createdIdentifiers: ReturnType<typeof stageInitialIdentifiers> = []
    let identifiers: IdentifierSnapshot[] = []
    let tokens: string[] = []
    let relationshipTypes: CompanyRelationshipTypeChange = { before: [], after: [], changed: false }
    let health: Awaited<ReturnType<typeof prepareCompanyRelationshipHealth>>
    let healthAfter: CompanyHealthState | undefined
    await withAtomicFlush(em, [
      async () => {
        await ctx.beforeTransactionalWrite?.(em, rawInput)
        if (entries.length) await requireIdentifierWriteAccess(ctx, em, scope)
        if (parsed.relationshipType?.length) {
          tokens = await validateCompanyRelationshipTypes(em, ctx, scope, parsed.relationshipType, [])
        }
        health = await prepareCompanyRelationshipHealth(em, entity, null, parsed.relationshipHealth, custom)
        await applyCompanyParent(em, profile, { id: null, ...scope }, parsed.parentCompanyId)
        if (health?.native.write) applyRelationshipHealth(entity, health.native.value)
      },
      () => {
        em.persist(entity)
        em.persist(profile)
      },
      async () => {
        const points = await createParentContactPoints(em, entity, { email: parsed.primaryEmail ?? null, phone: primaryPhone }, contactPointGuards(em, ctx, entity))
        created = points.created
        emitContactPointEvents(em, ctx, points.changes)
        createdIdentifiers = stageInitialIdentifiers(em, identifierScope(entity), entries)
        await syncEntityTags(em, entity, parsed.tags)
        if (tokens.length) relationshipTypes = stageCompanyRelationshipTypeReplacement(em, entity, tokens, [])
      },
      () => {
        identifiers = createdIdentifiers.map(identifierSnapshot)
        return setCompanyCustomFields(ctx, entity.id, profile.id, entity.organizationId, entity.tenantId, custom, em, health?.routing)
      },
      async () => {
        if (health) healthAfter = await captureCompanyHealthAfter(em, entity, profile.id, health)
      },
    ], { transaction: true })

    await afterCompanyCommit(ctx, async (dataEngine) => {
      await emitCrudSideEffects({
        dataEngine,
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
      await emitActiveIdentifierEffects(ctx, dataEngine, identifiers, 'created')
      await emitQueryIndexUpsertEvents(ctx, [customerEntityIndexEntry(entity)])
    })

    const result = { entityId: entity.id, companyId: profile.id, relationshipTypes }
    companyIdentifierSnapshots.set(result, identifiers)
    companyHealthSnapshots.set(result, health ? { ...health.before, after: healthAfter } : null)
    return rememberParentContactLog(result, { version: 1, created })
  },
  captureAfter: async (_input, result, ctx) => {
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
    const health = companyHealthSnapshots.get(result)
    const snapshot = await loadCompanySnapshot(em, result.entityId, ctx, { healthOnEntity: health === null ? false : health?.entityScoped })
    return snapshot && applyCommittedHealth(snapshot, health?.after)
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
        undo: encodeParentRestore({
          after: snapshot,
          relationshipTypes: result.relationshipTypes,
          contactPoints: parentContactLog(result),
          identifiers: companyIdentifierSnapshots.get(result),
        } satisfies CompanyUndoPayload),
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = await readParentRestore<CompanyUndoPayload>(logEntry, CUSTOMER_ENTITY_UNDO_DATE_OPTIONS)
    const entityId = logEntry?.resourceId
    if (!entityId) return
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
    let removed: { entity: CustomerEntity; profileId: string; indexDeletes: QueryIndexEventEntry[]; identifiers: IdentifierSnapshot[] } | undefined
    const target = await findScopedCustomerCommandRecord(em, CustomerEntity, { id: entityId, kind: 'company' }, undefined, ctx)
    const { translate } = await resolveTranslations()
    if (!target) {
      if (payload?.identifiers !== undefined) throw identifierConflict(translate)
      return
    }
    await withAtomicFlush(em, [async () => {
      await lockCompanyHierarchy(em, { tenantId: target.tenantId, organizationId: target.organizationId }, translate)
      const entity = await findScopedCustomerCommandRecord(
        em, CustomerEntity, { id: entityId, kind: 'company' }, { fields: ['*'], lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, ctx,
      )
      if (!entity) {
        if (payload?.identifiers !== undefined) throw identifierConflict(translate)
        return
      }
      const scope = { tenantId: entity.tenantId, organizationId: entity.organizationId }
      const deletedPersonLinks = { company: entity, deletedAt: { $ne: null }, ...scope }
      await assertCompanyHasNoBlockingDependents(em, entity, ctx)
      const indexDeletes = await loadEntityChildIndexEntries(em, entity)
      const created = payload?.contactPoints && 'created' in payload.contactPoints ? payload.contactPoints.created : []
      await assertCreateUndoSafe(em, entity, created)
      const changes = await removeParentContactPoints(em, entity, created, contactPointGuards(em, ctx, entity))
      emitContactPointEvents(em, ctx, changes)
      if (indexDeletes.length || await em.count(CustomerLabelAssignment, { entity, ...scope })
        || await em.count(CustomerPersonCompanyLink, deletedPersonLinks)) {
        await requireEntityCleanupAccess(em, entity, ctx, 'customers.companies.manage')
      }
      const profile = await findOneWithDecryption(em, CustomerCompanyProfile, { entity, ...scope }, undefined, scope)
      if (profile && payload?.after?.custom && Object.hasOwn(payload.after.custom, RELATIONSHIP_HEALTH_LEGACY_CF_KEY)) {
        await setCompanyCustomFields(ctx, entity.id, profile.id, entity.organizationId, entity.tenantId, {
          [RELATIONSHIP_HEALTH_LEGACY_CF_KEY]: null,
        }, em)
      }
      const identifiers = await removeCompanyIdentifiers(em, identifierScope(entity), translate, payload?.identifiers ?? [])
      const labels = await removeEntityLabelAssignments(em, entity)
      await removeEntityChildren(em, entity)
      await em.nativeDelete(CustomerPersonCompanyLink, deletedPersonLinks)
      await em.nativeDelete(CustomerCompanyRelationshipType, { company: entity.id, ...scope })
      await em.nativeDelete(CustomerCompanyProfile, { entity, ...scope })
      em.remove(entity)
      removed = {
        entity,
        identifiers,
        profileId: payload?.after?.profile.id ?? profile?.id ?? entity.id,
        indexDeletes: [...indexDeletes, ...labelAssignmentIndexEntries(entity, labels)],
      }
    }], { transaction: true })
    if (!removed) return
    const { entity, profileId, indexDeletes, identifiers } = removed

    await afterCompanyCommit(ctx, async (dataEngine) => {
      await emitCrudUndoSideEffects({
        dataEngine,
        action: 'deleted',
        entity,
        identifiers: { id: profileId, organizationId: entity.organizationId, tenantId: entity.tenantId },
        indexer: companyCrudIndexer,
        events: companyCrudEvents,
      })
      await emitActiveIdentifierEffects(ctx, dataEngine, identifiers, 'deleted', true)
      await emitQueryIndexDeleteEvents(ctx, [customerEntityIndexEntry(entity)])
      await emitEntityChildDeleteEffects(ctx, entity, indexDeletes)
    })
  },
  redo: async ({ logEntry, ctx }) => {
    const payload = await readParentRestore<CompanyUndoPayload>(logEntry)
    const redoSnapshot = payload?.after ?? resolveRedoSnapshot<CompanySnapshot>(logEntry)
    if (!redoSnapshot) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for company create' })
    }
    const after: CompanySnapshot = {
      ...redoSnapshot,
      entity: reviveSnapshotDates(redoSnapshot.entity, ['nextInteractionAt']),
      relationshipTypes: redoSnapshot.relationshipTypes?.map((row) => reviveSnapshotDates(row, ['createdAt'])),
    }
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork({ flushMode: FlushMode.COMMIT })
    ensureTenantScope(ctx, after.entity.tenantId)
    ensureOrganizationScope(ctx, after.entity.organizationId)
    const created = payload?.contactPoints && 'created' in payload.contactPoints ? payload.contactPoints.created : []
    await redactRestoredNextInteractionName(em, after.entity)
    let restoredEntity!: CustomerEntity
    let restoredProfile!: CustomerCompanyProfile
    const restoredTypes = after.relationshipTypes
    let restoredIdentifiers: Awaited<ReturnType<typeof restoreCompanyIdentifiers>> = []

    await withAtomicFlush(em, [
      async () => {
        const restored = await stageCompanyRestore(ctx, em, after, created, payload?.identifiers)
        restoredEntity = restored.entity
        restoredProfile = restored.profile
      },
      async () => {
        emitContactPointEvents(em, ctx, await restoreAbsentParentContactPoints(em, created, restoredEntity, contactPointGuards(em, ctx, restoredEntity)))
        restoredIdentifiers = await restoreCompanyIdentifiers(
          em, identifierScope(restoredEntity), payload?.identifiers, after.profile.taxId, (await resolveTranslations()).translate,
        )
      },
      () => syncEntityTags(em, restoredEntity, after.tagIds, { ignoreMissing: true }),
      ...(restoredTypes ? [() => restoreCompanyRelationshipTypes(em, restoredEntity, restoredTypes)] : []),
      async () => {
        const restoreValues = buildCustomFieldResetMap(after.custom, undefined)
        if (Object.keys(restoreValues).length) {
          await setCompanyCustomFields(ctx, restoredEntity.id, restoredProfile.id, restoredEntity.organizationId, restoredEntity.tenantId, restoreValues, em)
        }
      },
    ], { transaction: true })
    .catch(error => rethrowParentContactRestoreError(error, created))

    const identifiers = restoredIdentifiers.map(identifierSnapshot)
    await afterCompanyCommit(ctx, async (dataEngine) => {
      await emitCrudSideEffects({
        dataEngine,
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
      await emitActiveIdentifierEffects(ctx, dataEngine, identifiers, 'created')
      await emitQueryIndexUpsertEvents(ctx, [customerEntityIndexEntry(restoredEntity)])
    })

    const result = {
      entityId: restoredEntity.id,
      companyId: restoredProfile.id,
      relationshipTypes: { before: [], after: restoredTypes ?? [], changed: Boolean(restoredTypes?.length) },
    }
    companyIdentifierSnapshots.set(result, identifiers)
    return rememberParentContactLog(result, { version: 1, created })
  },
}

const updateCompanyCommand = {
  id: 'customers.companies.update',
  atomicReplay: true,
  async prepare(rawInput, ctx) {
    const { parsed } = parseWithCustomFields(companyUpdateSchema, rawInput)
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
    const snapshot = await loadCompanySnapshot(em, parsed.id, ctx, { updateOnly: true })
    return snapshot ? { before: snapshot } : {}
  },
  async execute(
    rawInput: CompanyUpdateInput,
    ctx: CommandRuntimeContext,
    ignoreMissingTags = false,
    replayTaxChange?: CompanyTaxReplay,
    replay?: LegacyUpdateReplay,
  ): Promise<CompanyUpdateResult> {
    const { parsed: parsedInput, custom } = parseWithCustomFields(companyUpdateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, ['annualRevenue'] as const)
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
    const candidate = await findScopedCustomerCommandTarget(em, CustomerEntity, {
      id: parsed.id, kind: 'company', deletedAt: null,
    }, { fields: ['id', 'tenantId', 'organizationId'] }, ctx)
    const target = assertFound(candidate, 'Company not found')
    ensureTenantScope(ctx, target.tenantId)
    ensureOrganizationScope(ctx, target.organizationId)
    const scope = { tenantId: target.tenantId, organizationId: target.organizationId }
    const requested = parsed.relationshipType
    let record!: CustomerEntity
    let profile!: CustomerCompanyProfile
    let tokens: string[] = []
    let current: CompanyRelationshipTypeRow[] = []
    let relationshipTypes: CompanyRelationshipTypeChange | undefined
    let relationshipTypesChanged = false
    const changes: { taxChange?: CompanyTaxWrite | null } = {}
    const hasProjection = hasLegacyProjectionKeys(parsed)
    let prepared: PreparedLegacyUpdate | undefined
    let contactPoints: LegacyUpdateLog | undefined
    let health: Awaited<ReturnType<typeof prepareCompanyRelationshipHealth>>
    let healthAfter: CompanyHealthState | undefined
    await withAtomicFlush(em, [
      async () => {
        const { translate } = await resolveTranslations()
        const previousParent = parsed.parentCompanyId == null ? null : await findOneWithDecryption(
          em, CustomerCompanyProfile, { entity: target, ...scope }, { fields: ['id', 'parentCompanyId'] }, scope,
        )
        const needsHierarchyLock = parsed.parentCompanyId != null && parsed.parentCompanyId !== previousParent?.parentCompanyId
        if (needsHierarchyLock) await lockCompanyHierarchy(em, scope, translate)
        record = assertFound(await findOneWithDecryption(em, CustomerEntity, {
          id: target.id, kind: 'company', deletedAt: null, ...scope,
        }, { fields: ['*'], lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope), translate('customers.errors.company_not_found'))
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'customers.company', resourceId: record.id, current: record.updatedAt, request: ctx.request ?? null,
          expected: replayTaxChange ? undefined : await reviewedCompanyVersion(ctx, 'customers.company', record, 'PUT'),
        })
        await ctx.beforeTransactionalWrite?.(em, rawInput)
        profile = assertFound(await findOneWithDecryption(em, CustomerCompanyProfile, {
          entity: record, ...scope,
        }, { refresh: true }, scope), 'Company profile not found')
        if (parsed.parentCompanyId != null && !needsHierarchyLock && parsed.parentCompanyId !== profile.parentCompanyId) {
          throw conflict(translate('customers.companies.hierarchy.errors.busy'))
        }
        if (requested !== undefined) {
          current = await loadCompanyRelationshipTypeRows(em, { companyEntityId: record.id, ...scope })
          tokens = await validateCompanyRelationshipTypes(em, ctx, scope, requested, current)
          relationshipTypesChanged = tokens.length !== current.length || tokens.some((token, index) => token !== current[index].value)
        }
        if (hasProjection) prepared = await prepareLegacyUpdate(em, record, parsed, normalizeCompanyProjection, replay, contactPointGuards(em, ctx, record))
        health = await prepareCompanyRelationshipHealth(em, record, profile.id, parsed.relationshipHealth, custom)
        if (parsed.taxId !== undefined) {
          changes.taxChange = await writeCompanyTaxId(em, identifierScope(record), profile, parsed.taxId, translate, ctx, replayTaxChange)
        }
      },
      async () => {
        const parentChanged = parsed.parentCompanyId !== undefined && parsed.parentCompanyId !== (profile.parentCompanyId ?? null)
        await applyCompanyParent(em, profile, record, parsed.parentCompanyId, false, true)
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
        if (health?.native.write) applyRelationshipHealth(record, health.native.value)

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
          record.updatedAt = new Date(Math.max(Date.now(), record.updatedAt.getTime() + 1))
        }
      },
      ...(hasProjection ? [async () => {
        if (!prepared) return
        const update = await finishLegacyUpdate(em, record, prepared, contactPointGuards(em, ctx, record))
        contactPoints = update.log
        emitContactPointEvents(em, ctx, update.changes)
      }] : []),
      () => syncEntityTags(em, record, parsed.tags, { ignoreMissing: ignoreMissingTags }),
      ...(requested === undefined ? [] : [() => {
        relationshipTypes = stageCompanyRelationshipTypeReplacement(em, record, tokens, current)
      }]),
      () => setCompanyCustomFields(ctx, record.id, profile.id, record.organizationId, record.tenantId, custom, em, health?.routing),
      async () => {
        if (health) healthAfter = await captureCompanyHealthAfter(em, record, profile.id, health)
      },
    ], { transaction: true })

    await afterCompanyCommit(ctx, async (dataEngine) => {
      await emitCrudSideEffects({
        dataEngine,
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
      if (changes.taxChange?.action) {
        await emitCompanyIdentifierEffects(ctx, dataEngine, changes.taxChange.after, changes.taxChange.action)
      }
      await emitQueryIndexUpsertEvents(ctx, [customerEntityIndexEntry(record)])
    })

    // Expose the freshly-bumped updatedAt so the CRUD update response can hand it to
    // inline-edit detail pages for sequential-save lock-token refresh (#2055).
    const result = { entityId: record.id, updatedAt: record.updatedAt, ...(relationshipTypes ? { relationshipTypes } : {}) }
    if (health) companyHealthSnapshots.set(result, { ...health.before, after: healthAfter })
    if (changes.taxChange) {
      const { before, after } = changes.taxChange
      companyTaxChanges.set(result, { before, after })
    }
    return contactPoints ? rememberParentContactLog(result, contactPoints) : result
  },
  captureAfter: async (_input, result, ctx) => {
    const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
    const health = companyHealthSnapshots.get(result)
    const snapshot = await loadCompanySnapshot(em, result.entityId, ctx, { updateOnly: true, healthOnEntity: health?.entityScoped })
    return snapshot && applyCommittedHealth(snapshot, health?.after)
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const capturedBefore = snapshots.before as CompanyUpdateSnapshot | undefined
    if (!capturedBefore) return null
    const capturedAfter = snapshots.after as CompanyUpdateSnapshot | undefined
    const relationshipTypes = result?.relationshipTypes
    const taxChange = companyTaxChanges.get(result) ?? null
    const before = {
      ...capturedBefore,
      ...(relationshipTypes && { relationshipTypes: relationshipTypes.before }),
      ...(taxChange && { profile: { ...capturedBefore.profile, taxId: taxChange.before?.value ?? null } }),
    }
    const health = companyHealthSnapshots.get(result)
    if (health) {
      before.entity = { ...before.entity, relationshipHealth: health.relationshipHealth }
      before.custom = { ...before.custom }
      setHealthMirrorSnapshot(before.custom, health.storedMirror)
    }
    const afterSnapshot = capturedAfter && {
      ...capturedAfter,
      ...(relationshipTypes && { relationshipTypes: relationshipTypes.after }),
      ...(taxChange && { profile: { ...capturedAfter.profile, taxId: taxChange.after.deletedAt ? null : taxChange.after.value } }),
    }
    const contactPoints = parentContactLog(result)
    if (!taxChange && !relationshipTypes?.changed && afterSnapshot && snapshotsEqual(before, afterSnapshot) && !(contactPoints && 'kinds' in contactPoints && Object.keys(contactPoints.kinds).length)) {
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
          taxChange,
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
    ensureTenantScope(ctx, before.entity.tenantId)
    ensureOrganizationScope(ctx, before.entity.organizationId)
    const baseEm = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
    const contactLog = payload.contactPoints
    const replay = resolveLegacyUpdateReplay(contactLog && 'kinds' in contactLog ? contactLog : undefined,
      before.entity, payload.after?.entity, input ?? logEntry.commandPayload, normalizeCompanyProjection)
    const { entity, profile, restoredTax } = await companyTransaction(ctx, baseEm, async (em, eventEm) => {
      await redactRestoredNextInteractionName(em, before.entity)
      const scope = { tenantId: before.entity.tenantId, organizationId: before.entity.organizationId }
      const { translate } = await resolveTranslations()
      if (before.profile.parentCompanyId) await lockCompanyHierarchy(em, scope, translate)
      let entity = await findOneWithDecryption(em, CustomerEntity, {
        id: before.entity.id, kind: 'company', ...scope,
      }, { fields: ['*'], lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
      let profile = entity ? await findOneWithDecryption(em, CustomerCompanyProfile, {
        entity, ...scope,
      }, { refresh: true }, scope) : null
      if (payload.taxChange !== undefined && (!entity || entity.deletedAt || !profile)) throw identifierConflict(translate)
      if (!entity) await assertAbsentParentUpdateUndoable(replay)
      const changes = entity ? await undoLegacyUpdate(em, entity, replay, contactPointGuards(em, ctx, entity)) : []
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
        entity.updatedAt = new Date(Math.max(Date.now(), entity.updatedAt.getTime() + 1))
      }
      if (before.entity.relationshipHealth !== undefined) applyRelationshipHealth(entity, before.entity.relationshipHealth)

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
          taxId: null,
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
        profile.annualRevenue = before.profile.annualRevenue
      }

      await applyCompanyParent(em, profile, entity, before.profile.parentCompanyId, true, true)
      await em.flush()
      const priorTaxId = payload.after ? payload.after.profile.taxId : profile.taxId ?? null
      const restoreLegacyVat = payload.taxChange === undefined &&
        before.profile.taxId !== undefined && before.profile.taxId !== priorTaxId
      const restoredTax = payload.taxChange || restoreLegacyVat
        ? await restoreCompanyTaxId(
          em, identifierScope(entity), profile, before.profile.taxId, payload.taxChange ?? undefined, translate, ctx, payload.after?.profile.taxId,
        )
        : null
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

      const resetValues = buildCustomFieldResetMap(before.custom, payload?.after?.custom)
      if (Object.keys(resetValues).length) {
        await setCompanyCustomFields(ctx, entity.id, profile.id, entity.organizationId, entity.tenantId, resetValues, em)
      }
      emitContactPointEvents(eventEm, ctx, changes)
      return { entity, profile, restoredTax }
    })

    await afterCompanyCommit(ctx, async (dataEngine) => {
      await emitCrudUndoSideEffects({
        dataEngine,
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
      if (restoredTax?.action) {
        await emitCompanyIdentifierEffects(ctx, dataEngine, restoredTax.after, restoredTax.action, true)
      }
      await emitQueryIndexUpsertEvents(ctx, [customerEntityIndexEntry(entity)])
    })
  },
  redo({ input, ctx, logEntry }): Promise<CompanyUpdateResult> {
    const payload = extractUndoPayload<CompanyUpdateUndoPayload>(logEntry)
    const previousTaxId = payload?.before?.profile.taxId
    const unchangedLegacyVat = payload?.taxChange === undefined && previousTaxId !== undefined &&
      previousTaxId === payload?.after?.profile.taxId
    const contactLog = payload?.contactPoints
    const replay = resolveLegacyUpdateReplay(contactLog && 'kinds' in contactLog ? contactLog : undefined,
      payload?.before?.entity, payload?.after?.entity, input, normalizeCompanyProjection)
    return updateCompanyCommand.execute(stripUnchangedProjectionKeys(input, replay), ctx, true, {
      change: unchangedLegacyVat ? null : payload?.taxChange, previousTaxId, undoneAt: logEntry.updatedAt,
    }, replay)
  },
} satisfies CommandHandler<CompanyUpdateInput, CompanyUpdateResult>

const companiesDeleteSnapshots = new WeakMap<EntityManager, CompanySnapshot>()

type CompanyDeleteInput = { body?: Record<string, unknown>; query?: Record<string, unknown> }
type CompanyDeleteResult = {
  entityId: string
  labelAssignments?: LabelAssignmentRestoreSnapshot[]
  dependencies?: CustomerDeleteDependenciesSnapshot
  relationshipTypes: CompanyRelationshipTypeChange
}

async function expectedIdentifiersForDeleteRedo(
  em: EntityManager,
  company: CustomerEntity,
  profile: CustomerCompanyProfile | null,
  logEntry: CommandUndoLogEntry,
  translate: TranslateWithFallbackFn,
): Promise<IdentifierSnapshot[]> {
  const payload = await readParentRestore<CompanyUndoPayload>(logEntry)
  const before = payload?.before
  if (!before || !profile || before.entity.id !== company.id || before.entity.tenantId !== company.tenantId ||
      before.entity.organizationId !== company.organizationId || before.profile.id !== profile.id ||
      (before.profile.taxId ?? null) !== (profile.taxId ?? null)) throw identifierConflict(translate)
  const expected = payload.identifiers ?? []
  const taxId = before.profile.taxId
  if (!taxId || expected.some((row) => row.isPrimary && !row.deletedAt)) return expected

  const scope = identifierScope(company)
  const restored = await findOneWithDecryption(em, CustomerCompanyIdentifier, {
    ...scope, isPrimary: true, deletedAt: null,
  }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
  if (!restored) return expected
  const undoneAt = new Date(logEntry.updatedAt ?? '').getTime()
  if (!Number.isFinite(undoneAt) || restored.updatedAt.getTime() > undoneAt || restored.createdAt.getTime() > undoneAt ||
      restored.type !== 'generic_tax' || restored.category !== 'tax' || restored.country !== null ||
      restored.rawValue !== taxId || restored.value !== taxId || restored.normalizationVersion !== 1 ||
      restored.verifiedAt || restored.verificationSource) {
    throw identifierConflict(translate)
  }
  return [...expected, identifierSnapshot(restored)]
}

const deleteCompanyCommand =
  {
    id: 'customers.companies.delete',
    atomicReplay: true,
    prepareSnapshotInsideTransaction: true,
    async prepare(input, ctx) {
      const id = requireId(input, 'Company id required')
      const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em')
      const snapshot = await loadCompanySnapshot(em, id, ctx, { includeRestoreDetails: true })
      if (snapshot && ctx.transactionalEm) companiesDeleteSnapshots.set(ctx.transactionalEm, snapshot)
      return snapshot ? { before: snapshot } : {}
    },
    async execute(input, ctx, replay?: CommandUndoLogEntry): Promise<CompanyDeleteResult> {
      const id = requireId(input, 'Company id required')
      const baseEm = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
      const target = await findScopedCustomerCommandTarget(baseEm, CustomerEntity, { id, kind: 'company', deletedAt: null }, {
        fields: ['id', 'tenantId', 'organizationId'],
      }, ctx)

      const { record, profile, labelAssignments, dependencies, relationshipTypes, snapshot, identifiers, contactPoints } = await companyTransaction(ctx, baseEm, async (em, eventEm) => {
        const { translate } = await resolveTranslations()
        if (target) {
          await lockCompanyHierarchy(em, { tenantId: target.tenantId, organizationId: target.organizationId }, translate)
        }
        // Lock the entity row first, before any dependent check or child
        // cleanup, so a concurrent insert of a child row (label assignment,
        // person link, deal link, direct person, etc.) serializes behind
        // this transaction instead of racing the final delete with a 409
        // FOREIGN_KEY_VIOLATION. See issue #7613.
        const entity = await findScopedCustomerCommandTarget(
          em,
          CustomerEntity,
          { id, kind: 'company', deletedAt: null },
          { fields: ['*'], lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
          ctx,
        )
        const record = assertFound(entity, 'Company not found')
        ensureTenantScope(ctx, record.tenantId)
        ensureOrganizationScope(ctx, record.organizationId)

        const dependentScope = {
          organizationId: record.organizationId,
          tenantId: record.tenantId,
        }
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'customers.company', resourceId: record.id, current: record.updatedAt, request: ctx.request ?? null,
          expected: replay ? undefined : await reviewedCompanyVersion(ctx, 'customers.company', record, 'DELETE'),
        })
        const undo = replay ? await readParentRestore<CompanyUndoPayload>(replay) : undefined
        const logged = undo?.contactPoints
        const baseline = logged && 'rows' in logged ? logged : {
          version: 1 as const, rows: [], projection: {
            email: undo?.before?.entity.primaryEmail ?? null, phone: undo?.before?.entity.primaryPhone ?? null,
          },
        }
        const verifiedRows = replay ? await assertDeleteRedoSafe(em, record, baseline) : undefined
        await assertCompanyHasNoBlockingDependents(em, record)
        await ctx.beforeTransactionalWrite?.(em, input)
        const snapshot = companiesDeleteSnapshots.get(em) ?? await loadCompanySnapshot(em, id, ctx)
        await assertContactProjectionReadable(record, 'email')
        await assertContactProjectionReadable(record, 'phone')
        const contactRows = verifiedRows ?? await snapshotParentContactPoints(em, record)
        const projection = { email: record.primaryEmail ?? null, phone: record.primaryPhone ?? null }
        const changes = await removeParentContactPoints(em, record, contactRows, contactPointGuards(em, ctx, record))
        emitContactPointEvents(eventEm, ctx, changes)
        const rows = await loadCompanyRelationshipTypeRows(em, { companyEntityId: record.id, ...dependentScope })
        const relationshipTypes = { before: rows, after: [], changed: rows.length > 0 }

        const profile = await findOneWithDecryption(em, CustomerCompanyProfile, { entity: record, tenantId: record.tenantId, organizationId: record.organizationId }, undefined, {
          tenantId: record.tenantId,
          organizationId: record.organizationId,
        })

        const expected = replay ? await expectedIdentifiersForDeleteRedo(em, record, profile, replay, translate) : undefined
        const identifiers = await removeCompanyIdentifiers(em, identifierScope(record), translate, expected)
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
        if (rows.length) await em.nativeDelete(CustomerCompanyRelationshipType, { company: record.id, ...dependentScope })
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
        return { record, profile, labelAssignments, dependencies, relationshipTypes, snapshot, identifiers, contactPoints: { version: 1 as const, rows: contactRows, projection } }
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

      await afterCompanyCommit(ctx, async (dataEngine) => {
        await emitCrudSideEffects({
          dataEngine,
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

        await emitActiveIdentifierEffects(ctx, dataEngine, identifiers, 'deleted')
        await emitQueryIndexDeleteEvents(ctx, [customerEntityIndexEntry(record)])
        await emitQueryIndexDeleteEvents(ctx, indexDeletes)
        await emitQueryIndexDeleteEvents(ctx, labelAssignmentIndexEntries(record, labelAssignments))
        await emitQueryIndexDeleteEvents(ctx, entityRoleDependencyIndexEntries(record, dependencies))
        await emitQueryIndexUpsertEvents(ctx, memberUpserts)
        await emitQueryIndexUpsertEvents(ctx, dealUpserts)
      })
      const result = { entityId: record.id, labelAssignments, ...(dependencies && { dependencies }), relationshipTypes }
      companyIdentifierSnapshots.set(result, identifiers)
      return rememberParentContactLog(result, contactPoints)
    },
    redo({ input, ctx, logEntry }): Promise<CompanyDeleteResult> {
      return deleteCompanyCommand.execute(input, ctx, logEntry)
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
          undo: encodeParentRestore({
            before,
            labelAssignments: result?.labelAssignments,
            dependencies: result?.dependencies,
            contactPoints: parentContactLog(result),
            identifiers: companyIdentifierSnapshots.get(result),
            ...(relationshipTypes ? { relationshipTypes } : {}),
          } satisfies CompanyUndoPayload),
        },
      }
    },
    undo: async ({ logEntry, ctx }) => {
      const payload = await readParentRestore<CompanyUndoPayload>(logEntry, CUSTOMER_ENTITY_UNDO_DATE_OPTIONS)
      const before = payload?.before
      if (!before) return
      ensureTenantScope(ctx, before.entity.tenantId)
      ensureOrganizationScope(ctx, before.entity.organizationId)
      const em = ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork({ flushMode: FlushMode.COMMIT })
      const logged = payload.contactPoints
      const contacts = logged && 'rows' in logged ? logged : undefined
      const rows = contacts?.rows ?? []
      const restoreSnapshot = contacts ? {
        ...before, entity: { ...before.entity, primaryEmail: contacts.projection.email, primaryPhone: contacts.projection.phone },
      } : before
      await redactRestoredNextInteractionName(em, before.entity)
      let entity!: CustomerEntity
      let profile!: CustomerCompanyProfile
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
      const restoredTypes = payload.relationshipTypes?.before ?? before.relationshipTypes
      let restoredIdentifiers: Awaited<ReturnType<typeof restoreCompanyIdentifiers>> = []

      await withAtomicFlush(em, [
        async () => {
          const restored = await stageCompanyRestore(ctx, em, restoreSnapshot, rows, payload.identifiers)
          entity = restored.entity
          profile = restored.profile
        },
        async () => {
          emitContactPointEvents(em, ctx, await restoreAbsentParentContactPoints(em, rows, entity, contactPointGuards(em, ctx, entity)))
          restoredIdentifiers = await restoreCompanyIdentifiers(
            em, identifierScope(entity), payload.identifiers, before.profile.taxId, (await resolveTranslations()).translate,
          )
        },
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
        async () => {
          restoredLabelAssignments = await restoreEntityLabelAssignments(em, entity, payload?.labelAssignments)
          await restoreCustomerDeleteDependencies(em, entity, payload?.dependencies)
        },
        ...(restoredTypes ? [() => restoreCompanyRelationshipTypes(em, entity, restoredTypes)] : []),
        async () => {
          const de = ctx.container.resolve<DataEngine>('dataEngine')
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
              transactionalEm: em,
            })
          }
          const resetValues = buildCustomFieldResetMap(before.custom, undefined)
          if (Object.keys(resetValues).length) {
            await setCompanyCustomFields(ctx, entity.id, profile.id, entity.organizationId, entity.tenantId, resetValues, em)
          }
        },
      ], { transaction: true })
      .catch(error => rethrowParentContactRestoreError(error, rows))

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

      await afterCompanyCommit(ctx, async (dataEngine) => {
        await emitCrudUndoSideEffects({
          dataEngine,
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

        await emitActiveIdentifierEffects(ctx, dataEngine, restoredIdentifiers, 'created', true)
        await emitQueryIndexUpsertEvents(ctx, [customerEntityIndexEntry(entity)])
        await emitQueryIndexUpsertEvents(ctx, childUpserts)
        await emitQueryIndexUpsertEvents(ctx, labelAssignmentIndexEntries(entity, restoredLabelAssignments))
        await emitQueryIndexUpsertEvents(ctx, entityRoleDependencyIndexEntries(entity, payload?.dependencies, { activeOnly: true }))
        await emitQueryIndexUpsertEvents(ctx, memberUpserts)
        await emitQueryIndexUpsertEvents(ctx, dealUpserts)
      })
    },
  } satisfies CommandHandler<CompanyDeleteInput, CompanyDeleteResult>

registerCommand(createCompanyCommand)
registerCommand(updateCompanyCommand)
registerCommand(deleteCompanyCommand)
