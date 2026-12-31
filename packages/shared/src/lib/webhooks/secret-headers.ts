import { hasFeature } from '../../security/features'

export const WORKFLOW_SECRET_REF_PATTERN = /\{\{secret\.([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_.-]+)\}\}/g

const SINGLE_SECRET_REF_TEST = /\{\{secret\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_.-]+\}\}/
const ANCHORED_SECRET_REF_VALUE_RE = /^(?:(?:Bearer|Basic|Token|ApiKey)\s+)?\{\{secret\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_.-]+\}\}$/i

const SENSITIVE_WEBHOOK_HEADER_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|token|x-auth|x-signature|x-api-key|api-key|apikey|x-auth-token|x-access-token|x-webhook-secret|x-secret(?:-.+)?|.+-(?:token|secret|key|password|credential|signature))$/i

const RESTRICTED_CALL_API_PREFIXES = [
  '/api/auth',
  '/api/webhooks',
  '/api/api_keys',
  '/api/ai_assistant/mcp-key',
  '/api/entities/encryption',
  '/api/integrations',
  '/api/sso',
  '/api/security',
  '/api/data_exit',
  '/api/inbox_ops',
  '/api/storage-providers',
] as const

const BENIGN_NON_SECRET_HEADERS = new Set([
  'idempotency-key',
  'x-idempotency-key',
  'cache-key',
  'surrogate-key',
])

export function isSensitiveWebhookHeaderName(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  if (BENIGN_NON_SECRET_HEADERS.has(normalized)) return false
  return SENSITIVE_WEBHOOK_HEADER_RE.test(normalized)
}

export function containsSecretRefTemplate(value: string): boolean {
  return SINGLE_SECRET_REF_TEST.test(value)
}

export function isSecretRefTemplate(value: string): boolean {
  return ANCHORED_SECRET_REF_VALUE_RE.test(value.trim())
}

/**
 * Checks whether a workflow definition's explicit `grantedFeatures` authorize
 * resolving `{{secret.*}}` integration credential references at execution time.
 */
export function hasWebhookSecretResolutionFeature(
  grantedFeatures: readonly string[] | null | undefined,
): boolean {
  return (
    Array.isArray(grantedFeatures) &&
    (hasFeature(grantedFeatures, 'integrations.credentials.manage') ||
      hasFeature(grantedFeatures, 'integrations.manage'))
  )
}

/**
 * Identifies secret-bearing or credential-issuing platform endpoints that
 * `CALL_API` refuses to invoke under implicit initiator permissions.
 */
export function isRestrictedCallApiEndpoint(pathname: string): boolean {
  return RESTRICTED_CALL_API_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  )
}

const LEGACY_TEMPLATE_VALUE_RE = /\{\{[^}]+\}\}/

/**
 * Returns header names that carry a hand-typed literal credential instead of a
 * pure `{{secret.<integrationId>.<field>}}` reference (optionally preceded by an
 * auth scheme such as `Bearer `). Non-secret headers are allowed verbatim.
 */
export function findHandTypedSecretHeaders(
  headers: Record<string, string> | null | undefined,
  options?: { allowLegacyTemplates?: boolean },
): string[] {
  if (!headers) return []
  const violations: string[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (!isSensitiveWebhookHeaderName(name)) continue
    if (typeof value !== 'string' || !value.trim()) continue
    if (isSecretRefTemplate(value)) continue
    if (options?.allowLegacyTemplates && LEGACY_TEMPLATE_VALUE_RE.test(value)) continue
    violations.push(name)
  }
  return violations
}

/**
 * Returns sensitive header names on a stored workflow definition that still use
 * legacy non-`{{secret.*}}` template expressions (e.g. `{{env.*}}`, `{{context.*}}`)
 * so runtime execution can emit a deprecation warning guiding migration.
 */
export function findLegacyTemplatedSecretHeaders(
  headers: Record<string, string> | null | undefined,
): string[] {
  if (!headers) return []
  const legacy: string[] = []
  for (const [name, value] of Object.entries(headers)) {
    if (!isSensitiveWebhookHeaderName(name)) continue
    if (typeof value !== 'string' || !value.trim()) continue
    if (isSecretRefTemplate(value)) continue
    if (LEGACY_TEMPLATE_VALUE_RE.test(value)) {
      legacy.push(name)
    }
  }
  return legacy
}
