import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { CredentialsService } from '@open-mercato/core/modules/integrations/lib/credentials-service'
import type { IntegrationLogService } from '@open-mercato/core/modules/integrations/lib/log-service'
import type { IntegrationStateService } from '@open-mercato/core/modules/integrations/lib/state-service'
import { applyAkeneoEnvPreset } from './lib/preset'

const logger = createLogger('sync_akeneo')

export const setup: ModuleSetupConfig = {
  async applyIntegrationPresets({ em, tenantId, organizationId, container }) {
    let integrationLogService: IntegrationLogService | null = null

    try {
      const credentialsService = container.resolve('integrationCredentialsService') as CredentialsService
      const integrationStateService = container.resolve('integrationStateService') as IntegrationStateService
      integrationLogService = container.resolve('integrationLogService') as IntegrationLogService

      await applyAkeneoEnvPreset({
        em,
        credentialsService,
        integrationStateService,
        integrationLogService,
        scope: { tenantId, organizationId },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown Akeneo preset error'
      logger.warn('Failed to apply env preset during tenant setup', { err: error })
      getTelemetryRuntime()?.reportError(error, {
        module: 'sync_akeneo',
        code: 'sync_akeneo.preset_failed',
        attributes: {
          tenantId,
          organizationId,
        },
      })
      await integrationLogService
        ?.scoped('sync_akeneo', { tenantId, organizationId })
        .warn('Akeneo env preset could not be applied during tenant setup.', { errorMessage: message })
        .catch(() => undefined)
    }
  },
}

export default setup
