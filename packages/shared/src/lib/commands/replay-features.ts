import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError } from '../crud/errors'
import type { CommandRuntimeContext, CommandUndoLogEntry } from './types'

type ReplayRbac = {
  userHasAllFeatures(userId: string, features: string[], scope: { tenantId: string | null; organizationId: string | null }): Promise<boolean>
  userHasAllFeaturesWithEntityManager?(
    em: EntityManager,
    userId: string,
    features: string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<boolean>
}

/** Check a command-specific replay policy against the original action's scope. */
export async function requireReplayFeatures(
  ctx: CommandRuntimeContext,
  logEntry: CommandUndoLogEntry,
  features: string[],
): Promise<void> {
  if (!await hasReplayFeatures(ctx, logEntry, features)) {
    throw new CrudHttpError(403, { error: 'Forbidden', requiredFeatures: features })
  }
}

export async function hasReplayFeatures(
  ctx: CommandRuntimeContext,
  logEntry: CommandUndoLogEntry,
  features: string[],
): Promise<boolean> {
  if (!ctx.auth?.sub) return false
  let rbac: ReplayRbac | undefined
  try {
    rbac = ctx.container.resolve('rbacService') as ReplayRbac
  } catch {
    // Missing RBAC must not turn a required feature into an allow.
  }
  const scope = {
    tenantId: logEntry.tenantId !== undefined ? logEntry.tenantId : ctx.auth.tenantId ?? null,
    organizationId: logEntry.organizationId !== undefined
      ? logEntry.organizationId
      : ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null,
  }
  const em = ctx.transactionalEm
  const allowed = em
    ? await rbac?.userHasAllFeaturesWithEntityManager?.(em, ctx.auth.sub, features, scope) ?? false
    : await rbac?.userHasAllFeatures(ctx.auth.sub, features, scope) ?? false
  return allowed
}
