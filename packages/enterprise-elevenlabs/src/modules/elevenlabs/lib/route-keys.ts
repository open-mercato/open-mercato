import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const BINDING_ROUTE_KEY_BYTES = 24
const SECRET_BYTES = 32
const CREDENTIAL_ROUTE_KEY_CONTEXT = 'open-mercato:elevenlabs:post-call-route:v1'

/** Random, unguessable, URL-safe key placed in the binding's server-tool URL. */
export function generateBindingRouteKey(): string {
  return randomBytes(BINDING_ROUTE_KEY_BYTES).toString('base64url')
}

/** OM-generated shared secret sent by provisioned tools in the tool-secret header. */
export function generateToolSecret(): string {
  return `omts_${randomBytes(SECRET_BYTES).toString('base64url')}`
}

/**
 * Route key of the post-call webhook URL. Derived from the API key, so every tenant that shares
 * an ElevenLabs workspace (through the env preset) gets the same URL, while nobody without the key
 * can compute it. The key alone grants nothing: the webhook route still verifies the HMAC.
 */
export function computeCredentialRouteKey(apiKey: string): string {
  return createHmac('sha256', apiKey.trim()).update(CREDENTIAL_ROUTE_KEY_CONTEXT).digest('base64url').slice(0, 32)
}

export function constantTimeEquals(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'utf8')
  const rightBuffer = Buffer.from(right, 'utf8')
  if (leftBuffer.length !== rightBuffer.length) return false
  return timingSafeEqual(leftBuffer, rightBuffer)
}
