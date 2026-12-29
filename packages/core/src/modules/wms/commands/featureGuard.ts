import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { enforceCommandReplayAuthorization } from '@open-mercato/shared/lib/commands/replay-authorization'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/shared/lib/commands/scope'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { forbidden } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'

type RbacServiceLike = {
  userHasAllFeatures?: (
    userId: string,
    required: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<boolean>
}

export type CommandFeatureScope = { tenantId: string | null; organizationId: string | null }

/**
 * Feature requirement for a WMS command. Each inner array is one acceptable
 * grant set (all features in it are required); the caller passes when it holds
 * any one of the sets. Mirrors the `requireFeatures` of every HTTP route that
 * dispatches the command, so other command-bus dispatchers (notification
 * actions, workflows, AI tools) cannot be a softer gate than the route.
 */
export type CommandFeatureRequirement = readonly (readonly string[])[]

export type CommandFeatureTargetScopeResolver<TInput> = (
  input: TInput,
  ctx: CommandRuntimeContext,
) => CommandFeatureScope | Promise<CommandFeatureScope>

function normalizeScopeId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Resolves the target tenant/organization scope from command input when the
 * payload names one, falling back to the session selection, and enforces the
 * caller's allowed tenant/organization boundaries before returning.
 */
export function resolveInputFeatureScope(
  input: unknown,
  ctx: CommandRuntimeContext,
): CommandFeatureScope {
  const record = input && typeof input === 'object' ? (input as Record<string, unknown>) : null
  const inputTenantId = normalizeScopeId(record?.tenantId)
  const inputOrganizationId = normalizeScopeId(record?.organizationId)
  if (ctx.auth) {
    if (inputTenantId) ensureTenantScope(ctx, inputTenantId)
    if (inputOrganizationId) ensureOrganizationScope(ctx, inputOrganizationId)
  }
  return {
    tenantId: inputTenantId ?? ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null,
    organizationId: inputOrganizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
  }
}

function readScopeFromRecord(value: unknown): { tenantId: string | null; organizationId: string | null } | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const tenantId = normalizeScopeId(record.tenantId)
  const organizationId = normalizeScopeId(record.organizationId)
  if (tenantId || organizationId) {
    return { tenantId, organizationId }
  }
  return null
}

export function extractReplayTargetScope(
  logEntry: Parameters<typeof extractUndoPayload>[0],
): { tenantId?: string | null; organizationId?: string | null } {
  const payload = extractUndoPayload<Record<string, unknown>>(logEntry)
  const nestedAfter = payload?.after && typeof payload.after === 'object'
    ? (payload.after as Record<string, unknown>).after
    : undefined
  const nestedBefore = payload?.before && typeof payload.before === 'object'
    ? (payload.before as Record<string, unknown>).before
    : undefined
  const entry = logEntry && typeof logEntry === 'object' ? (logEntry as Record<string, unknown>) : null
  let tenantId: string | null = null
  let organizationId: string | null = null
  for (const candidate of [
    payload?.after,
    nestedAfter,
    payload?.before,
    nestedBefore,
    entry?.snapshotAfter,
    entry?.snapshotBefore,
    entry,
  ]) {
    const scope = readScopeFromRecord(candidate)
    if (!scope) continue
    if (tenantId === null && scope.tenantId !== null) tenantId = scope.tenantId
    if (organizationId === null && scope.organizationId !== null) organizationId = scope.organizationId
    if (tenantId !== null && organizationId !== null) break
  }
  if (tenantId !== null || organizationId !== null) {
    return { tenantId, organizationId }
  }
  if (entry) {
    return {
      tenantId: normalizeScopeId(entry.tenantId),
      organizationId: normalizeScopeId(entry.organizationId),
    }
  }
  return {}
}

async function callerHoldsFeatures(
  ctx: CommandRuntimeContext,
  userId: string,
  requirement: CommandFeatureRequirement,
  targetScope: CommandFeatureScope,
): Promise<boolean> {
  try {
    const rbac = ctx.container.resolve('rbacService') as RbacServiceLike | undefined
    if (typeof rbac?.userHasAllFeatures !== 'function') return false
    for (const features of requirement) {
      if (await rbac.userHasAllFeatures(userId, [...features], targetScope)) return true
    }
    return false
  } catch {
    return false
  }
}

export async function hasCommandFeatures(
  ctx: CommandRuntimeContext,
  requirement: CommandFeatureRequirement,
  targetScope: CommandFeatureScope,
): Promise<boolean> {
  if (!ctx.auth) return true
  const userId = typeof ctx.auth.sub === 'string' && ctx.auth.sub.length > 0 ? ctx.auth.sub : null
  return userId ? callerHoldsFeatures(ctx, userId, requirement, targetScope) : false
}

/**
 * Fail-closed for every authenticated caller: a present actor without a user id,
 * a missing rbacService, or a thrown check all deny. A context with no actor at
 * all (`auth: null`) is a trusted server-side dispatch (event subscribers and
 * workers such as sales-order reservation automation and the procurement
 * goods-receipt subscriber); HTTP routes always carry an actor because they
 * declare `requireAuth`, so they can never reach that branch.
 */
export async function assertCommandFeatures(
  ctx: CommandRuntimeContext,
  requirement: CommandFeatureRequirement,
  targetScope: CommandFeatureScope,
): Promise<void> {
  if (await hasCommandFeatures(ctx, requirement, targetScope)) return
  const { translate } = await resolveTranslations()
  throw forbidden(translate('wms.errors.forbidden', 'Forbidden'))
}

/**
 * Verifies both tenant/organization boundary access and the required RBAC
 * feature in the loaded record's own organization. Commands that load an
 * existing row by id call this right after loading so a caller with permissions
 * only in another organization cannot mutate or snapshot rows in a sibling org.
 */
export async function assertRecordCommandFeatures(
  ctx: CommandRuntimeContext,
  record: { tenantId: string; organizationId: string },
  requirement: CommandFeatureRequirement,
  notFoundMessage?: string,
): Promise<void> {
  ensureTenantScope(ctx, record.tenantId, notFoundMessage)
  ensureOrganizationScope(ctx, record.organizationId)
  await assertCommandFeatures(ctx, requirement, {
    tenantId: record.tenantId,
    organizationId: record.organizationId,
  })
}

export function withRequiredFeatures<TInput, TResult>(
  handler: CommandHandler<TInput, TResult>,
  requirement: CommandFeatureRequirement,
  resolveTargetScope: CommandFeatureTargetScopeResolver<TInput>,
): CommandHandler<TInput, TResult> {
  const enforce = async (input: TInput, ctx: CommandRuntimeContext): Promise<void> => {
    if (!ctx.auth) return
    const targetScope = await resolveTargetScope(input, ctx)
    await assertCommandFeatures(ctx, requirement, targetScope)
  }

  const guarded: CommandHandler<TInput, TResult> = {
    ...handler,
    replayAuthorization: {
      features: requirement,
      resolveScope: ({ ctx, logEntry }) => {
        const target = extractReplayTargetScope(logEntry)
        return {
          tenantId: target.tenantId ?? ctx.auth?.tenantId ?? null,
          organizationId: target.organizationId ?? null,
        }
      },
    },
    async execute(input, ctx) {
      await enforce(input, ctx)
      return handler.execute(input, ctx)
    },
  }
  const prepare = handler.prepare
  if (prepare) {
    guarded.prepare = async (input, ctx) => {
      await enforce(input, ctx)
      return prepare.call(handler, input, ctx)
    }
  }
  if ((handler.undo || handler.redo) && !handler.authorizeReplay) {
    guarded.authorizeReplay = async ({ operation, ctx, logEntry }) => {
      if (!ctx.auth && ctx.systemActor === true) return
      const target = extractReplayTargetScope(logEntry)
      if (ctx.auth) {
        if (target.tenantId) ensureTenantScope(ctx, target.tenantId)
        if (target.organizationId) ensureOrganizationScope(ctx, target.organizationId)
      }
      const em = ctx.transactionalEm ?? (() => {
        try {
          return ctx.container?.resolve?.('em')
        } catch {
          return undefined
        }
      })()
      await enforceCommandReplayAuthorization({
        handler: {
          id: guarded.id,
          replayAuthorization: guarded.replayAuthorization,
        },
        operation,
        logEntry,
        ctx,
        em,
      })
    }
  }
  return guarded
}
