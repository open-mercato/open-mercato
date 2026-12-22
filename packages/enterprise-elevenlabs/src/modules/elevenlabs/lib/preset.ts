import { createLogger } from '@open-mercato/shared/lib/logger'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { inspectStoredCredentials } from '@open-mercato/core/modules/integrations/lib/credentials-service'
import { ELEVENLABS_INTEGRATION_ID } from './constants'
import { elevenLabsRegionSchema, type ElevenLabsRegion } from './regions'
import type { ElevenLabsCredentialsStore } from './credentials'

const logger = createLogger('elevenlabs').child({ component: 'preset' })

export const ELEVENLABS_ENV_VARS = {
  apiKey: 'OM_ELEVENLABS_API_KEY',
  region: 'OM_ELEVENLABS_REGION',
  postCallWebhookSecret: 'OM_ELEVENLABS_POST_CALL_WEBHOOK_SECRET',
  toolSecret: 'OM_ELEVENLABS_TOOL_SECRET',
  publicBaseUrl: 'OM_ELEVENLABS_PUBLIC_BASE_URL',
  maxConcurrentConversations: 'OM_ELEVENLABS_MAX_CONCURRENT_CONVERSATIONS',
} as const

export type ElevenLabsEnvPreset =
  | { status: 'absent' }
  | { status: 'invalid'; reason: string }
  | {
    status: 'ready'
    credentials: {
      apiKey: string
      region: ElevenLabsRegion
      postCallWebhookSecret: string | null
      toolSecret: string | null
    }
  }

export type ElevenLabsPresetOutcome =
  | { status: 'skipped'; reason: string }
  | { status: 'blocked'; reason: string }
  | { status: 'applied'; credentialsAction: 'saved' | 'kept'; health: string }

type StateServiceLike = {
  upsert: (integrationId: string, input: { isEnabled?: boolean }, scope: IntegrationScope) => Promise<unknown>
}

type HealthServiceLike = {
  runHealthCheck: (integrationId: string, scope: IntegrationScope) => Promise<{ status: string; message?: string }>
}

type LogServiceLike = {
  scoped: (integrationId: string, scope: IntegrationScope) => {
    info: (message: string, fields?: Record<string, unknown>) => Promise<unknown>
    warn: (message: string, fields?: Record<string, unknown>) => Promise<unknown>
  }
}

export type ApplyElevenLabsEnvPresetParams = {
  credentialsService: ElevenLabsCredentialsStore
  integrationStateService: StateServiceLike
  integrationHealthService?: HealthServiceLike
  integrationLogService?: LogServiceLike
  scope: IntegrationScope
  force?: boolean
  env?: Record<string, string | undefined>
  /** Records the post-call route key of the applied API key as known (`elevenlabs_webhook_route_keys`). */
  registerRouteKey?: (apiKey: string, scope: IntegrationScope) => Promise<void>
}

function readValue(env: Record<string, string | undefined>, key: string): string | null {
  const value = env[key]?.trim()
  return value ? value : null
}

export function readElevenLabsEnvPreset(env: Record<string, string | undefined> = process.env): ElevenLabsEnvPreset {
  const apiKey = readValue(env, ELEVENLABS_ENV_VARS.apiKey)
  if (!apiKey) return { status: 'absent' }
  const rawRegion = readValue(env, ELEVENLABS_ENV_VARS.region)?.toLowerCase() ?? 'default'
  const region = elevenLabsRegionSchema.safeParse(rawRegion)
  if (!region.success) {
    return { status: 'invalid', reason: `${ELEVENLABS_ENV_VARS.region} must be one of default, us, eu, in, sg.` }
  }
  return {
    status: 'ready',
    credentials: {
      apiKey,
      region: region.data,
      postCallWebhookSecret: readValue(env, ELEVENLABS_ENV_VARS.postCallWebhookSecret),
      toolSecret: readValue(env, ELEVENLABS_ENV_VARS.toolSecret),
    },
  }
}

export function buildPresetCredentials(
  preset: Extract<ElevenLabsEnvPreset, { status: 'ready' }>['credentials'],
  existing: Record<string, unknown> | null,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(existing ?? {}), apiKey: preset.apiKey, region: preset.region }
  if (preset.postCallWebhookSecret) next.postCallWebhookSecret = preset.postCallWebhookSecret
  if (preset.toolSecret) next.toolSecret = preset.toolSecret
  return next
}

/**
 * Applies the `OM_ELEVENLABS_*` preset through the same services the admin UI uses, so env-driven and
 * hand-entered configuration converge on identical stored state. Existing credentials are kept unless
 * `force` is set: overwriting silently would undo a rotation done in the UI.
 */
export async function applyElevenLabsEnvPreset(params: ApplyElevenLabsEnvPresetParams): Promise<ElevenLabsPresetOutcome> {
  const preset = readElevenLabsEnvPreset(params.env)
  if (preset.status === 'absent') {
    return { status: 'skipped', reason: `${ELEVENLABS_ENV_VARS.apiKey} is not set.` }
  }
  if (preset.status === 'invalid') {
    await params.integrationLogService?.scoped(ELEVENLABS_INTEGRATION_ID, params.scope).warn(preset.reason).catch(() => undefined)
    return { status: 'skipped', reason: preset.reason }
  }

  const inspection = await inspectStoredCredentials(params.credentialsService, ELEVENLABS_INTEGRATION_ID, params.scope, { via: 'getRaw' })
  if (inspection.state === 'undecryptable') {
    return {
      status: params.force ? 'blocked' : 'skipped',
      reason: 'Stored ElevenLabs credentials cannot be opened with any available encryption key; re-enter them in the integration settings.',
    }
  }
  const existing = inspection.state === 'readable' ? inspection.credentials : null
  const hasExistingKey = typeof existing?.apiKey === 'string' && existing.apiKey.trim().length > 0
  const credentialsAction: 'saved' | 'kept' = hasExistingKey && !params.force ? 'kept' : 'saved'
  if (credentialsAction === 'saved') {
    await params.credentialsService.save(ELEVENLABS_INTEGRATION_ID, buildPresetCredentials(preset.credentials, existing), params.scope)
  }
  if (params.registerRouteKey) {
    const activeApiKey = credentialsAction === 'saved' ? preset.credentials.apiKey : String(existing?.apiKey ?? '')
    try {
      await params.registerRouteKey(activeApiKey, params.scope)
    } catch (err) {
      logger.warn('post-call route key registration after env preset failed', { err })
    }
  }

  await params.integrationStateService.upsert(ELEVENLABS_INTEGRATION_ID, { isEnabled: true }, params.scope)
  let health = 'skipped'
  if (params.integrationHealthService) {
    try {
      health = (await params.integrationHealthService.runHealthCheck(ELEVENLABS_INTEGRATION_ID, params.scope)).status
    } catch (err) {
      logger.warn('health check after env preset failed', { err })
      health = 'unhealthy'
    }
  }

  await params.integrationLogService
    ?.scoped(ELEVENLABS_INTEGRATION_ID, params.scope)
    .info('ElevenLabs was preconfigured from environment variables.', { credentialsAction, health })
    .catch(() => undefined)

  return { status: 'applied', credentialsAction, health }
}

export function resolvePublicBaseUrl(env: Record<string, string | undefined> = process.env): string | null {
  const candidate = readValue(env, ELEVENLABS_ENV_VARS.publicBaseUrl) ?? readValue(env, 'APP_URL') ?? readValue(env, 'NEXT_PUBLIC_APP_URL')
  if (!candidate) return null
  try {
    const url = new URL(candidate)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  } catch {
    return null
  }
}
