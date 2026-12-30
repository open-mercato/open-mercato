import { commandOrganizationId } from '../lib/organization'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  registerCommand,
  type CommandHandler,
  type CommandReplayAuthorizationArgs,
} from '@open-mercato/shared/lib/commands'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { badRequest, CrudHttpError, forbidden } from '@open-mercato/shared/lib/crud/errors'
import {
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
  optimisticLockConflictFromUniqueViolation,
  readOptimisticLockExpected,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isNotYetSavedVersion } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getUniqueViolationConstraint, isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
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

const SETTINGS_SCOPE_CONSTRAINT = 'calendar_sync_settings_scope_uq'

async function readWinnerUpdatedAt(em: EntityManager, tenantId: string, organizationId: string) {
  try {
    const winner = await findOneWithDecryption(
      em.fork(),
      CalendarSyncSettings,
      { tenantId, organizationId, deletedAt: null },
      { fields: ['updatedAt'] },
      { tenantId, organizationId },
    )
    return winner?.updatedAt
  } catch {
    reportTelemetryError(new Error('[internal] Calendar settings conflict lookup failed'), {
      module: 'calendar_sync',
      code: 'calendar_sync.settings_conflict_lookup_failed',
    })
    return null
  }
}

function resolveConsistentId(values: readonly (string | null | undefined)[]): { ok: true; value: string | null } | { ok: false } {
  let resolved: string | null = null
  for (const value of values) {
    if (typeof value !== 'string') continue
    const trimmed = value.trim()
    if (!trimmed) continue
    if (resolved !== null && resolved !== trimmed) return { ok: false }
    resolved = trimmed
  }
  return { ok: true, value: resolved }
}

const authorizeSettingsReplay = async ({
  operation,
  ctx,
  logEntry,
}: CommandReplayAuthorizationArgs<CalendarSyncSettingsUpdateInput>): Promise<void> => {
  if (ctx.systemActor === true && !ctx.auth) return
  const actorUserId = typeof ctx.auth?.sub === 'string' ? ctx.auth.sub.trim() : ''
  if (!actorUserId) throw forbidden()

  const payload = extractUndoPayload<SettingsUndoPayload>(logEntry)
  const before = payload?.before ?? (logEntry.snapshotBefore as SettingsSnapshot | null | undefined) ?? null
  const after = payload?.after ?? (logEntry.snapshotAfter as SettingsSnapshot | null | undefined) ?? null

  const tenantIdRes = resolveConsistentId([before?.tenantId, after?.tenantId, logEntry.tenantId])
  const orgIdRes = resolveConsistentId([before?.organizationId, after?.organizationId, logEntry.organizationId])
  if (!tenantIdRes.ok || !tenantIdRes.value || !orgIdRes.ok || !orgIdRes.value) {
    throw forbidden()
  }

  const actorTenantId = typeof ctx.auth?.tenantId === 'string' ? ctx.auth.tenantId.trim() : ''
  ensureTenantScope(ctx, tenantIdRes.value)
  if (!actorTenantId || actorTenantId !== tenantIdRes.value) {
    throw forbidden()
  }
  if (
    ctx.organizationScope
    && (ctx.organizationScope.selectionRejected === true || isExplicitlyEmptyOrganizationScope(ctx.organizationScope))
  ) {
    throw forbidden()
  }
  ensureOrganizationScope(ctx, orgIdRes.value)

  if (operation === 'redo') {
    const activeOrgId = commandOrganizationId(ctx)
    if (activeOrgId !== orgIdRes.value) {
      throw forbidden()
    }
  }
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
  replayAuthorization: {
    features: ['calendar_sync.configure'],
  },
  authorizeReplay: authorizeSettingsReplay,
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
    const expected = readOptimisticLockExpected(ctx.request)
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
            resourceId: organizationId,
            current: row.updatedAt,
            expected,
          })
          row.autoCreateEnabled = parsed.autoCreateEnabled
          row.autoCreateExcludedDomains = parsed.autoCreateExcludedDomains
          row.autoCreateMaxAttendees = parsed.autoCreateMaxAttendees
          row.updatedAt = new Date()
        } else {
          enforceRecordGoneIsConflict({ resourceKind: 'calendar_sync.settings', resourceId: organizationId, expected })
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
      if (isNotYetSavedVersion(expected) && getUniqueViolationConstraint(err) === SETTINGS_SCOPE_CONSTRAINT) {
        throw optimisticLockConflictFromUniqueViolation(err, {
          expected,
          current: await readWinnerUpdatedAt(em, tenantId, organizationId),
          constraintName: SETTINGS_SCOPE_CONSTRAINT,
          resourceKind: 'calendar_sync.settings',
        }) ?? err
      }
      if (isUniqueViolation(err)) {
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
