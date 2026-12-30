import type { CommandHandler, CommandReplayAuthorizationArgs } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import type { EntityManager } from '@mikro-orm/postgresql'
import { LockMode } from '@mikro-orm/core'
import { FeatureToggle } from '../data/entities'
import { matchesToggleType, ProcessedChangeOverrideStateInput, processedChangeOverrideStateSchema } from '../data/validators'
import { FeatureToggleOverride } from '../data/entities'
import { buildChanges } from '@open-mercato/shared/lib/commands/helpers'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { FeatureTogglesService } from '../lib/feature-flag-check'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { badRequest, conflict, CrudHttpError, forbidden, isUniqueViolation, notFound } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  enforceCommandOptimisticLockWithGuards,
  optimisticLockConflictFromUniqueViolation,
  readOptimisticLockExpected,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { isNotYetSavedVersion } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getUniqueViolationConstraint } from '@open-mercato/shared/lib/db/pg-errors'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { requireTenantWideWriteAccess } from '@open-mercato/shared/lib/auth/tenantWideWriteAccess'

type OverrideSnapshot = {
  id: string | null
  toggleId: string
  tenantId: string
  value?: any
  updatedAt: string | null
}

type ChangeOverrideStateResult = {
  overrideToggleId: string | null
  updatedAt: string | null
  noChange?: true
}

const OVERRIDE_RESOURCE_KIND = 'feature_toggles.feature_toggle_override'
const OVERRIDE_UNIQUE_CONSTRAINT = 'feature_toggle_overrides_toggle_tenant_unique'

function toIsoOrNull(value: Date | null | undefined): string | null {
  return value instanceof Date ? value.toISOString() : null
}

async function readWinnerUpdatedAt(em: EntityManager, toggleId: string, tenantId: string): Promise<Date | null> {
  try {
    // Read outside the failed insert's transaction and identity map.
    const winner = await em.fork().findOne(FeatureToggleOverride, { toggle: toggleId, tenantId })
    return winner?.updatedAt ?? null
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'feature_toggles',
      code: 'feature_toggles.override_winner_lookup_failed',
    })
    return null
  }
}

type OverrideUndoPayload = {
  before?: OverrideSnapshot
  after?: OverrideSnapshot
}

async function loadOverrideSnapshot(em: EntityManager, toggleId: string, tenantId: string): Promise<OverrideSnapshot | null> {
  const record = await em.findOne(FeatureToggleOverride, { toggle: toggleId, tenantId })
  if (!record) {
    return {
      id: null,
      toggleId: toggleId,
      tenantId: tenantId,
      value: undefined,
      updatedAt: null,
    }
  }

  return {
    id: record.id ?? null,
    toggleId: record.toggle.id,
    tenantId: record.tenantId,
    value: record.value,
    updatedAt: record.updatedAt ? record.updatedAt.toISOString() : null,
  }
}

async function throwOverrideUndoConflict(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(409, {
    error: translate(
      'feature_toggles.errors.overrideUndoConflict',
      'This override changed since the action you are undoing. Undo was refused.',
    ),
    code: 'feature_toggles.errors.overrideUndoConflict',
  })
}

async function throwOverrideRedoConflict(): Promise<never> {
  const { translate } = await resolveTranslations()
  throw conflict(translate(
    'feature_toggles.errors.overrideRedoConflict',
    'An override already exists for this feature toggle. Redo was refused.',
  ))
}

async function lockOverrideParent(em: EntityManager, toggleId: string) {
  const toggle = await findOneWithDecryption(em, FeatureToggle, { id: toggleId, deletedAt: null }, {
    lockMode: LockMode.PESSIMISTIC_READ, refresh: true,
  })
  if (!toggle) {
    const { translate } = await resolveTranslations()
    throw notFound(translate('api.errors.notFound'))
  }
  return toggle
}

async function validateOverride(toggle: FeatureToggle, value: unknown) {
  if (matchesToggleType(toggle.type, value)) return
  const { translate } = await resolveTranslations()
  throw badRequest(translate('feature_toggles.errors.invalidValue'))
}

function verifyOverrideReplayTenantScope(
  args: Pick<CommandReplayAuthorizationArgs<unknown>, 'operation' | 'input' | 'ctx' | 'logEntry'>,
): string {
  const { operation, input, ctx, logEntry } = args
  const payload = extractUndoPayload<OverrideUndoPayload>(logEntry)
  const beforeTenant = typeof payload?.before?.tenantId === 'string' && payload.before.tenantId.trim().length > 0
    ? payload.before.tenantId.trim()
    : null
  const afterTenant = typeof payload?.after?.tenantId === 'string' && payload.after.tenantId.trim().length > 0
    ? payload.after.tenantId.trim()
    : null
  const logTenant = typeof logEntry.tenantId === 'string' && logEntry.tenantId.trim().length > 0
    ? logEntry.tenantId.trim()
    : null
  const inputRecord = input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : null
  const inputTenant = operation === 'redo' && typeof inputRecord?.tenantId === 'string' && inputRecord.tenantId.trim().length > 0
    ? inputRecord.tenantId.trim()
    : null

  const candidates = [logTenant, beforeTenant, afterTenant, inputTenant].filter(
    (value): value is string => value !== null,
  )
  if (candidates.length === 0) throw forbidden('Forbidden')
  const canonicalTenant = candidates[0]
  if (candidates.some((value) => value !== canonicalTenant)) {
    throw forbidden('Forbidden')
  }
  ensureTenantScope(ctx, canonicalTenant)
  return canonicalTenant
}

const changeOverrideStateCommand: CommandHandler<ProcessedChangeOverrideStateInput, ChangeOverrideStateResult> = {
  id: 'feature_toggles.overrides.changeState',
  replayAuthorization: {
    features: ['feature_toggles.manage'],
    tenantWide: true,
  },
  authorizeReplay: async (args) => {
    verifyOverrideReplayTenantScope(args)
  },
  async prepare(rawInput, ctx) {
    const input = processedChangeOverrideStateSchema.parse(rawInput)
    const em = ctx.container.resolve('em') as EntityManager
    const snapshot = await loadOverrideSnapshot(em, input.toggleId, input.tenantId)
    const result = snapshot ? { before: snapshot } : {}
    return result
  },
  async execute(rawInput, ctx) {
    const input = processedChangeOverrideStateSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    await requireTenantWideWriteAccess({
      container: ctx.container,
      userId: ctx.auth?.sub,
      tenantId: input.tenantId,
      features: ['feature_toggles.manage'],
      systemActor: ctx.systemActor === true && !ctx.auth,
    })
    const manager = ctx.container.resolve('em') as EntityManager
    const expected = readOptimisticLockExpected(ctx.request ?? null)
    const expectsAbsent = isNotYetSavedVersion(expected)
    const { toggle, override, noChange } = await manager.transactional(async (em) => {
      const toggle = await lockOverrideParent(em, input.toggleId)
      const existing = await findOneWithDecryption(em, FeatureToggleOverride, { toggle: input.toggleId, tenantId: input.tenantId }, {
        lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
      }, { tenantId: input.tenantId })
      if (existing) {
        await enforceCommandOptimisticLockWithGuards(ctx.container, {
          resourceKind: OVERRIDE_RESOURCE_KIND,
          resourceId: existing.id,
          current: existing.updatedAt ?? null,
          request: ctx.request ?? null,
        })
      }
      if (!input.isOverride) {
        if (!existing && expectsAbsent) return { toggle, override: null, noChange: true }
        await em.nativeDelete(FeatureToggleOverride, { toggle: input.toggleId, tenantId: input.tenantId })
        return { toggle, override: null, noChange: false }
      }
      await validateOverride(toggle, input.overrideValue)
      const override = existing ?? em.create(FeatureToggleOverride, {
        toggle,
        tenantId: input.tenantId,
        value: input.overrideValue,
      })
      if (existing) existing.value = input.overrideValue
      return { toggle, override, noChange: false }
    }).catch(async (error: unknown) => {
      if (!expectsAbsent || getUniqueViolationConstraint(error) !== OVERRIDE_UNIQUE_CONSTRAINT) throw error
      throw optimisticLockConflictFromUniqueViolation(error, {
        expected,
        current: await readWinnerUpdatedAt(manager, input.toggleId, input.tenantId),
        constraintName: OVERRIDE_UNIQUE_CONSTRAINT,
        resourceKind: OVERRIDE_RESOURCE_KIND,
      }) ?? error
    })
    if (noChange) return { overrideToggleId: null, updatedAt: null, noChange: true }
    const featureTogglesService = ctx.container.resolve('featureTogglesService') as FeatureTogglesService
    await featureTogglesService.invalidateIsEnabledCacheByKey(toggle.identifier, input.tenantId)
    return { overrideToggleId: override?.id ?? null, updatedAt: toIsoOrNull(override?.updatedAt) }
  },
  buildLog: async ({ snapshots, ctx, result }) => {
    const before = snapshots.before as OverrideSnapshot | undefined
    if (result?.noChange) return { replayable: false, tenantId: before?.tenantId }
    if (!before) return null
    const em = (ctx.container.resolve('em') as EntityManager).fork()
    const after = await loadOverrideSnapshot(em, before.toggleId, before.tenantId)
    if (!after) return null

    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('feature_toggles.audit.overrides.changeState', 'Change override state'),
      resourceKind: 'feature_toggles.overrides',
      resourceId: before.id ?? after.id,
      snapshotBefore: before,
      snapshotAfter: after,
      tenantId: before.tenantId,
      changes: buildChanges(
        before as unknown as Record<string, unknown>,
        after as unknown as Record<string, unknown>,
        ['value'],
      ),
      payload: {
        undo: {
          before,
          after,
        } satisfies OverrideUndoPayload,
      },
    }
  },
  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<OverrideUndoPayload>(logEntry)
    const before = payload?.before
    const after = payload?.after

    if (!before) return
    verifyOverrideReplayTenantScope({ operation: 'undo', input: undefined, ctx, logEntry })

    const em = (ctx.container.resolve('em') as EntityManager).fork()

    let identifier: string | undefined
    await withAtomicFlush(em, [
      async () => {
        const toggle = await lockOverrideParent(em, before.toggleId)
        identifier = toggle.identifier
        const existing = await findOneWithDecryption(em,
          FeatureToggleOverride,
          { toggle: before.toggleId, tenantId: before.tenantId },
          { lockMode: LockMode.PESSIMISTIC_WRITE },
          { tenantId: before.tenantId },
        )
        const currentId = existing?.id ?? null
        const currentUpdatedAt = existing?.updatedAt ? existing.updatedAt.toISOString() : null
        const expectedId = after?.id ?? null
        const expectedUpdatedAt = after?.updatedAt ?? null
        if (currentId !== expectedId || currentUpdatedAt !== expectedUpdatedAt) {
          await throwOverrideUndoConflict()
        }

        if (before.id) await validateOverride(toggle, before.value)
        if (!before.id) {
          await em.nativeDelete(FeatureToggleOverride, { toggle: before.toggleId, tenantId: before.tenantId })
        } else if (existing) {
          existing.value = before.value
        } else {
          em.create(FeatureToggleOverride, {
            id: before.id,
            toggle: before.toggleId,
            tenantId: before.tenantId,
            value: before.value ?? {},
          })
        }
      },
    ], { transaction: true, label: 'feature_toggles.overrides.changeState.undo' })

    if (identifier) {
      const featureTogglesService = ctx.container.resolve('featureTogglesService') as FeatureTogglesService
      await featureTogglesService.invalidateIsEnabledCacheByKey(identifier, before.tenantId)
    }
  },
  redo: async ({ input: rawInput, logEntry, ctx }) => {
    const input = processedChangeOverrideStateSchema.parse(rawInput)
    ensureTenantScope(ctx, input.tenantId)
    const before = extractUndoPayload<OverrideUndoPayload>(logEntry)?.before
    if (logEntry.tenantId && logEntry.tenantId !== input.tenantId) {
      throw forbidden('Forbidden')
    }
    if (before?.tenantId && before.tenantId !== input.tenantId) {
      throw forbidden('Forbidden')
    }
    if (!input.isOverride || before?.id !== null) return changeOverrideStateCommand.execute(input, ctx)

    await requireTenantWideWriteAccess({
      container: ctx.container,
      userId: ctx.auth?.sub,
      tenantId: input.tenantId,
      features: ['feature_toggles.manage'],
      systemActor: ctx.systemActor === true && !ctx.auth,
    })

    const after = resolveRedoSnapshot<OverrideSnapshot>(logEntry)
    if (!after?.id || after.toggleId !== input.toggleId || after.tenantId !== input.tenantId) {
      throw badRequest('[internal] invalid redo snapshot for override creation')
    }

    const manager = ctx.container.resolve('em') as EntityManager
    const override = await manager.transactional(async (em) => {
      const toggle = await lockOverrideParent(em, after.toggleId)
      const existing = await findOneWithDecryption(em, FeatureToggleOverride, {
        toggle: after.toggleId, tenantId: after.tenantId,
      }, undefined, { tenantId: after.tenantId })
      if (existing) await throwOverrideRedoConflict()
      await validateOverride(toggle, after.value)
      return em.create(FeatureToggleOverride, {
        id: after.id,
        toggle,
        tenantId: after.tenantId,
        value: after.value,
      })
    }).catch(async (error: unknown) => {
      if (isUniqueViolation(error)) await throwOverrideRedoConflict()
      throw error
    })
    const featureTogglesService = ctx.container.resolve('featureTogglesService') as FeatureTogglesService
    await featureTogglesService.invalidateIsEnabledCacheByKey(override.toggle.identifier, after.tenantId)
    return { overrideToggleId: override.id, updatedAt: toIsoOrNull(override.updatedAt) }
  },
}

registerCommand(changeOverrideStateCommand)
