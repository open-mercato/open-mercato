import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import {
  WORKFLOW_SECRET_REF_PATTERN,
  containsSecretRefTemplate,
  findHandTypedSecretHeaders,
  findLegacyTemplatedSecretHeaders,
  isSecretRefTemplate,
  isSensitiveWebhookHeaderName,
} from '@open-mercato/shared/lib/webhooks/secret-headers'

export {
  WORKFLOW_SECRET_REF_PATTERN,
  containsSecretRefTemplate,
  findHandTypedSecretHeaders,
  findLegacyTemplatedSecretHeaders,
  isSecretRefTemplate,
  isSensitiveWebhookHeaderName,
}

export type CredentialsResolverLike = {
  resolve: (
    integrationId: string,
    scope: IntegrationScope,
    options?: { caller?: string },
  ) => Promise<Record<string, unknown> | null>
}

const DESTINATION_CREDENTIAL_FIELD_RE = /^(?:api[_-]?url|base[_-]?url|endpoint(?:[_-]?url)?|server[_-]?url|site[_-]?url|store[_-]?url|webhook[_-]?url|url|host|hostname|domain|shop(?:[_-]?domain)?|origin)$/i

function readNestedField(record: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.')
  let current: unknown = record
  for (const part of parts) {
    if (!current || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, part)) {
      return undefined
    }
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function extractDestinationHosts(credentials: Record<string, unknown>): Array<{ hostname: string; origin?: string }> {
  const hosts: Array<{ hostname: string; origin?: string }> = []
  for (const [key, rawValue] of Object.entries(credentials)) {
    if (!DESTINATION_CREDENTIAL_FIELD_RE.test(key)) continue
    if (typeof rawValue !== 'string') continue
    const trimmed = rawValue.trim()
    if (!trimmed) continue
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        const parsed = new URL(trimmed)
        hosts.push({ hostname: parsed.hostname.toLowerCase(), origin: parsed.origin.toLowerCase() })
      } catch {
        // ignore unparseable URL
      }
    } else if (/^[a-z0-9.-]+(?::\d+)?$/i.test(trimmed)) {
      const hostOnly = trimmed.split(':')[0]?.toLowerCase()
      if (hostOnly) hosts.push({ hostname: hostOnly })
    }
  }
  return hosts
}

function assertDestinationMatchesIntegration(
  targetUrl: string | undefined,
  integrationId: string,
  credentials: Record<string, unknown>,
): void {
  if (!targetUrl) return
  let parsedTarget: URL
  try {
    parsedTarget = new URL(targetUrl)
  } catch {
    throw new Error(`Cannot bind secret reference for "${integrationId}": invalid target URL`)
  }
  const allowedDestinations = extractDestinationHosts(credentials)
  if (allowedDestinations.length === 0) {
    throw new Error(
      `Integration "${integrationId}" has no configured destination URL/host and cannot be used in CALL_WEBHOOK headers`,
    )
  }
  const targetHost = parsedTarget.hostname.toLowerCase()
  const targetOrigin = parsedTarget.origin.toLowerCase()
  const matched = allowedDestinations.some((dest) =>
    dest.origin ? dest.origin === targetOrigin : dest.hostname === targetHost,
  )
  if (!matched) {
    throw new Error(
      `CALL_WEBHOOK target host "${targetHost}" does not match integration "${integrationId}" configured destination`,
    )
  }
}

/**
 * Resolve `{{secret.<integrationId>.<field>}}` placeholders right before sending
 * an outbound HTTP webhook request. Resolved values stay strictly in memory and
 * are never persisted in workflow definitions, run contexts, or queue payloads.
 *
 * When `targetUrl` is supplied, each referenced integration MUST declare a
 * destination URL/host that matches `targetUrl`, preventing cross-destination
 * credential exfiltration.
 */
export async function resolveWebhookSecretHeaderRefs(
  headers: Record<string, string>,
  credentialsService: CredentialsResolverLike | null | undefined,
  scope: IntegrationScope | null | undefined,
  caller: string,
  options?: { targetUrl?: string },
): Promise<Record<string, string>> {
  const hasAnyRef = Object.values(headers).some((value) => typeof value === 'string' && containsSecretRefTemplate(value))
  if (!hasAnyRef) return headers
  if (!credentialsService || !scope?.tenantId || !scope?.organizationId) {
    throw new Error('Cannot resolve {{secret.*}} header reference without tenant integration credentials service')
  }

  const cache = new Map<string, Record<string, unknown> | null>()
  const resolved: Record<string, string> = {}

  for (const [headerName, rawValue] of Object.entries(headers)) {
    if (typeof rawValue !== 'string' || !containsSecretRefTemplate(rawValue)) {
      resolved[headerName] = rawValue
      continue
    }
    let output = ''
    let lastIndex = 0
    const secretRefPattern = new RegExp(WORKFLOW_SECRET_REF_PATTERN.source, WORKFLOW_SECRET_REF_PATTERN.flags)
    let match: RegExpExecArray | null
    while ((match = secretRefPattern.exec(rawValue)) !== null) {
      output += rawValue.slice(lastIndex, match.index)
      const [, integrationId, fieldPath] = match
      if (!cache.has(integrationId)) {
        const loaded = await credentialsService.resolve(integrationId, scope, { caller })
        if (loaded && options?.targetUrl) {
          assertDestinationMatchesIntegration(options.targetUrl, integrationId, loaded)
        }
        cache.set(integrationId, loaded)
      }
      const creds = cache.get(integrationId)
      const secretVal = creds ? readNestedField(creds, fieldPath) : undefined
      if (typeof secretVal !== 'string' || secretVal.length === 0) {
        throw new Error(`Secret reference "{{secret.${integrationId}.${fieldPath}}}" could not be resolved`)
      }
      output += secretVal
      lastIndex = match.index + match[0].length
    }
    output += rawValue.slice(lastIndex)
    resolved[headerName] = output
  }

  return resolved
}
