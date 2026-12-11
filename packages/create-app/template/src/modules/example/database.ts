import { z } from 'zod'
import { databaseJobTenantContext, validateDeclaredDatabaseBinding, type DatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'
import { runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'

const tenantIdSchema = z.string().uuid()
const jobScopeSchema = z.object({
  scope: z.object({ tenantId: tenantIdSchema, organizationId: z.string().uuid() }),
  tenantId: tenantIdSchema.optional(),
})

export const databaseDeclarations: DatabaseModuleDeclarations = {
  jobProviders: [{
    matches: ({ queue }) => queue === 'example-todos-bulk-complete',
    resolve: async ({ queue, payload, metadata }) => {
      const { scope, tenantId } = jobScopeSchema.parse(payload)
      const context = databaseJobTenantContext(scope.tenantId, queue)
      const declaredTenantIds = [tenantId, metadata?.tenantId].filter((value) => value != null)
      if (declaredTenantIds.some((value) => tenantIdSchema.parse(value).toLowerCase() !== context.tenantId)) {
        throw new Error('[internal] Conflicting worker tenant identities')
      }
      const valid = await runWithFreshDatabaseExecutionContext(
        { kind: 'identity', tenantId: context.tenantId, source: 'identity', operation: queue },
        () => validateDeclaredDatabaseBinding({ context, organization: { id: scope.organizationId } }, { requireValidator: true }),
      )
      if (!valid) throw new Error('[internal] Worker requires a persisted active tenant binding')
      return context
    },
  }],
}
