import type { EntityManager } from '@mikro-orm/postgresql'
import type { ModuleSetupConfig } from '@open-mercato/shared/modules/setup'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { applyElevenLabsEnvPreset } from './lib/preset'
import type { ElevenLabsCredentialsStore } from './lib/credentials'
import { isElevenLabsEnterpriseEnabled } from './lib/enterprise'
import { registerApiKeyRouteKey } from './lib/postCall/route-key-registry'

const logger = createLogger('elevenlabs').child({ component: 'setup' })

export const setup: ModuleSetupConfig = {
  defaultRoleFeatures: {
    admin: [
      'elevenlabs.view',
      'elevenlabs.bindings.manage',
      'elevenlabs.conversations.start',
      'elevenlabs.conversations.view',
    ],
  },

  async applyIntegrationPresets({ tenantId, organizationId, container }) {
    if (!isElevenLabsEnterpriseEnabled()) return
    try {
      const result = await applyElevenLabsEnvPreset({
        credentialsService: container.resolve('integrationCredentialsService') as ElevenLabsCredentialsStore,
        integrationStateService: container.resolve('integrationStateService'),
        integrationHealthService: container.resolve('integrationHealthService'),
        integrationLogService: container.resolve('integrationLogService'),
        scope: { tenantId, organizationId },
        registerRouteKey: (apiKey, scope) => registerApiKeyRouteKey((container.resolve('em') as EntityManager).fork(), apiKey, scope),
      })
      if (result.status === 'applied') {
        logger.info('env preset applied', { credentialsAction: result.credentialsAction, health: result.health })
      } else {
        logger.debug('env preset not applied', { reason: result.reason })
      }
    } catch (err) {
      logger.warn('failed to apply the env preset during tenant setup', { err })
    }
  },
}

export default setup
