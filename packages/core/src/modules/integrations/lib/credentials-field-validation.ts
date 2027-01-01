import type { IntegrationCredentialsSchema } from '@open-mercato/shared/modules/integrations/types'

const ALLOWED_CREDENTIAL_URL_PROTOCOLS = new Set(['http:', 'https:'])

/**
 * Validates that a credential value declared as `type: 'url'` is a syntactically
 * valid http(s) URL. Rejects free text, script fragments, and malformed URLs such as
 * `<script>alert(1)</script>` or `http://example.com<script>alert(1)</script>` — the
 * WHATWG URL parser refuses forbidden host code points (`<`, `>`) and missing schemes.
 */
export function isValidCredentialUrl(value: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (!ALLOWED_CREDENTIAL_URL_PROTOCOLS.has(parsed.protocol)) return false
  if (!parsed.hostname) return false
  if (parsed.username || parsed.password) return false
  return true
}

export type CredentialUrlMessageBuilder = (field: { key: string; label: string }) => string

const defaultUrlMessageBuilder: CredentialUrlMessageBuilder = (field) =>
  `${field.label || field.key} must be a valid http(s) URL.`

/**
 * Collects field-level validation errors for `url`-typed credential fields against the
 * supplied integration credentials schema. Empty/absent values are skipped (required-ness
 * is enforced separately); only non-empty string values are checked for URL validity.
 *
 * Used by both the server-side credentials route (security enforcement) and the
 * client-side credential form (immediate feedback) so the rule stays single-sourced.
 */
export function collectCredentialUrlValidationErrors(
  schema: IntegrationCredentialsSchema | undefined,
  credentials: Record<string, unknown>,
  buildMessage: CredentialUrlMessageBuilder = defaultUrlMessageBuilder,
): Record<string, string> {
  const fieldErrors: Record<string, string> = {}
  if (!schema?.fields) return fieldErrors
  for (const field of schema.fields) {
    if (field.type !== 'url') continue
    const value = credentials[field.key]
    if (typeof value !== 'string') continue
    if (value.trim().length === 0) continue
    if (!isValidCredentialUrl(value)) {
      fieldErrors[field.key] = buildMessage({ key: field.key, label: field.label })
    }
  }
  return fieldErrors
}
<<<<<<< HEAD
=======

/**
 * Single-sourced validation for integration credential fields against the declared
 * `IntegrationCredentialsSchema`. Never includes submitted values in error messages so
 * secret-bearing inputs cannot leak through validation responses.
 */
export function collectCredentialFieldValidationErrors(
  schema: IntegrationCredentialsSchema | undefined,
  credentials: Record<string, unknown>,
  options: CollectCredentialValidationErrorsOptions = {},
): Record<string, string> {
  const fieldErrors: Record<string, string> = {}
  if (!schema?.fields) return fieldErrors

  const {
    requireAllVisibleFields = false,
    rejectExplicitEmptyRequired = false,
    preservedSecretFields = {},
    buildMessage = defaultValidationMessageBuilder,
  } = options

  const addError = (field: IntegrationCredentialField, kind: CredentialValidationErrorKind) => {
    if (!fieldErrors[field.key]) {
      fieldErrors[field.key] = buildMessage({ key: field.key, label: field.label }, kind)
    }
  }

  for (const field of schema.fields) {
    if (!isFieldVisible(field, credentials)) continue
    if (field.type === 'oauth' || field.type === 'ssh_keypair') continue

    const hasKey = Object.prototype.hasOwnProperty.call(credentials, field.key)
    const value = credentials[field.key]

    if (field.type === 'boolean') {
      if (value !== undefined && value !== null && typeof value !== 'boolean') {
        addError(field, 'boolean')
        continue
      }
      if (field.required && typeof value !== 'boolean') {
        if (requireAllVisibleFields || (rejectExplicitEmptyRequired && hasKey && value === null)) {
          addError(field, 'required')
        }
      }
      continue
    }

    if (field.type === 'secret' && value === MASKED_SECRET_VALUE) continue

    if (value !== undefined && value !== null && typeof value !== 'string') {
      addError(field, 'text')
      continue
    }

    const normalizedValue = typeof value === 'string' ? value : ''
    const isPreservedSecret = field.type === 'secret'
      && Object.prototype.hasOwnProperty.call(preservedSecretFields, field.key)
      && Boolean(preservedSecretFields[field.key])

    if (field.required && !isPreservedSecret && normalizedValue.trim().length === 0) {
      if (
        requireAllVisibleFields
        || (rejectExplicitEmptyRequired && hasKey && field.type !== 'secret')
      ) {
        addError(field, 'required')
      }
    }

    if (normalizedValue.length > MAX_CREDENTIAL_FIELD_LENGTH) {
      addError(field, 'tooLong')
    }

    if (field.type === 'url' && normalizedValue.trim().length > 0 && !isValidCredentialUrl(normalizedValue)) {
      addError(field, 'url')
    }

    if (isEmailCredentialField(field) && normalizedValue.trim().length > 0 && !isValidCredentialEmail(normalizedValue)) {
      addError(field, 'email')
    }

    if (
      field.type === 'select'
      && normalizedValue.length > 0
      && field.options
      && !field.options.some((option) => option.value === normalizedValue)
    ) {
      addError(field, 'option')
    }
  }

  return fieldErrors
}

/** @internal Server-side validation of credentials after masked fields are resolved. */
export type EffectiveCredentialsValidator = (
  credentials: Readonly<Record<string, unknown>>,
) => { credentials: Record<string, unknown> } | { errorKey: string; field?: string }

/** @internal The credentials route optionally resolves a provider-owned validator. */
export function integrationCredentialsValidatorKey(integrationId: string): string {
  return `integrationCredentialsValidator:${integrationId}`
}
>>>>>>> c559901d92 (fix(integrations): preserve customer identity, payments and prices on import retries (#14513) (#14514))
