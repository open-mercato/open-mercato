import type { EntityManager } from '@mikro-orm/postgresql'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { resolveActiveOrganizationId } from '@open-mercato/shared/lib/auth/organizationScope'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isUniqueViolation } from '@open-mercato/shared/lib/db/pg-errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  buildOptimisticLockConflictBody,
  enforceCommandOptimisticLockWithGuards,
  enforceRecordGoneIsConflict,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { GuidedTourState } from '../data/entities'
import { saveTourStateInputSchema, type SaveTourStateInput, type TourStateResponse } from '../data/validators'
import { SAVE_TOUR_STATE_COMMAND_ID, TOUR_STATE_RESOURCE_KIND, toTourStateResponse } from '../lib/tour-state'
import { emitGuidedToursEvent, type GuidedToursEventId, type GuidedTourEventPayload } from '../events'

const logger = createLogger('guided_tours').child({ component: 'tour-state-command' })


export type SaveTourStateCommandInput = SaveTourStateInput & { tourId: string }

export type TourStateSnapshot = TourStateResponse & {
  id: string
  tenantId: string
  organizationId: string
  userId: string
}

export type SaveTourStateCommandResult = {
  stateId: string
  state: TourStateResponse
  before: TourStateSnapshot | null
  after: TourStateSnapshot
  emitted: GuidedToursEventId[]
}

type TourStateScope = { tenantId: string; organizationId: string; userId: string }

function resolveScope(ctx: CommandRuntimeContext): TourStateScope {
  const auth = ctx.auth
  const tenantId = auth?.tenantId ?? null
  const organizationId = ctx.selectedOrganizationId ?? resolveActiveOrganizationId(auth)
  const userId = auth && !auth.isApiKey && typeof auth.sub === 'string' && auth.sub.length > 0 ? auth.sub : null
  if (!tenantId || !organizationId || !userId) {
    throw new CrudHttpError(403, { error: 'Forbidden' })
  }
  return { tenantId, organizationId, userId }
}

function toSnapshot(row: GuidedTourState): TourStateSnapshot {
  return {
    ...toTourStateResponse(row),
    id: row.id,
    tenantId: row.tenantId,
    organizationId: row.organizationId,
    userId: row.userId,
  }
}

function applyTransition(
  row: GuidedTourState,
  input: SaveTourStateCommandInput,
  fresh: boolean,
  now: Date,
): GuidedToursEventId[] {
  const emitted: GuidedToursEventId[] = []
  const previousStatus = fresh ? null : row.status
  if (fresh) {
    row.tourVersion = input.tourVersion
    row.startedAt = null
    row.completedAt = null
    row.dismissedAt = null
    row.stepKey = null
  }
  if (input.stepKey !== undefined) row.stepKey = input.stepKey
  if (input.status === 'in_progress') {
    if (previousStatus !== 'in_progress') {
      row.startedAt = now
      row.completedAt = null
      row.dismissedAt = null
      emitted.push('guided_tours.tour.started')
    }
  } else if (input.status === 'completed') {
    if (previousStatus !== 'completed') {
      row.completedAt = now
      emitted.push('guided_tours.tour.completed')
    }
  } else if (previousStatus !== 'dismissed') {
    row.dismissedAt = now
    emitted.push('guided_tours.tour.dismissed')
  }
  row.status = input.status
  return emitted
}

async function loadCurrent(em: EntityManager, scope: TourStateScope, tourId: string): Promise<GuidedTourState | null> {
  return findOneWithDecryption(
    em,
    GuidedTourState,
    {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      tourId,
      deletedAt: null,
    },
    undefined,
    { tenantId: scope.tenantId, organizationId: scope.organizationId },
  )
}

async function saveTourState(
  rawInput: SaveTourStateCommandInput,
  ctx: CommandRuntimeContext,
): Promise<SaveTourStateCommandResult> {
  const body = saveTourStateInputSchema.parse(rawInput)
  const input: SaveTourStateCommandInput = { ...body, tourId: rawInput.tourId }
  const scope = resolveScope(ctx)
  const em = (ctx.container.resolve('em') as EntityManager).fork()
  const existing = await loadCurrent(em, scope, input.tourId)

  if (existing) {
    await enforceCommandOptimisticLockWithGuards(ctx.container, {
      resourceKind: TOUR_STATE_RESOURCE_KIND,
      resourceId: existing.id,
      current: existing.updatedAt,
      request: ctx.request ?? null,
    })
  } else {
    enforceRecordGoneIsConflict({
      resourceKind: TOUR_STATE_RESOURCE_KIND,
      resourceId: input.tourId,
      request: ctx.request ?? null,
    })
  }

  const now = new Date()
  const before = existing ? toSnapshot(existing) : null
  const row =
    existing ??
    em.create(GuidedTourState, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      tourId: input.tourId,
      tourVersion: input.tourVersion,
      status: input.status,
      createdAt: now,
      updatedAt: now,
    })
  const fresh = !existing || existing.tourVersion !== input.tourVersion
  const emitted = applyTransition(row, input, fresh, now)

  try {
    await em.flush()
  } catch (error) {
    if (!existing && isUniqueViolation(error)) {
      const winner = await loadCurrent((ctx.container.resolve('em') as EntityManager).fork(), scope, input.tourId)
      const currentIso = winner?.updatedAt.toISOString() ?? OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION
      throw new CrudHttpError(409, buildOptimisticLockConflictBody(currentIso, OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION))
    }
    throw error
  }

  for (const eventId of emitted) {
    const payload: GuidedTourEventPayload = {
      tourId: row.tourId,
      tourVersion: row.tourVersion,
      userId: row.userId,
      tenantId: row.tenantId,
      organizationId: row.organizationId,
      ...(eventId === 'guided_tours.tour.dismissed' ? { stepKey: row.stepKey ?? null } : {}),
    }
    await emitGuidedToursEvent(eventId, payload, {
      persistent: true,
      tenantId: row.tenantId,
      organizationId: row.organizationId ?? null,
    }).catch((error: unknown) => {
      logger.error('Failed to emit guided tour event', { eventId, err: error })
      getTelemetryRuntime()?.reportError(error, {
        module: 'guided_tours',
        code: 'guided_tours.tour_event_emit_failed',
        attributes: { eventId },
      })
    })
  }

  return { stateId: row.id, state: toTourStateResponse(row), before, after: toSnapshot(row), emitted }
}

const saveTourStateCommand: CommandHandler<SaveTourStateCommandInput, SaveTourStateCommandResult> = {
  id: SAVE_TOUR_STATE_COMMAND_ID,
  isUndoable: false,
  execute: saveTourState,
  async captureAfter(_input, result) {
    return result.after
  },
  async buildLog({ result }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('guided_tours.audit.saveTourState', 'Save guided tour progress'),
      resourceKind: TOUR_STATE_RESOURCE_KIND,
      resourceId: result.stateId,
      tenantId: result.after.tenantId,
      organizationId: result.after.organizationId,
      snapshotBefore: result.before,
      snapshotAfter: result.after,
    }
  },
}

registerCommand(saveTourStateCommand)

export default saveTourStateCommand
