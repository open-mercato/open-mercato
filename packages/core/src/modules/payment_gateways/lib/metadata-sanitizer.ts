import { readGatewayMetadata } from './transaction-fields'

/**
 * Strict allow-list of non-PII, non-secret scalar fields that may be persisted from
 * payment gateway webhooks and returned in backoffice transaction detail metadata.
 *
 * Buyer PII (`billing_details`, `email`, `phone`, `address`, `name`, `shipping`,
 * `receipt_email`, `customer_details`, etc.) and session secrets (`client_secret`,
 * `clientSecret`, `clientSession`, `launch`, `formPost`, tokens) are excluded by design.
 */
export const SAFE_GATEWAY_METADATA_SCALAR_KEYS: ReadonlySet<string> = new Set([
  // Provider / transaction identifiers
  'id',
  'object',
  'paymentIntentId',
  'publishableKey',
  'payment_intent',
  'charge',
  'chargeId',
  'latest_charge',
  'refundId',
  'sessionId',
  'transactionId',
  'paymentId',
  'orderId',
  'remoteId',
  'messageId',
  'title',
  'eventId',
  'eventType',
  // Operational status / flags
  'status',
  'providerStatus',
  'capture_method',
  'captureMethod',
  'cancellation_reason',
  'cancellationReason',
  'reason',
  'failure_code',
  'failureCode',
  'captured',
  'refunded',
  'livemode',
  'testMode',
  'anomaly',
  'acknowledged',
  'reconciledAfterPartialCancel',
  'refundStatus',
  // Monetary amounts, counts, and timestamps
  'currency',
  'currencyCode',
  'amount',
  'amount_received',
  'amountReceived',
  'amount_capturable',
  'amountCapturable',
  'amount_captured',
  'amountCaptured',
  'amount_refunded',
  'amountRefunded',
  'requestedAmount',
  'overpaidByGrosze',
  'paid',
  'transactionCount',
  'created',
  'trDate',
])

/**
 * Nested operational result envelopes allowed in transaction detail metadata.
 * Each nested object is itself filtered strictly through `SAFE_GATEWAY_METADATA_SCALAR_KEYS`.
 */
export const SAFE_GATEWAY_METADATA_NESTED_KEYS: ReadonlySet<string> = new Set([
  'captureResult',
  'refundResult',
  'statusResult',
])

/**
 * Internal session-replay fields kept in encrypted database storage when merging
 * webhook updates (required by `restoreSession`, public checkout replay, and hosted
 * launch flows), but NEVER exposed in `GET /api/payment_gateways/transactions/[id]`.
 */
const INTERNAL_SESSION_METADATA_KEYS: ReadonlySet<string> = new Set([
  'clientSession',
  'launch',
  'formPost',
  'returnTargets',
  'pendingStatusEvents',
  'finalCapture',
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isSafeScalarValue(value: unknown, allowNull: boolean): boolean {
  if (typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  return allowNull && value === null
}

function pickSafeScalars(
  source: Record<string, unknown>,
  allowNull: boolean,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (!SAFE_GATEWAY_METADATA_SCALAR_KEYS.has(key)) continue
    if (!isSafeScalarValue(value, allowNull)) continue
    result[key] = value
  }
  return result
}

/**
 * Projects raw provider webhook `data` down to allow-listed non-PII, non-secret scalar fields.
 */
export function sanitizeWebhookProviderData(value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) return {}
  return pickSafeScalars(value, false)
}

/**
 * Projects persisted `gatewayMetadata` (plain object or decrypted JSON string) for safe
 * backoffice inspection responses. Strips all buyer PII, raw webhook objects, and session
 * secrets (`client_secret`, `clientSession`, `launch`, `formPost`).
 */
export function sanitizeGatewayMetadataForResponse(value: unknown): Record<string, unknown> | null {
  if (value == null) return null
  const raw = readGatewayMetadata(value)
  const result = pickSafeScalars(raw, true)

  for (const nestedKey of SAFE_GATEWAY_METADATA_NESTED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, nestedKey)) continue
    const nestedValue = raw[nestedKey]
    if (nestedValue === null) {
      result[nestedKey] = null
      continue
    }
    if (!isPlainObject(nestedValue)) continue
    const safeNested = pickSafeScalars(nestedValue, true)
    if (Object.keys(safeNested).length > 0) {
      result[nestedKey] = safeNested
    }
  }

  return result
}

/**
 * Merges incoming webhook `providerData` into persisted `gatewayMetadata` while enforcing
 * the allow-list on webhook fields, scrubbing any legacy non-allowlisted webhook data from
 * the existing row, and retaining internal session-replay keys in encrypted storage.
 */
export function mergeSanitizedWebhookMetadata(
  existing: unknown,
  providerData: unknown,
): Record<string, unknown> {
  const current = readGatewayMetadata(existing)
  const preservedSafe = sanitizeGatewayMetadataForResponse(current) ?? {}
  const preservedInternal: Record<string, unknown> = {}

  for (const key of INTERNAL_SESSION_METADATA_KEYS) {
    if (Object.prototype.hasOwnProperty.call(current, key) && current[key] !== undefined) {
      preservedInternal[key] = current[key]
    }
  }

  return {
    ...preservedSafe,
    ...preservedInternal,
    ...sanitizeWebhookProviderData(providerData),
  }
}
