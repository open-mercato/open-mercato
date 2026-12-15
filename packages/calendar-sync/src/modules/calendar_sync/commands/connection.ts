import { commandOrganizationId } from '../lib/organization'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { badRequest, CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CalendarConnection } from '../data/entities'
import {
  calendarConnectionUpdateSchema,
  type CalendarConnectionUpdateInput,
} from '../data/validators'
import { runHubReadCommittedTx } from '../lib/lifecycle'

type ConnectionSettingsSnapshot = {
  id: string
  tenantId: string
  organizationId: string | null
  userId: string
  shareEventDetails: boolean
  importInteractionType: string
  pushDefaultEnabled: boolean
  notifyAttendeesDefault: boolean
}

type ConnectionUndoPayload = {
  before?: ConnectionSettingsSnapshot
  after?: ConnectionSettingsSnapshot
}

function captureSnapshot(conn: CalendarConnection): ConnectionSettingsSnapshot {
  return {
    id: conn.id,
    tenantId: conn.tenantId,
    organizationId: conn.organizationId ?? null,
    userId: conn.userId,
    shareEventDetails: conn.shareEventDetails,
    importInteractionType: conn.importInteractionType,
    pushDefaultEnabled: conn.pushDefaultEnabled,
    notifyAttendeesDefault: conn.notifyAttendeesDefault,
  }
}

async function validateInteractionType(
  ctx: CommandRuntimeContext,
  tenantId: string,
  organizationId: string | null,
  interactionType: string,
): Promise<void> {
  if (!organizationId) return
  try {
    const catalogService = ctx.container.resolve<{
      resolveBehavior?: (input: { tenantId: string; organizationId: string; key: string }) => Promise<unknown>
    }>('calendarEventTypeCatalogService', { allowUnregistered: true })
    if (catalogService?.resolveBehavior) {
      const behavior = await catalogService.resolveBehavior({
        tenantId,
        organizationId,
        key: interactionType,
      })
      if (!behavior) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(400, {
          error: translate('calendar_sync.errors.unknownActivityType', 'Unknown activity type'),
          code: 'unknown_activity_type',
        })
      }
    }
  } catch (err) {
    if (err instanceof CrudHttpError) throw err
  }
}

const updateConnectionCommand: CommandHandler<
  CalendarConnectionUpdateInput,
  { id: string; updatedAt: string }
> = {
  id: 'calendar_sync.connection.update',
  async prepare(rawInput, ctx) {
    const parsed = calendarConnectionUpdateSchema.parse(rawInput)
    const tenantId = ctx.auth?.tenantId
    const userId = ctx.auth?.sub
    if (!tenantId || !userId) return {}
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const conn = await em.findOne(CalendarConnection, {
      id: parsed.id,
      organizationId: commandOrganizationId(ctx),
      tenantId,
      userId,
      deletedAt: null,
    })
    return conn ? { before: captureSnapshot(conn) } : {}
  },
  async execute(rawInput, ctx) {
    const parsed = calendarConnectionUpdateSchema.parse(rawInput)
    const tenantId = ctx.auth?.tenantId
    const userId = ctx.auth?.sub
    if (!tenantId || !userId) throw badRequest((await resolveTranslations()).t('calendar_sync.errors.unauthorized'))
    const em = (ctx.container.resolve('em') as EntityManager).fork()

    const updated = await runHubReadCommittedTx(em, async (trx) => {
      const conn = await trx.findOne(
        CalendarConnection,
        { id: parsed.id, tenantId, organizationId: commandOrganizationId(ctx), userId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!conn) {
        throw notFound((await resolveTranslations()).t('calendar_sync.errors.connectionNotFound'))
      }

      await enforceCommandOptimisticLockWithGuards(ctx.container, {
        resourceKind: 'calendar_sync.connection',
        resourceId: conn.id,
        current: conn.settingsUpdatedAt,
        request: ctx.request ?? null,
      })

      if (parsed.importInteractionType !== undefined) {
        await validateInteractionType(ctx, conn.tenantId, conn.organizationId ?? null, parsed.importInteractionType)
        conn.importInteractionType = parsed.importInteractionType
      }
      if (parsed.shareEventDetails !== undefined) {
        conn.shareEventDetails = parsed.shareEventDetails
      }
      if (parsed.pushDefaultEnabled !== undefined) {
        conn.pushDefaultEnabled = parsed.pushDefaultEnabled
      }
      if (parsed.notifyAttendeesDefault !== undefined) {
        conn.notifyAttendeesDefault = parsed.notifyAttendeesDefault
      }
      conn.settingsUpdatedAt = new Date()
      await trx.flush()
      return { id: conn.id, updatedAt: conn.settingsUpdatedAt.toISOString() }
    })

    return updated
  },
  async captureAfter(_input, result, ctx) {
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const tenantId = ctx.auth?.tenantId
    const userId = ctx.auth?.sub
    if (!tenantId || !userId) return null
    const conn = await em.findOne(CalendarConnection, {
      id: result.id, tenantId, organizationId: commandOrganizationId(ctx), userId, deletedAt: null,
    })
    return conn ? captureSnapshot(conn) : null
  },
  async buildLog({ snapshots }) {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as ConnectionSettingsSnapshot | undefined
    const after = snapshots.after as ConnectionSettingsSnapshot | undefined
    if (!before) return null
    return {
      actionLabel: translate('calendar_sync.audit.connection.update', 'Update calendar connection settings'),
      resourceKind: 'calendar_sync.connection',
      resourceId: before.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after ?? null,
      payload: {
        undo: { before, after } satisfies ConnectionUndoPayload,
      },
    }
  },
  async undo({ logEntry, ctx }) {
    const payload = extractUndoPayload<ConnectionUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await runHubReadCommittedTx(em, async (trx) => {
      const conn = await trx.findOne(
        CalendarConnection,
        { id: before.id, tenantId: before.tenantId, organizationId: before.organizationId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!conn) return
      conn.shareEventDetails = before.shareEventDetails
      conn.importInteractionType = before.importInteractionType
      conn.pushDefaultEnabled = before.pushDefaultEnabled
      conn.notifyAttendeesDefault = before.notifyAttendeesDefault
      conn.settingsUpdatedAt = new Date()
      await trx.flush()
    })
  },
}

registerCommand(updateConnectionCommand)

export { updateConnectionCommand }
