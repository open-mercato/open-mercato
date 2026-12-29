import type { EntityManager } from '@mikro-orm/postgresql'
import { DefaultDataEngine, type DataEngine } from '@open-mercato/shared/lib/data/engine'
import { SafeCommandPreconditionError } from '@open-mercato/shared/lib/commands/safe-recovery-contract'
import {
  buildTrustedCommandContext,
  type CommandLogMetadata,
  type CommandRuntimeContext,
} from '@open-mercato/shared/lib/commands'

export type ExampleCustomersSyncScope = {
  tenantId: string
  organizationId: string
}

export const EXAMPLE_CUSTOMERS_SYNC_OUTBOUND_ORIGIN = 'example_customers_sync:outbound'
export const EXAMPLE_CUSTOMERS_SYNC_INBOUND_ORIGIN = 'example_customers_sync:inbound'

type AnyContainer = {
  resolve: <T = unknown>(name: string) => T
  hasRegistration?: (name: string) => boolean
  container?: AnyContainer
}

// Each sync invocation gets its own forked EM + fresh DataEngine so that
// concurrent or sequential jobs cannot pollute the shared identity map.
// Without this, two outbound jobs targeting the same interaction.id would
// both add an INSERT for the same Todo into the shared UoW, and the second
// flush (inside setRecordCustomFields) would fail with todos_pkey duplicate.
export function createScopedSyncContainer(container: AnyContainer): AnyContainer & { hasRegistration: (name: string) => boolean } {
  const parentContainer = container.container === undefined ? container : container.container
  const baseEm = parentContainer.resolve('em') as EntityManager
  const scopedEm = baseEm.fork({ clear: true })
  let scopedDataEngine: DataEngine | null = null
  return {
    hasRegistration(name: string): boolean {
      if (!parentContainer || typeof parentContainer.hasRegistration !== 'function') throw new SafeCommandPreconditionError('unsupported_host')
      const registered = parentContainer.hasRegistration(name)
      if (typeof registered !== 'boolean') throw new SafeCommandPreconditionError('unsupported_host')
      return name === 'em' || name === 'dataEngine' ? true : registered
    },
    resolve<T = unknown>(name: string): T {
      if (name === 'em') return scopedEm as unknown as T
      if (name === 'dataEngine') {
        if (!scopedDataEngine) {
          scopedDataEngine = new DefaultDataEngine(scopedEm, parentContainer as never)
        }
        return scopedDataEngine as unknown as T
      }
      return parentContainer.resolve<T>(name)
    },
  }
}

export type ExampleCustomersSyncCommandOptions = {
  ctx: CommandRuntimeContext
  metadata: CommandLogMetadata
}

export function buildExampleCustomersSyncCommandOptions(
  container: AnyContainer,
  scope: ExampleCustomersSyncScope,
  syncOrigin: string,
): ExampleCustomersSyncCommandOptions {
  const { ctx, auditMetadata } = buildTrustedCommandContext({
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    actorType: 'system',
    reason: syncOrigin,
  })
  return {
    ctx: {
      ...ctx,
      container: (container.container === undefined ? container : container.container) as CommandRuntimeContext['container'],
      syncOrigin,
    },
    metadata: auditMetadata,
  }
}
