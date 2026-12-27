import { registerCommand } from '@open-mercato/shared/lib/commands'
import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  commitAvailability,
  releaseAvailability,
  reserveAvailability,
  type CommitAvailabilityResult,
  type ReleaseAvailabilityResult,
  type ReserveAvailabilityResult,
} from '../lib/reservationCommands'

type ScopedInput = { tenantId?: string; organizationId?: string; sourceId?: string; reason?: string; orderId?: string }

function readScopedInput(input: unknown): ScopedInput {
  return input && typeof input === 'object' ? (input as ScopedInput) : {}
}

/**
 * `availability.reserve` (§4.1). Not undoable (D-R5-10): the counter-action is
 * `availability.release` with a reason, never a generic undo.
 */
const reserveAvailabilityCommand: CommandHandler<unknown, ReserveAvailabilityResult> = {
  id: 'availability.reserve',
  isUndoable: false,
  async execute(input, ctx) {
    return reserveAvailability(ctx.container, input, ctx)
  },
  buildLog: async ({ input, result }) => {
    const { translate } = await resolveTranslations()
    const parsed = readScopedInput(input)
    return {
      actionLabel: translate('availability.audit.reservations.reserve', 'Reserve checkout stock'),
      resourceKind: 'availability.reservation',
      resourceId: result?.reservationId ?? null,
      parentResourceId: parsed.sourceId ?? null,
      tenantId: parsed.tenantId ?? null,
      organizationId: parsed.organizationId ?? null,
      context: { reserved: result?.reserved ?? false },
    }
  },
}

/** `availability.release` (§4.1, A21). Not undoable; the audited `reason` is kept in the log context. */
const releaseAvailabilityCommand: CommandHandler<unknown, ReleaseAvailabilityResult> = {
  id: 'availability.release',
  isUndoable: false,
  async execute(input, ctx) {
    return releaseAvailability(ctx.container, input, ctx)
  },
  buildLog: async ({ input, result }) => {
    const { translate } = await resolveTranslations()
    const parsed = readScopedInput(input)
    return {
      actionLabel: translate('availability.audit.reservations.release', 'Release checkout stock hold'),
      resourceKind: 'availability.reservation',
      resourceId: result?.reservationId ?? null,
      tenantId: parsed.tenantId ?? null,
      organizationId: parsed.organizationId ?? null,
      context: { reason: parsed.reason ?? null, status: result?.status ?? null, released: result?.released ?? false },
    }
  },
}

/**
 * `availability.commit` (§4.1, D-R5-8). Not undoable (D-R5-10): the stock belongs to the order, and
 * cancelling the order releases it through `wms`.
 */
const commitAvailabilityCommand: CommandHandler<unknown, CommitAvailabilityResult> = {
  id: 'availability.commit',
  isUndoable: false,
  async execute(input, ctx) {
    return commitAvailability(ctx.container, input, ctx)
  },
  buildLog: async ({ input, result }) => {
    const { translate } = await resolveTranslations()
    const parsed = readScopedInput(input)
    return {
      actionLabel: translate('availability.audit.reservations.commit', 'Commit checkout stock hold'),
      resourceKind: 'availability.reservation',
      resourceId: result?.reservationId ?? null,
      parentResourceId: parsed.orderId ?? null,
      tenantId: parsed.tenantId ?? null,
      organizationId: parsed.organizationId ?? null,
      context: { status: result?.status ?? null, shortfallLines: result?.shortfall.length ?? 0 },
    }
  },
}

registerCommand(reserveAvailabilityCommand)
registerCommand(releaseAvailabilityCommand)
registerCommand(commitAvailabilityCommand)

export { reserveAvailabilityCommand, releaseAvailabilityCommand, commitAvailabilityCommand }
