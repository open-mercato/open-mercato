import { databaseJobTenantContext, resolveDeclaredDatabaseJobContext, type DatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'

export const databaseDeclarations: DatabaseModuleDeclarations = {
  jobProviders: [{
    matches: (input) => input.queue === 'events',
    resolve: async (input) => {
      const envelope = input.payload
      if (!envelope || typeof envelope !== 'object' || !('event' in envelope) || typeof envelope.event !== 'string' || !envelope.event.trim() || !('options' in envelope)) {
        throw new Error('[internal] Invalid persisted event envelope')
      }
      const options = envelope.options
      if (!options || typeof options !== 'object') {
        throw new Error('[internal] Persisted event requires its verified options')
      }
      const tenantId = 'tenantId' in options ? options.tenantId : undefined
      const normalizedMetaTenantId = typeof input.metadata?.tenantId === 'string'
        ? input.metadata.tenantId.trim().toLowerCase()
        : null
      const normalizedOptionTenantId = typeof tenantId === 'string'
        ? tenantId.trim().toLowerCase()
        : null
      if (input.metadata?.tenantId != null && normalizedMetaTenantId !== normalizedOptionTenantId) {
        throw new Error('[internal] Conflicting persisted event tenant identities')
      }
      if (tenantId == null) {
        const context = await resolveDeclaredDatabaseJobContext({
          queue: `event:${envelope.event}`,
          workerIds: [],
          payload: 'payload' in envelope ? envelope.payload : undefined,
          metadata: input.metadata,
        })
        if (context.kind !== 'maintenance') throw new Error('[internal] Global event requires an explicit maintenance classifier')
        return context
      }
      return databaseJobTenantContext(tenantId, envelope.event)
    },
  }],
}
