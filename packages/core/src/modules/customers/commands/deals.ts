import { z } from 'zod'
import { E } from '#generated/entities.ids.generated'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { LockMode } from '@mikro-orm/core'
import {
  parseWithCustomFields,
  setCustomFieldsIfAny,
  emitCrudSideEffects,
  emitCrudUndoSideEffects,
  requireId,
  normalizeAuthorUserId,
} from '@open-mercato/shared/lib/commands/helpers'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { getTransactionLifetime, onTransactionLifetimeComplete } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { runCrudCommandWrite } from '@open-mercato/shared/lib/commands/runCrudCommandWrite'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CustomerDeal,
  CustomerDealPersonLink,
  CustomerDealCompanyLink,
  CustomerDealStageTransition,
  CustomerDictionaryEntry,
  type CustomerEntity,
  CustomerPipeline,
  CustomerPipelineStage,
} from '../data/entities'
import { CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import {
  dealCreateSchema,
  dealReopenSchema,
  dealUpdateSchema,
  type DealCreateInput,
  type DealReopenInput,
  type DealUpdateInput,
} from '../data/validators'
import {
  commandScopeWhere,
  type CommandScopeWhere,
  ensureOrganizationBelongsToTenant,
  ensureOrganizationScope,
  ensureTenantScope,
  requireCustomerEntity,
  ensureSameScope,
  extractUndoPayload,
  ensureDictionaryEntry,
  invalidateDictionaryKindCaches,
  resolveCreatorUserId,
} from './shared'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  loadCustomFieldSnapshot,
  buildCustomFieldResetMap,
  type CustomFieldChangeSet,
} from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { CrudHttpError, badRequest, conflict, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import type { CrudIndexerConfig, CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { E } from '#generated/entities.ids.generated'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isMissingDealStageTransitionTable, warnMissingDealStageTransitionTable } from '../lib/dealStageTransitionTable'
import {
  normalizePipelineStageLabel,
  TERMINAL_PIPELINE_STAGE_LABELS,
  loadClosurePipelineStageSnapshot,
  type DealClosureOutcome,
  type PipelineStageSnapshot,
} from '../lib/closureStage'
<<<<<<< HEAD
import { canonicalDealStatus, isClosedDealStatus } from '../lib/dealStatus'
=======
import { getDealStatusAliases, type DealStatusVocabulary } from '../lib/dealStatus'
import { effectiveDealOutcome, resolveDealClosure } from '../lib/dealClosure'
import { resolveDealStatusVocabulary } from '../lib/dealStatusVocabulary'
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
import { findDefaultPipelineStage } from '../lib/dictionaryDefaults'
import { dealReopenFeatures, isDealClosedForReopen } from '../lib/dealReopen'
import { resolveEffectivePipelineStage } from '../lib/effectiveDealPipelineStage'
import { isTerminalPipelineOutcomeLabel } from '../components/detail/pipelineStageUtils'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveStageDefaultProbability } from '../lib/stageDefaultProbability'
import { requireInteractionUsersInScope } from '../lib/interactionUsers'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { decimalToString, parseDecimal, withExactAmounts } from '@open-mercato/shared/lib/decimal'
<<<<<<< HEAD
=======
import type { MoneySnapshot } from '@open-mercato/shared/lib/money'
import { DEAL_RESOURCE_KIND } from '../lib/dealLineAccess'
import { dealLineChanged } from '../lib/dealLineErrors'
import { reviewedCompanyVersion } from './companyLock'
import { dealCrudEvents, dealCrudIndexer } from './dealEffects'
import { loadDealTimelineLinks, restoreDealTimelineLinks, timelineLinkIndexEntries, type DealTimelineLinks } from './dealTimelineLinks'
import {
  hasDealLineRecords,
  loadDealLineAggregate,
  loadDealLineIndexEntries,
  removeDealLineRecords,
  restoreDealLineRecords,
  type DealLineAggregate,
} from './dealLineRecords'
import {
  NO_DEAL_LINES,
  applyDealValue,
  dealValueState,
  initialDealValue,
  loadDealLineTotals,
  restoredCalculatedValue,
  type DealLineTotals,
  type DealValueChange,
} from './dealValue'
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))

const logger = createLogger('customers')

const dealCommandOutputSchema = z.object({ dealId: z.string().uuid() })

const DEAL_ENTITY_ID = 'customers:customer_deal'
const dealCrudIndexer: CrudIndexerConfig<CustomerDeal> = {
  entityType: E.customers.customer_deal,
}

const dealCrudEvents: CrudEventsConfig = {
  module: 'customers',
  entity: 'deal',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
  }),
}

type DealStageTransitionSnapshot = {
  id: string
  pipelineId: string
  stageId: string
  stageLabel: string
  stageOrder: number
  transitionedAt: Date | string
  transitionedByUserId: string | null
}

function coerceSnapshotDate(value: Date | string | null | undefined, fieldName: string): Date | null {
  if (value === undefined || value === null) return null
  if (value instanceof Date) return value
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    throw new Error(`[internal] Invalid ${fieldName} undo snapshot date: ${value}`)
  }
  return date
}

function coerceRequiredSnapshotDate(value: Date | string, fieldName: string): Date {
  const date = coerceSnapshotDate(value, fieldName)
  if (!date) {
    throw new Error(`[internal] Missing ${fieldName} undo snapshot date`)
  }
  return date
}

async function loadPipelineStageSnapshot(
  em: EntityManager,
  pipelineStageId: string,
  tenantId: string,
  organizationId: string,
  lockMode?: LockMode,
): Promise<PipelineStageSnapshot | null> {
  const stage = await findOneWithDecryption(
    em,
    CustomerPipelineStage,
    { id: pipelineStageId, tenantId, organizationId },
    lockMode === undefined ? {} : { lockMode },
    { tenantId, organizationId },
  )
  if (!stage) return null
  return {
    id: stage.id,
    pipelineId: stage.pipelineId,
    label: stage.label,
    order: stage.order,
  }
}

async function resolveRestorablePipelineStageId(
  em: EntityManager,
  pipelineStageId: string | null,
  tenantId: string,
  organizationId: string,
): Promise<string | null> {
  if (!pipelineStageId) return null
  const stage = await loadPipelineStageSnapshot(em, pipelineStageId, tenantId, organizationId)
  return stage ? pipelineStageId : null
}

<<<<<<< HEAD
function resolveRequestedClosureOutcome(input: DealUpdateInput): DealClosureOutcome | null {
  if (input.closureOutcome === 'won' || input.closureOutcome === 'lost') {
    return input.closureOutcome
  }
  // `win` / `lost` are what the UI closure flows persist; `won` / `lost` are the
  // spellings the AI stage tool persists (`loose` before 0.7.1). Both must derive the same
  // closure outcome so every closed deal lands in the pipeline's terminal stage (#5107).
  return dealClosureOutcomeFromStatus(input.status)
=======
function outcomeConflict(message: string) {
  return new CrudHttpError(400, { error: message, code: 'DEAL_OUTCOME_CONFLICT' })
}

function stageConflictsWithOutcome(
  stage: PipelineStageSnapshot,
  outcome: DealClosureOutcome | null,
  vocabulary: DealStatusVocabulary,
): boolean {
  const label = normalizePipelineStageLabel(stage.label)
  const aliases = getDealStatusAliases(vocabulary)
  return (['won', 'lost'] as const).some((candidate) =>
    candidate !== outcome && (TERMINAL_PIPELINE_STAGE_LABELS[candidate].has(label)
      || aliases[candidate].some((alias) => normalizePipelineStageLabel(alias) === label)),
  )
}

async function emitDealClosureEvent(ctx: CommandRuntimeContext, record: CustomerDeal, outcome: DealClosureOutcome) {
  const closureEvent = outcome === 'won' ? 'customers.deal.won' : 'customers.deal.lost'
  const scope = { tenantId: record.tenantId, organizationId: record.organizationId }
  try {
    const eventBus = ctx.container.resolve<{ emitEvent(event: string, payload: unknown, options?: unknown): Promise<void> }>('eventBus')
    await eventBus?.emitEvent(closureEvent, {
      id: record.id,
      ...scope,
      ownerUserId: record.ownerUserId ?? null,
      title: record.title,
      valueAmount: record.valueAmount ?? null,
      valueCurrency: record.valueCurrency ?? null,
    }, { persistent: true, ...scope })
  } catch (error) {
    logger.warn('Deal closure event emit failed', { component: 'deals', closureEvent, error })
    reportTelemetryError(error, { module: 'customers', code: 'customers.deal_closure_event_failed' })
  }
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
}

async function resolvePipelineStageValue(
  em: EntityManager,
  label: string,
  scope: { tenantId: string; organizationId: string },
  createdDictionaryKinds: Set<string>,
): Promise<string> {
  const defaultStage = findDefaultPipelineStage(label)
  const value = defaultStage?.value ?? label
  const entry = await ensureDictionaryEntry(em, {
    ...scope,
    kind: 'pipeline_stage',
    value,
    label: defaultStage?.label ?? label,
  }, createdDictionaryKinds)
  return entry?.value ?? value
}

async function resolveLegacyPipelineStageValue(
  em: EntityManager,
  stage: string | null | undefined,
  { tenantId, organizationId }: { tenantId: string; organizationId: string },
): Promise<string | null> {
  const defaultStage = stage == null ? undefined : findDefaultPipelineStage(stage)
  if (!defaultStage) return stage ?? null
  const scope = { tenantId, organizationId }
  const entry = await findOneWithDecryption(em, CustomerDictionaryEntry, {
    ...scope,
    kind: 'pipeline_stage',
    normalizedValue: defaultStage.value,
  }, undefined, scope)
  return entry?.value ?? defaultStage.value
}

async function resolvePipelineAssignment(em: EntityManager, input: {
  tenantId: string
  organizationId: string
  pipelineId?: string | null
  pipelineStageId?: string | null
  stageSnapshot: PipelineStageSnapshot | null
}): Promise<{ pipelineId: string | null; pipelineStageId: string | null }> {
  const requestedPipelineId = input.pipelineId ?? null
  const requestedPipelineStageId = input.pipelineStageId ?? null
  const { translate } = await resolveTranslations()

  if (requestedPipelineStageId && !input.stageSnapshot) {
    throw badRequest(translate('customers.errors.pipeline_stage_not_found', 'Pipeline stage not found'))
  }

  if (
    requestedPipelineId &&
    input.stageSnapshot &&
    input.stageSnapshot.pipelineId !== requestedPipelineId
  ) {
    throw badRequest(translate('customers.errors.pipeline_stage_mismatch', 'Pipeline stage does not belong to the selected pipeline'))
  }

  const pipelineId = requestedPipelineId ?? input.stageSnapshot?.pipelineId ?? null
  if (pipelineId) {
    const pipeline = await findOneWithDecryption(
      em,
      CustomerPipeline,
      { id: pipelineId, tenantId: input.tenantId, organizationId: input.organizationId },
      {},
      { tenantId: input.tenantId, organizationId: input.organizationId },
    )
    if (!pipeline) {
      throw badRequest(translate('customers.errors.pipeline_not_found', 'Pipeline not found'))
    }
  }

  return {
    pipelineId,
    pipelineStageId: requestedPipelineStageId,
  }
}

async function upsertDealStageTransition(
  em: EntityManager,
  input: {
    deal: CustomerDeal
    pipelineId: string
    stageId: string
    stageLabel: string
    stageOrder: number
    transitionedByUserId: string | null
    transitionedAt?: Date
  },
): Promise<void> {
  let existing: CustomerDealStageTransition | null = null
  try {
    existing = await findOneWithDecryption(
      em,
      CustomerDealStageTransition,
      { deal: input.deal.id, stageId: input.stageId, deletedAt: null },
      {},
      { tenantId: input.deal.tenantId, organizationId: input.deal.organizationId },
    )
  } catch (error) {
    if (!isMissingDealStageTransitionTable(error)) {
      throw error
    }
    warnMissingDealStageTransitionTable('customers.commands.deals.upsertTransition')
    return
  }
  const transitionedAt = input.transitionedAt ?? new Date()
  if (existing) {
    existing.pipelineId = input.pipelineId
    existing.stageLabel = input.stageLabel
    existing.stageOrder = input.stageOrder
    existing.transitionedAt = transitionedAt
    existing.transitionedByUserId = input.transitionedByUserId
    existing.deletedAt = null
    existing.isActive = true
    return
  }

  const transition = em.create(CustomerDealStageTransition, {
    organizationId: input.deal.organizationId,
    tenantId: input.deal.tenantId,
    deal: input.deal,
    pipelineId: input.pipelineId,
    stageId: input.stageId,
    stageLabel: input.stageLabel,
    stageOrder: input.stageOrder,
    transitionedAt,
    transitionedByUserId: input.transitionedByUserId,
    isActive: true,
  })
  em.persist(transition)
}

async function deleteDealStageTransitions(em: EntityManager, deal: CustomerDeal): Promise<void> {
  try {
    if (em.isInTransaction?.()) {
      await em.transactional(async (stageEm) => {
        await stageEm.nativeDelete(CustomerDealStageTransition, { deal: deal.id })
      }, { clear: true })
    } else {
      await em.nativeDelete(CustomerDealStageTransition, { deal: deal.id })
    }
  } catch (error) {
    if (!isMissingDealStageTransitionTable(error)) {
      throw error
    }
    warnMissingDealStageTransitionTable('customers.commands.deals.deleteTransitions')
  }
}

function removeDeal(em: EntityManager, deal: CustomerDeal): Promise<void> {
  return withAtomicFlush(em, [async () => {
    await deleteDealStageTransitions(em, deal)
    await em.nativeDelete(CustomerDealPersonLink, { deal })
    await em.nativeDelete(CustomerDealCompanyLink, { deal })
    await em.nativeDelete(CustomFieldValue, {
      entityId: DEAL_ENTITY_ID,
      recordId: deal.id,
      $or: [{ tenantId: deal.tenantId }, { tenantId: null }],
    })
    em.remove(deal)
  }], { transaction: true })
}

async function restoreDealStageTransitions(
  em: EntityManager,
  deal: CustomerDeal,
  transitions: DealStageTransitionSnapshot[],
): Promise<void> {
  if (!transitions.length) return
  for (const transitionSnapshot of transitions) {
    const transition = em.create(CustomerDealStageTransition, {
      id: transitionSnapshot.id,
      organizationId: deal.organizationId,
      tenantId: deal.tenantId,
      deal,
      pipelineId: transitionSnapshot.pipelineId,
      stageId: transitionSnapshot.stageId,
      stageLabel: transitionSnapshot.stageLabel,
      stageOrder: transitionSnapshot.stageOrder,
      transitionedAt: coerceRequiredSnapshotDate(transitionSnapshot.transitionedAt, 'transitionedAt'),
      transitionedByUserId: transitionSnapshot.transitionedByUserId,
      isActive: true,
    })
    em.persist(transition)
  }
}

type DealSnapshot = {
  deal: {
    id: string
    organizationId: string
    tenantId: string
    title: string
    description: string | null
    status: string
    pipelineStage: string | null
    pipelineId: string | null
    pipelineStageId: string | null
    valueAmount: string | null
    valueCurrency: string | null
    probability: number | null
    expectedCloseAt: Date | string | null
    closedAt?: Date | string | null
    createdAt?: Date | string
    ownerUserId: string | null
    createdByUserId: string | null
    source: string | null
    dealType?: string | null
    closureOutcome: string | null
    lossReasonId: string | null
    lossNotes: string | null
  }
  people: string[]
  primaryPersonEntityId?: string | null
  companies: string[]
  transitions: DealStageTransitionSnapshot[]
  timelineLinks?: DealTimelineLinks
  custom?: Record<string, unknown>
}

type DealUndoPayload = {
  before?: DealSnapshot | null
  after?: DealSnapshot | null
}

type DealChangeMap = Record<string, { from: unknown; to: unknown }> & {
  custom?: CustomFieldChangeSet
}

async function loadDealSnapshot(
  em: EntityManager,
  id: string,
  scopeWhere: CommandScopeWhere = {},
): Promise<DealSnapshot | null> {
  const deal = await findOneWithDecryption(em, CustomerDeal, { id, deletedAt: null, ...scopeWhere })
  if (!deal) return null
  const decryptionScope = { tenantId: deal.tenantId ?? null, organizationId: deal.organizationId ?? null }
  const peopleLinks = await findWithDecryption(
    em,
    CustomerDealPersonLink,
    { deal: deal },
    { populate: ['person'] },
    decryptionScope,
  )
  const companyLinks = await findWithDecryption(
    em,
    CustomerDealCompanyLink,
    { deal: deal },
    { populate: ['company'] },
    decryptionScope,
  )
  const transitions = await findWithDecryption(
    em,
    CustomerDealStageTransition,
    { deal: deal.id, deletedAt: null },
    { orderBy: { stageOrder: 'ASC', transitionedAt: 'ASC' } },
    decryptionScope,
  ).catch((error: unknown) => {
    if (!isMissingDealStageTransitionTable(error)) {
      throw error
    }
    warnMissingDealStageTransitionTable('customers.commands.deals.loadSnapshot')
    return [] as CustomerDealStageTransition[]
  })
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: DEAL_ENTITY_ID,
    recordId: deal.id,
    tenantId: deal.tenantId,
    organizationId: deal.organizationId,
  })
  const primaryPerson = peopleLinks.find((link) => link.isPrimary)?.person
  return {
    deal: {
      id: deal.id,
      organizationId: deal.organizationId,
      tenantId: deal.tenantId,
      title: deal.title,
      description: deal.description ?? null,
      status: deal.status,
      pipelineStage: deal.pipelineStage ?? null,
      pipelineId: deal.pipelineId ?? null,
      pipelineStageId: deal.pipelineStageId ?? null,
      valueAmount: deal.valueAmount ?? null,
      valueCurrency: deal.valueCurrency ?? null,
      probability: deal.probability ?? null,
      expectedCloseAt: deal.expectedCloseAt ?? null,
      closedAt: deal.closedAt ?? null,
      createdAt: deal.createdAt,
      ownerUserId: deal.ownerUserId ?? null,
      createdByUserId: deal.createdByUserId ?? null,
      source: deal.source ?? null,
      dealType: deal.dealType ?? null,
      closureOutcome: deal.closureOutcome ?? null,
      lossReasonId: deal.lossReasonId ?? null,
      lossNotes: deal.lossNotes ?? null,
    },
    people: peopleLinks.map((link) =>
      typeof link.person === 'string' ? link.person : link.person.id
    ),
    primaryPersonEntityId:
      typeof primaryPerson === 'string' ? primaryPerson : primaryPerson?.id ?? null,
    companies: companyLinks.map((link) =>
      typeof link.company === 'string' ? link.company : link.company.id
    ),
    transitions: transitions.map((transition) => ({
      id: transition.id,
      pipelineId: transition.pipelineId,
      stageId: transition.stageId,
      stageLabel: transition.stageLabel,
      stageOrder: transition.stageOrder,
      transitionedAt: transition.transitionedAt,
      transitionedByUserId: transition.transitionedByUserId ?? null,
    })),
    custom,
  }
}

function toNumericString(value: number | string | null | undefined): string | null {
  const parsed = parseDecimal(value)
  return parsed ? decimalToString(parsed) : null
}

function sameLinkIdSet(next: Set<string>, current: Set<string>): boolean {
  if (next.size !== current.size) return false
  for (const id of next) {
    if (!current.has(id)) return false
  }
  return true
}

/**
 * The deal's optimistic-lock token is `customer_deals.updated_at`, and `CustomerDeal.updatedAt`
 * is declared `onUpdate`-only — it advances only when the deal entity itself enters the change
 * set. A `{ id, personIds }` or `{ id, companyIds }` payload mutates link rows exclusively, so
 * without this explicit touch the token never moves: two clients editing the same deal's links
 * from the same base version both pass the version check and the later stale whole-set payload
 * silently reinstates what the earlier one removed.
 *
 * Assigning the property is what dirties the entity; the `onUpdate` hook then supplies the
 * committed value, so the two do not fight. Same pattern as the profile-only branch in
 * `people.ts`, which touches its parent for exactly this reason.
 *
 * Callers MUST only invoke this when the links actually changed — stamping on a no-op write
 * would invalidate every other session's token on an idle save.
 *
 * ORDERING: this MUST be the last thing a sync helper does. MikroORM v7 discards a pending
 * scalar change on a managed entity when a query runs on the same EntityManager before the
 * flush (SPEC-018) — the same footgun the CRITICAL comment in `updateDealCommand` guards
 * against, and these helpers are exactly the queries it names. Touching before
 * `requireCustomerEntity` runs would silently drop the UPDATE and leave the token frozen.
 */
function touchDealLockToken(deal: CustomerDeal): void {
  deal.updatedAt = new Date()
}

async function lockDealForLinkUpdate(em: EntityManager, deal: CustomerDeal): Promise<void> {
  const scope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
  const lockedDeal = await findOneWithDecryption(
    em,
    CustomerDeal,
    { id: deal.id, deletedAt: null, ...scope },
    { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
    scope,
  )
  if (!lockedDeal) throw notFound()
}

async function changeDealLink(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  deal: CustomerDeal,
  change: NonNullable<DealUpdateInput['linkChange']>,
): Promise<void> {
  const scope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
  const entityId = change.entityId.toLowerCase()
  const feature = change.kind === 'person' ? 'customers.people.view' : 'customers.companies.view'
  const rbac = ctx.container.resolve<RbacService>('rbacService')
  const access = resolveRouteRecordReadGuard(ctx.container, {
    request: ctx.request,
    auth: ctx.auth,
    effectiveOrganizationId: deal.organizationId,
  })
  if (!ctx.auth?.sub || !(await rbac.userHasAllFeaturesWithEntityManager(em, ctx.auth.sub, [feature], scope))
    || !(await access.canRead(E.customers.customer_entity, entityId))) {
    const { translate } = await resolveTranslations()
    throw notFound(translate('customers.errors.customer_not_found'))
  }
  const customer = await requireCustomerEntity(em, entityId, scope, change.kind)
  ensureSameScope(customer, deal.organizationId, deal.tenantId)
  const existing = change.kind === 'person'
    ? await findOneWithDecryption(em, CustomerDealPersonLink, { deal, person: customer }, undefined, scope)
    : await findOneWithDecryption(em, CustomerDealCompanyLink, { deal, company: customer }, undefined, scope)
  if (change.action === 'unlink') {
    if (!existing) return
    em.remove(existing)
  } else {
    if (existing) return
    const link = change.kind === 'person'
      ? em.create(CustomerDealPersonLink, { deal, person: customer, isPrimary: false })
      : em.create(CustomerDealCompanyLink, { deal, company: customer })
    em.persist(link)
  }
  touchDealLockToken(deal)
}

async function syncDealPeople(
  em: EntityManager,
  deal: CustomerDeal,
  personIds: string[] | undefined | null,
  primaryPersonEntityId?: string | null,
  options?: { stampLockToken?: boolean }
): Promise<void> {
  // A freshly created deal has no other session holding a token to invalidate, and stamping
  // there would only make `updated_at` overtake `created_at` on every new deal with links.
  const stampLockToken = options?.stampLockToken !== false
  const requestedPrimaryId = primaryPersonEntityId?.toLowerCase() ?? primaryPersonEntityId
  if (personIds === undefined) {
    if (requestedPrimaryId === undefined) return
    const links = await em.find(CustomerDealPersonLink, { deal })
    if (requestedPrimaryId !== null && !links.some((link) => link.person.id === requestedPrimaryId)) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(400, {
        error: translate(
          'customers.errors.primaryPersonMustBeLinked',
          'Primary person must be linked to the deal',
        ),
      })
    }
    const currentPrimaryId = links.find((link) => link.isPrimary)?.person?.id ?? null
    // Nothing changed — same invariant the whole-set branch below enforces. Without this the
    // clear loop and its flush would rewrite every link row just to put the flag back on the
    // row it was already on, and would briefly leave the deal with no primary at all inside
    // the transaction. Only one row can carry the flag (partial unique index on
    // `deal_id where is_primary`), so there is no second stale flag left to clean up here.
    if (currentPrimaryId === requestedPrimaryId) return
    // Safe here: only assignments and the explicit flush below follow — no query runs
    // between this touch and the flush that persists it.
    if (stampLockToken) {
      touchDealLockToken(deal)
    }
    for (const link of links) {
      link.isPrimary = false
    }
    await em.flush()
    if (requestedPrimaryId !== null) {
      const primaryLink = links.find((link) => link.person.id === requestedPrimaryId)
      if (primaryLink) primaryLink.isPrimary = true
    }
    return
  }
  const nextPersonIds = new Set((personIds ?? []).map((personId) => personId.toLowerCase()))
  if (requestedPrimaryId !== undefined && requestedPrimaryId !== null && !nextPersonIds.has(requestedPrimaryId)) {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(400, {
      error: translate(
        'customers.errors.primaryPersonMustBeLinked',
        'Primary person must be linked to the deal',
      ),
    })
  }
  const existingLinks = await em.find(CustomerDealPersonLink, { deal })
  const currentPersonIds = new Set(existingLinks.map((link) => link.person.id))
  const currentPrimary = existingLinks.find((link) => link.isPrimary)
  const currentPrimaryId = currentPrimary?.person.id ?? null
  const retainedPrimaryId = currentPrimaryId && nextPersonIds.has(currentPrimaryId) ? currentPrimaryId : null
  const nextPrimaryId = requestedPrimaryId === undefined ? retainedPrimaryId : requestedPrimaryId
  const linksToRemove = existingLinks.filter((link) => !nextPersonIds.has(link.person.id))
  const personIdsToAdd = Array.from(nextPersonIds).filter((personId) => !currentPersonIds.has(personId))
  if (linksToRemove.length === 0 && personIdsToAdd.length === 0 && nextPrimaryId === currentPrimaryId) return

  const peopleToAdd: CustomerEntity[] = []
  for (const personId of personIdsToAdd) {
    const person = await requireCustomerEntity(em, personId, { tenantId: deal.tenantId, organizationId: deal.organizationId }, 'person', 'Person not found')
    ensureSameScope(person, deal.organizationId, deal.tenantId)
    peopleToAdd.push(person)
  }

  for (const link of linksToRemove) em.remove(link)
  if (currentPrimary && currentPrimaryId !== nextPrimaryId) {
    if (retainedPrimaryId !== null) currentPrimary.isPrimary = false
    if (nextPrimaryId !== null) await em.flush()
  }

  if (nextPrimaryId !== null && nextPrimaryId !== currentPrimaryId) {
    const nextPrimaryLink = existingLinks.find((link) => link.person.id === nextPrimaryId)
    if (nextPrimaryLink) nextPrimaryLink.isPrimary = true
  }
  for (const person of peopleToAdd) {
    const link = em.create(CustomerDealPersonLink, {
      deal,
      person,
      isPrimary: person.id === nextPrimaryId,
    })
    em.persist(link)
  }
  // Last statement on purpose — see the ORDERING note on `touchDealLockToken`.
  if (stampLockToken) touchDealLockToken(deal)
}

async function syncDealCompanies(
  em: EntityManager,
  deal: CustomerDeal,
  companyIds: string[] | undefined | null,
  options?: { stampLockToken?: boolean }
): Promise<void> {
  if (companyIds === undefined) return
  const stampLockToken = options?.stampLockToken !== false
  const unique = Array.from(new Set(companyIds ?? []))
  const existingLinks = await em.find(CustomerDealCompanyLink, { deal })
  const currentCompanyIds = new Set(existingLinks.map((link) => link.company.id))
  if (sameLinkIdSet(new Set(unique), currentCompanyIds)) return

  await em.nativeDelete(CustomerDealCompanyLink, { deal })
  for (const companyId of unique) {
    const company = await requireCustomerEntity(em, companyId, { tenantId: deal.tenantId, organizationId: deal.organizationId }, 'company', 'Company not found')
    ensureSameScope(company, deal.organizationId, deal.tenantId)
    const link = em.create(CustomerDealCompanyLink, {
      deal,
      company,
    })
    em.persist(link)
  }
  // Last statement on purpose — see the ORDERING note on `touchDealLockToken`.
  if (stampLockToken) touchDealLockToken(deal)
}

const createDealCommand: CommandHandler<DealCreateInput, { dealId: string }> = {
  id: 'customers.deals.create',
  outputSchema: dealCommandOutputSchema,
  async execute(rawInput, ctx) {
    const { parsed: parsedInput, custom } = parseWithCustomFields(dealCreateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, ['valueAmount'] as const)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
<<<<<<< HEAD
=======
    const { vocabulary } = await resolveDealStatusVocabulary(ctx.container, parsed.tenantId)
    const { translate } = await resolveTranslations()
    const closure = resolveDealClosure(null, parsed, vocabulary)
    if (!closure) throw outcomeConflict(translate('customers.errors.deal_outcome_conflict'))
    const value = initialDealValue({
      valueMode: parsed.valueMode,
      valueAmount: parsed.valueAmount === undefined ? undefined : toNumericString(parsed.valueAmountExact ?? parsed.valueAmount),
      valueCurrency: parsed.valueCurrency,
    }, translate)
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await ensureOrganizationBelongsToTenant(em, parsed)
    await requireInteractionUsersInScope(em, parsed, { ownerUserId: parsed.ownerUserId })
    const createdByUserId = resolveCreatorUserId(ctx, { tenantId: parsed.tenantId })
    const normalizedTransitionAuthorUserId = normalizeAuthorUserId(null, ctx.auth)
    let deal!: CustomerDeal
    let stageSnapshot: PipelineStageSnapshot | null = null
    let pipelineAssignment: { pipelineId: string | null; pipelineStageId: string | null } = {
      pipelineId: null,
      pipelineStageId: null,
    }
    let pipelineStageValue: string | null = null
    let stageDefaultProbability: number | null = null
    const createdDictionaryKinds = new Set<string>()
    const de = ctx.container.resolve<DataEngine>('dataEngine')
    await withAtomicFlush(em, [
      async () => {
        stageSnapshot = parsed.pipelineStageId
          ? await loadPipelineStageSnapshot(em, parsed.pipelineStageId, parsed.tenantId, parsed.organizationId)
          : closure.closureOutcome && parsed.pipelineId
            ? await loadClosurePipelineStageSnapshot(em, {
              pipelineId: parsed.pipelineId,
              closureOutcome: closure.closureOutcome,
              vocabulary,
              tenantId: parsed.tenantId,
              organizationId: parsed.organizationId,
            })
            : null
        if (stageSnapshot && closure.closureOutcome && stageConflictsWithOutcome(stageSnapshot, closure.closureOutcome, vocabulary)) {
          throw outcomeConflict(translate('customers.errors.deal_outcome_conflict'))
        }
        pipelineAssignment = await resolvePipelineAssignment(em, {
          tenantId: parsed.tenantId,
          organizationId: parsed.organizationId,
          pipelineId: parsed.pipelineId,
          pipelineStageId: stageSnapshot?.id ?? parsed.pipelineStageId,
          stageSnapshot,
        })
        pipelineStageValue = stageSnapshot
          ? await resolvePipelineStageValue(em, stageSnapshot.label, {
            tenantId: parsed.tenantId,
            organizationId: parsed.organizationId,
          }, createdDictionaryKinds)
          : await resolveLegacyPipelineStageValue(em, parsed.pipelineStage, parsed)
        stageDefaultProbability = pipelineAssignment.pipelineStageId && parsed.probability === undefined
          ? await resolveStageDefaultProbability(em, {
            stageId: pipelineAssignment.pipelineStageId,
            tenantId: parsed.tenantId,
            organizationId: parsed.organizationId,
          })
          : null
      },
      async () => {
        deal = em.create(CustomerDeal, {
          organizationId: parsed.organizationId,
          tenantId: parsed.tenantId,
          title: parsed.title,
          description: parsed.description ?? null,
<<<<<<< HEAD
          status: parsed.status ?? 'open',
=======
          status: closure.status,
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
          pipelineStage: pipelineStageValue,
          pipelineId: pipelineAssignment.pipelineId,
          pipelineStageId: pipelineAssignment.pipelineStageId,
          valueAmount: toNumericString(parsed.valueAmountExact ?? parsed.valueAmount),
          valueCurrency: parsed.valueCurrency ?? null,
          probability: parsed.probability ?? stageDefaultProbability,
          expectedCloseAt: parsed.expectedCloseAt ?? null,
          ownerUserId: parsed.ownerUserId ?? null,
          createdByUserId,
          source: parsed.source ?? null,
          dealType: parsed.dealType ?? null,
          closureOutcome: closure.closureOutcome,
          closedAt: closure.closedAt,
          lossReasonId: closure.clearLoss ? null : parsed.lossReasonId ?? null,
          lossNotes: closure.clearLoss ? null : parsed.lossNotes ?? null,
        })
        em.persist(deal)
        await em.flush()
      },
      async () => {
        const snapshot = stageSnapshot
        if (!snapshot) return
        await upsertDealStageTransition(em, {
          deal,
          pipelineId: snapshot.pipelineId,
          stageId: snapshot.id,
          stageLabel: snapshot.label,
          stageOrder: snapshot.order,
          transitionedByUserId: normalizedTransitionAuthorUserId,
        })
      },
      () => syncDealPeople(em, deal, parsed.personIds ?? [], parsed.primaryPersonEntityId, { stampLockToken: false }),
      () => syncDealCompanies(em, deal, parsed.companyIds ?? [], { stampLockToken: false }),
      () => setCustomFieldsIfAny({
        dataEngine: de,
        transactionalEm: em,
        entityId: DEAL_ENTITY_ID,
        recordId: deal.id,
        organizationId: deal.organizationId,
        tenantId: deal.tenantId,
        values: custom,
        notify: false,
      }),
    ], { transaction: true })
    await invalidateDictionaryKindCaches(ctx, { tenantId: parsed.tenantId, organizationId: parsed.organizationId }, createdDictionaryKinds)

    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: deal,
      identifiers: {
        id: deal.id,
        organizationId: deal.organizationId,
        tenantId: deal.tenantId,
      },
      indexer: dealCrudIndexer,
      events: dealCrudEvents,
    })

    if (closure.event) await emitDealClosureEvent(ctx, deal, closure.event)
    return { dealId: deal.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadDealSnapshot(em, result.dealId)
  },
  buildLog: async ({ result, ctx }) => {
    const { translate } = await resolveTranslations()
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadDealSnapshot(em, result.dealId)
    return {
      actionLabel: translate('customers.audit.deals.create', 'Create deal'),
      resourceKind: 'customers.deal',
      resourceId: result.dealId,
      tenantId: snapshot?.deal.tenantId ?? null,
      organizationId: snapshot?.deal.organizationId ?? null,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot,
        } satisfies DealUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const dealId = logEntry?.resourceId
    if (!dealId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const deal = await findOneWithDecryption(em, CustomerDeal, { id: dealId, ...commandScopeWhere(ctx) })
    if (!deal) return
    ensureTenantScope(ctx, deal.tenantId)
    ensureOrganizationScope(ctx, deal.organizationId)
    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await removeDeal(em, deal)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'deleted',
      entity: deal,
      identifiers: { id: deal.id, organizationId: deal.organizationId, tenantId: deal.tenantId },
      indexer: dealCrudIndexer,
      events: dealCrudEvents,
    })
  },
  redo: async ({ logEntry, ctx }) => {
    const after = resolveRedoSnapshot<DealSnapshot>(logEntry)
    if (!after) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for deal create' })
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const scope = { tenantId: after.deal.tenantId, organizationId: after.deal.organizationId }
    ensureTenantScope(ctx, scope.tenantId)
    ensureOrganizationScope(ctx, scope.organizationId)
    let deal = await findOneWithDecryption(em, CustomerDeal, { id: after.deal.id, ...scope }, {}, scope)
    const isNewDeal = deal === null
    if (!deal) {
      deal = em.create(CustomerDeal, {
        id: after.deal.id,
        organizationId: after.deal.organizationId,
        tenantId: after.deal.tenantId,
        title: after.deal.title,
        description: after.deal.description,
        status: after.deal.status,
        pipelineStage: await resolveLegacyPipelineStageValue(em, after.deal.pipelineStage, after.deal),
        pipelineId: after.deal.pipelineId,
        pipelineStageId: await resolveRestorablePipelineStageId(
          em,
          after.deal.pipelineStageId,
          after.deal.tenantId,
          after.deal.organizationId,
        ),
        valueAmount: after.deal.valueAmount,
        valueCurrency: after.deal.valueCurrency,
        probability: after.deal.probability,
        expectedCloseAt: coerceSnapshotDate(after.deal.expectedCloseAt, 'expectedCloseAt'),
        closedAt: coerceSnapshotDate(after.deal.closedAt, 'closedAt'),
        ...(after.deal.createdAt ? { createdAt: coerceRequiredSnapshotDate(after.deal.createdAt, 'createdAt') } : {}),
        ownerUserId: after.deal.ownerUserId,
        createdByUserId: after.deal.createdByUserId ?? null,
        source: after.deal.source,
        dealType: after.deal.dealType ?? null,
        closureOutcome: after.deal.closureOutcome,
        lossReasonId: after.deal.lossReasonId,
        lossNotes: after.deal.lossNotes,
      })
      em.persist(deal)
    }
    const restoredDeal = deal
    await withAtomicFlush(em, [
      async () => {
        if (!isNewDeal) await lockDealForLinkUpdate(em, restoredDeal)
        await syncDealPeople(em, restoredDeal, after.people, after.primaryPersonEntityId)
      },
      () => syncDealCompanies(em, restoredDeal, after.companies),
      () => deleteDealStageTransitions(em, restoredDeal),
      () => restoreDealStageTransitions(em, restoredDeal, after.transitions),
    ], { transaction: true })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: restoredDeal,
      identifiers: {
        id: restoredDeal.id,
        organizationId: restoredDeal.organizationId,
        tenantId: restoredDeal.tenantId,
      },
      indexer: dealCrudIndexer,
      events: dealCrudEvents,
    })

    const restoreValues = buildCustomFieldResetMap(after.custom, undefined)
    if (Object.keys(restoreValues).length) {
      await setCustomFieldsIfAny({
        dataEngine: de,
        entityId: DEAL_ENTITY_ID,
        recordId: restoredDeal.id,
        organizationId: restoredDeal.organizationId,
        tenantId: restoredDeal.tenantId,
        values: restoreValues,
        notify: false,
      })
    }

    return { dealId: restoredDeal.id }
  },
}

async function ensureReopenAccess(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  deal: CustomerDeal,
): Promise<void> {
  const rbac = ctx.container.resolve<RbacService>('rbacService')
  const scope = { tenantId: deal.tenantId, organizationId: deal.organizationId }
  if (ctx.auth?.sub && await rbac.userHasAllFeaturesWithEntityManager(em, ctx.auth.sub, dealReopenFeatures, scope)) return
  const { translate } = await resolveTranslations()
  throw forbidden(translate('customers.errors.access_denied', 'Access denied'))
}

const updateDealCommand = {
  id: 'customers.deals.update',
  outputSchema: dealCommandOutputSchema,
  async prepare(rawInput, ctx) {
    const { parsed } = parseWithCustomFields(dealUpdateSchema, rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadDealSnapshot(em, parsed.id, commandScopeWhere(ctx))
    return snapshot ? { before: snapshot } : {}
  },
  async execute(rawInput, ctx, reopen?: DealReopenInput) {
    const { parsed: parsedInput, custom } = parseWithCustomFields(dealUpdateSchema, rawInput)
    const parsed = withExactAmounts(parsedInput, rawInput, ['valueAmount'] as const)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const deal = await findOneWithDecryption(em, CustomerDeal, { id: parsed.id, deletedAt: null, ...commandScopeWhere(ctx) })
    if (!deal) throw notFound('Deal not found')
    let record = deal
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)

<<<<<<< HEAD
    let previousStatus = record.status
=======
    const { vocabulary } = await resolveDealStatusVocabulary(ctx.container, record.tenantId)
    const { translate } = await resolveTranslations()
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
    let previousPipelineStageId = record.pipelineStageId ?? null
    const normalizedTransitionAuthorUserId = normalizeAuthorUserId(null, ctx.auth)

    let nextStageSnapshot: PipelineStageSnapshot | null = null
    let nextPipelineAssignment: { pipelineId: string | null; pipelineStageId: string | null } = {
      pipelineId: record.pipelineId ?? null,
      pipelineStageId: record.pipelineStageId ?? null,
    }
    let nextPipelineStageValue: string | null = null
    let requestedPipelineStageValue: string | null | undefined
    let pipelineStageAssignmentChanged = false
    let stageDefaultProbability: number | null = null
<<<<<<< HEAD
    let requestedClosureOutcome: DealClosureOutcome | null = null
=======
    let closure: ReturnType<typeof resolveDealClosure> = null
    let closureEvent: DealClosureOutcome | null = null
    const changesClosure = parsed.status !== undefined || parsed.closureOutcome !== undefined
    const { valueMode, valueCurrency } = parsed
    const valueAmount = parsed.valueAmount === undefined ? undefined : toNumericString(parsed.valueAmountExact ?? parsed.valueAmount)
    const changesValue = valueMode !== undefined || valueAmount !== undefined || valueCurrency !== undefined
    let lineTotals: DealLineTotals = NO_DEAL_LINES
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
    const createdDictionaryKinds = new Set<string>()

    const de = ctx.container.resolve<DataEngine>('dataEngine')
    await runCrudCommandWrite({
      ctx,
      dataEngine: de,
      em,
      entityId: DEAL_ENTITY_ID,
      action: 'updated',
      scope: { tenantId: record.tenantId, organizationId: record.organizationId },
      events: dealCrudEvents,
      indexer: dealCrudIndexer,
      sideEffect: () => ({
        entity: record,
        identifiers: {
          id: record.id,
          organizationId: record.organizationId,
          tenantId: record.tenantId,
        },
      }),
      phases: [
        async () => {
          let reopenPipelineId: string | null = null
<<<<<<< HEAD
          requestedClosureOutcome = resolveRequestedClosureOutcome(parsed)
          if (reopen || parsed.status !== undefined || parsed.closureOutcome !== undefined) {
=======
          if (reopen || changesValue || parsed.linkChange || changesClosure || parsed.pipelineStageId !== undefined) {
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
            const { translate } = await resolveTranslations()
            const scope = { tenantId: record.tenantId, organizationId: record.organizationId }
            const current = await findOneWithDecryption(em, CustomerDeal, {
              id: parsed.id,
              deletedAt: null,
              ...scope,
            }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
            if (!current) throw notFound(translate('customers.deals.reopen.notFound', 'Deal not found.'))
            record = current
            if (changesClosure) {
              closure = resolveDealClosure(record, parsed, vocabulary, { reopen: !!reopen })
              if (!closure) throw outcomeConflict(translate('customers.errors.deal_outcome_conflict'))
              closureEvent = closure.event
            }
            if (!reopen) {
<<<<<<< HEAD
              if (isDealClosedForReopen(record)) {
                const nextStatus = parsed.status ?? record.status
                const clearsOutcome = parsed.status !== undefined
                  && !requestedClosureOutcome
                  && !isClosedDealStatus(canonicalDealStatus(parsed.status))
                const nextOutcome = parsed.closureOutcome !== undefined
                  ? parsed.closureOutcome
                  : requestedClosureOutcome && parsed.pipelineStageId === undefined
                    ? requestedClosureOutcome
                    : clearsOutcome ? null : record.closureOutcome
                if (!isDealClosedForReopen({ status: nextStatus, closureOutcome: nextOutcome })) {
                  await ensureReopenAccess(ctx, em, record)
                }
              }
=======
              if (closure?.reopens) await ensureReopenAccess(ctx, em, record)
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
              await enforceCommandOptimisticLockWithGuards(ctx.container, {
                resourceKind: 'customers.deal',
                resourceId: record.id,
                current: record.updatedAt,
                request: ctx.request ?? null,
              })
            }
<<<<<<< HEAD
            previousStatus = record.status
=======
            if (changesValue) lineTotals = await loadDealLineTotals(em, record)
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
            previousPipelineStageId = record.pipelineStageId ?? null
          }
          if (reopen) {
            const { translate } = await resolveTranslations()
            const scope = { tenantId: record.tenantId, organizationId: record.organizationId }
            await ensureReopenAccess(ctx, em, record)
            await enforceCommandOptimisticLockWithGuards(ctx.container, {
              resourceKind: 'customers.deal',
              resourceId: record.id,
              current: record.updatedAt,
              request: ctx.request ?? null,
            })
            if (!isDealClosedForReopen(record)) {
              throw conflict(translate('customers.deals.reopen.alreadyOpen', 'The deal is already open.'))
            }
            reopenPipelineId = record.pipelineId ?? (await resolveEffectivePipelineStage(em, record, scope))?.pipelineId ?? null
            if (Boolean(reopenPipelineId) !== Boolean(reopen.pipelineStageId)) {
              throw badRequest(translate('customers.deals.reopen.invalidStage', 'Choose an open stage in this deal’s pipeline.'))
            }
            previousPipelineStageId = record.pipelineStageId ?? null
            await ctx.beforeTransactionalWrite?.(em, reopen)
          }

          if (parsed.ownerUserId && parsed.ownerUserId !== record.ownerUserId) {
            await requireInteractionUsersInScope(em, record, { ownerUserId: parsed.ownerUserId })
          }

          const requestedPipelineId = reopen
            ? reopenPipelineId
            : parsed.pipelineId !== undefined ? parsed.pipelineId ?? null : record.pipelineId ?? null
          const requestedClosureOutcome = closure?.closureOutcome
          const echoedStage = parsed.pipelineStageId === previousPipelineStageId && requestedPipelineId === record.pipelineId
          const closureStageSnapshot =
            (parsed.pipelineStageId === undefined || echoedStage) && requestedClosureOutcome
              ? await loadClosurePipelineStageSnapshot(em, {
                pipelineId: requestedPipelineId,
                closureOutcome: requestedClosureOutcome,
                tenantId: record.tenantId,
                organizationId: record.organizationId,
              })
              : null
          pipelineStageAssignmentChanged =
            reopen !== undefined || parsed.pipelineStageId !== undefined || closureStageSnapshot !== null
          const pipelineAssignmentChanged =
            parsed.pipelineId !== undefined || pipelineStageAssignmentChanged
          const requestedPipelineStageId = reopen
            ? reopen.pipelineStageId
            : closureStageSnapshot?.id ?? (parsed.pipelineStageId !== undefined ? parsed.pipelineStageId : record.pipelineStageId ?? null)

          const stageLock = reopen || parsed.pipelineStageId ? LockMode.PESSIMISTIC_READ : undefined
          nextStageSnapshot = closureStageSnapshot ?? (
            requestedPipelineStageId && (pipelineAssignmentChanged || !record.pipelineStage)
              ? await loadPipelineStageSnapshot(em, requestedPipelineStageId, record.tenantId, record.organizationId, stageLock)
              : null
          )
          if (reopen && nextStageSnapshot && isTerminalPipelineOutcomeLabel(nextStageSnapshot.label)) {
            const { translate } = await resolveTranslations()
            throw badRequest(translate('customers.deals.reopen.invalidStage', 'Choose an open stage in this deal’s pipeline.'))
          }
          if (nextStageSnapshot && !reopen) {
            const outcome = closure ? closure.closureOutcome : effectiveDealOutcome(record, vocabulary)
            const movesClosedDeal = outcome !== null && parsed.pipelineStageId !== undefined && !echoedStage
            if ((changesClosure || movesClosedDeal) && stageConflictsWithOutcome(nextStageSnapshot, outcome, vocabulary)) {
              throw outcomeConflict(translate('customers.errors.deal_outcome_conflict'))
            }
          }
          if (pipelineAssignmentChanged) {
            nextPipelineAssignment = await resolvePipelineAssignment(em, {
              tenantId: record.tenantId,
              organizationId: record.organizationId,
              pipelineId: requestedPipelineId,
              pipelineStageId: requestedPipelineStageId,
              stageSnapshot: nextStageSnapshot,
            })
          }
          nextPipelineStageValue = nextStageSnapshot
            ? await resolvePipelineStageValue(em, nextStageSnapshot.label, {
              tenantId: record.tenantId,
              organizationId: record.organizationId,
            }, createdDictionaryKinds)
            : null
          if (parsed.pipelineStage !== undefined) {
            requestedPipelineStageValue = await resolveLegacyPipelineStageValue(em, parsed.pipelineStage, record)
          }
          const enteredStageId =
            pipelineStageAssignmentChanged && nextPipelineAssignment.pipelineStageId !== previousPipelineStageId
              ? nextPipelineAssignment.pipelineStageId
              : null
          stageDefaultProbability = enteredStageId && parsed.probability === undefined
            ? await resolveStageDefaultProbability(em, {
              stageId: enteredStageId,
              tenantId: record.tenantId,
              organizationId: record.organizationId,
            })
            : null
        },
        () => {
          if (parsed.title !== undefined) record.title = parsed.title
          if (parsed.description !== undefined) record.description = parsed.description ?? null
<<<<<<< HEAD
          if (parsed.status !== undefined) record.status = parsed.status ?? record.status
=======
          if (closure) {
            record.status = closure.status
            record.closureOutcome = closure.closureOutcome
            record.closedAt = closure.closedAt
          }
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
          if (requestedPipelineStageValue !== undefined) record.pipelineStage = requestedPipelineStageValue
          if (reopen || parsed.pipelineId !== undefined || (pipelineStageAssignmentChanged && nextStageSnapshot)) {
            record.pipelineId = nextPipelineAssignment.pipelineId
          }
          if (pipelineStageAssignmentChanged) record.pipelineStageId = nextPipelineAssignment.pipelineStageId

          if (nextPipelineStageValue && (pipelineStageAssignmentChanged || !record.pipelineStage)) {
            record.pipelineStage = nextPipelineStageValue
          }

          if (parsed.valueAmount !== undefined) record.valueAmount = toNumericString(parsed.valueAmountExact ?? parsed.valueAmount)
          if (parsed.valueCurrency !== undefined) record.valueCurrency = parsed.valueCurrency ?? null
          if (parsed.probability !== undefined) record.probability = parsed.probability ?? null
          else if (stageDefaultProbability !== null) record.probability = stageDefaultProbability
          if (parsed.expectedCloseAt !== undefined) record.expectedCloseAt = parsed.expectedCloseAt ?? null
          if (parsed.ownerUserId !== undefined) record.ownerUserId = parsed.ownerUserId ?? null
          if (parsed.source !== undefined) record.source = parsed.source ?? null
          if (parsed.dealType !== undefined) record.dealType = parsed.dealType ?? null
<<<<<<< HEAD
          if (parsed.closureOutcome !== undefined) record.closureOutcome = parsed.closureOutcome ?? null
          // Derive the outcome only when the status spelling alone drives the closure —
          // the same condition that triggers the terminal-stage move below — so an
          // explicit non-terminal pipelineStageId never produces a half-closed state.
          else if (requestedClosureOutcome && parsed.pipelineStageId === undefined) {
            record.closureOutcome = requestedClosureOutcome
          } else if (
            parsed.status !== undefined &&
            !requestedClosureOutcome &&
            // `closed` is a seeded dictionary status: saving it is not a reopen, so only
            // a genuinely non-closed status clears stored closure state — and only when
            // the deal actually carries any (a no-op status echo must not wipe loss data).
            // Canonicalize first: `dealClosureOutcomeFromStatus` above already matches
            // case-insensitively, so matching `closed` exactly would let `Closed` through
            // this guard and null the operator's loss notes.
            !isClosedDealStatus(canonicalDealStatus(parsed.status)) &&
            record.closureOutcome !== null
          ) {
            record.closureOutcome = null
            if (parsed.lossReasonId === undefined) record.lossReasonId = null
            if (parsed.lossNotes === undefined) record.lossNotes = null
          }
          if (parsed.lossReasonId !== undefined) record.lossReasonId = parsed.lossReasonId ?? null
          if (parsed.lossNotes !== undefined) record.lossNotes = parsed.lossNotes ?? null
          if (reopen) {
            record.closureOutcome = null
=======
          if (closure?.clearLoss) {
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
            record.lossReasonId = null
            record.lossNotes = null
          } else {
            if (parsed.lossReasonId !== undefined) record.lossReasonId = parsed.lossReasonId ?? null
            if (parsed.lossNotes !== undefined) record.lossNotes = parsed.lossNotes ?? null
          }
          if (reopen && !nextStageSnapshot) record.pipelineStage = null
        },
        async () => {
          // CRITICAL: persist the scalar mutations above before any further `em.findOne` / sync
          // helpers run inside this transaction. MikroORM v7's identity-map silently discards
          // pending scalar changes on `record` if a query (such as the stage-transition lookup
          // inside `upsertDealStageTransition`, or the linked-entity finds inside
          // `syncDealPeople` / `syncDealCompanies`) executes on the same `EntityManager`
          // before we explicitly flush. Without this flush, the entire kanban drag-and-drop
          // returns 200 OK but never actually updates `customer_deals` rows — the card
          // snaps back to its source lane on the next refetch (see SPEC-018).
          await em.flush()
        },
        async () => {
          const snapshot = nextStageSnapshot
          if (!snapshot) return
          const shouldRecord =
            pipelineStageAssignmentChanged &&
            nextPipelineAssignment.pipelineStageId !== null &&
            nextPipelineAssignment.pipelineStageId !== previousPipelineStageId
          if (!shouldRecord) return
          await upsertDealStageTransition(em, {
            deal: record,
            pipelineId: snapshot.pipelineId,
            stageId: snapshot.id,
            stageLabel: snapshot.label,
            stageOrder: snapshot.order,
            transitionedByUserId: normalizedTransitionAuthorUserId,
          })
        },
        async () => {
          if (parsed.linkChange) {
            if (parsed.personIds !== undefined || parsed.primaryPersonEntityId !== undefined || parsed.companyIds !== undefined) {
              throw badRequest(translate('errors.invalid_input', 'Invalid input'))
            }
            return changeDealLink(ctx, em, record, parsed.linkChange)
          }
          if (parsed.personIds !== undefined || parsed.primaryPersonEntityId !== undefined || parsed.companyIds !== undefined) {
            await lockDealForLinkUpdate(em, record)
          }
          await syncDealPeople(em, record, parsed.personIds, parsed.primaryPersonEntityId)
        },
        () => syncDealCompanies(em, record, parsed.companyIds),
        () => setCustomFieldsIfAny({
          dataEngine: de,
          transactionalEm: em,
          entityId: DEAL_ENTITY_ID,
          recordId: record.id,
          organizationId: record.organizationId,
          tenantId: record.tenantId,
          values: custom,
        }),
      ],
    })
    await invalidateDictionaryKindCaches(ctx, record, createdDictionaryKinds)

<<<<<<< HEAD
    // Emit a lifecycle event for deal won/lost status changes; the notifications
    // subscriber translates these into recipient notifications. Tenant/organization
    // scope MUST travel in the emit options, not only in the payload: both delivery
    // paths build the subscriber context from `options` alone, so wildcard
    // subscribers (workflow event triggers, business-rules triggers) drop a
    // null-scoped event before trigger matching.
    const newStatus = record.status
    // `loose` stays mapped here for deals written before the 0.7.1 rename.
    const normalizedStatus = newStatus === 'win' ? 'won' : newStatus === 'loose' ? 'lost' : newStatus
    if (previousStatus !== newStatus && (normalizedStatus === 'won' || normalizedStatus === 'lost')) {
      const closureEvent = normalizedStatus === 'won' ? 'customers.deal.won' : 'customers.deal.lost'
      try {
        const eventBus = ctx.container.resolve('eventBus') as { emitEvent(event: string, payload: unknown, options?: unknown): Promise<void> } | undefined
        if (eventBus) {
          await eventBus.emitEvent(
            closureEvent,
            {
              id: record.id,
              tenantId: record.tenantId,
              organizationId: record.organizationId,
              ownerUserId: record.ownerUserId ?? null,
              title: record.title,
              valueAmount: record.valueAmount ?? null,
              valueCurrency: record.valueCurrency ?? null,
            },
            {
              persistent: true,
              tenantId: record.tenantId,
              organizationId: record.organizationId,
            },
          )
        }
      } catch (err) {
        logger.warn('Deal closure event emit failed', { component: 'deals.update', closureEvent, err })
      }
    }

=======
    if (closureEvent) await emitDealClosureEvent(ctx, record, closureEvent)
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
    return { dealId: record.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadDealSnapshot(em, result.dealId)
  },
  buildLog: async ({ result, snapshots, ctx }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as DealSnapshot | undefined
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const afterSnapshot = await loadDealSnapshot(em, result.dealId)
    return {
      actionLabel: translate('customers.audit.deals.update', 'Update deal'),
      resourceKind: 'customers.deal',
      resourceId: before.deal.id,
      tenantId: before.deal.tenantId,
      organizationId: before.deal.organizationId,
      snapshotBefore: before,
      snapshotAfter: afterSnapshot ?? null,
      payload: {
        undo: {
          before,
          after: afterSnapshot ?? null,
        } satisfies DealUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<DealUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    ensureTenantScope(ctx, before.deal.tenantId)
    ensureOrganizationScope(ctx, before.deal.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const normalizedTransitionAuthorUserId = normalizeAuthorUserId(null, ctx.auth)
    const revertedStageSnapshot = before.deal.pipelineStageId
      ? await loadPipelineStageSnapshot(em, before.deal.pipelineStageId, before.deal.tenantId, before.deal.organizationId)
      : null
    const restoredPipelineStageId = revertedStageSnapshot ? before.deal.pipelineStageId : null
    const restoredPipelineStageValue = await resolveLegacyPipelineStageValue(em, before.deal.pipelineStage, before.deal)
    const scope = { tenantId: before.deal.tenantId, organizationId: before.deal.organizationId }
    const existingDeal = await findOneWithDecryption(em, CustomerDeal, { id: before.deal.id, ...scope })
    const isNewDeal = existingDeal === null
    let deal: CustomerDeal
    if (!existingDeal) {
      deal = em.create(CustomerDeal, {
        id: before.deal.id,
        organizationId: before.deal.organizationId,
        tenantId: before.deal.tenantId,
        title: before.deal.title,
        description: before.deal.description,
        status: before.deal.status,
        pipelineStage: restoredPipelineStageValue,
        pipelineId: before.deal.pipelineId,
        pipelineStageId: restoredPipelineStageId,
        valueAmount: before.deal.valueAmount,
        valueCurrency: before.deal.valueCurrency,
        probability: before.deal.probability,
        expectedCloseAt: coerceSnapshotDate(before.deal.expectedCloseAt, 'expectedCloseAt'),
        closedAt: coerceSnapshotDate(before.deal.closedAt, 'closedAt'),
        ...(before.deal.createdAt ? { createdAt: coerceRequiredSnapshotDate(before.deal.createdAt, 'createdAt') } : {}),
        ownerUserId: before.deal.ownerUserId,
        createdByUserId: before.deal.createdByUserId ?? null,
        source: before.deal.source,
        dealType: before.deal.dealType ?? null,
        closureOutcome: before.deal.closureOutcome,
        lossReasonId: before.deal.lossReasonId,
        lossNotes: before.deal.lossNotes,
      })
      em.persist(deal)
    } else {
      deal = existingDeal
    }
    const existingTransition = before.deal.pipelineStageId
      ? before.transitions.find((transition) => transition.stageId === before.deal.pipelineStageId) ?? null
      : null
    const shouldRecordRevertTransition =
      before.deal.pipelineStageId !== (payload?.after?.deal.pipelineStageId ?? null) &&
      !!restoredPipelineStageId &&
      !!(revertedStageSnapshot?.pipelineId ?? before.deal.pipelineId ?? existingTransition?.pipelineId) &&
      !!(revertedStageSnapshot?.label ?? before.deal.pipelineStage ?? existingTransition?.stageLabel)

    await withAtomicFlush(em, [
      async () => {
        if (isNewDeal) return
        const current = await findOneWithDecryption(em, CustomerDeal, {
          id: before.deal.id,
          ...scope,
        }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, scope)
        if (!current) {
          const { translate } = await resolveTranslations()
          throw notFound(translate('customers.deals.reopen.notFound', 'Deal not found.'))
        }
        deal = current
        if (isDealClosedForReopen(deal) && !isDealClosedForReopen(before.deal)) {
          await ensureReopenAccess(ctx, em, deal)
        }
      },
      () => {
        deal.title = before.deal.title
        deal.description = before.deal.description
        if (
          before.deal.closedAt !== undefined
          || isDealClosedForReopen(deal, vocabulary) !== isDealClosedForReopen(before.deal, vocabulary)
          || effectiveDealOutcome(deal, vocabulary) !== effectiveDealOutcome(before.deal, vocabulary)
        ) {
          deal.closedAt = coerceSnapshotDate(before.deal.closedAt, 'closedAt')
        }
        deal.status = before.deal.status
        deal.pipelineStage = restoredPipelineStageValue
        deal.pipelineId = before.deal.pipelineId
        deal.pipelineStageId = restoredPipelineStageId
        deal.valueAmount = before.deal.valueAmount
        deal.valueCurrency = before.deal.valueCurrency
        deal.probability = before.deal.probability
        deal.expectedCloseAt = coerceSnapshotDate(before.deal.expectedCloseAt, 'expectedCloseAt')
        deal.ownerUserId = before.deal.ownerUserId
        deal.source = before.deal.source
        if (before.deal.dealType !== undefined) deal.dealType = before.deal.dealType ?? null
        deal.closureOutcome = before.deal.closureOutcome
        deal.lossReasonId = before.deal.lossReasonId
        deal.lossNotes = before.deal.lossNotes
      },
      async () => {
        // Mirror of the fix applied to the forward `execute` path: persist the scalar
        // mutations on `deal` before any further `em.findOne` (the transition lookup
        // inside `upsertDealStageTransition`) or sync-helper queries run on the same EM.
        // MikroORM v7 silently discards the pending scalar changes if we don't flush here
        // (see SPEC-018), which would make an undo of a kanban stage move silently no-op.
        await em.flush()
      },
      async () => {
        if (!shouldRecordRevertTransition || !restoredPipelineStageId) return
        const pipelineId = revertedStageSnapshot?.pipelineId ?? before.deal.pipelineId ?? existingTransition?.pipelineId
        const stageLabel = revertedStageSnapshot?.label ?? before.deal.pipelineStage ?? existingTransition?.stageLabel
        if (!pipelineId || !stageLabel) return
        await upsertDealStageTransition(em, {
          deal,
          pipelineId,
          stageId: restoredPipelineStageId,
          stageLabel,
          stageOrder: revertedStageSnapshot?.order ?? existingTransition?.stageOrder ?? 0,
          transitionedByUserId: normalizedTransitionAuthorUserId,
        })
      },
      async () => {
        if (!isNewDeal) await lockDealForLinkUpdate(em, deal)
        await syncDealPeople(em, deal, before.people, before.primaryPersonEntityId)
      },
      () => syncDealCompanies(em, deal, before.companies),
    ], { transaction: true })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: deal,
      identifiers: {
        id: deal.id,
        organizationId: deal.organizationId,
        tenantId: deal.tenantId,
      },
      indexer: dealCrudIndexer,
      events: dealCrudEvents,
    })

    const resetValues = buildCustomFieldResetMap(before.custom, payload?.after?.custom)
    if (Object.keys(resetValues).length) {
      await setCustomFieldsIfAny({
        dataEngine: de,
        entityId: DEAL_ENTITY_ID,
        recordId: deal.id,
        organizationId: deal.organizationId,
        tenantId: deal.tenantId,
        values: resetValues,
        notify: false,
      })
    }
  },
} satisfies CommandHandler<DealUpdateInput | DealReopenInput, { dealId: string }>

const reopenDealCommand: CommandHandler<DealReopenInput, { dealId: string }> = {
  ...updateDealCommand,
  id: 'customers.deals.reopen',
  prepareSnapshotInsideTransaction: true,
  async prepare(input, ctx) {
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const snapshot = await loadDealSnapshot(em, input.id, commandScopeWhere(ctx))
    return snapshot ? { before: snapshot } : {}
  },
  execute(rawInput, ctx) {
    const input = dealReopenSchema.parse(rawInput)
    return updateDealCommand.execute({ id: input.id, status: 'open' }, ctx, input)
  },
}

const deleteDealCommand: CommandHandler<{ body?: Record<string, unknown>; query?: Record<string, unknown> }, { dealId: string }> =
  {
    id: 'customers.deals.delete',
    async prepare(input, ctx) {
      const id = requireId(input, 'Deal id required')
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const snapshot = await loadDealSnapshot(em, id, commandScopeWhere(ctx))
<<<<<<< HEAD
      return snapshot ? { before: snapshot } : {}
=======
      if (!snapshot) return {}
      const timelineLinks = await loadDealTimelineLinks(em, snapshot.deal)
      if (getTransactionLifetime(em)) {
        onTransactionLifetimeComplete(em, async (outcome) => {
          if (outcome === 'committed') await emitQueryIndexUpsertEvents(ctx, timelineLinkIndexEntries(snapshot.deal, timelineLinks))
        })
      }
      return { before: { ...snapshot, timelineLinks, ...await loadDealLineAggregate(em, snapshot.deal) } }
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
    },
    async execute(input, ctx) {
      const id = requireId(input, 'Deal id required')
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const deal = await findOneWithDecryption(em, CustomerDeal, { id, deletedAt: null, ...commandScopeWhere(ctx) })
      const record = deal ?? null
      if (!record) throw notFound('Deal not found')
      ensureTenantScope(ctx, record.tenantId)
      ensureOrganizationScope(ctx, record.organizationId)
      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      await removeDeal(em, record)
      await emitCrudSideEffects({
        dataEngine: de,
        action: 'deleted',
        entity: record,
        identifiers: {
          id: record.id,
          organizationId: record.organizationId,
          tenantId: record.tenantId,
        },
        indexer: dealCrudIndexer,
        events: dealCrudEvents,
      })
      return { dealId: record.id }
    },
    buildLog: async ({ snapshots }) => {
      const before = snapshots.before as DealSnapshot | undefined
      if (!before) return null
      const { translate } = await resolveTranslations()
<<<<<<< HEAD
=======
      const { lines: _lines, lineReceipts: _lineReceipts, timelineLinks: _timelineLinks, ...snapshotBefore } = before
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
      return {
        actionLabel: translate('customers.audit.deals.delete', 'Delete deal'),
        resourceKind: 'customers.deal',
        resourceId: before.deal.id,
        tenantId: before.deal.tenantId,
        organizationId: before.deal.organizationId,
        snapshotBefore: before,
        payload: {
          undo: {
            before,
          } satisfies DealUndoPayload,
        },
      }
    },
    undo: async ({ logEntry, ctx }) => {
      const payload = extractUndoPayload<DealUndoPayload>(logEntry)
      const before = payload?.before
      if (!before) return
      const { id, tenantId, organizationId } = before.deal
      ensureTenantScope(ctx, tenantId)
      ensureOrganizationScope(ctx, organizationId)
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      const resetValues = buildCustomFieldResetMap(before.custom, undefined)
      let deal!: CustomerDeal
<<<<<<< HEAD
=======
      let restoresLines = false
      let restoredLinks: QueryIndexEventEntry[] = []
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
      await withAtomicFlush(em, [
        async () => {
          const existing = await findOneWithDecryption(em, CustomerDeal, { id, tenantId, organizationId })
          if (existing) {
            await lockDealForLinkUpdate(em, existing)
            deal = existing
            return
          }
          deal = em.create(CustomerDeal, {
            id,
            tenantId,
            organizationId,
            title: before.deal.title,
            description: before.deal.description,
            status: before.deal.status,
            pipelineStage: await resolveLegacyPipelineStageValue(em, before.deal.pipelineStage, before.deal),
            pipelineId: before.deal.pipelineId,
            pipelineStageId: await resolveRestorablePipelineStageId(em, before.deal.pipelineStageId, tenantId, organizationId),
            valueAmount: before.deal.valueAmount,
            valueCurrency: before.deal.valueCurrency,
            probability: before.deal.probability,
            expectedCloseAt: coerceSnapshotDate(before.deal.expectedCloseAt, 'expectedCloseAt'),
            closedAt: coerceSnapshotDate(before.deal.closedAt, 'closedAt'),
            ...(before.deal.createdAt ? { createdAt: coerceRequiredSnapshotDate(before.deal.createdAt, 'createdAt') } : {}),
            ownerUserId: before.deal.ownerUserId,
            createdByUserId: before.deal.createdByUserId ?? null,
            source: before.deal.source,
            dealType: before.deal.dealType ?? null,
            closureOutcome: before.deal.closureOutcome,
            lossReasonId: before.deal.lossReasonId,
            lossNotes: before.deal.lossNotes,
          })
          em.persist(deal)
        },
        () => syncDealPeople(em, deal, before.people, before.primaryPersonEntityId),
        () => syncDealCompanies(em, deal, before.companies),
        () => deleteDealStageTransitions(em, deal),
        () => restoreDealStageTransitions(em, deal, before.transitions),
        async () => {
          if (before.timelineLinks) restoredLinks = await restoreDealTimelineLinks(em, deal, before.timelineLinks)
        },
        () => setCustomFieldsIfAny({
          dataEngine: de,
          transactionalEm: em,
          entityId: DEAL_ENTITY_ID,
          recordId: deal.id,
          organizationId: deal.organizationId,
          tenantId: deal.tenantId,
          values: resetValues,
          notify: false,
        }),
      ], { transaction: true })

      await emitCrudUndoSideEffects({
        dataEngine: de,
        action: 'created',
        entity: deal,
        identifiers: {
          id: deal.id,
          organizationId: deal.organizationId,
          tenantId: deal.tenantId,
        },
        indexer: dealCrudIndexer,
        events: dealCrudEvents,
      })
<<<<<<< HEAD
=======
      if (restoresLines) restoredLinks.push(...await loadDealLineIndexEntries(em, deal))
      await emitQueryIndexUpsertEvents(ctx, restoredLinks)
>>>>>>> 9ed97d9330 (fix(customers): preserve CRM links, deal history, calendar events and quote recipients (#14379))
    },
  }

registerCommand(createDealCommand)
registerCommand(updateDealCommand)
registerCommand(reopenDealCommand)
registerCommand(deleteDealCommand)
