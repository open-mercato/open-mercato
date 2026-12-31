import { findHandTypedSecretHeaders } from '@open-mercato/core/modules/workflows/lib/webhook-secret-refs'

export type TranslatorFn = (key: string, params?: Record<string, any>) => string

export type Action = {
  type: string
  config?: Record<string, any>
}

export type ValidationResult = {
  valid: boolean
  errors: string[]
}

/**
 * Available action types
 */
export const ACTION_TYPES = [
  'ALLOW_TRANSITION',
  'BLOCK_TRANSITION',
  'LOG',
  'SHOW_ERROR',
  'SHOW_WARNING',
  'SHOW_INFO',
  'NOTIFY',
  'SET_FIELD',
  'CALL_WEBHOOK',
  'CALL_OPEN_MERCATO',
  'EMIT_EVENT',
] as const

export type ActionType = (typeof ACTION_TYPES)[number]

/**
 * Get action type options for dropdown
 */
export function getActionTypeOptions(t: TranslatorFn): { value: string; label: string }[] {
  return [
    { value: 'ALLOW_TRANSITION', label: t('business_rules.validation.actionTypes.ALLOW_TRANSITION') },
    { value: 'BLOCK_TRANSITION', label: t('business_rules.validation.actionTypes.BLOCK_TRANSITION') },
    { value: 'LOG', label: t('business_rules.validation.actionTypes.LOG') },
    { value: 'SHOW_ERROR', label: t('business_rules.validation.actionTypes.SHOW_ERROR') },
    { value: 'SHOW_WARNING', label: t('business_rules.validation.actionTypes.SHOW_WARNING') },
    { value: 'SHOW_INFO', label: t('business_rules.validation.actionTypes.SHOW_INFO') },
    { value: 'NOTIFY', label: t('business_rules.validation.actionTypes.NOTIFY') },
    { value: 'SET_FIELD', label: t('business_rules.validation.actionTypes.SET_FIELD') },
    { value: 'CALL_WEBHOOK', label: t('business_rules.validation.actionTypes.CALL_WEBHOOK') },
    { value: 'CALL_OPEN_MERCATO', label: t('business_rules.validation.actionTypes.CALL_OPEN_MERCATO') },
    { value: 'EMIT_EVENT', label: t('business_rules.validation.actionTypes.EMIT_EVENT') },
  ]
}

/**
 * Get required config fields for an action type
 */
export function getRequiredConfigFields(actionType: string): string[] {
  switch (actionType) {
    case 'LOG':
    case 'SHOW_ERROR':
    case 'SHOW_WARNING':
    case 'SHOW_INFO':
      return ['message']
    case 'NOTIFY':
      return ['message', 'recipients']
    case 'SET_FIELD':
      return ['field', 'value']
    case 'CALL_WEBHOOK':
      return ['url']
    case 'CALL_OPEN_MERCATO':
      return ['endpoint', 'method', 'apiKeyId']
    case 'EMIT_EVENT':
      return ['eventName']
    case 'ALLOW_TRANSITION':
    case 'BLOCK_TRANSITION':
    default:
      return []
  }
}

/**
 * Get optional config fields for an action type
 */
export function getOptionalConfigFields(actionType: string): string[] {
  switch (actionType) {
    case 'LOG':
      return ['level']
    case 'NOTIFY':
      return ['template']
    case 'CALL_WEBHOOK':
      return ['method', 'headers', 'body']
    case 'CALL_OPEN_MERCATO':
      return ['body']
    case 'EMIT_EVENT':
      return ['payload']
    default:
      return []
  }
}

const BLOCKED_WEBHOOK_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'broadcasthost',
])

function isPrivateOrLocalWebhookHostname(rawHostname: string): boolean {
  let host = rawHostname.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1)
  }
  if (!host) return true
  if (
    BLOCKED_WEBHOOK_HOSTNAMES.has(host)
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
  ) {
    return true
  }

  // IPv4 literal check
  const ipv4Parts = host.split('.')
  if (ipv4Parts.length === 4 && ipv4Parts.every((part) => /^\d+$/.test(part))) {
    const octets = ipv4Parts.map(Number)
    if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
    const [a, b] = octets
    if (
      a === 0
      || a === 10
      || (a === 100 && b >= 64 && b <= 127)
      || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || a >= 224
    ) {
      return true
    }
    return false
  }

  // IPv6 literal check (loopback, unspecified, link-local, unique-local, IPv4-mapped)
  if (host.includes(':')) {
    if (
      host === '::'
      || host === '::1'
      || host.startsWith('fe80:')
      || host.startsWith('fc')
      || host.startsWith('fd')
      || host.startsWith('::ffff:')
    ) {
      return true
    }
  }

  return false
}

/**
 * Browser-safe validation for CALL_WEBHOOK URLs.
 * Rejects non-HTTP(S) schemes, embedded credentials, and private/loopback/metadata hosts.
 */
export function isSafeWebhookUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed) return false

  // If the URL contains template placeholders (e.g. https://hooks.example.com/{{data.id}}),
  // substitute a safe placeholder token to validate the static scheme and host.
  const sanitizedForParse = trimmed.replace(/\{\{[^}]+\}\}/g, 'placeholder')
  let parsed: URL
  try {
    parsed = new URL(sanitizedForParse)
  } catch {
    return false
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false
  }
  if (parsed.username || parsed.password) {
    return false
  }
  // If hostname itself was purely a template placeholder, execution-time validation enforces SSRF.
  if (parsed.hostname === 'placeholder' && trimmed.includes('{{')) {
    return true
  }
  return !isPrivateOrLocalWebhookHostname(parsed.hostname)
}

function isRequiredActionFieldMissing(
  actionType: string,
  field: string,
  config: Record<string, any>,
): boolean {
  if (actionType === 'SET_FIELD' && field === 'value') {
    // Allow falsy values such as 0, false, "", and null; only reject undefined.
    return config.value === undefined
  }
  if (actionType === 'EMIT_EVENT' && field === 'eventName') {
    const candidate = config.eventName ?? config.event
    return typeof candidate !== 'string' || candidate.trim() === ''
  }
  if (actionType === 'NOTIFY' && field === 'recipients') {
    if (!Array.isArray(config.recipients)) return true
    const validRecipients = config.recipients.filter(
      (entry: unknown) => typeof entry === 'string' && entry.trim().length > 0,
    )
    return validRecipients.length === 0
  }
  const value = config[field]
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim() === ''
  return false
}

/**
 * Validate a single action
 */
export function validateAction(action: Action, t?: TranslatorFn): ValidationResult {
  const errors: string[] = []
  const translate = t || ((key: string) => key)

  if (!action) {
    errors.push(translate('business_rules.validation.action.required'))
    return { valid: false, errors }
  }

  if (!action.type || typeof action.type !== 'string') {
    errors.push(translate('business_rules.validation.action.typeRequired'))
  } else if (!ACTION_TYPES.includes(action.type as ActionType)) {
    errors.push(translate('business_rules.validation.action.unknownType', { type: action.type, validTypes: ACTION_TYPES.join(', ') }))
  }

  const requiredFields = getRequiredConfigFields(action.type)
  if (requiredFields.length > 0) {
    if (!action.config) {
      errors.push(translate('business_rules.validation.action.configRequired', { type: action.type, fields: requiredFields.join(', ') }))
    } else {
      requiredFields.forEach((field) => {
        if (isRequiredActionFieldMissing(action.type, field, action.config!)) {
          errors.push(translate('business_rules.validation.action.fieldMissing', { field }))
        }
      })
    }
  }

  if (action.type === 'CALL_WEBHOOK' && action.config?.url && !isSafeWebhookUrl(action.config.url)) {
    errors.push(translate('business_rules.validation.action.invalidWebhookUrl'))
  }
  if (action.type === 'CALL_WEBHOOK' && action.config?.headers && typeof action.config.headers === 'object') {
    for (const headerName of findHandTypedSecretHeaders(action.config.headers as Record<string, string>)) {
      errors.push(`Header "${headerName}" cannot contain a literal secret; use {{secret.<integrationId>.<field>}}.`)
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  }
}

/**
 * Validate action config for a specific type
 */
export function validateActionConfig(actionType: string, config: Record<string, any> | undefined, t?: TranslatorFn): ValidationResult {
  const errors: string[] = []
  const translate = t || ((key: string) => key)

  const requiredFields = getRequiredConfigFields(actionType)
  if (requiredFields.length > 0 && !config) {
    errors.push(translate('business_rules.validation.action.configRequiredForType', { type: actionType }))
    return { valid: false, errors }
  }

  if (config) {
    requiredFields.forEach((field) => {
      if (isRequiredActionFieldMissing(actionType, field, config)) {
        errors.push(translate('business_rules.validation.action.fieldMissingShort', { field }))
      }
    })
    if (actionType === 'CALL_WEBHOOK' && config.url && !isSafeWebhookUrl(config.url)) {
      errors.push(translate('business_rules.validation.action.invalidWebhookUrl'))
    }
    if (actionType === 'CALL_WEBHOOK' && config.headers && typeof config.headers === 'object') {
      for (const headerName of findHandTypedSecretHeaders(config.headers as Record<string, string>)) {
        errors.push(`Header "${headerName}" cannot contain a literal secret; use {{secret.<integrationId>.<field>}}.`)
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  }
}

/**
 * Validate array of actions
 */
export function validateActions(actions: Action[] | null | undefined, t?: TranslatorFn): ValidationResult {
  if (!actions || actions.length === 0) {
    return { valid: true, errors: [] } // Empty is valid
  }

  const errors: string[] = []
  const translate = t || ((key: string) => key)

  actions.forEach((action, index) => {
    const result = validateAction(action, t)
    if (!result.valid) {
      errors.push(translate('business_rules.validation.action.indexError', { index: index + 1, errors: result.errors.join(', ') }))
    }
  })

  return {
    valid: errors.length === 0,
    errors,
  }
}

export function parseNotificationRecipients(input: string): string[] {
  return input.split(',').map((recipient) => recipient.trim()).filter(Boolean)
}
