export const ELEVENLABS_MODULE_ID = 'elevenlabs'
export const ELEVENLABS_INTEGRATION_ID = 'elevenlabs'
/**
 * Separate key in the integration credentials store for state OM manages itself (workspace webhook id,
 * previous secrets during rotation). Kept apart from `elevenlabs` because the generic credentials form
 * replaces the whole blob on save and would drop fields it does not declare.
 */
export const ELEVENLABS_RUNTIME_STATE_ID = 'elevenlabs_runtime'

export const ELEVENLABS_DEFAULT_AO_AGENT_ID = 'elevenlabs.voice_conversation'
export const ELEVENLABS_TOOL_SECRET_HEADER = 'X-OM-Tool-Secret'
export const ELEVENLABS_CONVERSATION_ID_PARAM = 'conversation_id'
export const ELEVENLABS_CONVERSATION_ID_DYNAMIC_VARIABLE = 'system__conversation_id'
export const ELEVENLABS_POST_CALL_WEBHOOK_EVENTS = ['transcript', 'call_initiation_failure'] as const
export const ELEVENLABS_MIN_TOOL_TIMEOUT_SECS = 5
export const ELEVENLABS_MAX_TOOL_TIMEOUT_SECS = 300
export const ELEVENLABS_DEFAULT_TOOL_BUDGET_MS = 3000
export const ELEVENLABS_SECRET_ROTATION_GRACE_MS = 24 * 60 * 60 * 1000
export const ELEVENLABS_REMOTE_CACHE_TTL_MS = 60_000

export const ELEVENLABS_ENTITY_IDS = {
  binding: 'elevenlabs:eleven_labs_agent_binding',
  conversation: 'elevenlabs:eleven_labs_conversation',
  webhookReceipt: 'elevenlabs:eleven_labs_webhook_receipt',
  webhookRouteKey: 'elevenlabs:eleven_labs_webhook_route_key',
} as const

export const ELEVENLABS_BINDING_RESOURCE_KIND = 'elevenlabs.binding'

/** A provisioning run holds its binding at most this long; a crashed run stops blocking after it. */
export const ELEVENLABS_PROVISIONING_LEASE_MS = 5 * 60_000
export const PROVISIONING_IN_PROGRESS_CODE = 'provisioning_in_progress'

/** Whether a provisioning run still holds the binding's lease at `now`. */
export function isProvisioningLeaseHeld(provisioningStartedAt: Date | null | undefined, now: Date = new Date()): boolean {
  return provisioningStartedAt != null && provisioningStartedAt.getTime() >= now.getTime() - ELEVENLABS_PROVISIONING_LEASE_MS
}

export function elevenLabsRemoteCacheTag(tenantId: string): string {
  return `elevenlabs:remote:${tenantId}`
}

export function buildBindingToolUrl(publicBaseUrl: string, routeKey: string, toolName: string): string {
  return `${publicBaseUrl.replace(/\/+$/, '')}/api/elevenlabs/b/${encodeURIComponent(routeKey)}/tools/${encodeURIComponent(toolName)}`
}

export function buildPostCallWebhookPath(credentialRouteKey: string): string {
  return `/api/elevenlabs/webhooks/post-call/${encodeURIComponent(credentialRouteKey)}`
}
