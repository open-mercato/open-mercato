import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { ElevenLabsWebhookRouteKey } from '../../data/entities'
import { credentialRouteKeyFor, readElevenLabsCredentials, readRuntimeState, type ElevenLabsCredentialsStore } from '../credentials'
import { computeCredentialRouteKey } from '../route-keys'

export const POST_CALL_ROUTE_KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/

export type RegisteredPostCallRouteKey = { routeKey: string; tenantId: string; organizationId: string }

type ExecutorLike = Pick<EntityManager, 'execute'>

/**
 * Records post-call route keys as known (`elevenlabs_webhook_route_keys`). Idempotent: an existing key
 * keeps its first registrant (`on conflict do nothing`), so tenants that share an ElevenLabs workspace
 * share one row. Malformed keys are skipped.
 */
export async function registerPostCallRouteKeys(
  em: ExecutorLike,
  routeKeys: ReadonlyArray<string | null | undefined>,
  scope: IntegrationScope,
): Promise<number> {
  const keys = [...new Set(routeKeys.filter((key): key is string => typeof key === 'string' && POST_CALL_ROUTE_KEY_PATTERN.test(key)))]
  for (const routeKey of keys) {
    await em.execute(
      `insert into "elevenlabs_webhook_route_keys" ("id", "route_key", "tenant_id", "organization_id", "created_at")
       values (gen_random_uuid(), ?, ?, ?, now())
       on conflict ("route_key") do nothing`,
      [routeKey, scope.tenantId, scope.organizationId],
    )
  }
  return keys.length
}

/** Registers the route key derived from an API key (no-op for an empty key). */
export async function registerApiKeyRouteKey(em: ExecutorLike, apiKey: string | null | undefined, scope: IntegrationScope): Promise<void> {
  const trimmed = apiKey?.trim()
  if (!trimmed) return
  await registerPostCallRouteKeys(em, [computeCredentialRouteKey(trimmed)], scope)
}

/**
 * Registers every route key the stored configuration of one scope accepts: the key derived from the
 * current API key and the key stored when the workspace webhook was registered.
 */
export async function syncPostCallRouteKeys(
  em: ExecutorLike,
  store: Pick<ElevenLabsCredentialsStore, 'getRaw'>,
  scope: IntegrationScope,
): Promise<number> {
  const [credentials, runtime] = await Promise.all([readElevenLabsCredentials(store, scope), readRuntimeState(store, scope)])
  return registerPostCallRouteKeys(em, [credentialRouteKeyFor(credentials), runtime.postCallWebhookRouteKey], scope)
}

/**
 * Looks a route key up before the webhook body is read. Unscoped by design: the key is the only thing
 * the caller presents, and the row only says which credential set may verify a delivery.
 */
export async function findPostCallRouteKey(em: EntityManager, routeKey: string): Promise<RegisteredPostCallRouteKey | null> {
  if (!POST_CALL_ROUTE_KEY_PATTERN.test(routeKey)) return null
  const row = await findOneWithDecryption(em, ElevenLabsWebhookRouteKey, { routeKey }, { fields: ['routeKey', 'tenantId', 'organizationId'] })
  return row ? { routeKey: row.routeKey, tenantId: row.tenantId, organizationId: row.organizationId } : null
}
