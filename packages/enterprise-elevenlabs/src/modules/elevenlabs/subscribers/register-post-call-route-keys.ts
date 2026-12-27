import type { EntityManager } from '@mikro-orm/postgresql'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { ELEVENLABS_INTEGRATION_ID } from '../lib/constants'
import type { ElevenLabsCredentialsStore } from '../lib/credentials'
import { isElevenLabsEnterpriseEnabled } from '../lib/enterprise'
import { syncPostCallRouteKeys } from '../lib/postCall/route-key-registry'

/**
 * Inline (not persistent) so the post-call route key of a newly saved API key is known by the time the
 * credentials request returns; registration is idempotent and is repeated when the webhook is created,
 * on provisioning and by the env preset.
 */
export const metadata = {
  event: 'integrations.credentials.updated',
  persistent: false,
  id: 'elevenlabs:register-post-call-route-keys',
}

const logger = createLogger('elevenlabs').child({ component: 'route-key-registry' })

type Payload = { integrationId?: unknown; tenantId?: unknown; organizationId?: unknown }
type SubscriberContext = { resolve: <T = unknown>(name: string) => T }

export default async function handle(payload: Payload, ctx: SubscriberContext): Promise<void> {
  if (payload?.integrationId !== ELEVENLABS_INTEGRATION_ID || !isElevenLabsEnterpriseEnabled()) return
  const tenantId = typeof payload.tenantId === 'string' ? payload.tenantId : null
  const organizationId = typeof payload.organizationId === 'string' ? payload.organizationId : null
  if (!tenantId || !organizationId) return
  try {
    const em = ctx.resolve<EntityManager>('em').fork()
    const store = ctx.resolve<ElevenLabsCredentialsStore>('integrationCredentialsService')
    await syncPostCallRouteKeys(em, store, { tenantId, organizationId })
  } catch (error) {
    logger.warn('post-call route key registration failed', { err: error instanceof Error ? error.message : String(error) })
    getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.route_key_registration_failed' })
  }
}
