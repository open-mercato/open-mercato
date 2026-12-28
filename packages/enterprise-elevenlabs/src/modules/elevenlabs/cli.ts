import type { EntityManager } from '@mikro-orm/postgresql'
import { parseModuleCliOptions } from '@open-mercato/shared/lib/cli/parseModuleCliOptions'
import type { ModuleCli } from '@open-mercato/shared/modules/registry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { applyElevenLabsEnvPreset, ELEVENLABS_ENV_VARS } from './lib/preset'
import type { ElevenLabsCredentialsStore } from './lib/credentials'
import { isElevenLabsEnterpriseEnabled } from './lib/enterprise'
import { registerApiKeyRouteKey } from './lib/postCall/route-key-registry'

const USAGE = [
  'Usage: yarn mercato elevenlabs configure-from-env --tenant <tenantId> --org <organizationId> [--force]',
  `Required env: ${ELEVENLABS_ENV_VARS.apiKey}`,
  `Optional env: ${ELEVENLABS_ENV_VARS.region} (default|us|eu|in|sg), ${ELEVENLABS_ENV_VARS.postCallWebhookSecret}, ${ELEVENLABS_ENV_VARS.toolSecret}, ${ELEVENLABS_ENV_VARS.publicBaseUrl}`,
].join('\n')

function readScopeArg(args: Record<string, string | boolean>, keys: string[]): string | null {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

const configureFromEnv: ModuleCli = {
  command: 'configure-from-env',
  async run(rest) {
    const args = parseModuleCliOptions(rest)
    const tenantId = readScopeArg(args, ['tenantId', 'tenant'])
    const organizationId = readScopeArg(args, ['organizationId', 'orgId', 'org'])
    const force = args.force === true
    if (!tenantId || !organizationId) {
      console.log(USAGE)
      process.exitCode = 1
      return
    }
    if (!isElevenLabsEnterpriseEnabled()) {
      console.error('[elevenlabs] Enterprise modules are disabled (set OM_ENABLE_ENTERPRISE_MODULES=true).')
      process.exitCode = 1
      return
    }

    const container = await createRequestContainer()
    try {
      const result = await applyElevenLabsEnvPreset({
        credentialsService: container.resolve('integrationCredentialsService') as ElevenLabsCredentialsStore,
        integrationStateService: container.resolve('integrationStateService'),
        integrationHealthService: container.resolve('integrationHealthService'),
        integrationLogService: container.resolve('integrationLogService'),
        scope: { tenantId, organizationId },
        force,
        registerRouteKey: (apiKey, scope) => registerApiKeyRouteKey((container.resolve('em') as EntityManager).fork(), apiKey, scope),
      })
      if (result.status === 'skipped') {
        console.log(`[elevenlabs] Skipped: ${result.reason}`)
        return
      }
      if (result.status === 'blocked') {
        console.error(`[elevenlabs] Blocked: ${result.reason}`)
        process.exitCode = 1
        return
      }
      console.log(`[elevenlabs] Credentials ${result.credentialsAction}, health check reported ${result.health}.`)
    } catch (error) {
      console.error(`[elevenlabs] ${error instanceof Error ? error.message : 'Failed to apply the env preset'}`)
      process.exitCode = 1
    } finally {
      const disposable = container as unknown as { dispose?: () => Promise<void> }
      if (typeof disposable.dispose === 'function') await disposable.dispose()
    }
  },
}

const commands: ModuleCli[] = [configureFromEnv]

export default commands
