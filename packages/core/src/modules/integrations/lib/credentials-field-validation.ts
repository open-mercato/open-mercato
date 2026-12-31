import { z } from 'zod'
import type {
  IntegrationCredentialField,
  IntegrationCredentialsSchema,
} from '@open-mercato/shared/modules/integrations/types'
import { MASKED_SECRET_VALUE } from './credentials-masking'

const ALLOWED_CREDENTIAL_URL_PROTOCOLS = new Set(['http:', 'https:'])
const MAX_CREDENTIAL_FIELD_LENGTH = 20_000
const credentialEmailSchema = z.string().email()

/**
 * Canonical credential field keys whose text values represent plain email addresses
 * across providers (e.g. `channel_ses`, `channel_resend`, `channel_smtp`, `channel_imap`
 * all declare `fromAddress` as `type: 'text'` in `integration.ts` and enforce
 * `z.string().email()` at runtime). Mirrors `DESTINATION_CREDENTIAL_KEYS` in
 * `credentials-masking.ts` without importing or special-casing any provider module.
 */
const EMAIL_CREDENTIAL_KEYS = new Set([
  'fromaddress',
  'fromemail',
  'replytoaddress',
  'replytoemail',
  'senderaddress',
  'senderemail',
])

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

/**
 * Validates that a credential email value matches the `z.string().email()` contract
 * enforced by email provider adapters (no trimming, no display-name wrapping).
 */
export function isValidCredentialEmail(value: string): boolean {
  return credentialEmailSchema.safeParse(value).success
}

/**
 * Returns true when a credential field expects a plain email address.
 * Supports a future explicit `email` field type as well as canonical email keys
 * declared as `type: 'text'`.
 */
export function isEmailCredentialField(field: IntegrationCredentialField): boolean {
  if ((field.type as string) === 'email') return true
  if (field.type !== 'text') return false
  const normalizedKey = field.key.toLowerCase().replace(/[_-]/g, '')
  return EMAIL_CREDENTIAL_KEYS.has(normalizedKey)
}

export type CredentialUrlMessageBuilder = (field: { key: string; label: string }) => string

const defaultUrlMessageBuilder: CredentialUrlMessageBuilder = (field) =>
  `${field.label || field.key} must be a valid http(s) URL.`

export type CredentialValidationErrorKind =
  | 'required'
  | 'url'
  | 'email'
  | 'option'
  | 'boolean'
  | 'text'
  | 'tooLong'

export type CredentialValidationMessageBuilder = (
  field: { key: string; label: string },
  kind: CredentialValidationErrorKind,
) => string

export type CredentialValidationTranslator = (
  key: string,
  fallback?: string,
  params?: Record<string, string | number>,
) => string

export function createCredentialValidationMessageBuilder(
  translate: CredentialValidationTranslator,
): CredentialValidationMessageBuilder {
  return (field, kind) => {
    const fieldName = field.label || field.key
    switch (kind) {
      case 'boolean':
        return translate('integrations.detail.credentials.validation.boolean', 'Select a valid value.')
      case 'required':
        return translate('integrations.detail.credentials.validation.required', '{field} is required.', { field: fieldName })
      case 'tooLong':
        return translate('integrations.detail.credentials.validation.tooLong', 'Value is too long.')
      case 'url':
        return translate('integrations.detail.credentials.validation.url', '{field} must be a valid http(s) URL.', { field: fieldName })
      case 'email':
        return translate('integrations.detail.credentials.validation.email', '{field} must be a valid email address.', { field: fieldName })
      case 'option':
        return translate('integrations.detail.credentials.validation.option', 'Select one of the available options.')
      case 'text':
      default:
        return translate('integrations.detail.credentials.validation.text', 'Enter a valid value.')
    }
  }
}

const defaultValidationMessageBuilder: CredentialValidationMessageBuilder = (field, kind) => {
  const name = field.label || field.key
  switch (kind) {
    case 'required':
      return `${name} is required.`
    case 'url':
      return defaultUrlMessageBuilder(field)
    case 'email':
      return `${name} must be a valid email address.`
    case 'option':
      return 'Select one of the available options.'
    case 'boolean':
      return 'Select a valid value.'
    case 'tooLong':
      return 'Value is too long.'
    case 'text':
    default:
      return 'Enter a valid value.'
  }
}

export type CollectCredentialValidationErrorsOptions = {
  /**
   * When true, missing/blank required visible fields fail validation (full-form UI submit).
   * Keep false for partial-update API payloads where omitted fields retain existing semantics.
   */
  requireAllVisibleFields?: boolean
  /**
   * When true, explicitly supplied blank/null values for non-secret required visible fields
   * fail validation even when `requireAllVisibleFields` is false. Secret fields still allow
   * explicit empty-string clearing.
   */
  rejectExplicitEmptyRequired?: boolean
  /**
   * Secret fields whose stored value is already configured or preserved via
   * `unchangedSecretFields` / `MASKED_SECRET_VALUE`.
   */
  preservedSecretFields?: Readonly<Record<string, boolean>>
  buildMessage?: CredentialValidationMessageBuilder
}

function isFieldVisible(
  field: IntegrationCredentialField,
  credentials: Record<string, unknown>,
): boolean {
  return !field.visibleWhen || credentials[field.visibleWhen.field] === field.visibleWhen.equals
}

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
) => { credentials: Record<string, unknown> } | { errorKey: string }

/** @internal The credentials route optionally resolves a provider-owned validator. */
export function integrationCredentialsValidatorKey(integrationId: string): string {
  return `integrationCredentialsValidator:${integrationId}`
}
>>>>>>> 9afcdae8d1 (fix(integrations): validate credential fields against schema on save (#5815) (#13745))
