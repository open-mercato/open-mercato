export const WORKFLOW_SECRET_REF_PATTERN = /\{\{secret\.([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_.-]+)\}\}/g

const SINGLE_SECRET_REF_TEST = /\{\{secret\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_.-]+\}\}/
const ANCHORED_SECRET_REF_VALUE_RE = /^(?:(?:Bearer|Basic|Token|ApiKey)\s+)?\{\{secret\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_.-]+\}\}$/i

const SENSITIVE_WEBHOOK_HEADER_RE = /^(?:authorization|proxy-authorization|cookie|set-cookie|token|x-auth|x-signature|x-api-key|api-key|apikey|x-auth-token|x-access-token|x-webhook-secret|x-secret(?:-.+)?|.+-(?:token|secret|key|password|credential|signature))$/i

export function isSensitiveWebhookHeaderName(name: string): boolean {
  return SENSITIVE_WEBHOOK_HEADER_RE.test(name.trim())
}

export function containsSecretRefTemplate(value: string): boolean {
  return SINGLE_SECRET_REF_TEST.test(value)
}

export function isSecretRefTemplate(value: string): boolean {
  return ANCHORED_SECRET_REF_VALUE_RE.test(value.trim())
}

/**
 * Returns header names that carry a hand-typed literal credential instead of a
 * pure `{{secret.<integrationId>.<field>}}` reference (optionally preceded by an
 * auth scheme such as `Bearer `). Non-secret headers are allowed verbatim.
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
