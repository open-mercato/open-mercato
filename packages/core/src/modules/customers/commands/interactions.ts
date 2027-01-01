import { isDeepStrictEqual } from 'node:util'
import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { z } from 'zod'
import { actionLogBelongsToAuth, registerCommand } from '@open-mercato/shared/lib/commands'
import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandReplayOperation,
  CommandUndoLogEntry,
  ReplayRbacService,
} from '@open-mercato/shared/lib/commands'
import {
  parseWithCustomFields,
  setCustomFieldsIfAny,
  emitCrudSideEffects,
  emitCrudUndoSideEffects,
  requireId,
  normalizeAuthorUserId,
} from '@open-mercato/shared/lib/commands/helpers'
import { DefaultDataEngine, type DataEngine } from '@open-mercato/shared/lib/data/engine'
import { LoadStrategy, LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CustomerActivity, CustomerDictionaryEntry, CustomerInteraction, CustomerEntity } from '../data/entities'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  interactionCreateSchema,
  interactionUpdateSchema,
  interactionCompleteSchema,
  interactionCancelSchema,
  INTERACTION_EMAIL_PARENT_REQUIRED_MESSAGE_KEY,
  type InteractionCreateInput,
  type InteractionUpdateInput,
  type InteractionCompleteInput,
  type InteractionCancelInput,
} from '../data/validators'
import {
  buildCustomerCommandLookup,
  commandScopeWhere,
  ensureOrganizationBelongsToTenant,
  ensureOrganizationScope,
  ensureSameScope,
  ensureTenantScope,
  requireTimelineParentEntity,
  extractUndoPayload,
  emitQueryIndexUpsertEvents,
  requireDealInScope,
  resolveParentResourceKind,
  type CustomerEntityScope,
} from './shared'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { reviveSnapshotDates } from '@open-mercato/shared/lib/commands/undo'
import {
  loadCustomFieldSnapshot,
  buildCustomFieldResetMap,
} from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { badRequest, CrudHttpError, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceRecordGoneIsConflict, enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { CrudIndexerConfig, CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import { recomputeNextInteraction } from '../lib/interactionProjection'
import type { CustomerKyselyDb } from '../lib/kysely'
import {
  INTERACTION_STATUS_CANCELED,
  INTERACTION_STATUS_COMPLETED,
  INTERACTION_STATUS_PLANNED,
} from '../lib/interactionStatus'
import { canChangeEmailVisibility, isEmailHiddenFrom } from '../lib/visibilityFilter'
import { listGrantsForViewerOnPerson, listSharedChannelIds } from '../lib/conversationShares'
import { mergeInteractionPhoneNumber } from '../lib/interactionPhoneNumber'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { loadCustomFieldDefinitionIndex } from '@open-mercato/shared/lib/crud/custom-fields'
import type { OrganizationHierarchyService } from '@open-mercato/shared/lib/auth/principal-service'
import { resolveCatalogEventType, resolveScopedCalendarEventTypes } from '../lib/calendar/eventTypeResolver'
import { clearInapplicableCoreFields, findInapplicableCoreFields, omitHiddenCoreClears, preserveHiddenCoreValuesOnSameTypeEdit } from '../lib/calendar/interactionApplicability'
import { calendarEventTypes, type CalendarEventTypeBehavior } from '../calendar-event-types'
import { canonicalCalendarTimezone } from '../lib/calendar/timezone'
import { findInteractionUserInScope, requireInteractionUsersInScope } from '../lib/interactionUsers'
import { ACTIVITY_TYPE_DEFAULTS } from '../lib/dictionaryDefaults'
import { CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE, isTaskInteractionType, LEGACY_ACTIVITY_WRITE } from '../lib/interactionCompatibility'

const logger = createLogger('customers')

const INTERACTION_ENTITY_ID = 'customers:customer_interaction'
const interactionWriteOptions = { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true } as const
const interactionCrudIndexer: CrudIndexerConfig<CustomerInteraction> = {
  entityType: 'customers:customer_interaction' as const,
}

const interactionCrudEvents: CrudEventsConfig = {
  module: 'customers',
  entity: 'interaction',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    organizationId: ctx.identifiers.organizationId,
    tenantId: ctx.identifiers.tenantId,
    entityId:
      ctx.entity && typeof ctx.entity === 'object' && 'entity' in ctx.entity
        ? interactionParentId((ctx.entity as CustomerInteraction).entity)
        : null,
    interactionType:
      ctx.entity && typeof ctx.entity === 'object' && 'interactionType' in (ctx.entity as Record<string, unknown>)
        ? (ctx.entity as CustomerInteraction).interactionType
        : null,
    status:
      ctx.entity && typeof ctx.entity === 'object' && 'status' in (ctx.entity as Record<string, unknown>)
        ? (ctx.entity as CustomerInteraction).status
        : null,
    source:
      ctx.entity && typeof ctx.entity === 'object' && 'source' in (ctx.entity as Record<string, unknown>)
        ? (ctx.entity as CustomerInteraction).source ?? null
        : null,
    ...(ctx.syncOrigin ? { syncOrigin: ctx.syncOrigin } : {}),
  }),
}

type InteractionSnapshot = {
  interaction: {
    id: string
    organizationId: string
    tenantId: string
    entityId: string | null
    entityKind: string | null
    dealId: string | null
    interactionType: string
    title: string | null
    body: string | null
    bodyFormat?: CustomerInteraction['bodyFormat']
    status: string
    scheduledAt: Date | null
    occurredAt: Date | null
    priority: number | null
    authorUserId: string | null
    ownerUserId: string | null
    appearanceIcon: string | null
    appearanceColor: string | null
    source: string | null
    durationMinutes: number | null
    timezone?: string | null
    location: string | null
    meetingUrl?: string | null
    meetingProvider?: string | null
    meetingDetails?: CustomerInteraction['meetingDetails']
    allDay: boolean | null
    recurrenceRule: string | null
    recurrenceEnd: Date | null
    participants: Array<{ userId?: string; name?: string; email?: string; status?: string; role?: string; rsvpStatus?: string }> | null
    reminderMinutes: number | null
    visibility: string | null
    linkedEntities: Array<{ id: string; type: string; label: string }> | null
    guestPermissions: { canInviteOthers?: boolean; canModify?: boolean; canSeeList?: boolean } | null
  }
  custom?: Record<string, unknown>
}

type InteractionUndoPayload = {
  before?: InteractionSnapshot | null
  after?: InteractionSnapshot | null
}

const INTERACTION_SNAPSHOT_DATE_FIELDS = ['scheduledAt', 'occurredAt', 'recurrenceEnd'] as const

const INTERACTION_UNDO_DATE_OPTIONS = {
  datePaths: INTERACTION_SNAPSHOT_DATE_FIELDS.map((field) => `before.interaction.${field}`),
}

export type InteractionReplayPolicyKind = 'create' | 'update' | 'delete' | 'activity_bridge'

const INTERACTION_INBOX_OPS_SOURCE = 'inbox_ops'

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function resolveReplayEm(ctx: CommandRuntimeContext, explicitEm?: unknown): EntityManager {
  if (explicitEm && typeof explicitEm === 'object') {
    return explicitEm as EntityManager
  }
  if (ctx.transactionalEm) return ctx.transactionalEm
  const baseEm = ctx.container.resolve('em') as EntityManager
  return typeof baseEm.fork === 'function' ? baseEm.fork() : baseEm
}

async function hasLiveInteractionReplayFeatures(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  required: string[],
  scope: { tenantId: string; organizationId: string },
): Promise<boolean> {
  if (ctx.systemActor === true && !ctx.auth) return true
  const userId = readNonEmptyString(ctx.auth?.sub)
  if (!userId) return false
  let rbac: ReplayRbacService | null = null
  try {
    rbac = (ctx.container.resolve('rbacService') as ReplayRbacService | undefined) ?? null
  } catch {
    rbac = null
  }
  if (!rbac) return false
  if (typeof rbac.userHasAllFeaturesWithEntityManager === 'function') {
    return rbac.userHasAllFeaturesWithEntityManager(em, userId, required, scope)
  }
  if (typeof rbac.userHasAllFeatures === 'function') {
    return rbac.userHasAllFeatures(userId, required, scope)
  }
  return false
}

function normalizeForDeepComparison(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map((item) => normalizeForDeepComparison(item))
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entryValue]) => [key, normalizeForDeepComparison(entryValue)])
    return Object.fromEntries(entries)
  }
  return value
}

function interactionNonVisibilityFieldsEqual(left: InteractionSnapshot, right: InteractionSnapshot): boolean {
  if (!left?.interaction || !right?.interaction) return false
  const { visibility: _leftVisibility, ...leftRest } = left.interaction
  const { visibility: _rightVisibility, ...rightRest } = right.interaction
  if (!isDeepStrictEqual(normalizeForDeepComparison(leftRest), normalizeForDeepComparison(rightRest))) {
    return false
  }
  return isDeepStrictEqual(
    normalizeForDeepComparison(left.custom ?? {}),
    normalizeForDeepComparison(right.custom ?? {}),
  )
}

function isVisibilityOnlyInteractionDiff(before: InteractionSnapshot, after: InteractionSnapshot): boolean {
  if (!before?.interaction || !after?.interaction) return false
  if ((before.interaction.visibility ?? null) === (after.interaction.visibility ?? null)) return false
  return interactionNonVisibilityFieldsEqual(before, after)
}

function resolveInteractionRedoInput(
  logEntry: CommandUndoLogEntry,
  input?: unknown,
): Record<string, unknown> | null {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const record = input as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length > 0) {
      if ('__redoInput' in record) {
        const nested = record.__redoInput
        if (nested && typeof nested === 'object' && !Array.isArray(nested) && Object.keys(nested).length > 0) {
          return nested as Record<string, unknown>
        }
      } else if (!(keys.length === 1 && keys[0] === 'undo')) {
        return record
      }
    }
  }
  const commandPayload = logEntry.commandPayload
  if (commandPayload && typeof commandPayload === 'object' && !Array.isArray(commandPayload)) {
    const stored = (commandPayload as Record<string, unknown>).__redoInput
    if (stored && typeof stored === 'object' && !Array.isArray(stored) && Object.keys(stored).length > 0) {
      return stored as Record<string, unknown>
    }
  }
  return null
}

function isVisibilityOnlyRedoInput(
  redoInput: Record<string, unknown> | null,
  expectedId: string,
): boolean {
  if (!redoInput) return false
  for (const [key, value] of Object.entries(redoInput)) {
    if (value === undefined) continue
    if (key !== 'id' && key !== 'visibility') return false
  }
  if (redoInput.id !== undefined && redoInput.id !== expectedId) return false
  return true
}

type ReplayInteractionState = {
  source: string | null
  interactionType: string
  authorUserId: string | null
}

async function evaluateInteractionReplayAccess(
  kind: InteractionReplayPolicyKind,
  params: {
    operation: CommandReplayOperation
    input?: unknown
    ctx: CommandRuntimeContext
    logEntry: CommandUndoLogEntry
    em: EntityManager
  },
): Promise<boolean> {
  const { operation, input, ctx, logEntry, em } = params
  if (ctx.systemActor === true && !ctx.auth) return true
  const actorSub = readNonEmptyString(ctx.auth?.sub)
  if (!ctx.auth || !actorSub) return false

  let payload: InteractionUndoPayload | null = null
  try {
    payload = extractUndoPayload<InteractionUndoPayload>(logEntry)
  } catch {
    payload = null
  }
  const beforeSnapshot = (payload?.before ?? (logEntry.snapshotBefore as InteractionSnapshot | null | undefined)) ?? null
  const afterSnapshot = (payload?.after ?? (logEntry.snapshotAfter as InteractionSnapshot | null | undefined)) ?? null
  const beforeState = beforeSnapshot?.interaction ?? null
  const afterState = afterSnapshot?.interaction ?? null

  const tenantId =
    readNonEmptyString(beforeState?.tenantId) ??
    readNonEmptyString(afterState?.tenantId) ??
    readNonEmptyString(logEntry.tenantId) ??
    readNonEmptyString(ctx.auth.tenantId)
  const organizationId =
    readNonEmptyString(beforeState?.organizationId) ??
    readNonEmptyString(afterState?.organizationId) ??
    readNonEmptyString(logEntry.organizationId)

  if (!tenantId || !organizationId) return false
  if (
    beforeState &&
    afterState &&
    (beforeState.tenantId !== afterState.tenantId || beforeState.organizationId !== afterState.organizationId)
  ) {
    return false
  }
  try {
    ensureTenantScope(ctx, tenantId)
    ensureOrganizationScope(ctx, organizationId)
  } catch {
    return false
  }

  const scope = { tenantId, organizationId }
  if (await hasLiveInteractionReplayFeatures(ctx, em, ['customers.interactions.manage'], scope)) {
    return true
  }

  const interactionId =
    readNonEmptyString(beforeState?.id) ??
    readNonEmptyString(afterState?.id) ??
    readNonEmptyString(logEntry.resourceId)
  const liveRow = interactionId
    ? await findOneWithDecryption(
        em,
        CustomerInteraction,
        { id: interactionId, tenantId, organizationId },
        { populate: ['entity'] },
        scope,
      )
    : null

  const states: ReplayInteractionState[] = []
  if (liveRow) {
    states.push({
      source: liveRow.source ?? null,
      interactionType: liveRow.interactionType,
      authorUserId: liveRow.authorUserId ?? null,
    })
  }
  if (beforeState) {
    states.push({
      source: beforeState.source ?? null,
      interactionType: beforeState.interactionType,
      authorUserId: beforeState.authorUserId ?? null,
    })
  }
  if (afterState) {
    states.push({
      source: afterState.source ?? null,
      interactionType: afterState.interactionType,
      authorUserId: afterState.authorUserId ?? null,
    })
  }
  if (states.length === 0) return false

  const isAdapterActivity = states.every(
    (state) =>
      state.source === CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE &&
      !isTaskInteractionType(state.interactionType),
  )
  if (isAdapterActivity && (await hasLiveInteractionReplayFeatures(ctx, em, ['customers.activities.manage'], scope))) {
    return true
  }

  if (
    kind === 'update' &&
    ctx.auth.isApiKey !== true &&
    liveRow !== null &&
    liveRow.deletedAt == null &&
    beforeSnapshot !== null &&
    afterSnapshot !== null &&
    beforeState !== null &&
    afterState !== null &&
    states.every((state) => state.interactionType === 'email' && state.authorUserId === actorSub) &&
    isVisibilityOnlyInteractionDiff(beforeSnapshot, afterSnapshot) &&
    (operation !== 'redo' || isVisibilityOnlyRedoInput(resolveInteractionRedoInput(logEntry, input), liveRow.id)) &&
    (await hasLiveInteractionReplayFeatures(ctx, em, ['customers.email.compose'], scope))
  ) {
    const liveSnapshot = await buildInteractionSnapshot(em, liveRow)
    if (
      interactionNonVisibilityFieldsEqual(liveSnapshot, beforeSnapshot) &&
      interactionNonVisibilityFieldsEqual(liveSnapshot, afterSnapshot)
    ) {
      return true
    }
  }

  if (
    kind === 'create' &&
    actionLogBelongsToAuth(logEntry, ctx.auth) &&
    states.every(
      (state) =>
        state.source === INTERACTION_INBOX_OPS_SOURCE &&
        !isTaskInteractionType(state.interactionType) &&
        state.authorUserId === actorSub,
    )
  ) {
    if (await hasLiveInteractionReplayFeatures(ctx, em, ['customers.activities.manage'], scope)) {
      return true
    }
    if (
      states.every((state) => state.interactionType === 'email') &&
      (await hasLiveInteractionReplayFeatures(ctx, em, ['inbox_ops.replies.send'], scope))
    ) {
      return true
    }
  }

  return false
}


export async function authorizeInteractionReplay(
  params: CommandReplayAuthorizationArgs<unknown>,
  kind: InteractionReplayPolicyKind,
): Promise<void> {
  const allowed = await evaluateInteractionReplayAccess(kind, {
    operation: params.operation,
    input: params.input,
    ctx: params.ctx,
    logEntry: params.logEntry,
    em: resolveReplayEm(params.ctx),
  })
  if (!allowed) {
    const { translate } = await resolveTranslations()
    throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
  }
}

function interactionParentId(entity: CustomerEntity | string | null | undefined): string | null {
  return typeof entity === 'string' ? entity : entity?.id ?? null
}

async function requireEmailInteractionParent(interactionType: string, entityId: string | null | undefined): Promise<void> {
  if (interactionType !== 'email' || entityId) return
  const { translate } = await resolveTranslations()
  const message = translate(INTERACTION_EMAIL_PARENT_REQUIRED_MESSAGE_KEY, 'An email must be linked to a person or company.')
  throw new CrudHttpError(400, { error: message, fieldErrors: { entityId: message } })
}

async function requireInteractionOrganization(em: EntityManager, scope: CustomerEntityScope): Promise<void> {
  const organization = await findOneWithDecryption(
    em,
    Organization,
    { id: scope.organizationId, tenant: scope.tenantId, deletedAt: null, isActive: true },
    { fields: ['id'] },
    scope,
  )
  if (!organization) throw forbidden()
}

async function resolveRestoredInteractionParent(
  em: EntityManager,
  snapshot: InteractionSnapshot['interaction'],
  current: CustomerInteraction | null,
): Promise<CustomerEntity | null> {
  await requireEmailInteractionParent(snapshot.interactionType, snapshot.entityId)
  if (snapshot.entityId) return requireTimelineParentEntity(em, snapshot.entityId, snapshot)
  if (!current) await requireInteractionOrganization(em, snapshot)
  return null
}

async function ensureInteractionMutationAccess(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  interaction: CustomerInteraction | (InteractionSnapshot['interaction'] & { channelId?: string | null }),
): Promise<void> {
  ensureTenantScope(ctx, interaction.tenantId)
  ensureOrganizationScope(ctx, interaction.organizationId)
  const currentUserId = ctx.auth?.isApiKey ? null : ctx.auth?.sub ?? null
  const personEntityId = 'entityId' in interaction
    ? interaction.entityId
    : interactionParentId(interaction.entity)
  const visibility = {
    interactionType: interaction.interactionType,
    visibility: interaction.visibility,
    authorUserId: interaction.authorUserId,
    currentUserId,
    personEntityId,
    channelId: interaction.channelId,
  }
  const scope = { tenantId: interaction.tenantId, organizationId: interaction.organizationId }
  if (isEmailHiddenFrom(visibility)) {
    const sharedConversations = personEntityId
      ? await listGrantsForViewerOnPerson(em, scope, currentUserId, personEntityId)
      : []
    const sharedChannelIds = await listSharedChannelIds(em, scope, currentUserId)
    if (isEmailHiddenFrom({ ...visibility, sharedConversations, sharedChannelIds })) {
      const { translate } = await resolveTranslations()
      throw notFound(translate('customers.errors.entity_not_found', 'Entity not found'))
    }
  }

  if (LEGACY_ACTIVITY_WRITE in ctx && interaction.source !== CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE) {
    const rbac = ctx.container.resolve<RbacService>('rbacService')
    if (!ctx.auth?.sub || !await rbac.userHasAllFeatures(ctx.auth.sub, ['customers.interactions.manage'], scope)) {
      const { translate } = await resolveTranslations()
      throw forbidden(translate('api.errors.forbidden', 'Forbidden'))
    }
  }
}

async function ensureLegacyActivityType(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  organizationIds: string[],
  interactionType: string,
): Promise<void> {
  if (!(LEGACY_ACTIVITY_WRITE in ctx)) return
  const normalizedValue = interactionType.trim().toLowerCase()
  if (!isTaskInteractionType(normalizedValue)) {
    if (ACTIVITY_TYPE_DEFAULTS.some(({ value }) => value === normalizedValue)) return
    const configured = await findOneWithDecryption(
      em,
      CustomerDictionaryEntry,
      {
        tenantId: scope.tenantId,
        organizationId: { $in: organizationIds },
        kind: 'activity_type',
        normalizedValue,
      },
      undefined,
      scope,
    )
    if (configured) return
  }
  throw await activityTypeUnavailable()
}

async function ensureInteractionPrivacyChangeAccess(
  ctx: CommandRuntimeContext,
  interaction: CustomerInteraction,
  next: { interactionType?: string; authorUserId?: string | null; visibility?: string | null },
): Promise<void> {
  if (interaction.interactionType !== 'email') return
  const actorUserId = ctx.auth?.isApiKey ? null : ctx.auth?.sub ?? null
  const changesOwnership = next.authorUserId !== undefined && (next.authorUserId ?? null) !== (interaction.authorUserId ?? null)
  const changesType = next.interactionType !== undefined && next.interactionType !== interaction.interactionType
  if (
    ((changesOwnership || changesType) && (!actorUserId || actorUserId !== interaction.authorUserId)) ||
    (next.visibility !== undefined && !canChangeEmailVisibility({
      interactionType: interaction.interactionType,
      currentVisibility: interaction.visibility,
      nextVisibility: next.visibility,
      authorUserId: interaction.authorUserId,
      actorUserId,
      userFeatures: undefined,
    }))
  ) {
    const { translate } = await resolveTranslations()
    throw notFound(translate('customers.errors.entity_not_found', 'Entity not found'))
  }
}

async function ensureInteractionRestoreAccess(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  current: CustomerInteraction | null,
  restored: InteractionSnapshot['interaction'],
): Promise<void> {
  if (current) {
    await ensureInteractionMutationAccess(ctx, em, current)
    ensureSameScope(current, restored.organizationId, restored.tenantId)
    await ensureInteractionPrivacyChangeAccess(ctx, current, { ...restored, visibility: restored.visibility ?? null })
  }
  await ensureInteractionMutationAccess(ctx, em, { ...restored, channelId: current?.channelId })
  const userIds = new Set([restored.authorUserId, restored.ownerUserId].filter((value): value is string => !!value))
  for (const userId of userIds) {
    const user = await findOneWithDecryption(em, User, {
      id: userId,
      tenantId: restored.tenantId,
    }, undefined, { tenantId: restored.tenantId, organizationId: restored.organizationId })
    if (user) continue
    const { translate } = await resolveTranslations()
    throw badRequest(translate('auth.users.form.errors.notFound', 'User not found'))
  }
}

function findInteractionForWrite(
  em: EntityManager,
  ctx: CommandRuntimeContext,
  where: { id: string; deletedAt?: null },
  populateParent = false,
): Promise<CustomerInteraction | null> {
  const lookup = buildCustomerCommandLookup(where, ctx)
  const options = populateParent
    ? { ...interactionWriteOptions, populate: ['entity'] as const, strategy: LoadStrategy.SELECT_IN }
    : interactionWriteOptions
  return findOneWithDecryption(em, CustomerInteraction, lookup.where, options, lookup.scope)
}

async function prepareInteractionSnapshot(id: string, ctx: CommandRuntimeContext) {
  const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
  const snapshot = await loadInteractionSnapshot(em, id, ctx, Boolean(ctx.transactionalEm))
  return snapshot ? { before: snapshot } : {}
}

async function buildInteractionSnapshot(
  em: EntityManager,
  interaction: CustomerInteraction,
): Promise<InteractionSnapshot> {
  const custom = await loadCustomFieldSnapshot(em, {
    entityId: INTERACTION_ENTITY_ID,
    recordId: interaction.id,
    tenantId: interaction.tenantId,
    organizationId: interaction.organizationId,
  })
  const entityRef = interaction.entity
  const entityKind = (typeof entityRef === 'object' && entityRef !== null && 'kind' in entityRef)
    ? (entityRef as { kind: string }).kind
    : null
  return {
    interaction: {
      id: interaction.id,
      organizationId: interaction.organizationId,
      tenantId: interaction.tenantId,
      entityId: interactionParentId(entityRef),
      entityKind,
      dealId: interaction.dealId ?? null,
      interactionType: interaction.interactionType,
      title: interaction.title ?? null,
      body: interaction.body ?? null,
      bodyFormat: interaction.bodyFormat ?? null,
      status: interaction.status,
      scheduledAt: interaction.scheduledAt ?? null,
      occurredAt: interaction.occurredAt ?? null,
      priority: interaction.priority ?? null,
      authorUserId: interaction.authorUserId ?? null,
      ownerUserId: interaction.ownerUserId ?? null,
      appearanceIcon: interaction.appearanceIcon ?? null,
      appearanceColor: interaction.appearanceColor ?? null,
      source: interaction.source ?? null,
      durationMinutes: interaction.durationMinutes ?? null,
      timezone: interaction.timezone ?? null,
      location: interaction.location ?? null,
      meetingUrl: interaction.meetingUrl ?? null,
      meetingProvider: interaction.meetingProvider ?? null,
      meetingDetails: interaction.meetingDetails ?? null,
      allDay: interaction.allDay ?? null,
      recurrenceRule: interaction.recurrenceRule ?? null,
      recurrenceEnd: interaction.recurrenceEnd ?? null,
      participants: interaction.participants ?? null,
      reminderMinutes: interaction.reminderMinutes ?? null,
      visibility: interaction.visibility ?? null,
      linkedEntities: interaction.linkedEntities ?? null,
      guestPermissions: interaction.guestPermissions ?? null,
    },
    custom,
  }
}

async function loadInteractionSnapshot(
  em: EntityManager,
  id: string,
  ctx?: CommandRuntimeContext,
  lockForUpdate = false,
): Promise<InteractionSnapshot | null> {
  const interaction = lockForUpdate && ctx
    ? await findInteractionForWrite(em, ctx, { id }, true)
    : await findOneWithDecryption(
      em,
      CustomerInteraction,
      { id, ...(ctx ? commandScopeWhere(ctx) : {}) },
      { populate: ['entity'] },
    )
  if (!interaction) return null
  if (ctx) await ensureInteractionMutationAccess(ctx, em, interaction)
  return buildInteractionSnapshot(em, interaction)
}

async function setInteractionCustomFields(
  dataEngine: DataEngine,
  interactionId: string,
  organizationId: string,
  tenantId: string,
  values: Record<string, unknown>
) {
  if (!values || !Object.keys(values).length) return
  await setCustomFieldsIfAny({
    dataEngine,
    entityId: INTERACTION_ENTITY_ID,
    recordId: interactionId,
    organizationId,
    tenantId,
    values,
    notify: false,
  })
}

function requestsSelectableTypeEnforcement(input: unknown): boolean {
  return input !== null && typeof input === 'object'
    && 'enforceSelectableType' in input && input.enforceSelectableType === true
}

async function resolveInteractionTypeBehavior(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  tenantId: string,
  organizationId: string,
  key: string,
  unchangedType: boolean,
  enforceSelectableType: boolean,
): Promise<{ behavior: CalendarEventTypeBehavior; organizationIds: string[] }> {
  const hierarchy = ctx.container.resolve('organizationHierarchyService') as OrganizationHierarchyService
  const ancestors = await hierarchy.resolveAncestorIds({ tenantId, organizationId })
  if (ancestors === null) throw notFound('Organization not found')
  const organizationIds = [organizationId, ...ancestors.slice().reverse()]
  let catalog
  try {
    catalog = await resolveScopedCalendarEventTypes({
      em,
      tenantId,
      organizationId,
      readableOrganizationIds: organizationIds,
    })
  } catch {
    const { translate } = await resolveTranslations()
    throw new CrudHttpError(503, {
      error: translate('customers.calendar.activityTypes.errors.loadFailed', 'Failed to load activity types'),
      code: 'activity_type_catalog_unavailable',
      retryable: true,
    })
  }
  const selected = resolveCatalogEventType(catalog, key, { includeHistorical: unchangedType || !enforceSelectableType })
  if (selected && (unchangedType || !enforceSelectableType || selected.selectable)) {
    return { behavior: selected.behavior, organizationIds }
  }
  if (unchangedType) return { behavior: calendarEventTypes[0]!.behavior, organizationIds }
  throw await activityTypeUnavailable()
}

async function activityTypeUnavailable(): Promise<CrudHttpError> {
  const { translate } = await resolveTranslations()
  return new CrudHttpError(400, {
    error: translate('customers.calendar.activityTypes.errors.unavailable', 'Activity type is unavailable'),
    code: 'activity_type_unavailable',
  })
}

async function loadApplicableCustomFieldKeys(
  em: EntityManager,
  tenantId: string,
  organizationIds: string[],
  behavior: CalendarEventTypeBehavior,
): Promise<{ defined: ReadonlySet<string>; allowed: ReadonlySet<string> }> {
  const options = { em, entityIds: [INTERACTION_ENTITY_ID], tenantId, organizationIds }
  const all = await loadCustomFieldDefinitionIndex(options)
  const fieldsets = behavior.customFieldsetIds.map((id) => id === '__general__' ? '' : id)
  const applicable = fieldsets.length
    ? await loadCustomFieldDefinitionIndex({ ...options, fieldset: fieldsets })
    : all
  return {
    defined: new Set([...all.keys()].map((key) => key.toLowerCase())),
    allowed: new Set([...applicable.keys()].map((key) => key.toLowerCase())),
  }
}

function inapplicableCustomFieldKeys(
  values: Readonly<Record<string, unknown>>,
  keys: { defined: ReadonlySet<string>; allowed: ReadonlySet<string> },
): string[] {
  return Object.entries(values)
    .filter(([key, value]) => keys.defined.has(key.toLowerCase()) && !keys.allowed.has(key.toLowerCase())
      && value !== null && value !== undefined && value !== '' && (!Array.isArray(value) || value.length > 0))
    .map(([key]) => key)
}

function inapplicableFieldError(fields: string[], message: string): CrudHttpError {
  return new CrudHttpError(400, {
    error: message,
    code: 'activity_type_field_not_applicable',
    fields,
  })
}

async function emitLifecycleEvent(
  ctx: CommandRuntimeContext,
  eventId: string,
  payload: Record<string, unknown>,
  scope: { tenantId?: string | null; organizationId?: string | null },
): Promise<void> {
  let bus: { emitEvent(event: string, payload: unknown, options?: unknown): Promise<void> } | null = null
  try {
    bus = ctx.container.resolve('eventBus')
  } catch (err) {
    logger.warn('eventBus resolve failed; skipping emit', { component: 'commands.interactions', eventId, err })
    bus = null
  }
  if (!bus) return
  await bus
    .emitEvent(eventId, payload, { persistent: true, ...organizationEventScope(scope) })
    .catch((err) => {
      logger.warn('Event emit failed', { component: 'commands.interactions', eventId, err })
      return undefined
    })
}

async function emitInteractionRevertedEvent(
  ctx: CommandRuntimeContext,
  interaction: InteractionSnapshot['interaction'],
): Promise<void> {
  await emitLifecycleEvent(ctx, 'customers.interaction.reverted', {
    id: interaction.id,
    organizationId: interaction.organizationId,
    tenantId: interaction.tenantId,
    entityId: interaction.entityId ?? null,
    interactionType: interaction.interactionType,
    source: interaction.source ?? null,
    status: interaction.status,
    occurredAt: interaction.occurredAt?.toISOString() ?? null,
    ...(ctx.syncOrigin ? { syncOrigin: ctx.syncOrigin } : {}),
  }, interaction)
}

type InteractionIdentifiers = {
  id: string
  organizationId: string
  tenantId: string
}

type InteractionProjectionMutation = {
  entityId: string
  nextInteractionId: string | null
}

function createTransactionalDataEngine(ctx: CommandRuntimeContext, em: EntityManager): DataEngine {
  const emWithConnection = em as EntityManager & { getConnection?: () => unknown }
  if (typeof emWithConnection.getConnection !== 'function') {
    return ctx.container.resolve('dataEngine') as DataEngine
  }
  return new DefaultDataEngine(em, ctx.container)
}

async function runInTransaction<TResult>(
  em: EntityManager,
  operation: (trx: EntityManager) => Promise<TResult>,
  beforeWrite?: (trx: EntityManager, input?: unknown) => Promise<void>,
  input?: unknown,
): Promise<TResult> {
  if (typeof em.isInTransaction === 'function' && em.isInTransaction()) {
    // Joining a caller-owned transaction: this helper neither begins nor commits it,
    // so the commit boundary — and with it the point the CRUD side effects become
    // durable — belongs to that caller. The side effects this command emits after
    // `runInTransaction` returns therefore fire BEFORE the outer commit, unlike the
    // self-managed branch below. No in-repo caller passes an open transaction today;
    // a future one must either emit its own side effects after its commit or open a
    // nested savepoint instead.
    await beforeWrite?.(em, input)
    return operation(em)
  }
  // Mirrors the SPEC-018 fix applied to withAtomicFlush: use explicit begin/commit/rollback
  // so the outer EntityManager stays bound to the transaction, and closures over `em` inside
  // `operation` participate in the same transaction. This avoids the em.transactional(cb)
  // hazard where the callback receives a child EM whose flushes can silently race against
  // subsequent queries on the original `em`.
  const supportsBegin =
    typeof (em as unknown as { begin?: () => Promise<void> }).begin === 'function' &&
    typeof (em as unknown as { commit?: () => Promise<void> }).commit === 'function' &&
    typeof (em as unknown as { rollback?: () => Promise<void> }).rollback === 'function'
  if (!supportsBegin) {
    return operation(em)
  }
  await em.begin()
  try {
    await beforeWrite?.(em, input)
    const result = await operation(em)
    await em.commit()
    return result
  } catch (err) {
    try {
      await em.rollback()
    } catch {
      // rollback failure should not mask the original error; intentionally swallowed
    }
    throw err
  }
}

async function refreshInteractionProjection(
  em: EntityManager,
  entityId: string | null | undefined,
  scope: CustomerEntityScope,
): Promise<InteractionProjectionMutation | null> {
  if (!entityId) return null
  if (em.getTransactionContext?.()) {
    const parent = await em.getKysely<CustomerKyselyDb>()
      .selectFrom('customer_entities')
      .select('id')
      .where('id', '=', entityId)
      .where('tenant_id', '=', scope.tenantId)
      .where('organization_id', '=', scope.organizationId)
      .forNoKeyUpdate()
      .executeTakeFirst()
    if (!parent) return null
  }
  const { nextInteractionId } = await recomputeNextInteraction(em, entityId, scope.organizationId)
  return { entityId, nextInteractionId }
}

async function refreshInteractionProjections(
  em: EntityManager,
  entityIds: ReadonlyArray<string | null | undefined>,
  scope: CustomerEntityScope,
): Promise<InteractionProjectionMutation[]> {
  const projections: InteractionProjectionMutation[] = []
  const parentIds = [...new Set(entityIds.filter((id): id is string => Boolean(id)))]
    .sort((left, right) => left.localeCompare(right))
  for (const entityId of parentIds) {
    const projection = await refreshInteractionProjection(em, entityId, scope)
    if (projection) projections.push(projection)
  }
  return projections
}

async function emitNextInteractionUpdatedEvent(
  ctx: CommandRuntimeContext,
  projection: InteractionProjectionMutation | null,
  identifiers: InteractionIdentifiers,
): Promise<void> {
  if (!projection) return
  await emitQueryIndexUpsertEvents(ctx, [{
    entityType: 'customers:customer_entity',
    recordId: projection.entityId,
    organizationId: identifiers.organizationId,
    tenantId: identifiers.tenantId,
  }])
  await emitLifecycleEvent(ctx, 'customers.next_interaction.updated', {
    id: projection.entityId,
    entityId: projection.entityId,
    nextInteractionId: projection.nextInteractionId,
    organizationId: identifiers.organizationId,
    tenantId: identifiers.tenantId,
  }, identifiers)
}

// ─── Create ─────────────────────────────────────────────────────────

type InteractionGraphValues = {
  id?: string
  organizationId: string
  tenantId: string
  entity: CustomerEntity | null
  interactionType: string
  title: string | null
  body: string | null
  bodyFormat: CustomerInteraction['bodyFormat']
  status: string
  scheduledAt: Date | null
  occurredAt: Date | null
  priority: number | null
  authorUserId: string | null
  ownerUserId: string | null
  dealId: string | null
  source: string | null
  appearanceIcon: string | null
  appearanceColor: string | null
  durationMinutes: number | null
  timezone: string | null
  location: string | null
  meetingUrl: string | null
  meetingProvider: string | null
  meetingDetails: CustomerInteraction['meetingDetails']
  allDay: boolean | null
  recurrenceRule: string | null
  recurrenceEnd: Date | null
  participants: InteractionSnapshot['interaction']['participants']
  reminderMinutes: number | null
  visibility: string | null
  linkedEntities: InteractionSnapshot['interaction']['linkedEntities']
  guestPermissions: InteractionSnapshot['interaction']['guestPermissions']
}

// Single source of truth for the interaction row mapping, shared by `execute`
// (values from validated input) and `redo` (values from the after-snapshot,
// carrying the original id). Keeps create and id-preserving redo from drifting
// field-by-field. Caller owns the surrounding transaction, persist, projection
// recompute, and custom-field handling.
function buildInteractionGraph(em: EntityManager, values: InteractionGraphValues): CustomerInteraction {
  return em.create(CustomerInteraction, {
    ...(values.id ? { id: values.id } : {}),
    organizationId: values.organizationId,
    tenantId: values.tenantId,
    entity: values.entity,
    interactionType: values.interactionType,
    title: values.title,
    body: values.body,
    bodyFormat: values.bodyFormat,
    status: values.status,
    scheduledAt: values.scheduledAt,
    occurredAt: values.occurredAt,
    priority: values.priority,
    authorUserId: values.authorUserId,
    ownerUserId: values.ownerUserId,
    dealId: values.dealId,
    source: values.source,
    appearanceIcon: values.appearanceIcon,
    appearanceColor: values.appearanceColor,
    durationMinutes: values.durationMinutes,
    timezone: values.timezone ?? null,
    location: values.location,
    meetingUrl: values.meetingUrl,
    meetingProvider: values.meetingProvider,
    meetingDetails: values.meetingDetails,
    allDay: values.allDay,
    recurrenceRule: values.recurrenceRule,
    recurrenceEnd: values.recurrenceEnd,
    participants: values.participants,
    reminderMinutes: values.reminderMinutes,
    visibility: values.visibility,
    linkedEntities: values.linkedEntities,
    guestPermissions: values.guestPermissions,
    createdAt: new Date(),
    updatedAt: new Date(),
  })
}

const createInteractionCommand: CommandHandler<InteractionCreateInput, { interactionId: string; entityId: string | null }> = {
  id: 'customers.interactions.create',
  replayAuthorization: {
    features: [['customers.interactions.manage'], ['customers.activities.manage'], ['inbox_ops.replies.send']],
  },
  authorizeReplay: (params) => authorizeInteractionReplay(params, 'create'),
  async execute(rawInput, ctx) {
    const { parsed, custom } = parseWithCustomFields(interactionCreateSchema, rawInput)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)
    const customValues = await mergeInteractionPhoneNumber(parsed.phoneNumber, custom)

    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    await ensureOrganizationBelongsToTenant(em, parsed)
    const defaultAuthor = normalizeAuthorUserId(parsed.authorUserId ?? null, ctx.auth)
    const { interaction, entityId, projection } = await runInTransaction(em, async (trx) => {
      const scope = { tenantId: parsed.tenantId, organizationId: parsed.organizationId }
      ensureTenantScope(ctx, scope.tenantId)
      ensureOrganizationScope(ctx, scope.organizationId)
      const entity = parsed.entityId ? await requireTimelineParentEntity(trx, parsed.entityId, scope) : null
      if (!entity) await requireInteractionOrganization(trx, scope)

      const legacyActivity = entity && parsed.id && parsed.source === CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE
        ? await findOneWithDecryption(trx, CustomerActivity, {
          id: parsed.id,
          entity: entity.id,
          tenantId: entity.tenantId,
          organizationId: entity.organizationId,
        }, undefined, entity)
        : null
      const preservesHistoricalAuthor = !!legacyActivity && parsed.authorUserId === legacyActivity.authorUserId
      await requireInteractionUsersInScope(trx, scope, parsed, legacyActivity ?? {})
      const normalizedAuthor = preservesHistoricalAuthor
        ? legacyActivity.authorUserId ?? null
        : defaultAuthor && await findInteractionUserInScope(trx, defaultAuthor, scope)
          ? defaultAuthor
          : null

      if (parsed.dealId) {
        await requireDealInScope(trx, parsed.dealId, scope.tenantId, scope.organizationId)
      }

      const enforceSelectableType = requestsSelectableTypeEnforcement(rawInput)
      const { behavior, organizationIds } = await resolveInteractionTypeBehavior(
        ctx, trx, scope.tenantId, scope.organizationId, parsed.interactionType, false, enforceSelectableType,
      )
      await ensureLegacyActivityType(ctx, trx, scope, organizationIds, parsed.interactionType)
      const inapplicableCore = findInapplicableCoreFields(behavior, parsed)
      const customKeys = Object.keys(customValues).length
        ? await loadApplicableCustomFieldKeys(trx, scope.tenantId, organizationIds, behavior)
        : null
      const inapplicableCustom = customKeys ? inapplicableCustomFieldKeys(customValues, customKeys) : []
      if (enforceSelectableType && (inapplicableCore.length || inapplicableCustom.length)) {
        const { translate } = await resolveTranslations()
        throw inapplicableFieldError(
          [...inapplicableCore, ...inapplicableCustom.map((key) => `cf_${key}`)],
          translate('customers.calendar.activityTypes.errors.fieldNotApplicable', 'Field is not applicable to this activity type'),
        )
      }

      const interaction = buildInteractionGraph(trx, {
        ...(parsed.id ? { id: parsed.id } : {}),
        ...scope,
        entity,
        interactionType: parsed.interactionType,
        title: parsed.title ?? null,
        body: parsed.body ?? null,
        bodyFormat: parsed.body ? parsed.bodyFormat ?? null : null,
        status: parsed.status ?? INTERACTION_STATUS_PLANNED,
        scheduledAt: parsed.scheduledAt ?? null,
        occurredAt: parsed.occurredAt ?? null,
        priority: parsed.priority ?? null,
        authorUserId: normalizedAuthor,
        ownerUserId: parsed.ownerUserId ?? null,
        dealId: parsed.dealId ?? null,
        source: parsed.source ?? null,
        appearanceIcon: parsed.appearanceIcon ?? null,
        appearanceColor: parsed.appearanceColor ?? null,
        durationMinutes: parsed.durationMinutes ?? null,
        timezone: canonicalCalendarTimezone(parsed.timezone) ?? null,
        location: parsed.location ?? null,
        meetingUrl: parsed.meetingUrl ?? null,
        meetingProvider: parsed.meetingProvider ?? null,
        meetingDetails: parsed.meetingDetails ?? null,
        allDay: parsed.allDay ?? null,
        recurrenceRule: parsed.recurrenceRule ?? null,
        recurrenceEnd: parsed.recurrenceEnd ?? null,
        participants: parsed.participants ?? null,
        reminderMinutes: parsed.reminderMinutes ?? null,
        visibility: parsed.visibility ?? null,
        linkedEntities: parsed.linkedEntities ?? null,
        guestPermissions: parsed.guestPermissions ?? null,
      })
      if (legacyActivity) interaction.updatedAt = legacyActivity.updatedAt
      trx.persist(interaction)
      await trx.flush()

      await setInteractionCustomFields(
        createTransactionalDataEngine(ctx, trx),
        interaction.id,
        scope.organizationId,
        scope.tenantId,
        customValues,
      )

      const entityId = entity?.id ?? null
      const projection = await refreshInteractionProjection(trx, entityId, interaction)
      return { interaction, entityId, projection }
    }, ctx.beforeTransactionalWrite, rawInput)

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: interaction,
      identifiers: {
        id: interaction.id,
        organizationId: interaction.organizationId,
        tenantId: interaction.tenantId,
      },
      syncOrigin: ctx.syncOrigin,
      indexer: interactionCrudIndexer,
      events: interactionCrudEvents,
    })
    await emitNextInteractionUpdatedEvent(ctx, projection, {
      id: interaction.id,
      organizationId: interaction.organizationId,
      tenantId: interaction.tenantId,
    })

    return { interactionId: interaction.id, entityId }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    return await loadInteractionSnapshot(em, result.interactionId)
  },
  buildLog: async ({ result, snapshots }) => {
    const { translate } = await resolveTranslations()
    const snapshot = snapshots.after as InteractionSnapshot | undefined
    return {
      actionLabel: translate('customers.audit.interactions.create', 'Create interaction'),
      resourceKind: 'customers.interaction',
      resourceId: result.interactionId,
      parentResourceKind: resolveParentResourceKind(snapshot?.interaction?.entityKind),
      parentResourceId: snapshot?.interaction?.entityId ?? null,
      tenantId: snapshot?.interaction.tenantId ?? null,
      organizationId: snapshot?.interaction.organizationId ?? null,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot,
        } satisfies InteractionUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const interactionId = logEntry?.resourceId
    if (!interactionId) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const result = await runInTransaction(em, async (trx) => {
      const record = await findInteractionForWrite(trx, ctx, { id: interactionId })
      if (!record) return null
      await ensureInteractionMutationAccess(ctx, trx, record)
      const entityId = interactionParentId(record.entity)
      trx.remove(record)
      await trx.flush()
      const projection = await refreshInteractionProjection(trx, entityId, record)
      return {
        projection,
        identifiers: {
          id: record.id,
          organizationId: record.organizationId,
          tenantId: record.tenantId,
        },
      }
    })
    if (!result) return
    await emitNextInteractionUpdatedEvent(ctx, result.projection, result.identifiers)
  },
  redo: async ({ logEntry, ctx }) => {
    const snapshot = resolveRedoSnapshot<InteractionSnapshot>(logEntry)
    if (!snapshot?.interaction || typeof snapshot.interaction !== 'object' || Array.isArray(snapshot.interaction)) {
      throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for interaction create' })
    }
    const after: InteractionSnapshot = {
      ...snapshot,
      interaction: reviveSnapshotDates(snapshot.interaction, INTERACTION_SNAPSHOT_DATE_FIELDS),
    }
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { interaction, projection } = await runInTransaction(em, async (trx) => {
      let interaction = await findInteractionForWrite(trx, ctx, { id: after.interaction.id })
      await ensureInteractionRestoreAccess(ctx, trx, interaction, after.interaction)
      const entity = await resolveRestoredInteractionParent(trx, after.interaction, interaction)
      if (!interaction) {
        interaction = buildInteractionGraph(trx, {
          id: after.interaction.id,
          organizationId: after.interaction.organizationId,
          tenantId: after.interaction.tenantId,
          entity,
          interactionType: after.interaction.interactionType,
          title: after.interaction.title,
          body: after.interaction.body,
          bodyFormat: after.interaction.bodyFormat ?? null,
          status: after.interaction.status,
          scheduledAt: after.interaction.scheduledAt ?? null,
          occurredAt: after.interaction.occurredAt ?? null,
          priority: after.interaction.priority,
          authorUserId: after.interaction.authorUserId,
          ownerUserId: after.interaction.ownerUserId,
          dealId: after.interaction.dealId,
          source: after.interaction.source,
          appearanceIcon: after.interaction.appearanceIcon,
          appearanceColor: after.interaction.appearanceColor,
          durationMinutes: after.interaction.durationMinutes,
          timezone: after.interaction.timezone ?? null,
          location: after.interaction.location,
          meetingUrl: after.interaction.meetingUrl ?? null,
          meetingProvider: after.interaction.meetingProvider ?? null,
          meetingDetails: after.interaction.meetingDetails ?? null,
          allDay: after.interaction.allDay,
          recurrenceRule: after.interaction.recurrenceRule,
          recurrenceEnd: after.interaction.recurrenceEnd ?? null,
          participants: after.interaction.participants,
          reminderMinutes: after.interaction.reminderMinutes,
          visibility: after.interaction.visibility,
          linkedEntities: after.interaction.linkedEntities,
          guestPermissions: after.interaction.guestPermissions,
        })
        trx.persist(interaction)
      } else {
        interaction.deletedAt = null
        interaction.entity = entity
        interaction.interactionType = after.interaction.interactionType
        interaction.title = after.interaction.title
        interaction.body = after.interaction.body
        interaction.bodyFormat = after.interaction.bodyFormat ?? null
        interaction.status = after.interaction.status
        interaction.scheduledAt = after.interaction.scheduledAt ?? null
        interaction.occurredAt = after.interaction.occurredAt ?? null
        interaction.priority = after.interaction.priority
        interaction.authorUserId = after.interaction.authorUserId
        interaction.ownerUserId = after.interaction.ownerUserId
        interaction.dealId = after.interaction.dealId
        interaction.source = after.interaction.source
        interaction.appearanceIcon = after.interaction.appearanceIcon
        interaction.appearanceColor = after.interaction.appearanceColor
        interaction.durationMinutes = after.interaction.durationMinutes
        interaction.timezone = after.interaction.timezone ?? null
        interaction.location = after.interaction.location
        interaction.meetingUrl = after.interaction.meetingUrl ?? null
        interaction.meetingProvider = after.interaction.meetingProvider ?? null
        interaction.meetingDetails = after.interaction.meetingDetails ?? null
        interaction.allDay = after.interaction.allDay
        interaction.recurrenceRule = after.interaction.recurrenceRule
        interaction.recurrenceEnd = after.interaction.recurrenceEnd ?? null
        interaction.participants = after.interaction.participants
        interaction.reminderMinutes = after.interaction.reminderMinutes
        interaction.visibility = after.interaction.visibility
        interaction.linkedEntities = after.interaction.linkedEntities
        interaction.guestPermissions = after.interaction.guestPermissions
      }
      await trx.flush()

      const projection = await refreshInteractionProjection(trx, after.interaction.entityId, interaction)

      const restoreValues = buildCustomFieldResetMap(after.custom, undefined)
      if (Object.keys(restoreValues).length) {
        await setCustomFieldsIfAny({
          dataEngine: createTransactionalDataEngine(ctx, trx),
          entityId: INTERACTION_ENTITY_ID,
          recordId: interaction.id,
          organizationId: interaction.organizationId,
          tenantId: interaction.tenantId,
          values: restoreValues,
          notify: false,
        })
      }

      return { interaction, projection }
    })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'created',
      entity: interaction,
      identifiers: {
        id: interaction.id,
        organizationId: interaction.organizationId,
        tenantId: interaction.tenantId,
      },
      syncOrigin: ctx.syncOrigin,
      indexer: interactionCrudIndexer,
      events: interactionCrudEvents,
    })
    await emitNextInteractionUpdatedEvent(ctx, projection, {
      id: interaction.id,
      organizationId: interaction.organizationId,
      tenantId: interaction.tenantId,
    })

    return { interactionId: interaction.id, entityId: after.interaction.entityId ?? null }
  },
}

// ─── Update ─────────────────────────────────────────────────────────

async function prepareUpdateInteractionSnapshot(rawInput: InteractionUpdateInput, ctx: CommandRuntimeContext) {
  const { parsed } = parseWithCustomFields(interactionUpdateSchema, rawInput)
  return prepareInteractionSnapshot(parsed.id, ctx)
}

const updateInteractionCommand: CommandHandler<InteractionUpdateInput, { interactionId: string }> = {
  id: 'customers.interactions.update',
  replayAuthorization: {
    features: [['customers.interactions.manage'], ['customers.activities.manage'], ['customers.email.compose']],
  },
  authorizeReplay: (params) => authorizeInteractionReplay(params, 'update'),
  prepare: prepareUpdateInteractionSnapshot,
  prepareSnapshotInsideTransaction: true,
  async execute(rawInput, ctx) {
    const { parsed, custom: rawCustom } = parseWithCustomFields(interactionUpdateSchema, rawInput)
    const custom = await mergeInteractionPhoneNumber(parsed.phoneNumber, rawCustom)
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const { interaction, projections } = await runInTransaction(em, async (trx) => {
      const interaction = await findInteractionForWrite(trx, ctx, { id: parsed.id, deletedAt: null })
      if (!interaction) {
        enforceRecordGoneIsConflict({ resourceKind: 'customers.interaction', resourceId: parsed.id, request: ctx.request ?? null })
        throw notFound('Interaction not found')
      }
      ensureTenantScope(ctx, interaction.tenantId)
      ensureOrganizationScope(ctx, interaction.organizationId)
      await ensureInteractionMutationAccess(ctx, trx, interaction)

      // Concurrent-edit guard for command-driven callers (e.g. the legacy
      // /api/customers/todos route, which bypasses the makeCrudRoute lock guard):
      // when the client opted into optimistic locking, a stale edit fails with the
      // unified 409 instead of silently overwriting (#2055). Strictly additive —
      // no-op when no expected-version header is present.
      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'customers.interaction',
        resourceId: interaction.id,
        current: interaction.updatedAt,
        request: ctx.request ?? null,
      })

      await ensureInteractionPrivacyChangeAccess(ctx, interaction, parsed)
      const canReassignAuthor = interaction.interactionType === 'email'
        || (ctx.auth?.isSuperAdmin === true && ctx.auth.isApiKey !== true)
      await requireInteractionUsersInScope(trx, interaction, parsed, interaction)

      const nextType = parsed.interactionType ?? interaction.interactionType
      const changingType = nextType !== interaction.interactionType
      const enforceSelectableType = requestsSelectableTypeEnforcement(rawInput)
      const { behavior, organizationIds } = await resolveInteractionTypeBehavior(
        ctx, trx, interaction.tenantId, interaction.organizationId, nextType, !changingType, enforceSelectableType,
      )
      if (changingType) await ensureLegacyActivityType(ctx, trx, interaction, organizationIds, nextType)
      const currentCoreValues = {
        durationMinutes: interaction.durationMinutes,
        timezone: interaction.timezone ?? null,
        allDay: interaction.allDay,
        recurrenceRule: interaction.recurrenceRule,
        recurrenceEnd: interaction.recurrenceEnd,
        location: interaction.location,
        meetingUrl: interaction.meetingUrl ?? null,
        meetingProvider: interaction.meetingProvider ?? null,
        meetingDetails: interaction.meetingDetails ?? null,
        participants: interaction.participants,
        priority: interaction.priority,
        linkedEntities: interaction.linkedEntities,
      }
      const typeChangeFields = changingType && enforceSelectableType ? omitHiddenCoreClears(behavior, parsed) : parsed
      const coreValues = { ...currentCoreValues, ...typeChangeFields }
      const inapplicableCore = findInapplicableCoreFields(behavior, changingType ? coreValues : parsed)
      const confirmsDiscard = parsed.confirmDiscardInapplicableValues === true
      const currentCustom = changingType && (enforceSelectableType || confirmsDiscard)
        ? await loadCustomFieldSnapshot(trx, {
          entityId: INTERACTION_ENTITY_ID,
          recordId: interaction.id,
          tenantId: interaction.tenantId,
          organizationId: interaction.organizationId,
        })
        : {}
      const customValues = changingType ? { ...currentCustom, ...custom } : custom
      const customKeys = Object.keys(customValues).length
        ? await loadApplicableCustomFieldKeys(trx, interaction.tenantId, organizationIds, behavior)
        : null
      const inapplicableCustom = customKeys ? inapplicableCustomFieldKeys(customValues, customKeys) : []
      if (!changingType && enforceSelectableType && (inapplicableCore.length || inapplicableCustom.length)) {
        const { translate } = await resolveTranslations()
        throw inapplicableFieldError(
          [...inapplicableCore, ...inapplicableCustom.map((key) => `cf_${key}`)],
          translate('customers.calendar.activityTypes.errors.fieldNotApplicable', 'Field is not applicable to this activity type'),
        )
      }
      if (changingType && enforceSelectableType && (inapplicableCore.length || inapplicableCustom.length) && !confirmsDiscard) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(409, {
          error: translate('customers.calendar.activityTypes.errors.changeConfirmationRequired', 'Changing type will clear existing values'),
          code: 'calendar_type_change_confirmation_required',
          fields: [...inapplicableCore, ...inapplicableCustom.map((key) => `cf_${key}`)],
        })
      }
      // The type-change 409 is scoped to the selectable-type opt-in, and stored
      // values are cleared only on an explicit `confirmDiscardInapplicableValues`.
      // A legacy caller (the schedule dialog, the deal composer, the kanban quick
      // actions, a direct API client) sends a partial payload and does not handle
      // the 409, so judging it on the merged stored row rejected switches it has
      // always been able to make — e.g. a Task carrying a priority becoming a
      // Meeting. Those callers keep the pre-catalog behavior exactly: the fields
      // they sent are written and nothing stored is cleared, even when the new
      // type cannot display it.
      const discardsInapplicableValues = changingType && confirmsDiscard
      const clearedCore = discardsInapplicableValues
        ? clearInapplicableCoreFields(behavior, coreValues)
        : {}
      const clearedCustom = discardsInapplicableValues
        ? Object.fromEntries(inapplicableCustom.map((key) => [key, Array.isArray(customValues[key]) ? [] : null]))
        : {}
      // Narrowing a same-type edit (ignoring explicit clears of hidden core fields,
      // dropping custom fields outside the type's fieldsets) is part of the opt-in
      // contract too: a legacy caller's write is accepted as sent.
      const sameTypeFields = changingType
        ? typeChangeFields
        : preserveHiddenCoreValuesOnSameTypeEdit(behavior, currentCoreValues, parsed, {
          ignoreHiddenClears: enforceSelectableType,
        })
      const sameTypeCustom = changingType || !customKeys || !enforceSelectableType
        ? custom
        : Object.fromEntries(Object.entries(custom).filter(([key]) =>
          !customKeys.defined.has(key.toLowerCase()) || customKeys.allowed.has(key.toLowerCase())))

      const previousEntityId = interactionParentId(interaction.entity)
      const entityId = parsed.entityId === undefined ? previousEntityId : parsed.entityId?.toLowerCase() ?? null
      if (!entityId && (nextType === 'email' || interaction.interactionType === 'email')) {
        await requireEmailInteractionParent('email', entityId)
      }
      const nextEntity = entityId !== previousEntityId && entityId
        ? await requireTimelineParentEntity(trx, entityId, interaction)
        : null

      if (parsed.dealId !== undefined) {
        if (parsed.dealId) {
          await requireDealInScope(trx, parsed.dealId, interaction.tenantId, interaction.organizationId)
        }
        interaction.dealId = parsed.dealId ?? null
      }
      if (entityId !== previousEntityId) interaction.entity = nextEntity
      if (parsed.interactionType !== undefined) interaction.interactionType = parsed.interactionType
      if (parsed.title !== undefined) interaction.title = parsed.title ?? null
      if (parsed.body !== undefined) {
        if (!parsed.body) {
          interaction.bodyFormat = null
        } else if (parsed.bodyFormat !== undefined) {
          interaction.bodyFormat = parsed.bodyFormat ?? null
        } else if (parsed.body !== interaction.body && interaction.bodyFormat !== 'text') {
          interaction.bodyFormat = null
        }
        interaction.body = parsed.body
      }
      if (parsed.status !== undefined) interaction.status = parsed.status
      if (parsed.scheduledAt !== undefined) interaction.scheduledAt = parsed.scheduledAt ?? null
      if (parsed.timezone !== undefined) interaction.timezone = canonicalCalendarTimezone(parsed.timezone) ?? null
      if (parsed.occurredAt !== undefined) interaction.occurredAt = parsed.occurredAt ?? null
      if (sameTypeFields.priority !== undefined) interaction.priority = sameTypeFields.priority as number | null
      if (canReassignAuthor && parsed.authorUserId !== undefined) interaction.authorUserId = parsed.authorUserId
      if (parsed.ownerUserId !== undefined) interaction.ownerUserId = parsed.ownerUserId ?? null
      if (parsed.appearanceIcon !== undefined) interaction.appearanceIcon = parsed.appearanceIcon ?? null
      if (parsed.appearanceColor !== undefined) interaction.appearanceColor = parsed.appearanceColor ?? null
      if (parsed.pinned !== undefined) interaction.pinned = parsed.pinned
      if (sameTypeFields.durationMinutes !== undefined) interaction.durationMinutes = sameTypeFields.durationMinutes as number | null
      if (sameTypeFields.location !== undefined) interaction.location = sameTypeFields.location as string | null
      if (sameTypeFields.meetingUrl !== undefined) interaction.meetingUrl = sameTypeFields.meetingUrl as string | null
      if (sameTypeFields.meetingProvider !== undefined) interaction.meetingProvider = sameTypeFields.meetingProvider as string | null
      if (sameTypeFields.meetingDetails !== undefined) interaction.meetingDetails = sameTypeFields.meetingDetails as CustomerInteraction['meetingDetails']
      if (sameTypeFields.allDay !== undefined) interaction.allDay = sameTypeFields.allDay as boolean | null
      if (sameTypeFields.recurrenceRule !== undefined) interaction.recurrenceRule = sameTypeFields.recurrenceRule as string | null
      if (sameTypeFields.recurrenceEnd !== undefined) interaction.recurrenceEnd = sameTypeFields.recurrenceEnd as Date | null
      if (sameTypeFields.participants !== undefined) interaction.participants = sameTypeFields.participants as InteractionSnapshot['interaction']['participants']
      if (parsed.reminderMinutes !== undefined) interaction.reminderMinutes = parsed.reminderMinutes ?? null
      if (parsed.visibility !== undefined) interaction.visibility = parsed.visibility ?? null
      if (sameTypeFields.linkedEntities !== undefined) interaction.linkedEntities = sameTypeFields.linkedEntities as InteractionSnapshot['interaction']['linkedEntities']
      if (parsed.guestPermissions !== undefined) interaction.guestPermissions = parsed.guestPermissions ?? null

      for (const [field, value] of Object.entries(clearedCore)) {
        if (field === 'linkedEntities') interaction.linkedEntities = value as InteractionSnapshot['interaction']['linkedEntities']
        else if (field === 'durationMinutes') interaction.durationMinutes = null
        else if (field === 'allDay') interaction.allDay = null
        else if (field === 'recurrenceRule') interaction.recurrenceRule = null
        else if (field === 'recurrenceEnd') interaction.recurrenceEnd = null
        else if (field === 'location') interaction.location = null
        else if (field === 'meetingUrl') interaction.meetingUrl = null
        else if (field === 'meetingProvider') interaction.meetingProvider = null
        else if (field === 'meetingDetails') interaction.meetingDetails = null
        else if (field === 'participants') interaction.participants = null
        else if (field === 'priority') interaction.priority = null
      }

      await trx.flush()

      await setInteractionCustomFields(
        createTransactionalDataEngine(ctx, trx),
        interaction.id,
        interaction.organizationId,
        interaction.tenantId,
        { ...sameTypeCustom, ...clearedCustom },
      )

      const projections = await refreshInteractionProjections(trx, [
        interactionParentId(interaction.entity),
        previousEntityId,
      ], interaction)

      return { interaction, projections }
    }, ctx.beforeTransactionalWrite, rawInput)

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: interaction,
      identifiers: {
        id: interaction.id,
        organizationId: interaction.organizationId,
        tenantId: interaction.tenantId,
      },
      syncOrigin: ctx.syncOrigin,
      indexer: interactionCrudIndexer,
      events: interactionCrudEvents,
    })
    for (const projection of projections) {
      await emitNextInteractionUpdatedEvent(ctx, projection, {
        id: interaction.id,
        organizationId: interaction.organizationId,
        tenantId: interaction.tenantId,
      })
    }

    return { interactionId: interaction.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    return await loadInteractionSnapshot(em, result.interactionId)
  },
  buildLog: async ({ snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as InteractionSnapshot | undefined
    if (!before) return null
    const afterSnapshot = snapshots.after as InteractionSnapshot | undefined
    return {
      actionLabel: translate('customers.audit.interactions.update', 'Update interaction'),
      resourceKind: 'customers.interaction',
      resourceId: before.interaction.id,
      parentResourceKind: resolveParentResourceKind(before.interaction.entityKind),
      parentResourceId: before.interaction.entityId ?? null,
      tenantId: before.interaction.tenantId,
      organizationId: before.interaction.organizationId,
      snapshotBefore: before,
      snapshotAfter: afterSnapshot ?? null,
      payload: {
        undo: {
          before,
          after: afterSnapshot ?? null,
        } satisfies InteractionUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<InteractionUndoPayload>(logEntry, INTERACTION_UNDO_DATE_OPTIONS)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const { interaction, projections } = await runInTransaction(em, async (trx) => {
      let interaction = await findInteractionForWrite(trx, ctx, { id: before.interaction.id })
      await ensureInteractionRestoreAccess(ctx, trx, interaction, before.interaction)
      const entity = await resolveRestoredInteractionParent(trx, before.interaction, interaction)
      const previousEntityId = interactionParentId(interaction?.entity)

      if (!interaction) {
        interaction = trx.create(CustomerInteraction, {
          id: before.interaction.id,
          organizationId: before.interaction.organizationId,
          tenantId: before.interaction.tenantId,
          entity,
          interactionType: before.interaction.interactionType,
          title: before.interaction.title,
          body: before.interaction.body,
          bodyFormat: before.interaction.bodyFormat ?? null,
          status: before.interaction.status,
          scheduledAt: before.interaction.scheduledAt ?? null,
          occurredAt: before.interaction.occurredAt ?? null,
          priority: before.interaction.priority,
          authorUserId: before.interaction.authorUserId,
          ownerUserId: before.interaction.ownerUserId,
          dealId: before.interaction.dealId,
          source: before.interaction.source,
          appearanceIcon: before.interaction.appearanceIcon,
          appearanceColor: before.interaction.appearanceColor,
          durationMinutes: before.interaction.durationMinutes,
          timezone: before.interaction.timezone ?? null,
          location: before.interaction.location,
          meetingUrl: before.interaction.meetingUrl ?? null,
          meetingProvider: before.interaction.meetingProvider ?? null,
          meetingDetails: before.interaction.meetingDetails ?? null,
          allDay: before.interaction.allDay,
          recurrenceRule: before.interaction.recurrenceRule,
          recurrenceEnd: before.interaction.recurrenceEnd ?? null,
          participants: before.interaction.participants,
          reminderMinutes: before.interaction.reminderMinutes,
          visibility: before.interaction.visibility,
          linkedEntities: before.interaction.linkedEntities,
          guestPermissions: before.interaction.guestPermissions,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        trx.persist(interaction)
      } else {
        interaction.entity = entity
        interaction.interactionType = before.interaction.interactionType
        interaction.title = before.interaction.title
        interaction.body = before.interaction.body
        interaction.bodyFormat = before.interaction.bodyFormat ?? null
        interaction.status = before.interaction.status
        interaction.scheduledAt = before.interaction.scheduledAt ?? null
        interaction.occurredAt = before.interaction.occurredAt ?? null
        interaction.priority = before.interaction.priority
        interaction.authorUserId = before.interaction.authorUserId
        interaction.ownerUserId = before.interaction.ownerUserId
        interaction.dealId = before.interaction.dealId
        interaction.source = before.interaction.source
        interaction.appearanceIcon = before.interaction.appearanceIcon
        interaction.appearanceColor = before.interaction.appearanceColor
        interaction.durationMinutes = before.interaction.durationMinutes
        interaction.timezone = before.interaction.timezone ?? null
        interaction.location = before.interaction.location
        interaction.meetingUrl = before.interaction.meetingUrl ?? null
        interaction.meetingProvider = before.interaction.meetingProvider ?? null
        interaction.meetingDetails = before.interaction.meetingDetails ?? null
        interaction.allDay = before.interaction.allDay
        interaction.recurrenceRule = before.interaction.recurrenceRule
        interaction.recurrenceEnd = before.interaction.recurrenceEnd ?? null
        interaction.participants = before.interaction.participants
        interaction.reminderMinutes = before.interaction.reminderMinutes
        interaction.visibility = before.interaction.visibility
        interaction.linkedEntities = before.interaction.linkedEntities
        interaction.guestPermissions = before.interaction.guestPermissions
      }

      await trx.flush()
      const projections = await refreshInteractionProjections(trx, [
        before.interaction.entityId,
        previousEntityId,
        payload?.after?.interaction.entityId,
      ], interaction)

      const resetValues = buildCustomFieldResetMap(before.custom, payload?.after?.custom)
      if (Object.keys(resetValues).length) {
        await setCustomFieldsIfAny({
          dataEngine: createTransactionalDataEngine(ctx, trx),
          entityId: INTERACTION_ENTITY_ID,
          recordId: interaction.id,
          organizationId: interaction.organizationId,
          tenantId: interaction.tenantId,
          values: resetValues,
          notify: false,
        })
      }

      return {
        interaction,
        projections,
      }
    })

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: interaction,
      identifiers: {
        id: interaction.id,
        organizationId: interaction.organizationId,
        tenantId: interaction.tenantId,
      },
      syncOrigin: ctx.syncOrigin,
      indexer: interactionCrudIndexer,
      events: interactionCrudEvents,
    })
    for (const projection of projections) {
      await emitNextInteractionUpdatedEvent(ctx, projection, {
        id: interaction.id,
        organizationId: interaction.organizationId,
        tenantId: interaction.tenantId,
      })
    }
  },
}

// ─── Complete ───────────────────────────────────────────────────────

const completeInteractionCommand: CommandHandler<InteractionCompleteInput, { interactionId: string }> = {
  id: 'customers.interactions.complete',
  replayAuthorization: { features: ['customers.interactions.manage'] },
  prepareSnapshotInsideTransaction: true,
  async prepare(rawInput, ctx) {
    const parsed = interactionCompleteSchema.parse(rawInput)
    return prepareInteractionSnapshot(parsed.id, ctx)
  },
  async execute(rawInput, ctx) {
    const parsed = interactionCompleteSchema.parse(rawInput)
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const { interaction, entityId, projection } = await runInTransaction(em, async (trx) => {
      const interaction = await findInteractionForWrite(trx, ctx, { id: parsed.id, deletedAt: null })
      if (!interaction) {
        enforceRecordGoneIsConflict({ resourceKind: 'customers.interaction', resourceId: parsed.id, request: ctx.request ?? null })
        throw notFound('Interaction not found')
      }
      ensureTenantScope(ctx, interaction.tenantId)
      ensureOrganizationScope(ctx, interaction.organizationId)
      await ensureInteractionMutationAccess(ctx, trx, interaction)

      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'customers.interaction',
        resourceId: interaction.id,
        current: interaction.updatedAt,
        request: ctx.request ?? null,
      })

      interaction.status = INTERACTION_STATUS_COMPLETED
      interaction.occurredAt = parsed.occurredAt ?? new Date()
      await trx.flush()

      const entityId = interactionParentId(interaction.entity)
      const projection = await refreshInteractionProjection(trx, entityId, interaction)
      return { interaction, entityId, projection }
    }, ctx.beforeTransactionalWrite, rawInput)

    const identifiers = {
      id: interaction.id,
      organizationId: interaction.organizationId,
      tenantId: interaction.tenantId,
    }
    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: interaction,
      identifiers,
      syncOrigin: ctx.syncOrigin,
      indexer: interactionCrudIndexer,
      events: interactionCrudEvents,
    })
    await emitLifecycleEvent(ctx, 'customers.interaction.completed', {
      ...identifiers,
      entityId,
      interactionType: interaction.interactionType,
      status: interaction.status,
      source: interaction.source ?? null,
      occurredAt: interaction.occurredAt?.toISOString() ?? null,
      ...(ctx.syncOrigin ? { syncOrigin: ctx.syncOrigin } : {}),
    }, identifiers)
    await emitNextInteractionUpdatedEvent(ctx, projection, identifiers)

    return { interactionId: interaction.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadInteractionSnapshot(em, result.interactionId)
  },
  buildLog: async ({ snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as InteractionSnapshot | undefined
    if (!before) return null
    const afterSnapshot = snapshots.after as InteractionSnapshot | undefined
    return {
      actionLabel: translate('customers.audit.interactions.complete', 'Complete interaction'),
      resourceKind: 'customers.interaction',
      resourceId: before.interaction.id,
      parentResourceKind: resolveParentResourceKind(before.interaction.entityKind),
      parentResourceId: before.interaction.entityId ?? null,
      tenantId: before.interaction.tenantId,
      organizationId: before.interaction.organizationId,
      snapshotBefore: before,
      snapshotAfter: afterSnapshot ?? null,
      payload: {
        undo: {
          before,
          after: afterSnapshot ?? null,
        } satisfies InteractionUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<InteractionUndoPayload>(logEntry, INTERACTION_UNDO_DATE_OPTIONS)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const result = await runInTransaction(em, async (trx) => {
      const interaction = await findInteractionForWrite(trx, ctx, { id: before.interaction.id })
      if (!interaction) return null
      await ensureInteractionMutationAccess(ctx, trx, interaction)

      interaction.status = before.interaction.status
      interaction.occurredAt = before.interaction.occurredAt ?? null
      await trx.flush()

      const projection = await refreshInteractionProjection(trx, interactionParentId(interaction.entity), interaction)
      return { interaction, projection }
    })
    if (!result) return

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: result.interaction,
      identifiers: {
        id: result.interaction.id,
        organizationId: result.interaction.organizationId,
        tenantId: result.interaction.tenantId,
      },
      syncOrigin: ctx.syncOrigin,
      indexer: interactionCrudIndexer,
      events: interactionCrudEvents,
    })
    await emitInteractionRevertedEvent(ctx, {
      ...before.interaction,
      entityId: interactionParentId(result.interaction.entity),
    })
    await emitNextInteractionUpdatedEvent(ctx, result.projection, {
      id: result.interaction.id,
      organizationId: result.interaction.organizationId,
      tenantId: result.interaction.tenantId,
    })
  },
}

// ─── Cancel ─────────────────────────────────────────────────────────

const cancelInteractionCommand: CommandHandler<InteractionCancelInput, { interactionId: string }> = {
  id: 'customers.interactions.cancel',
  replayAuthorization: { features: ['customers.interactions.manage'] },
  prepareSnapshotInsideTransaction: true,
  async prepare(rawInput, ctx) {
    const parsed = interactionCancelSchema.parse(rawInput)
    return prepareInteractionSnapshot(parsed.id, ctx)
  },
  async execute(rawInput, ctx) {
    const parsed = interactionCancelSchema.parse(rawInput)
    const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
    const { interaction, entityId, projection } = await runInTransaction(em, async (trx) => {
      const interaction = await findInteractionForWrite(trx, ctx, { id: parsed.id, deletedAt: null })
      if (!interaction) {
        enforceRecordGoneIsConflict({ resourceKind: 'customers.interaction', resourceId: parsed.id, request: ctx.request ?? null })
        throw notFound('Interaction not found')
      }
      ensureTenantScope(ctx, interaction.tenantId)
      ensureOrganizationScope(ctx, interaction.organizationId)
      await ensureInteractionMutationAccess(ctx, trx, interaction)

      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'customers.interaction',
        resourceId: interaction.id,
        current: interaction.updatedAt,
        request: ctx.request ?? null,
      })

      interaction.status = INTERACTION_STATUS_CANCELED
      await trx.flush()

      const entityId = interactionParentId(interaction.entity)
      const projection = await refreshInteractionProjection(trx, entityId, interaction)
      return { interaction, entityId, projection }
    }, ctx.beforeTransactionalWrite, rawInput)

    const identifiers = {
      id: interaction.id,
      organizationId: interaction.organizationId,
      tenantId: interaction.tenantId,
    }
    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: interaction,
      identifiers,
      syncOrigin: ctx.syncOrigin,
      indexer: interactionCrudIndexer,
      events: interactionCrudEvents,
    })
    await emitLifecycleEvent(ctx, 'customers.interaction.canceled', {
      ...identifiers,
      entityId,
      interactionType: interaction.interactionType,
      status: interaction.status,
      source: interaction.source ?? null,
      ...(ctx.syncOrigin ? { syncOrigin: ctx.syncOrigin } : {}),
    }, identifiers)
    await emitNextInteractionUpdatedEvent(ctx, projection, identifiers)

    return { interactionId: interaction.id }
  },
  captureAfter: async (_input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return await loadInteractionSnapshot(em, result.interactionId)
  },
  buildLog: async ({ snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as InteractionSnapshot | undefined
    if (!before) return null
    const afterSnapshot = snapshots.after as InteractionSnapshot | undefined
    return {
      actionLabel: translate('customers.audit.interactions.cancel', 'Cancel interaction'),
      resourceKind: 'customers.interaction',
      resourceId: before.interaction.id,
      parentResourceKind: resolveParentResourceKind(before.interaction.entityKind),
      parentResourceId: before.interaction.entityId ?? null,
      tenantId: before.interaction.tenantId,
      organizationId: before.interaction.organizationId,
      snapshotBefore: before,
      snapshotAfter: afterSnapshot ?? null,
      payload: {
        undo: {
          before,
          after: afterSnapshot ?? null,
        } satisfies InteractionUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<InteractionUndoPayload>(logEntry, INTERACTION_UNDO_DATE_OPTIONS)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const result = await runInTransaction(em, async (trx) => {
      const interaction = await findInteractionForWrite(trx, ctx, { id: before.interaction.id })
      if (!interaction) return null
      await ensureInteractionMutationAccess(ctx, trx, interaction)

      interaction.status = before.interaction.status
      await trx.flush()

      const projection = await refreshInteractionProjection(trx, interactionParentId(interaction.entity), interaction)
      return { interaction, projection }
    })
    if (!result) return

    const de = (ctx.container.resolve('dataEngine') as DataEngine)
    await emitCrudUndoSideEffects({
      dataEngine: de,
      action: 'updated',
      entity: result.interaction,
      identifiers: {
        id: result.interaction.id,
        organizationId: result.interaction.organizationId,
        tenantId: result.interaction.tenantId,
      },
      syncOrigin: ctx.syncOrigin,
      indexer: interactionCrudIndexer,
      events: interactionCrudEvents,
    })
    await emitInteractionRevertedEvent(ctx, {
      ...before.interaction,
      entityId: interactionParentId(result.interaction.entity),
    })
    await emitNextInteractionUpdatedEvent(ctx, result.projection, {
      id: result.interaction.id,
      organizationId: result.interaction.organizationId,
      tenantId: result.interaction.tenantId,
    })
  },
}

// ─── Delete ─────────────────────────────────────────────────────────

const deleteInteractionCommand: CommandHandler<{ body?: Record<string, unknown>; query?: Record<string, unknown> }, { interactionId: string }> =
  {
    id: 'customers.interactions.delete',
    replayAuthorization: {
      features: [['customers.interactions.manage'], ['customers.activities.manage']],
    },
    authorizeReplay: (params) => authorizeInteractionReplay(params, 'delete'),
    prepareSnapshotInsideTransaction: true,
    async prepare(input, ctx) {
      const id = requireId(input, 'Interaction id required')
      return prepareInteractionSnapshot(id, ctx)
    },
    async execute(input, ctx) {
      const id = requireId(input, 'Interaction id required')
      const em = ctx.transactionalEm ?? (ctx.container.resolve('em') as EntityManager).fork()
      const { interaction, projection } = await runInTransaction(em, async (trx) => {
        const interaction = await findInteractionForWrite(trx, ctx, { id, deletedAt: null })
        if (!interaction) {
          enforceRecordGoneIsConflict({ resourceKind: 'customers.interaction', resourceId: id, request: ctx.request ?? null })
          throw notFound('Interaction not found')
        }
        ensureTenantScope(ctx, interaction.tenantId)
        ensureOrganizationScope(ctx, interaction.organizationId)
        await ensureInteractionMutationAccess(ctx, trx, interaction)

        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: 'customers.interaction',
          resourceId: interaction.id,
          current: interaction.updatedAt,
          request: ctx.request ?? null,
        })

        const entityId = interactionParentId(interaction.entity)
        interaction.deletedAt = new Date()
        await trx.flush()

        const projection = await refreshInteractionProjection(trx, entityId, interaction)
        return { interaction, projection }
      }, ctx.beforeTransactionalWrite, input)

      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      await emitCrudSideEffects({
        dataEngine: de,
        action: 'deleted',
        entity: interaction,
        identifiers: {
          id: interaction.id,
          organizationId: interaction.organizationId,
          tenantId: interaction.tenantId,
        },
        syncOrigin: ctx.syncOrigin,
        indexer: interactionCrudIndexer,
        events: interactionCrudEvents,
      })
      await emitNextInteractionUpdatedEvent(ctx, projection, {
        id: interaction.id,
        organizationId: interaction.organizationId,
        tenantId: interaction.tenantId,
      })
      return { interactionId: interaction.id }
    },
    buildLog: async ({ snapshots }) => {
      const before = snapshots.before as InteractionSnapshot | undefined
      if (!before) return null
      const { translate } = await resolveTranslations()
      return {
        actionLabel: translate('customers.audit.interactions.delete', 'Delete interaction'),
        resourceKind: 'customers.interaction',
        resourceId: before.interaction.id,
        parentResourceKind: resolveParentResourceKind(before.interaction.entityKind),
        parentResourceId: before.interaction.entityId ?? null,
        tenantId: before.interaction.tenantId,
        organizationId: before.interaction.organizationId,
        snapshotBefore: before,
        payload: {
          undo: {
            before,
          } satisfies InteractionUndoPayload,
        },
      }
    },
    undo: async ({ logEntry, ctx }) => {
      const payload = extractUndoPayload<InteractionUndoPayload>(logEntry, INTERACTION_UNDO_DATE_OPTIONS)
      const before = payload?.before
      if (!before) return
      const em = (ctx.container.resolve('em') as EntityManager).fork()
      const { interaction, projection } = await runInTransaction(em, async (trx) => {
        let interaction = await findInteractionForWrite(trx, ctx, { id: before.interaction.id })
        await ensureInteractionRestoreAccess(ctx, trx, interaction, before.interaction)
        const entity = await resolveRestoredInteractionParent(trx, before.interaction, interaction)
        if (!interaction) {
          interaction = trx.create(CustomerInteraction, {
            id: before.interaction.id,
            organizationId: before.interaction.organizationId,
            tenantId: before.interaction.tenantId,
            entity,
            interactionType: before.interaction.interactionType,
            title: before.interaction.title,
            body: before.interaction.body,
            bodyFormat: before.interaction.bodyFormat ?? null,
            status: before.interaction.status,
            scheduledAt: before.interaction.scheduledAt ?? null,
            occurredAt: before.interaction.occurredAt ?? null,
            priority: before.interaction.priority,
            authorUserId: before.interaction.authorUserId,
            ownerUserId: before.interaction.ownerUserId,
            dealId: before.interaction.dealId,
            source: before.interaction.source,
            appearanceIcon: before.interaction.appearanceIcon,
            appearanceColor: before.interaction.appearanceColor,
            durationMinutes: before.interaction.durationMinutes,
            timezone: before.interaction.timezone ?? null,
            location: before.interaction.location,
            meetingUrl: before.interaction.meetingUrl ?? null,
            meetingProvider: before.interaction.meetingProvider ?? null,
            meetingDetails: before.interaction.meetingDetails ?? null,
            allDay: before.interaction.allDay,
            recurrenceRule: before.interaction.recurrenceRule,
            recurrenceEnd: before.interaction.recurrenceEnd ?? null,
            participants: before.interaction.participants,
            reminderMinutes: before.interaction.reminderMinutes,
            visibility: before.interaction.visibility,
            linkedEntities: before.interaction.linkedEntities,
            guestPermissions: before.interaction.guestPermissions,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          trx.persist(interaction)
        } else {
          interaction.deletedAt = null
          interaction.entity = entity
          interaction.interactionType = before.interaction.interactionType
          interaction.title = before.interaction.title
          interaction.body = before.interaction.body
          interaction.bodyFormat = before.interaction.bodyFormat ?? null
          interaction.status = before.interaction.status
          interaction.scheduledAt = before.interaction.scheduledAt ?? null
          interaction.occurredAt = before.interaction.occurredAt ?? null
          interaction.priority = before.interaction.priority
          interaction.authorUserId = before.interaction.authorUserId
          interaction.ownerUserId = before.interaction.ownerUserId
          interaction.dealId = before.interaction.dealId
          interaction.source = before.interaction.source
          interaction.appearanceIcon = before.interaction.appearanceIcon
          interaction.appearanceColor = before.interaction.appearanceColor
          interaction.durationMinutes = before.interaction.durationMinutes
          interaction.timezone = before.interaction.timezone ?? null
          interaction.location = before.interaction.location
          interaction.meetingUrl = before.interaction.meetingUrl ?? null
          interaction.meetingProvider = before.interaction.meetingProvider ?? null
          interaction.meetingDetails = before.interaction.meetingDetails ?? null
          interaction.allDay = before.interaction.allDay
          interaction.recurrenceRule = before.interaction.recurrenceRule
          interaction.recurrenceEnd = before.interaction.recurrenceEnd ?? null
          interaction.participants = before.interaction.participants
          interaction.reminderMinutes = before.interaction.reminderMinutes
          interaction.visibility = before.interaction.visibility
          interaction.linkedEntities = before.interaction.linkedEntities
          interaction.guestPermissions = before.interaction.guestPermissions
        }
        await trx.flush()

        const projection = await refreshInteractionProjection(trx, before.interaction.entityId, interaction)

        const resetValues = buildCustomFieldResetMap(before.custom, undefined)
        if (Object.keys(resetValues).length) {
          await setCustomFieldsIfAny({
            dataEngine: createTransactionalDataEngine(ctx, trx),
            entityId: INTERACTION_ENTITY_ID,
            recordId: interaction.id,
            organizationId: interaction.organizationId,
            tenantId: interaction.tenantId,
            values: resetValues,
            notify: false,
          })
        }

        return { interaction, projection }
      })

      const de = (ctx.container.resolve('dataEngine') as DataEngine)
      await emitCrudUndoSideEffects({
        dataEngine: de,
        action: 'created',
        entity: interaction,
        identifiers: {
          id: interaction.id,
          organizationId: interaction.organizationId,
          tenantId: interaction.tenantId,
        },
        syncOrigin: ctx.syncOrigin,
        indexer: interactionCrudIndexer,
        events: interactionCrudEvents,
      })
      await emitNextInteractionUpdatedEvent(ctx, projection, {
        id: interaction.id,
        organizationId: interaction.organizationId,
        tenantId: interaction.tenantId,
      })
    },
  }

// ─── Recompute Next (internal repair) ────────────────────────────────

const recomputeNextSchema = z.object({ entityId: z.string().min(1) })

const recomputeNextCommand: CommandHandler<{ entityId: string }, { entityId: string }> = {
  id: 'customers.interaction.recompute_next',
  async execute(rawInput, ctx) {
    const parsed = recomputeNextSchema.parse(rawInput)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const projection = await recomputeNextInteraction(em, parsed.entityId)
    const entity = await requireTimelineParentEntity(em, parsed.entityId, {
      tenantId: ctx.auth?.tenantId ?? '',
      organizationId: ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? '',
    })
    await emitNextInteractionUpdatedEvent(ctx, {
      entityId: parsed.entityId,
      nextInteractionId: projection.nextInteractionId,
    }, {
      id: parsed.entityId,
      organizationId: entity.organizationId,
      tenantId: entity.tenantId,
    })
    return { entityId: parsed.entityId }
  },
}

registerCommand(createInteractionCommand)
registerCommand(updateInteractionCommand)
registerCommand(completeInteractionCommand)
registerCommand(cancelInteractionCommand)
registerCommand(deleteInteractionCommand)
registerCommand(recomputeNextCommand)
