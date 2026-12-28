import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { DataExitError } from './tableJsonExporter'

type ModuleConfigServiceLike = {
  getRecord(
    moduleId: string,
    name: string,
    scope: { tenantId: string },
  ): Promise<{ value: unknown } | null>
}

export async function isTwoPersonErasureApprovalRequired(
  container: AwilixContainer,
  tenantId: string,
): Promise<boolean> {
  try {
    if (!container.resolve<EntityManager>('em')) {
      throw new Error('[internal] Erasure approval policy database unavailable')
    }
    const service = container.resolve<ModuleConfigServiceLike>('moduleConfigService')
    const record = await service.getRecord('data_exit', 'requireTwoPersonErasureApproval', { tenantId })
    if (record === null) return false
    if (typeof record.value === 'boolean') return record.value
    throw new Error('[internal] Invalid erasure approval policy value')
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'data_exit',
      code: 'data_exit.erasure_policy_unavailable',
    })
    throw new DataExitError('erasure_policy_unavailable')
  }
}
