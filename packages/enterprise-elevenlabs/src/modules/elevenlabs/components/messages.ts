import type { TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import type { ApiErrorBody } from './types'

type Translate = TranslateFn

const ERROR_COPY: Record<string, { key: string; fallback: string }> = {
  integration_disabled: { key: 'elevenlabs.errors.integrationDisabled', fallback: 'Enable the ElevenLabs integration first.' },
  not_configured: { key: 'elevenlabs.errors.notConfigured', fallback: 'Add the ElevenLabs API key in the Credentials tab first.' },
  rate_limited: { key: 'elevenlabs.errors.rateLimited', fallback: 'ElevenLabs is rate limiting requests. Try again shortly.' },
  remote_not_found: { key: 'elevenlabs.errors.remoteNotFound', fallback: 'The ElevenLabs agent or resource no longer exists.' },
  remote_unauthorized: { key: 'elevenlabs.errors.remoteUnauthorized', fallback: 'ElevenLabs rejected the API key.' },
  remote_error: { key: 'elevenlabs.errors.remoteError', fallback: 'ElevenLabs request failed. Try again later.' },
  binding_provisioned: {
    key: 'elevenlabs.errors.bindingProvisioned',
    fallback: 'Remove the provisioned tools from the ElevenLabs agent before deleting this binding.',
  },
  provisioning_blocked: { key: 'elevenlabs.errors.provisioningBlocked', fallback: 'Provisioning is blocked. Resolve the listed problems first.' },
  public_url_missing: {
    key: 'elevenlabs.errors.publicUrlMissing',
    fallback: 'Set OM_ELEVENLABS_PUBLIC_BASE_URL (or APP_URL) so ElevenLabs can reach Open Mercato.',
  },
  tool_not_available: { key: 'elevenlabs.errors.toolNotAvailableShort', fallback: 'Some selected tools are not available to external runtimes.' },
  concurrency_limit: { key: 'elevenlabs.errors.concurrencyLimit', fallback: 'Too many voice conversations are active. Try again later.' },
  binding_unavailable: { key: 'elevenlabs.errors.bindingUnavailable', fallback: 'This voice agent binding is not active.' },
  already_answered: { key: 'elevenlabs.errors.alreadyAnswered', fallback: 'This conversation was already answered or has ended.' },
  conversation_missed: { key: 'elevenlabs.errors.conversationMissed', fallback: 'The call was not answered in time.' },
  not_invitee: { key: 'elevenlabs.errors.notInvitee', fallback: 'This conversation is meant for someone else.' },
}

export function describeApiError(body: ApiErrorBody | null | undefined, t: Translate, fallbackKey: string, fallback: string): string {
  const code = body?.code
  if (code && ERROR_COPY[code]) {
    const copy = ERROR_COPY[code]
    return t(copy.key, copy.fallback)
  }
  if (typeof body?.error === 'string' && body.error.trim()) return body.error
  return t(fallbackKey, fallback)
}

const WARNING_COPY: Record<string, { key: string; fallback: string }> = {
  write_tools_inactive: {
    key: 'elevenlabs.provisioning.warnings.writeToolsInactive',
    fallback: 'Some allowed tools write data; writes stay inactive until mutations are enabled for external runtimes.',
  },
  public_url_not_https: {
    key: 'elevenlabs.provisioning.warnings.publicUrlNotHttps',
    fallback: 'The public URL is not HTTPS. ElevenLabs requires HTTPS in production.',
  },
  post_call_webhook_manual: {
    key: 'elevenlabs.provisioning.warnings.postCallWebhookManual',
    fallback: 'The post-call webhook secret was entered by hand, so Open Mercato will not attach a webhook to this agent.',
  },
  conversation_id_param_shadowed: {
    key: 'elevenlabs.provisioning.warnings.conversationIdShadowed',
    fallback: 'A tool declares its own conversation_id argument; ElevenLabs will fill it with the call id.',
  },
  auth_disabled: {
    key: 'elevenlabs.drift.warnings.authDisabled',
    fallback: 'Authentication is disabled on the ElevenLabs agent. Re-provision to require signed calls.',
  },
  overrides_enabled: {
    key: 'elevenlabs.drift.warnings.overridesEnabled',
    fallback: 'Callers may override prompt, voice or language on the ElevenLabs agent. Re-provision to turn overrides off.',
  },
  remote_agent_missing: {
    key: 'elevenlabs.drift.warnings.remoteAgentMissing',
    fallback: 'The ElevenLabs agent could not be found.',
  },
}

export function describeWarning(code: string, t: Translate): string {
  const copy = WARNING_COPY[code]
  return copy ? t(copy.key, copy.fallback) : code
}

const PLAN_ERROR_COPY: Record<string, { key: string; fallback: string }> = {
  tool_secret_missing: { key: 'elevenlabs.provisioning.errors.toolSecretMissing', fallback: 'Generate a tool secret first.' },
  public_url_missing: {
    key: 'elevenlabs.errors.publicUrlMissing',
    fallback: 'Set OM_ELEVENLABS_PUBLIC_BASE_URL (or APP_URL) so ElevenLabs can reach Open Mercato.',
  },
  tool_not_available: { key: 'elevenlabs.provisioning.errors.toolNotAvailable', fallback: 'Tool {tool} is no longer available to external runtimes.' },
}

export function describePlanError(entry: { code: string; toolName?: string }, t: Translate): string {
  const copy = PLAN_ERROR_COPY[entry.code]
  if (!copy) return entry.code
  return t(copy.key, copy.fallback, { tool: entry.toolName ?? '' })
}
