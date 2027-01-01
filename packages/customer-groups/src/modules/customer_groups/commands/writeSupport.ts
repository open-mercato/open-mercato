import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { getTransactionLifetime, onTransactionLifetimeComplete, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { emitCrudSideEffects } from '@open-mercato/shared/lib/commands/helpers'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { buildOptimisticLockConflictBody } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import type { DataEngine } from '@open-mercato/shared/lib/data/engine'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveCommandOrganizationId } from '../lib/authorizedOrgScope'

export function writeManager(ctx: CommandRuntimeContext): EntityManager {
  return ctx.transactionalEm ?? ctx.container.resolve<EntityManager>('em').fork()
}

export function afterCustomerGroupCommit(ctx: CommandRuntimeContext, publish: () => Promise<void>): Promise<void> | void {
  if (ctx.transactionalEm && getTransactionLifetime(ctx.transactionalEm)) {
    onTransactionLifetimeComplete(ctx.transactionalEm, async (outcome) => {
      if (outcome === 'committed') await publish()
    })
    return
  }
  return publish()
}

export async function assertCustomerGroupReplayFeature(
  ctx: CommandRuntimeContext,
  feature: string,
  options?: {
    tenantId?: string | null
    organizationId?: string | null
    tenantWide?: boolean
  },
): Promise<void> {
  if (ctx.systemActor === true && !ctx.auth) return
  const rbac = ctx.container.resolve<RbacService>('rbacService')
  if (ctx.auth) {
    const tenantId = options?.tenantId !== undefined ? options.tenantId : (ctx.auth.tenantId ?? null)
    if (options?.tenantWide) {
      const access = typeof rbac.resolveFeatureOrganizationAccessWithEntityManager === 'function'
        ? await rbac.resolveFeatureOrganizationAccessWithEntityManager(writeManager(ctx), ctx.auth.sub, [feature], {
          tenantId,
        })
        : await rbac.resolveFeatureOrganizationAccess(ctx.auth.sub, [feature], {
          tenantId,
        })
      if (access?.unrestricted === true) return
    } else {
      const organizationId = options?.organizationId !== undefined
        ? options.organizationId
        : resolveCommandOrganizationId(ctx)
      if (await rbac.userHasAllFeaturesWithEntityManager(writeManager(ctx), ctx.auth.sub, [feature], {
        tenantId,
        organizationId,
      })) return
    }
  }
  const { translate } = await resolveTranslations()
  throw new CrudHttpError(403, { error: translate('customer_groups.errors.forbidden', 'Forbidden') })
}

export function assertReplayVersion(current: Date, expected: string): void {
  const actual = current.toISOString()
  if (actual !== expected) throw new CrudHttpError(409, buildOptimisticLockConflictBody(actual, expected))
}

export async function indexCustomerGroupChange<TEntity extends { id: string; tenantId: string }>(
  ctx: CommandRuntimeContext,
  entity: TEntity,
  action: 'created' | 'updated' | 'deleted',
  entityType: string,
): Promise<void> {
  const dataEngine = ctx.container.resolve<DataEngine | undefined>('dataEngine', { allowUnregistered: true })
  if (!dataEngine) return
  await emitCrudSideEffects({
    dataEngine,
    action,
    entity,
    identifiers: { id: entity.id, tenantId: entity.tenantId, organizationId: null },
    indexer: { entityType },
  })
}
