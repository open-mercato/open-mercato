import { commandOrganizationId } from '../lib/organization'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand, type CommandHandler } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { badRequest, CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { enforceCommandOptimisticLockWithGuards } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CalendarSyncSettings } from '../data/entities'
import {
  calendarSyncSettingsUpdateSchema,
  type CalendarSyncSettingsUpdateInput,
} from '../data/validators'
import { runHubReadCommittedTx } from '../lib/lifecycle'

export const DEFAULT_CALENDAR_SYNC_SETTINGS = {
  autoCreateEnabled: false,
  autoCreateExcludedDomains: [] as string[],
  autoCreateMaxAttendees: 15,
}

type SettingsSnapshot = {
  id: string | null
  tenantId: string
  organizationId: string
  autoCreateEnabled: boolean
  autoCreateExcludedDomains: string[]
  autoCreateMaxAttendees: number
}

type SettingsUndoPayload = {
  before?: SettingsSnapshot
  after?: SettingsSnapshot
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown; cause?: { code?: unknown } }).code ??
    (err as { cause?: { code?: unknown } }).cause?.code
  return code === '23505'
}

const updateSettingsCommand: CommandHandler<
  CalendarSyncSettingsUpdateInput,
  {
    id: string
    autoCreateEnabled: boolean
    autoCreateExcludedDomains: string[]
    autoCreateMaxAttendees: number
    updatedAt: string
    turnedAutoCreateOn: boolean
  }
> = {
  id: 'calendar_sync.settings.update',
  async prepare(_rawInput, ctx) {
    const tenantId = ctx.auth?.tenantId
    const organizationId = commandOrganizationId(ctx)
    if (!tenantId || !organizationId) return {}
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const existing = await em.findOne(CalendarSyncSettings, {
      tenantId,
      organizationId,
      deletedAt: null,
    })
    return {
      before: existing
        ? {
            id: existing.id,
            tenantId: existing.tenantId,
            organizationId: existing.organizationId,
            autoCreateEnabled: existing.autoCreateEnabled,
            autoCreateExcludedDomains: [...existing.autoCreateExcludedDomains],
            autoCreateMaxAttendees: existing.autoCreateMaxAttendees,
          }
        : {
            id: null,
            tenantId,
            organizationId,
            ...DEFAULT_CALENDAR_SYNC_SETTINGS,
          },
    }
  },
  async execute(rawInput, ctx) {
    const parsed = calendarSyncSettingsUpdateSchema.parse(rawInput)
    const tenantId = ctx.auth?.tenantId
    const organizationId = commandOrganizationId(ctx)
    if (!tenantId || !organizationId) {
      throw badRequest((await resolveTranslations()).t('calendar_sync.errors.organizationRequired'))
    }

    const em = (ctx.container.resolve('em') as EntityManager).fork()
    try {
      return await runHubReadCommittedTx(em, async (trx) => {
        let row = await trx.findOne(
          CalendarSyncSettings,
          { tenantId, organizationId, deletedAt: null },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
        )

        const previouslyEnabled = row?.autoCreateEnabled ?? false
        if (row) {
          await enforceCommandOptimisticLockWithGuards(ctx.container, {
            resourceKind: 'calendar_sync.settings',
            resourceId: row.id,
            current: row.updatedAt,
            request: ctx.request ?? null,
          })
          row.autoCreateEnabled = parsed.autoCreateEnabled
          row.autoCreateExcludedDomains = parsed.autoCreateExcludedDomains
          row.autoCreateMaxAttendees = parsed.autoCreateMaxAttendees
          row.updatedAt = new Date()
        } else {
          row = trx.create(CalendarSyncSettings, {
            tenantId,
            organizationId,
            autoCreateEnabled: parsed.autoCreateEnabled,
            autoCreateExcludedDomains: parsed.autoCreateExcludedDomains,
            autoCreateMaxAttendees: parsed.autoCreateMaxAttendees,
          })
          trx.persist(row)
        }
        await trx.flush()

        return {
          id: row.id,
          autoCreateEnabled: row.autoCreateEnabled,
          autoCreateExcludedDomains: row.autoCreateExcludedDomains,
          autoCreateMaxAttendees: row.autoCreateMaxAttendees,
          updatedAt: row.updatedAt.toISOString(),
          turnedAutoCreateOn: !previouslyEnabled && row.autoCreateEnabled,
        }
      })
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(409, {
          error: translate('calendar_sync.errors.settingsConflict', 'Calendar sync settings were modified concurrently'),
          code: 'optimistic_lock_conflict',
        })
      }
      throw err
    }
  },
  async captureAfter(_input, result, ctx) {
    const tenantId = ctx.auth?.tenantId ?? ''
    const organizationId = commandOrganizationId(ctx)
    return {
      id: result.id,
      tenantId,
      organizationId,
      autoCreateEnabled: result.autoCreateEnabled,
      autoCreateExcludedDomains: [...result.autoCreateExcludedDomains],
      autoCreateMaxAttendees: result.autoCreateMaxAttendees,
    } satisfies SettingsSnapshot
  },
  async buildLog({ snapshots }) {
    const { translate } = await resolveTranslations()
    const before = snapshots.before as SettingsSnapshot | undefined
    const after = snapshots.after as SettingsSnapshot | undefined
    if (!before || !after?.id) return null
    return {
      actionLabel: translate('calendar_sync.audit.settings.update', 'Update calendar sync organization settings'),
      resourceKind: 'calendar_sync.settings',
      resourceId: after.id,
      tenantId: before.tenantId,
      organizationId: before.organizationId,
      snapshotBefore: before,
      snapshotAfter: after,
      payload: {
        undo: { before, after } satisfies SettingsUndoPayload,
      },
    }
  },
  async undo({ logEntry, ctx }) {
    const payload = extractUndoPayload<SettingsUndoPayload>(logEntry)
    const before = payload?.before
    if (!before) return
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    await runHubReadCommittedTx(em, async (trx) => {
      const row = await trx.findOne(
        CalendarSyncSettings,
        { tenantId: before.tenantId, organizationId: before.organizationId, deletedAt: null },
        { lockMode: LockMode.PESSIMISTIC_WRITE },
      )
      if (!row) return
      row.autoCreateEnabled = before.autoCreateEnabled
      row.autoCreateExcludedDomains = [...before.autoCreateExcludedDomains]
      row.autoCreateMaxAttendees = before.autoCreateMaxAttendees
      row.updatedAt = new Date()
      await trx.flush()
    })
  },
}

registerCommand(updateSettingsCommand)

export { updateSettingsCommand }
