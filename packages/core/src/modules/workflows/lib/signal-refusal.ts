import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  RESERVED_SIGNAL_NAME_CODE,
  RESERVED_SIGNAL_PAYLOAD_KEY_CODE,
  RESERVED_SIGNAL_TARGET_CODE,
  findExternalSignalViolation,
  isExternalSignalRefusalCode,
} from './signal-input-guard'

export type ExternalSignalRefusalBody = {
  error: string
  code: string
  reservedKeys?: string[]
}

const REFUSAL_MESSAGES: Record<string, { key: string; fallback: string }> = {
  [RESERVED_SIGNAL_NAME_CODE]: {
    key: 'workflows.signals.errors.reservedSignalName',
    fallback: 'This signal name is reserved for the workflow engine',
  },
  [RESERVED_SIGNAL_PAYLOAD_KEY_CODE]: {
    key: 'workflows.signals.errors.reservedPayloadKeys',
    fallback: 'The signal payload contains reserved workflow context keys',
  },
  [RESERVED_SIGNAL_TARGET_CODE]: {
    key: 'workflows.signals.errors.reservedTarget',
    fallback: 'This step can only be resumed by the workflow engine',
  },
}

export async function buildExternalSignalRefusalBody(
  code: string,
  reservedKeys?: string[],
): Promise<ExternalSignalRefusalBody> {
  const message = REFUSAL_MESSAGES[code] ?? REFUSAL_MESSAGES[RESERVED_SIGNAL_TARGET_CODE]
  const { translate } = await resolveTranslations()
  return {
    error: translate(message.key, message.fallback),
    code,
    ...(reservedKeys && reservedKeys.length > 0 ? { reservedKeys } : {}),
  }
}

/** Pre-delivery check for the HTTP signal routes; `null` when the input is acceptable. */
export async function resolveExternalSignalInputRefusal(
  signalName: string,
  payload: Record<string, unknown> | null | undefined,
): Promise<ExternalSignalRefusalBody | null> {
  const violation = findExternalSignalViolation({ signalName, payload })
  if (!violation) return null
  return buildExternalSignalRefusalBody(
    violation.code,
    violation.code === RESERVED_SIGNAL_PAYLOAD_KEY_CODE ? violation.reservedKeys : undefined,
  )
}

/** Maps a `SignalError` refusal raised by `sendSignal({ origin: 'external' })` to its 400 body. */
export async function resolveExternalSignalErrorRefusal(
  error: unknown,
): Promise<ExternalSignalRefusalBody | null> {
  if (!error || typeof error !== 'object') return null
  const code = (error as { code?: unknown }).code
  if (typeof code !== 'string' || !isExternalSignalRefusalCode(code)) return null
  const details = (error as { details?: { reservedKeys?: unknown } }).details
  const reservedKeys = Array.isArray(details?.reservedKeys)
    ? details.reservedKeys.filter((key): key is string => typeof key === 'string')
    : undefined
  return buildExternalSignalRefusalBody(code, reservedKeys)
}
