import { databaseJobTenantContext, validateDeclaredDatabaseBinding, type DatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'
import { isDatabaseRuntimeEnabled, runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { RECURRING_INVOICING_QUEUE, RECURRING_INVOICING_WORKER_ID, type RecurringContainer } from './lib/recurringInvoicing'

export const databaseDeclarations: DatabaseModuleDeclarations = {
  jobProviders: [{
    matches: ({ queue, workerIds }) =>
      queue === RECURRING_INVOICING_QUEUE && workerIds.length === 1 && workerIds[0] === RECURRING_INVOICING_WORKER_ID,
    resolve: async () => ({ kind: 'maintenance', tenantId: null, source: 'maintenance', operation: 'sales-recurring-invoicing' }),
  }],
}

/**
 * Runs `callback` for one tenant of the system-wide recurring invoicing sweep: in that tenant's
 * database context with its own request container when the database runtime is enabled,
 * otherwise on `fallback`.
 */
export async function runSalesMaintenanceTenant<Result>(
  scope: { tenantId: string; organizationId?: string | null },
  fallback: RecurringContainer,
  callback: (container: RecurringContainer) => Promise<Result>,
): Promise<Result> {
  if (!isDatabaseRuntimeEnabled()) return callback(fallback)
  const context = databaseJobTenantContext(scope.tenantId, 'sales-recurring-tenant')
  const valid = await runWithFreshDatabaseExecutionContext(
    { kind: 'identity', tenantId: context.tenantId, source: 'identity', operation: 'sales-recurring-binding' },
    () => validateDeclaredDatabaseBinding(
      { context, ...(scope.organizationId ? { organization: { id: scope.organizationId } } : {}) },
      { requireValidator: true },
    ),
  )
  if (!valid) throw new Error('[internal] Recurring invoicing requires a persisted active workspace')
  return runWithFreshDatabaseExecutionContext(context, async () => {
    const { createRequestContainer } = await import('@open-mercato/shared/lib/di/container')
    const container = await createRequestContainer()
    try { return await callback(container) } finally { await container.dispose() }
  })
}
