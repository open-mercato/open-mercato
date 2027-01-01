import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'
import { badRequest, CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  enforceCommandOptimisticLockWithGuards,
  optimisticLockConflictFromUniqueViolation,
  readOptimisticLockExpected,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  accessScopeReportingCapsUpdateSchema,
  type AccessScopeReportingCapsUpdateInput,
} from '../data/validators'
import {
  invalidateReportingCapsCaches,
  loadReportingCapsState,
  writeReportingCaps,
  type ReportingCapsState,
  type ReportingCapsStore,
} from '../services/reportingCaps'

export const ACCESS_SCOPE_REPORTING_CAPS_RESOURCE_KIND = 'access_scopes.reporting_caps'

type ReportingCapsUndoPayload = {
  before?: ReportingCapsState | null
  after?: ReportingCapsState | null
}

export type ReportingCapsUpdateResult = ReportingCapsState

async function requireTenantId(ctx: CommandRuntimeContext): Promise<string> {
  const tenantId = ctx.auth?.tenantId ?? null
  if (tenantId) return tenantId
  const { translate } = await resolveTranslations()
  throw badRequest(translate('access_scopes.errors.tenantRequired', 'Tenant context is required.'))
}

export async function requireReportingCapsStore(ctx: Pick<CommandRuntimeContext, 'container'>): Promise<ReportingCapsStore> {
  const store = tryResolve<Partial<ReportingCapsStore>>(ctx.container, 'moduleConfigService')
  if (store && typeof store.getRecord === 'function' && typeof store.setValue === 'function') {
    return store as ReportingCapsStore
  }
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(503, {
    error: translate('access_scopes.errors.reportingCapsUnavailable', 'Hierarchy limits cannot be changed right now.'),
  })
}

async function loadSnapshot(ctx: CommandRuntimeContext): Promise<ReportingCapsState | null> {
  const tenantId = ctx.auth?.tenantId ?? null
  if (!tenantId) return null
  const store = tryResolve<Partial<ReportingCapsStore>>(ctx.container, 'moduleConfigService')
  if (!store || typeof store.getRecord !== 'function') return null
  return loadReportingCapsState(store as ReportingCapsStore, tenantId)
}

const HIERARCHY_MANAGE_FEATURES = ['access_scopes.hierarchy.manage'] as const

async function assertReportingCapsTenantWideAccess(ctx: CommandRuntimeContext, tenantId: string | null): Promise<void> {
  await requireTenantWideWriteAccess({
    container: ctx.container,
    userId: ctx.auth?.sub,
    tenantId,
    features: HIERARCHY_MANAGE_FEATURES,
    systemActor: ctx.systemActor === true,
  })
}

const updateReportingCapsCommand: CommandHandler<AccessScopeReportingCapsUpdateInput, ReportingCapsUpdateResult> = {
  id: 'access_scopes.reporting_caps.update',
  replayAuthorization: { features: HIERARCHY_MANAGE_FEATURES, tenantWide: true },
  async prepare(_rawInput, ctx) {
    const before = await loadSnapshot(ctx)
    return before ? { before } : {}
  },
  async execute(rawInput, ctx) {
    const input = accessScopeReportingCapsUpdateSchema.parse(rawInput)
    const tenantId = await requireTenantId(ctx)
    await assertReportingCapsTenantWideAccess(ctx, tenantId)
    const store = await requireReportingCapsStore(ctx)
    const expected = input.updatedAt ?? readOptimisticLockExpected(ctx.request ?? null)
    const updated = await writeReportingCaps(
      store,
      tenantId,
      { depthCap: input.depthCap, reachCap: input.reachCap },
      {
        beforeWrite: async (current) => {
          if (current.updatedAt) {
            await enforceCommandOptimisticLockWithGuards(ctx.container, {
              resourceKind: ACCESS_SCOPE_REPORTING_CAPS_RESOURCE_KIND,
              resourceId: tenantId,
              current: current.updatedAt,
              expected: input.updatedAt ?? null,
              request: ctx.request ?? null,
            })
          }
        },
        onUniqueViolation: ({ error, winnerUpdatedAt }) => optimisticLockConflictFromUniqueViolation(error, {
          resourceKind: ACCESS_SCOPE_REPORTING_CAPS_RESOURCE_KIND,
          expected,
          current: winnerUpdatedAt,
        }),
      },
    )
    await invalidateReportingCapsCaches(ctx.container, tenantId)
    return updated
  },
  captureAfter: async (_input, result) => result,
  buildLog: async ({ snapshots, result }) => {
    const before = (snapshots.before as ReportingCapsState | undefined) ?? null
    const after = (snapshots.after as ReportingCapsState | undefined) ?? result ?? null
    const { translate } = await resolveTranslations()
    const tenantId = after?.tenantId ?? before?.tenantId ?? null
    return {
      actionLabel: translate('access_scopes.audit.reportingCaps.update', 'Update reporting hierarchy limits'),
      resourceKind: ACCESS_SCOPE_REPORTING_CAPS_RESOURCE_KIND,
      resourceId: tenantId,
      tenantId,
      organizationId: null,
      snapshotBefore: before,
      snapshotAfter: after,
      payload: { undo: { before, after } satisfies ReportingCapsUndoPayload },
    }
  },
  authorizeReplay: async ({ ctx, logEntry }) => {
    await assertReportingCapsTenantWideAccess(ctx, ctx.auth?.tenantId ?? logEntry.tenantId ?? null)
  },
  undo: async ({ ctx, logEntry }) => {
    const payload = extractUndoPayload<ReportingCapsUndoPayload>(logEntry)
    const tenantId = ctx.auth?.tenantId ?? null
    await assertReportingCapsTenantWideAccess(ctx, tenantId)
    const before = payload?.before ?? null
    if (!before || !tenantId || before.tenantId !== tenantId) return
    const store = await requireReportingCapsStore(ctx)
    await writeReportingCaps(
      store,
      tenantId,
      { depthCap: before.depthCapStored, reachCap: before.reachCapStored },
      {
        beforeWrite: async (current) => {
          if (payload?.after?.updatedAt && current.updatedAt && current.updatedAt !== payload.after.updatedAt) {
            const { translate } = await resolveTranslations()
            throw new CrudHttpError(409, {
              error: translate('access_scopes.errors.reportingCapsUndoConflict', 'Hierarchy limits changed after the action you are undoing.'),
            })
          }
        },
      },
    )
    await invalidateReportingCapsCaches(ctx.container, tenantId)
  },
}

registerCommand(updateReportingCapsCommand)

export { updateReportingCapsCommand }
