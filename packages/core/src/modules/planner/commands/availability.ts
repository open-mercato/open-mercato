import type {
  CommandHandler,
  CommandReplayAuthorizationArgs,
  CommandReplayOperation,
  CommandRuntimeContext,
  CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { PlannerAvailabilityRule } from '../data/entities'
import {
  plannerAvailabilityRuleCreateSchema,
  plannerAvailabilityRuleUpdateSchema,
  type PlannerAvailabilityRuleCreateInput,
  type PlannerAvailabilityRuleUpdateInput,
} from '../data/validators'
import { assertAvailabilityWriteAccess } from '../api/access'
import { warnOnUnresolvableTimeZone } from '../lib/availabilityTimezone'
import {
  applyScopeToWhere,
  assertValidCommandOrganizationScope,
  commandActorScope,
  ensureOrganizationScope,
  ensureTenantScope,
  explicitPlannerCommandScope,
  extractUndoPayload,
  type PlannerCommandScope,
} from './shared'
import type { PlannerAvailabilityKind, PlannerAvailabilitySubjectType } from '../data/entities'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'

const AVAILABILITY_RULE_RESOURCE_KIND = 'planner.availability.rule'

type AvailabilityRuleSnapshot = {
  id: string
  tenantId: string
  organizationId: string
  subjectType: PlannerAvailabilitySubjectType
  subjectId: string
  timezone: string
  rrule: string
  exdates: string[]
  kind: PlannerAvailabilityKind
  note: string | null
  unavailabilityReasonEntryId: string | null
  unavailabilityReasonValue: string | null
  deletedAt: Date | null
}

type AvailabilityRuleUndoPayload = {
  before?: AvailabilityRuleSnapshot | null
  after?: AvailabilityRuleSnapshot | null
}

async function loadAvailabilityRuleSnapshot(
  em: EntityManager,
  id: string,
  scope: PlannerCommandScope,
): Promise<AvailabilityRuleSnapshot | null> {
  const record = await em.findOne(
    PlannerAvailabilityRule,
    applyScopeToWhere<PlannerAvailabilityRule>({ id }, scope),
  )
  if (!record) return null
  return {
    id: record.id,
    tenantId: record.tenantId,
    organizationId: record.organizationId,
    subjectType: record.subjectType,
    subjectId: record.subjectId,
    timezone: record.timezone,
    rrule: record.rrule,
    exdates: [...(record.exdates ?? [])],
    kind: record.kind,
    note: record.note ?? null,
    unavailabilityReasonEntryId: record.unavailabilityReasonEntryId ?? null,
    unavailabilityReasonValue: record.unavailabilityReasonValue ?? null,
    deletedAt: record.deletedAt ?? null,
  }
}

async function restoreAvailabilityRuleFromSnapshot(em: EntityManager, snapshot: AvailabilityRuleSnapshot): Promise<void> {
  let record = await em.findOne(PlannerAvailabilityRule, {
    id: snapshot.id,
    tenantId: snapshot.tenantId,
    organizationId: snapshot.organizationId,
  })
  if (!record) {
    record = em.create(PlannerAvailabilityRule, {
      id: snapshot.id,
      tenantId: snapshot.tenantId,
      organizationId: snapshot.organizationId,
      subjectType: snapshot.subjectType,
      subjectId: snapshot.subjectId,
      timezone: snapshot.timezone,
      rrule: snapshot.rrule,
      exdates: snapshot.exdates ?? [],
      kind: snapshot.kind ?? 'availability',
      note: snapshot.note ?? null,
      unavailabilityReasonEntryId: snapshot.unavailabilityReasonEntryId ?? null,
      unavailabilityReasonValue: snapshot.unavailabilityReasonValue ?? null,
      createdAt: new Date(),
      updatedAt: new Date(),
    })
    em.persist(record)
  } else {
    record.subjectType = snapshot.subjectType
    record.subjectId = snapshot.subjectId
    record.timezone = snapshot.timezone
    record.rrule = snapshot.rrule
    record.exdates = snapshot.exdates ?? []
    record.kind = snapshot.kind ?? 'availability'
    record.note = snapshot.note ?? null
    record.unavailabilityReasonEntryId = snapshot.unavailabilityReasonEntryId ?? null
    record.unavailabilityReasonValue = snapshot.unavailabilityReasonValue ?? null
    record.deletedAt = snapshot.deletedAt ?? null
  }
}

type AvailabilityRuleReplayKind = 'create' | 'update' | 'delete'

type AvailabilityReplaySubject = {
  subjectType: string
  subjectId: string
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isNonEmptyPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0)
}

function extractStoredRedoInputs(
  operation: CommandReplayOperation,
  input: unknown,
  logEntry: CommandUndoLogEntry,
): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = []
  const direct = asPlainRecord(input)
  const fromDirect = direct && '__redoInput' in direct
    ? (isNonEmptyPlainRecord(direct.__redoInput) ? direct.__redoInput : null)
    : null
  const isPureUndoEnvelope = direct !== null
    && !('__redoInput' in direct)
    && Object.keys(direct).length === 1
    && Object.keys(direct)[0] === 'undo'
  const liveDirect = fromDirect ?? (
    direct && !('__redoInput' in direct) && !isPureUndoEnvelope && Object.keys(direct).length > 0
      ? direct
      : null
  )
  const payload = asPlainRecord(logEntry.commandPayload)
  const fromPayload = payload && '__redoInput' in payload && isNonEmptyPlainRecord(payload.__redoInput)
    ? payload.__redoInput
    : null
  if (operation === 'redo') {
    if (liveDirect) results.push(liveDirect)
    if (fromPayload && fromPayload !== liveDirect) results.push(fromPayload)
    return results
  }
  if (fromDirect) {
    results.push(fromDirect)
  } else if (fromPayload) {
    results.push(fromPayload)
  }
  return results
}

function resolveOptionalPlannerEm(ctx: CommandRuntimeContext, explicitEm?: unknown): EntityManager | null {
  if (explicitEm && typeof (explicitEm as Partial<EntityManager>).findOne === 'function') {
    return explicitEm as EntityManager
  }
  if (ctx.transactionalEm) return ctx.transactionalEm
  try {
    const resolved = ctx.container.resolve('em') as EntityManager | undefined
    return resolved && typeof resolved.findOne === 'function' ? resolved : null
  } catch {
    return null
  }
}

function toAvailabilityRuleSnapshotCandidate(value: unknown): AvailabilityRuleSnapshot | null {
  const record = asPlainRecord(value)
  if (!record) return null
  const id = readNonEmptyString(record.id)
  const subjectType = readNonEmptyString(record.subjectType)
  const subjectId = readNonEmptyString(record.subjectId)
  if (!id && !subjectType && !subjectId) return null
  return record as unknown as AvailabilityRuleSnapshot
}

async function authorizeAvailabilityRuleReplay(
  commandKind: AvailabilityRuleReplayKind,
  params: {
    operation: CommandReplayOperation
    input: unknown
    ctx: CommandRuntimeContext
    logEntry: CommandUndoLogEntry
    em?: unknown
  },
): Promise<void> {
  const { operation, input, ctx, logEntry, em } = params
  if (ctx.systemActor === true && !ctx.auth) return
  const { translate } = await resolveTranslations()
  if (!ctx.auth?.sub) {
    throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
  }

  const payload = extractUndoPayload<AvailabilityRuleUndoPayload>(logEntry)
  const before = payload?.before ?? toAvailabilityRuleSnapshotCandidate(logEntry.snapshotBefore)
  const after = payload?.after ?? toAvailabilityRuleSnapshotCandidate(logEntry.snapshotAfter)
  const redoInputs = operation === 'redo' ? extractStoredRedoInputs(operation, input, logEntry) : []
  const firstRedoInputId = redoInputs
    .map((candidate) => readNonEmptyString(candidate.id))
    .find((id): id is string => Boolean(id)) ?? null
  const firstRedoTenantId = redoInputs
    .map((candidate) => readNonEmptyString(candidate.tenantId))
    .find((id): id is string => Boolean(id)) ?? null
  const firstRedoOrgId = redoInputs
    .map((candidate) => readNonEmptyString(candidate.organizationId))
    .find((id): id is string => Boolean(id)) ?? null

  const ruleId = readNonEmptyString(after?.id)
    ?? readNonEmptyString(before?.id)
    ?? readNonEmptyString(logEntry.resourceId)
    ?? firstRedoInputId

  if (operation === 'redo' && commandKind !== 'create') {
    const canonicalRuleIds = [
      readNonEmptyString(after?.id),
      readNonEmptyString(before?.id),
      readNonEmptyString(logEntry.resourceId),
    ].filter((id): id is string => Boolean(id))
    const seenRedoIds = new Set<string>()
    for (const redoInput of redoInputs) {
      const redoInputId = readNonEmptyString(redoInput.id)
      if (!redoInputId) continue
      seenRedoIds.add(redoInputId)
      if (canonicalRuleIds.some((candidateId) => candidateId !== redoInputId)) {
        throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
      }
    }
    if (seenRedoIds.size > 1) {
      throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
    }
  }

  const tenantIds = new Set<string>()
  const organizationIds = new Set<string>()
  for (const candidate of [
    before?.tenantId,
    after?.tenantId,
    ...redoInputs.map((redoInput) => readNonEmptyString(redoInput.tenantId)),
    logEntry.tenantId,
  ]) {
    const normalized = readNonEmptyString(candidate)
    if (normalized) tenantIds.add(normalized)
  }
  for (const candidate of [
    before?.organizationId,
    after?.organizationId,
    ...redoInputs.map((redoInput) => readNonEmptyString(redoInput.organizationId)),
    logEntry.organizationId,
  ]) {
    const normalized = readNonEmptyString(candidate)
    if (normalized) organizationIds.add(normalized)
  }

  if (tenantIds.size === 0 || organizationIds.size === 0) {
    throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
  }
  for (const tenantId of tenantIds) ensureTenantScope(ctx, tenantId)
  for (const organizationId of organizationIds) ensureOrganizationScope(ctx, organizationId)

  const scopedTenantId = readNonEmptyString(operation === 'undo' ? before?.tenantId ?? after?.tenantId : after?.tenantId ?? before?.tenantId)
    ?? firstRedoTenantId
    ?? readNonEmptyString(logEntry.tenantId)
  const scopedOrgId = readNonEmptyString(operation === 'undo' ? before?.organizationId ?? after?.organizationId : after?.organizationId ?? before?.organizationId)
    ?? firstRedoOrgId
    ?? readNonEmptyString(logEntry.organizationId)

  const resolvedEm = resolveOptionalPlannerEm(ctx, em)
  if (ruleId && !resolvedEm) {
    throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
  }
  const liveRecord = resolvedEm && ruleId && scopedTenantId && scopedOrgId
    ? await resolvedEm.findOne(PlannerAvailabilityRule, {
        id: ruleId,
        tenantId: scopedTenantId,
        organizationId: scopedOrgId,
      })
    : null

  if (liveRecord?.tenantId) ensureTenantScope(ctx, liveRecord.tenantId)
  if (liveRecord?.organizationId) ensureOrganizationScope(ctx, liveRecord.organizationId)

  const targetOrganizationId = readNonEmptyString(liveRecord?.organizationId) ?? scopedOrgId

  const requiresUnavailability = [
    liveRecord?.kind,
    before?.kind,
    after?.kind,
    ...redoInputs.map((redoInput) => readNonEmptyString(redoInput.kind)),
  ].includes('unavailability')

  // Verify write access on the primary subject and forbid non-canManageAll replay
  // whenever any observed subject (live record, before/after snapshots, redo input)
  // differs from the actor's own member subject (prevents self-only actors from
  // undoing or overwriting a rule that was reassigned to another member).
  const candidates: AvailabilityReplaySubject[] = []
  const pushSubject = (subjectTypeRaw: unknown, subjectIdRaw: unknown) => {
    const subjectType = readNonEmptyString(subjectTypeRaw)
    const subjectId = readNonEmptyString(subjectIdRaw)
    if (subjectType && subjectId) candidates.push({ subjectType, subjectId })
  }
  pushSubject(liveRecord?.subjectType, liveRecord?.subjectId)
  if (commandKind === 'create') {
    pushSubject(after?.subjectType, after?.subjectId)
    pushSubject(before?.subjectType, before?.subjectId)
  } else {
    pushSubject(before?.subjectType, before?.subjectId)
    pushSubject(after?.subjectType, after?.subjectId)
  }
  for (const redoInput of redoInputs) {
    if (redoInput.subjectType !== undefined || redoInput.subjectId !== undefined) {
      const fallback = candidates[0]
      pushSubject(
        redoInput.subjectType ?? fallback?.subjectType,
        redoInput.subjectId ?? fallback?.subjectId,
      )
    }
  }

  const primary = candidates[0]
  if (!primary) {
    throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
  }

  const access = await assertAvailabilityWriteAccess(
    ctx,
    {
      subjectType: primary.subjectType,
      subjectId: primary.subjectId,
      requiresUnavailability,
      organizationId: targetOrganizationId,
    },
    translate,
  )

  if (!access.canManageAll) {
    for (const candidate of candidates) {
      if (candidate.subjectType !== primary.subjectType || candidate.subjectId !== primary.subjectId) {
        throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
      }
    }
    for (const redoInput of redoInputs) {
      const explicitSubjectType = readNonEmptyString(redoInput.subjectType)
      const explicitSubjectId = readNonEmptyString(redoInput.subjectId)
      if (explicitSubjectType && explicitSubjectType !== primary.subjectType) {
        throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
      }
      if (explicitSubjectId && explicitSubjectId !== primary.subjectId) {
        throw new CrudHttpError(403, { error: translate('planner.availability.errors.unauthorized', 'Unauthorized') })
      }
    }
  }
}


const createAvailabilityRuleCommand: CommandHandler<PlannerAvailabilityRuleCreateInput, { ruleId: string }> = {
  id: 'planner.availability.create',
  replayAuthorization: {
    custom: true,
  },
  authorizeReplay: (params: CommandReplayAuthorizationArgs<PlannerAvailabilityRuleCreateInput>) =>
    authorizeAvailabilityRuleReplay('create', params),
  async execute(input, ctx) {
    assertValidCommandOrganizationScope(ctx)
    const parsed = plannerAvailabilityRuleCreateSchema.parse(input)
    ensureTenantScope(ctx, parsed.tenantId)
    ensureOrganizationScope(ctx, parsed.organizationId)

    warnOnUnresolvableTimeZone(parsed.timezone, 'planner.availability.create')

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const now = new Date()
    const kind = parsed.kind ?? 'availability'
    const unavailabilityReasonEntryId = kind === 'unavailability' ? parsed.unavailabilityReasonEntryId ?? null : null
    const unavailabilityReasonValue = kind === 'unavailability'
      ? (parsed.unavailabilityReasonValue ?? null)
      : null
    const record = em.create(PlannerAvailabilityRule, {
      tenantId: parsed.tenantId,
      organizationId: parsed.organizationId,
      subjectType: parsed.subjectType,
      subjectId: parsed.subjectId,
      timezone: parsed.timezone,
      rrule: parsed.rrule,
      exdates: parsed.exdates ?? [],
      kind,
      note: parsed.note ?? null,
      unavailabilityReasonEntryId,
      unavailabilityReasonValue,
      createdAt: now,
      updatedAt: now,
    })
    em.persist(record)
    await em.flush()
    return { ruleId: record.id }
  },
  captureAfter: async (input, result, ctx) => {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    return loadAvailabilityRuleSnapshot(
      em,
      result.ruleId,
      explicitPlannerCommandScope(input.tenantId, input.organizationId),
    )
  },
  buildLog: async ({ input, result, ctx, snapshots }) => {
    const snapshot = snapshots.after as AvailabilityRuleSnapshot | undefined
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('planner.audit.availability.create', 'Create availability rule'),
      resourceKind: AVAILABILITY_RULE_RESOURCE_KIND,
      resourceId: result?.ruleId ?? null,
      tenantId: input?.tenantId ?? snapshot?.tenantId ?? ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? snapshot?.organizationId ?? ctx.selectedOrganizationId ?? null,
      snapshotAfter: snapshot ?? null,
      payload: {
        undo: {
          after: snapshot,
        } satisfies AvailabilityRuleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AvailabilityRuleUndoPayload>(logEntry)
    const after = payload?.after ?? toAvailabilityRuleSnapshotCandidate(logEntry?.snapshotAfter)
    const ruleId = after?.id ?? logEntry?.resourceId ?? null
    if (!ruleId) return
    const tenantId = after?.tenantId ?? logEntry?.tenantId ?? null
    const organizationId = after?.organizationId ?? logEntry?.organizationId ?? null
    if (tenantId) ensureTenantScope(ctx, tenantId)
    if (organizationId) ensureOrganizationScope(ctx, organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const where: Record<string, unknown> = { id: ruleId }
    if (tenantId) where.tenantId = tenantId
    if (organizationId) where.organizationId = organizationId
    const record = await em.findOne(PlannerAvailabilityRule, where)
    if (record) {
      ensureTenantScope(ctx, record.tenantId)
      ensureOrganizationScope(ctx, record.organizationId)
      record.deletedAt = new Date()
      await em.flush()
    }
  },
  redo: async ({ logEntry, ctx }) => {
    const after = resolveRedoSnapshot<AvailabilityRuleSnapshot>(logEntry)
    if (!after) throw new CrudHttpError(400, { error: '[internal] redo snapshot unavailable for availability rule create' })
    ensureTenantScope(ctx, after.tenantId)
    ensureOrganizationScope(ctx, after.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await restoreAvailabilityRuleFromSnapshot(em, { ...after, deletedAt: null })
    await em.flush()
    return { ruleId: after.id }
  },
}

const updateAvailabilityRuleCommand: CommandHandler<PlannerAvailabilityRuleUpdateInput, { ruleId: string }> = {
  id: 'planner.availability.update',
  replayAuthorization: {
    custom: true,
  },
  authorizeReplay: (params: CommandReplayAuthorizationArgs<PlannerAvailabilityRuleUpdateInput>) =>
    authorizeAvailabilityRuleReplay('update', params),
  async prepare(input, ctx) {
    assertValidCommandOrganizationScope(ctx)
    const parsed = plannerAvailabilityRuleUpdateSchema.parse(input)
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadAvailabilityRuleSnapshot(em, parsed.id, commandActorScope(ctx))
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    assertValidCommandOrganizationScope(ctx)
    const parsed = plannerAvailabilityRuleUpdateSchema.parse(input)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(
      PlannerAvailabilityRule,
      applyScopeToWhere<PlannerAvailabilityRule>(
        { id: parsed.id, deletedAt: null },
        commandActorScope(ctx),
      ),
    )
    if (!record) throw new CrudHttpError(404, { error: 'Planner availability rule not found.' })
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)

    if (parsed.subjectType !== undefined) record.subjectType = parsed.subjectType
    if (parsed.subjectId !== undefined) record.subjectId = parsed.subjectId
    if (parsed.timezone !== undefined) {
      warnOnUnresolvableTimeZone(parsed.timezone, 'planner.availability.update')
      record.timezone = parsed.timezone
    }
    if (parsed.rrule !== undefined) record.rrule = parsed.rrule
    if (parsed.exdates !== undefined) record.exdates = parsed.exdates
    if (parsed.kind !== undefined) record.kind = parsed.kind
    if (parsed.note !== undefined) record.note = parsed.note ?? null
    const nextKind = parsed.kind ?? record.kind
    if (nextKind !== 'unavailability') {
      record.unavailabilityReasonEntryId = null
      record.unavailabilityReasonValue = null
    } else {
      if (parsed.unavailabilityReasonEntryId !== undefined) {
        record.unavailabilityReasonEntryId = parsed.unavailabilityReasonEntryId ?? null
      }
      if (parsed.unavailabilityReasonValue !== undefined) {
        record.unavailabilityReasonValue = parsed.unavailabilityReasonValue ?? null
      }
    }

    await em.flush()
    return { ruleId: record.id }
  },
  buildLog: async ({ snapshots, input, result, ctx }) => {
    const before = snapshots.before as AvailabilityRuleSnapshot | undefined
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const afterSnapshot = before
      ? await loadAvailabilityRuleSnapshot(
          em,
          before.id,
          explicitPlannerCommandScope(before.tenantId, before.organizationId),
        )
      : null
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('planner.audit.availability.update', 'Update availability rule'),
      resourceKind: AVAILABILITY_RULE_RESOURCE_KIND,
      resourceId: result?.ruleId ?? input?.id ?? null,
      tenantId: before?.tenantId ?? afterSnapshot?.tenantId ?? ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: before?.organizationId ?? afterSnapshot?.organizationId ?? ctx.selectedOrganizationId ?? null,
      snapshotBefore: before ?? null,
      snapshotAfter: afterSnapshot ?? null,
      payload: {
        undo: {
          before: before ?? null,
          after: afterSnapshot ?? null,
        } satisfies AvailabilityRuleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AvailabilityRuleUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await restoreAvailabilityRuleFromSnapshot(em, before)
    await em.flush()
  },
}

const deleteAvailabilityRuleCommand: CommandHandler<{ id?: string }, { ruleId: string }> = {
  id: 'planner.availability.delete',
  replayAuthorization: {
    custom: true,
  },
  authorizeReplay: (params: CommandReplayAuthorizationArgs<{ id?: string }>) =>
    authorizeAvailabilityRuleReplay('delete', params),
  async prepare(input, ctx) {
    assertValidCommandOrganizationScope(ctx)
    const id = input?.id
    if (!id) return {}
    const em = (ctx.container.resolve('em') as EntityManager)
    const snapshot = await loadAvailabilityRuleSnapshot(em, id, commandActorScope(ctx))
    return snapshot ? { before: snapshot } : {}
  },
  async execute(input, ctx) {
    assertValidCommandOrganizationScope(ctx)
    const id = input?.id
    if (!id) throw new CrudHttpError(400, { error: 'Availability rule id is required.' })
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const record = await em.findOne(
      PlannerAvailabilityRule,
      applyScopeToWhere<PlannerAvailabilityRule>({ id, deletedAt: null }, commandActorScope(ctx)),
    )
    if (!record) return { ruleId: id }
    ensureTenantScope(ctx, record.tenantId)
    ensureOrganizationScope(ctx, record.organizationId)
    record.deletedAt = new Date()
    await em.flush()
    return { ruleId: record.id }
  },
  buildLog: async ({ snapshots, input, result, ctx }) => {
    const before = snapshots.before as AvailabilityRuleSnapshot | undefined
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('planner.audit.availability.delete', 'Delete availability rule'),
      resourceKind: AVAILABILITY_RULE_RESOURCE_KIND,
      resourceId: result?.ruleId ?? input?.id ?? null,
      tenantId: before?.tenantId ?? ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: before?.organizationId ?? ctx.selectedOrganizationId ?? null,
      snapshotBefore: before ?? null,
      payload: {
        undo: {
          before: before ?? null,
        } satisfies AvailabilityRuleUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AvailabilityRuleUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    ensureTenantScope(ctx, before.tenantId)
    ensureOrganizationScope(ctx, before.organizationId)
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await restoreAvailabilityRuleFromSnapshot(em, { ...before, deletedAt: null })
    await em.flush()
  },
}

registerCommand(createAvailabilityRuleCommand)
registerCommand(updateAvailabilityRuleCommand)
registerCommand(deleteAvailabilityRuleCommand)
