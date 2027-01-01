import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { emitCrudSideEffects, emitCrudUndoSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { badRequest, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards, enforceRecordGoneIsConflict } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { CrudEventsConfig } from '@open-mercato/shared/lib/crud/types'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { assertActorCanModifySuperAdminUserTarget } from '@open-mercato/core/modules/auth/lib/grantChecks'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { AccessScopeReportingLine, type AccessScopeReportingLineSource } from '../data/entities'
import {
  accessScopeReportingLineClearSchema,
  accessScopeReportingLineSetSchema,
  type AccessScopeReportingLineClearInput,
  type AccessScopeReportingLineSetInput,
} from '../data/validators'
import { invalidateHierarchyCrudCaches } from '../lib/crudCacheResources'
import { invalidateGrantCaches } from '../services/grantAdministration'
import {
  applyReportingClosureChange,
  findLiveTenantUserIds,
  findReportingLine,
  lockTenantReportingHierarchy,
  readReportingCaps,
  type ReportingCapsConfigService,
} from '../services/reportingLines'

export const ACCESS_SCOPE_REPORTING_LINE_RESOURCE_KIND = 'access_scopes.reporting_line'

export const accessScopeReportingLineCrudEvents: CrudEventsConfig = {
  module: 'access_scopes',
  entity: 'reporting_line',
  persistent: true,
  buildPayload: (ctx) => ({
    id: ctx.identifiers.id,
    tenantId: ctx.identifiers.tenantId,
  }),
}

export type AccessScopeReportingLineSnapshot = {
  id: string
  tenantId: string
  userId: string
  managerUserId: string
  source: AccessScopeReportingLineSource
  updatedAt: string
}

type ReportingLineUndoPayload = {
  userId?: string
  before?: AccessScopeReportingLineSnapshot | null
  after?: AccessScopeReportingLineSnapshot | null
}

export type ReportingLineChangeResult = {
  id: string | null
  userId: string
  managerUserId: string | null
  source: AccessScopeReportingLineSource | null
  updatedAt: string | null
  changed: boolean
  skipped: 'protected_source' | null
}

export function snapshotReportingLine(line: AccessScopeReportingLine): AccessScopeReportingLineSnapshot {
  return {
    id: line.id,
    tenantId: line.tenantId,
    userId: line.userId,
    managerUserId: line.managerUserId,
    source: line.source,
    updatedAt: line.updatedAt.toISOString(),
  }
}

function forkEm(ctx: CommandRuntimeContext): EntityManager {
  return ctx.container.resolve<EntityManager>('em').fork()
}

function commandTenantId(ctx: CommandRuntimeContext): string | null {
  return ctx.auth?.tenantId ?? ctx.tenantId ?? null
}

async function requireTenantId(ctx: CommandRuntimeContext): Promise<string> {
  const tenantId = commandTenantId(ctx)
  if (tenantId) return tenantId
  const { translate } = await resolveTranslations()
  throw badRequest(translate('access_scopes.errors.tenantRequired', 'Tenant context is required.'))
}

async function assertUsersExist(em: EntityManager, tenantId: string, userIds: readonly string[]): Promise<void> {
  const live = await findLiveTenantUserIds(em, tenantId, userIds)
  if (userIds.every((userId) => live.has(userId))) return
  const { translate } = await resolveTranslations()
  throw notFound(translate('access_scopes.errors.userNotFound', 'The selected user was not found.'))
}

export function isProtectedFromSource(
  existing: AccessScopeReportingLineSource | null,
  incoming: AccessScopeReportingLineSource,
): boolean {
  return incoming === 'sso' && existing !== null && existing !== 'sso'
}

type ChangeInput = {
  tenantId: string
  userId: string
  managerUserId: string | null
  source: AccessScopeReportingLineSource
  expectedUpdatedAt: string | null
  expectedCurrentManagerId?: string | null
  requireCurrentAbsent?: boolean
  enforceLock: boolean
  protectSources: boolean
  undo?: boolean
}

const HIERARCHY_MANAGE_FEATURES = ['access_scopes.hierarchy.manage'] as const

async function assertHierarchyTenantWideAccess(ctx: CommandRuntimeContext, tenantId: string | null): Promise<void> {
  await requireTenantWideWriteAccess({
    container: ctx.container,
    userId: ctx.auth?.sub,
    tenantId,
    features: HIERARCHY_MANAGE_FEATURES,
    systemActor: ctx.systemActor === true,
  })
}

async function assertActorCanModifyReportingTarget(
  ctx: CommandRuntimeContext,
  em: EntityManager,
  tenantId: string,
  targetUserId: string,
): Promise<void> {
  if (!ctx.auth?.sub || ctx.systemActor === true) return
  const container = ctx.container as { hasRegistration?: (name: string) => boolean; resolve: typeof ctx.container.resolve }
  const rbacService = typeof container.hasRegistration === 'function' && !container.hasRegistration('rbacService')
    ? undefined
    : tryResolve<RbacService>(container, 'rbacService')
  if (!rbacService) return
  await assertActorCanModifySuperAdminUserTarget({
    em,
    rbacService,
    actorUserId: ctx.auth.sub,
    tenantId,
    targetUserId,
  })
}

async function reportingLineUndoConflict(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate('access_scopes.errors.reportingLineUndoConflict', 'This reporting line changed after the action you are undoing.'),
  })
}

async function changeReportingLine(ctx: CommandRuntimeContext, input: ChangeInput): Promise<ReportingLineChangeResult> {
  await assertHierarchyTenantWideAccess(ctx, input.tenantId)
  const em = forkEm(ctx)
  if (input.managerUserId) {
    await assertUsersExist(em, input.tenantId, [input.userId, input.managerUserId])
  } else {
    const existing = await findReportingLine(em, input.tenantId, input.userId)
    if (!existing) await assertUsersExist(em, input.tenantId, [input.userId])
  }
  await assertActorCanModifyReportingTarget(ctx, em, input.tenantId, input.userId)
  const caps = await readReportingCaps(tryResolve<ReportingCapsConfigService>(ctx.container, 'moduleConfigService'), input.tenantId)
  let line: AccessScopeReportingLine | null = null
  let skipped: ReportingLineChangeResult['skipped'] = null
  let changed = false
  let affectedAncestorIds: string[] = []
  await withAtomicFlush(em, [
    async () => {
      await lockTenantReportingHierarchy(em, input.tenantId)
      line = await findReportingLine(em, input.tenantId, input.userId)
      if (input.protectSources && isProtectedFromSource(line?.source ?? null, input.source)) {
        skipped = 'protected_source'
        return
      }
      if (input.requireCurrentAbsent && line !== null) {
        await reportingLineUndoConflict()
      }
      if (input.expectedCurrentManagerId !== undefined) {
        if (!line || line.managerUserId !== input.expectedCurrentManagerId) {
          await reportingLineUndoConflict()
        }
      }
      if (line && input.enforceLock) {
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: ACCESS_SCOPE_REPORTING_LINE_RESOURCE_KIND,
          resourceId: line.id,
          current: line.updatedAt,
          expected: input.expectedUpdatedAt,
          request: ctx.request ?? null,
        })
      }
      if (!line && input.enforceLock) {
        enforceRecordGoneIsConflict({
          resourceKind: ACCESS_SCOPE_REPORTING_LINE_RESOURCE_KIND,
          resourceId: input.userId,
          expected: input.expectedUpdatedAt,
          request: ctx.request ?? null,
        })
      }
      const currentManager = line?.managerUserId ?? null
      if (currentManager === input.managerUserId) {
        changed = line !== null && input.managerUserId !== null && line.source !== input.source
        return
      }
      const change = await applyReportingClosureChange(em, {
        tenantId: input.tenantId,
        userId: input.userId,
        managerUserId: input.managerUserId,
        caps,
      })
      affectedAncestorIds = change.affectedAncestorIds
      changed = true
    },
    () => {
      if (!changed) return
      const current = line as AccessScopeReportingLine | null
      if (input.managerUserId === null) {
        if (current) current.deletedAt = new Date()
        return
      }
      if (current) {
        current.managerUserId = input.managerUserId
        current.source = input.source
        return
      }
      line = em.create(AccessScopeReportingLine, {
        tenantId: input.tenantId,
        userId: input.userId,
        managerUserId: input.managerUserId,
        source: input.source,
      })
      em.persist(line)
    },
  ], { transaction: true, label: 'access_scopes.reporting_lines' })
  const finalLine = line as AccessScopeReportingLine | null
  if (changed && finalLine) await emitReportingLineSideEffects(ctx, finalLine, input.undo === true)
  if (affectedAncestorIds.length > 0) await invalidateAncestors(ctx, input.tenantId, affectedAncestorIds)
  const live = finalLine && finalLine.deletedAt === null ? finalLine : null
  return {
    id: finalLine?.id ?? null,
    userId: input.userId,
    managerUserId: live?.managerUserId ?? null,
    source: live?.source ?? null,
    updatedAt: live ? live.updatedAt.toISOString() : null,
    changed,
    skipped,
  }
}

async function emitReportingLineSideEffects(
  ctx: CommandRuntimeContext,
  line: AccessScopeReportingLine,
  undo = false,
): Promise<void> {
  const dataEngine = tryResolve<DataEngine>(ctx.container, 'dataEngine')
  if (!dataEngine) return
  const options = {
    dataEngine,
    action: 'updated' as const,
    entity: line,
    identifiers: { id: line.id, tenantId: line.tenantId, organizationId: null },
    events: accessScopeReportingLineCrudEvents,
  }
  if (undo) await emitCrudUndoSideEffects(options)
  else await emitCrudSideEffects(options)
}

export async function invalidateAncestors(
  ctx: Pick<CommandRuntimeContext, 'container'>,
  tenantId: string,
  ancestorIds: readonly string[],
): Promise<void> {
  for (const userId of ancestorIds) {
    await invalidateGrantCaches(ctx.container, { tenantId, userId })
  }
  await invalidateHierarchyCrudCaches(ctx.container, tenantId)
}

async function loadSnapshot(ctx: CommandRuntimeContext, userId: string): Promise<AccessScopeReportingLineSnapshot | null> {
  const tenantId = commandTenantId(ctx)
  if (!tenantId) return null
  const line = await findReportingLine(forkEm(ctx), tenantId, userId)
  return line ? snapshotReportingLine(line) : null
}

async function buildReportingLog(
  snapshots: { before?: unknown; after?: unknown },
  userId: string,
  actionKey: string,
  fallback: string,
) {
  const before = (snapshots.before as AccessScopeReportingLineSnapshot | undefined) ?? null
  const after = (snapshots.after as AccessScopeReportingLineSnapshot | undefined) ?? null
  const { translate } = await resolveTranslations()
  const subject = after ?? before
  return {
    actionLabel: translate(actionKey, fallback),
    resourceKind: ACCESS_SCOPE_REPORTING_LINE_RESOURCE_KIND,
    resourceId: subject?.id ?? null,
    tenantId: subject?.tenantId ?? null,
    organizationId: null,
    snapshotBefore: before,
    snapshotAfter: after,
    payload: { undo: { userId, before, after } satisfies ReportingLineUndoPayload },
  }
}

async function authorizeReportingLineReplay(
  ctx: CommandRuntimeContext,
  logEntry: { tenantId?: string | null; payload?: unknown; snapshotBefore?: unknown; snapshotAfter?: unknown },
): Promise<void> {
  const payload = extractUndoPayload<ReportingLineUndoPayload>(logEntry as never)
  const tenantId = commandTenantId(ctx) ?? logEntry.tenantId ?? payload?.after?.tenantId ?? payload?.before?.tenantId ?? null
  await assertHierarchyTenantWideAccess(ctx, tenantId)
  const userId = payload?.userId ?? payload?.after?.userId ?? payload?.before?.userId ?? null
  if (tenantId && userId) {
    await assertActorCanModifyReportingTarget(ctx, forkEm(ctx), tenantId, userId)
  }
}

async function undoReportingLine(
  ctx: CommandRuntimeContext,
  payload: ReportingLineUndoPayload | null,
  options: { requireAbsentWhenAfterNull?: boolean } = {},
): Promise<void> {
  const tenantId = commandTenantId(ctx)
  await assertHierarchyTenantWideAccess(ctx, tenantId)
  const userId = payload?.userId ?? payload?.after?.userId ?? payload?.before?.userId ?? null
  if (!tenantId || !userId) return
  const target = payload?.after ?? payload?.before ?? null
  if (target && target.tenantId !== tenantId) return
  const before = payload?.before ?? null
  const after = payload?.after ?? null
  await changeReportingLine(ctx, {
    tenantId,
    userId,
    managerUserId: before?.managerUserId ?? null,
    source: before?.source ?? 'manual',
    expectedUpdatedAt: after?.updatedAt ?? null,
    ...(after
      ? { expectedCurrentManagerId: after.managerUserId }
      : options.requireAbsentWhenAfterNull
        ? { requireCurrentAbsent: true }
        : {}),
    enforceLock: Boolean(after),
    protectSources: false,
    undo: true,
  })
}

const setReportingLineCommand: CommandHandler<AccessScopeReportingLineSetInput, ReportingLineChangeResult> = {
  id: 'access_scopes.reporting_lines.set',
  replayAuthorization: { features: HIERARCHY_MANAGE_FEATURES, tenantWide: true },
  async prepare(rawInput, ctx) {
    const input = accessScopeReportingLineSetSchema.parse(rawInput)
    const before = await loadSnapshot(ctx, input.userId)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const input = accessScopeReportingLineSetSchema.parse(rawInput)
    return changeReportingLine(ctx, {
      tenantId: await requireTenantId(ctx),
      userId: input.userId,
      managerUserId: input.managerUserId,
      source: input.source,
      expectedUpdatedAt: input.updatedAt ?? null,
      enforceLock: true,
      protectSources: true,
    })
  },
  captureAfter: async (input, _result, ctx) => loadSnapshot(ctx, accessScopeReportingLineSetSchema.parse(input).userId),
  buildLog: async ({ input, snapshots }) => buildReportingLog(
    snapshots,
    accessScopeReportingLineSetSchema.parse(input).userId,
    'access_scopes.audit.reportingLines.set',
    'Set manager',
  ),
  authorizeReplay: async ({ ctx, logEntry }) => authorizeReportingLineReplay(ctx, logEntry),
  undo: async ({ ctx, logEntry }) => undoReportingLine(ctx, extractUndoPayload<ReportingLineUndoPayload>(logEntry)),
}

const clearReportingLineCommand: CommandHandler<AccessScopeReportingLineClearInput, ReportingLineChangeResult> = {
  id: 'access_scopes.reporting_lines.clear',
  replayAuthorization: { features: HIERARCHY_MANAGE_FEATURES, tenantWide: true },
  async prepare(rawInput, ctx) {
    const input = accessScopeReportingLineClearSchema.parse(rawInput)
    const before = await loadSnapshot(ctx, input.userId)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const input = accessScopeReportingLineClearSchema.parse(rawInput)
    return changeReportingLine(ctx, {
      tenantId: await requireTenantId(ctx),
      userId: input.userId,
      managerUserId: null,
      source: input.source,
      expectedUpdatedAt: input.updatedAt ?? null,
      enforceLock: true,
      protectSources: true,
    })
  },
  captureAfter: async (input, _result, ctx) => loadSnapshot(ctx, accessScopeReportingLineClearSchema.parse(input).userId),
  buildLog: async ({ input, snapshots }) => buildReportingLog(
    snapshots,
    accessScopeReportingLineClearSchema.parse(input).userId,
    'access_scopes.audit.reportingLines.clear',
    'Clear manager',
  ),
  authorizeReplay: async ({ ctx, logEntry }) => authorizeReportingLineReplay(ctx, logEntry),
  undo: async ({ ctx, logEntry }) => undoReportingLine(
    ctx,
    extractUndoPayload<ReportingLineUndoPayload>(logEntry),
    { requireAbsentWhenAfterNull: true },
  ),
}

registerCommand(setReportingLineCommand)
registerCommand(clearReportingLineCommand)

export { clearReportingLineCommand, setReportingLineCommand }
