import type {
  CredentialFieldType,
  IntegrationCredentialsSchema,
} from '@open-mercato/shared/modules/integrations/types'
import { isSensitiveLogKey } from '@open-mercato/shared/lib/logger/redact'

/**
 * Credential field types whose stored value is a secret (API keys, OAuth client
 * secrets/tokens, SSH private keys). These MUST never be returned in plaintext
 * from the credentials API — they are masked on read and treated as write-only.
 */
export const SECRET_CREDENTIAL_FIELD_TYPES: ReadonlySet<CredentialFieldType> = new Set<CredentialFieldType>([
  'secret',
  'oauth',
  'ssh_keypair',
])

/**
 * Opaque sentinel returned in place of a configured secret value. The client
 * round-trips this value back on save when the user did not change the field;
 * the PUT handler then preserves the existing stored secret instead of writing
 * the sentinel. Chosen to be extremely unlikely to collide with a real secret.
 */
export const MASKED_SECRET_VALUE = '__om_secret_unchanged__'

const DESTINATION_CREDENTIAL_KEYS = new Set([
  'host',
  'hostname',
  'port',
  'apiurl',
  'baseurl',
  'endpoint',
  'endpointurl',
  'serverurl',
  'siteurl',
  'storeurl',
  'url',
  'domain',
  'subdomain',
  'shop',
  'shopdomain',
  'region',
  'tenantid',
  'issuer',
  'bucket',
  'realm',
  'account',
  'instance',
  'environment',
  'server',
  'origin',
])

export class MaskedSecretDestinationChangedError extends Error {
  constructor(readonly fields: readonly string[]) {
    super('[internal] Stored secrets require re-entry after changing the credential destination')
    this.name = 'MaskedSecretDestinationChangedError'
  }
}

function hasChangedDestination(
  schema: IntegrationCredentialsSchema | undefined,
  incoming: Record<string, unknown>,
  existing: Record<string, unknown>,
): boolean {
  const destinationKeys = new Set(
    (schema?.fields ?? [])
      .filter((field) => field.type === 'url' || field.destination === true)
      .map((field) => field.key),
  )
  for (const key of new Set([...Object.keys(existing), ...Object.keys(incoming)])) {
    const normalizedKey = key
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .toLowerCase()
    const lastSegment = normalizedKey.split(/[_-]/).at(-1) ?? ''
    if (DESTINATION_CREDENTIAL_KEYS.has(normalizedKey.replace(/[_-]/g, '')) || DESTINATION_CREDENTIAL_KEYS.has(lastSegment)) {
      destinationKeys.add(key)
    }
  }
  return [...destinationKeys].some((key) => !Object.is(incoming[key], existing[key]))
}

function isSecretField(type: CredentialFieldType): boolean {
  return SECRET_CREDENTIAL_FIELD_TYPES.has(type)
}

function redactUrlUserinfo(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try {
    const parsed = new URL(value)
    if (!parsed.username && !parsed.password) return value
    parsed.username = ''
    parsed.password = ''
    return parsed.toString()
  } catch {
    return value
  }
}

function hasPresentValue(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length > 0
  return true
}

export type MaskSecretCredentialsResult = {
  credentials: Record<string, unknown>
  secretFieldsConfigured: Record<string, boolean>
}

/**
 * Replace every configured secret-typed field with an opaque sentinel so the
 * decrypted plaintext never reaches the API response (and therefore the
 * browser, devtools, proxies, or editable DOM inputs). Non-secret config fields
 * pass through unchanged. A `secretFieldsConfigured` map reports which secret
 * fields currently hold a value without exposing it.
 */
export function maskSecretCredentials(
  schema: IntegrationCredentialsSchema | undefined,
  values: Record<string, unknown>,
): MaskSecretCredentialsResult {
  const credentials: Record<string, unknown> = { ...values }
  const secretFieldsConfigured: Record<string, boolean> = {}
  const declaredKeys = new Set((schema?.fields ?? []).map((field) => field.key))

  for (const field of schema?.fields ?? []) {
    if (field.type === 'url') {
      credentials[field.key] = redactUrlUserinfo(credentials[field.key])
      continue
    }
    if (!isSecretField(field.type)) continue
    const configured = hasPresentValue(credentials[field.key])
    secretFieldsConfigured[field.key] = configured
    if (configured) {
      credentials[field.key] = MASKED_SECRET_VALUE
    } else {
      delete credentials[field.key]
    }
  }

  for (const key of Object.keys(credentials)) {
    if (declaredKeys.has(key)) continue
    // Unknown keys not declared in an explicit schema (or secret-named keys when no
    // schema is present) are treated as sensitive and never returned in plaintext.
    const shouldMask = schema !== undefined || isSensitiveLogKey(key)
    if (!shouldMask) continue
    const configured = hasPresentValue(credentials[key])
    secretFieldsConfigured[key] = configured
    if (configured) {
      credentials[key] = MASKED_SECRET_VALUE
    } else {
      delete credentials[key]
    }
  }

  return { credentials, secretFieldsConfigured }
}

/**
 * Reverse of {@link maskSecretCredentials} for the save path. The exact mask
 * sentinel and explicitly listed omitted secret fields mean "leave unchanged".
 * Explicit values win over the list, including an empty string used to clear a
 * secret, while plain omission retains the full-replacement contract.
 */
export function mergeMaskedSecretCredentials(
  schema: IntegrationCredentialsSchema | undefined,
  incoming: Record<string, unknown>,
  existing: Record<string, unknown>,
  unchangedSecretFields: readonly string[] = [],
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...incoming }
  const unchangedSecretFieldSet = new Set(unchangedSecretFields)
  const declaredKeys = new Set((schema?.fields ?? []).map((field) => field.key))

  const secretKeysToCheck = new Set<string>(
    (schema?.fields ?? []).filter((field) => isSecretField(field.type)).map((field) => field.key),
  )
  for (const key of new Set([...Object.keys(existing), ...Object.keys(incoming)])) {
    if (declaredKeys.has(key)) continue
    if (schema !== undefined || isSensitiveLogKey(key)) {
      secretKeysToCheck.add(key)
    }
  }

  const reusedSecretFields = [...secretKeysToCheck].filter((key) => (
    hasPresentValue(existing[key])
    && (incoming[key] === MASKED_SECRET_VALUE
      || (!Object.prototype.hasOwnProperty.call(incoming, key) && unchangedSecretFieldSet.has(key)))
  ))
  if (reusedSecretFields.length > 0 && hasChangedDestination(schema, incoming, existing)) {
    throw new MaskedSecretDestinationChangedError(reusedSecretFields)
  }

  for (const key of secretKeysToCheck) {
    const hasIncomingValue = Object.prototype.hasOwnProperty.call(merged, key)
    const submittedMask = merged[key] === MASKED_SECRET_VALUE
    const explicitlyUnchanged = !hasIncomingValue && unchangedSecretFieldSet.has(key)
    if (!submittedMask && !explicitlyUnchanged) continue

    if (hasPresentValue(existing[key])) {
      merged[key] = existing[key]
    } else {
      delete merged[key]
    }
  }

  return merged
}
