import { z } from 'zod'
import { databaseJobTenantContext, validateDeclaredDatabaseBinding, type DatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'
import { runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { CONTACTS_IMPORT_QUEUE } from './lib/contacts-import-queue'

const contactsImportJobIdentitySchema = z.object({
  scope: z.object({ tenantId: z.string().uuid(), organizationId: z.string().uuid() }),
})

export const databaseDeclarations: DatabaseModuleDeclarations = {
  jobProviders: [{
    matches: (input) => input.queue === CONTACTS_IMPORT_QUEUE,
    resolve: async (input) => {
      const { scope } = contactsImportJobIdentitySchema.parse(input.payload)
      const tenantIds = [scope.tenantId, input.metadata?.tenantId]
        .filter((value) => value != null).map((value) => z.string().uuid().parse(value).toLowerCase())
      if (new Set(tenantIds).size !== 1) throw new Error('[internal] Missing or conflicting worker tenant identities')
      const context = databaseJobTenantContext(tenantIds[0], input.queue)
      const valid = await runWithFreshDatabaseExecutionContext(
        { kind: 'identity', tenantId: context.tenantId, source: 'identity', operation: input.queue },
        () => validateDeclaredDatabaseBinding(
          { context, organization: { id: scope.organizationId.toLowerCase() } },
          { requireValidator: true },
        ),
      )
      if (!valid) throw new Error('[internal] Worker requires a persisted active tenant binding')
      return context
    },
  }],
}
