import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'

export const WORKFLOW_SECRET_REF_PATTERN = /\{\{secret\.([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_.-]+)\}\}/g
const SINGLE_SECRET_REF_TEST = /\{\{secret\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_.-]+\}\}/

const SENSITIVE_WEBHOOK_HEADER_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|x-webhook-secret|x-secret(?:-.+)?|.+-(?:token|secret|key|password|credential))$/i

export function isSensitiveWebhookHeaderName(name: string): boolean {
  return SENSITIVE_WEBHOOK_HEADER_RE.test(name.trim())
}

export function isSecretRefTemplate(value: string): boolean {
  return SINGLE_SECRET_REF_TEST.test(value)
}

/**
 * Returns header names that carry a hand-typed literal credential instead of a
 * `{{secret.<integrationId>.<field>}}` reference. Non-secret headers (e.g.
 * `X-Custom-Event`, `Accept`, `User-Agent`) are allowed verbatim.
 */
export function findHandTypedSecretHeaders(
  headers: Record<string, string> | null | undefined,
): string[] {
  if (!headers) return []
  const violations: string[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (!isSensitiveWebhookHeaderName(name)) continue
    if (typeof value !== 'string' || !value.trim()) continue
    if (isSecretRefTemplate(value)) continue
    violations.push(name)
  }
  return violations
}

export type CredentialsResolverLike = {
  resolve: (
    integrationId: string,
    scope: IntegrationScope,
    options?: { caller?: string },
  ) => Promise<Record<string, unknown> | null>
}

function readNestedField(record: Record<string, unknown>, path: string): unknown {
  const parts = path.split('.')
  let current: unknown = record
  for (const part of parts) {
    if (!current || typeof current !== 'object' || !(part in (current as Record<string, unknown>))) {
      return undefined
    }
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

/**
 * Resolve `{{secret.<integrationId>.<field>}}` placeholders right before sending
 * an outbound HTTP webhook request. Resolved values stay strictly in memory and
 * are never persisted in workflow definitions, run contexts, or queue payloads.
 */
export async function resolveWebhookSecretHeaderRefs(
  headers: Record<string, string>,
  credentialsService: CredentialsResolverLike | null | undefined,
  scope: IntegrationScope | null | undefined,
  caller: string,
): Promise<Record<string, string>> {
  const hasAnyRef = Object.values(headers).some((value) => typeof value === 'string' && SINGLE_SECRET_REF_TEST.test(value))
  if (!hasAnyRef) return headers
  if (!credentialsService || !scope?.tenantId || !scope?.organizationId) {
    throw new Error('Cannot resolve {{secret.*}} header reference without tenant integration credentials service')
  }

  const cache = new Map<string, Record<string, unknown> | null>()
  const resolved: Record<string, string> = {}

  for (const [headerName, rawValue] of Object.entries(headers)) {
    if (typeof rawValue !== 'string' || !SINGLE_SECRET_REF_TEST.test(rawValue)) {
      resolved[headerName] = rawValue
      continue
    }
    let output = ''
    let lastIndex = 0
    WORKFLOW_SECRET_REF_PATTERN.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = WORKFLOW_SECRET_REF_PATTERN.exec(rawValue)) !== null) {
      output += rawValue.slice(lastIndex, match.index)
      const [, integrationId, fieldPath] = match
      if (!cache.has(integrationId)) {
        cache.set(integrationId, await credentialsService.resolve(integrationId, scope, { caller }))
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
