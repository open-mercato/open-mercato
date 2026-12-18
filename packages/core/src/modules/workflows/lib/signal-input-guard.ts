/**
 * Workflows Module - external signal input guard (#10609)
 *
 * A signal payload is merged at the root of the run context, so a caller that
 * only holds signal rights must not be able to write engine-owned keys or
 * impersonate an engine-internal resume. The engine's own senders (activity
 * worker, sub-workflow completion, agent disposition resume) call `sendSignal`
 * in-process and stay trusted; only signals arriving over HTTP are external.
 *
 * Pure on purpose: the HTTP routes validate before touching the database, and
 * `sendSignal` re-checks for `origin: 'external'` as defence in depth.
 */

import { INVOKE_AGENT_SIGNAL_NAME, SUB_WORKFLOW_SIGNAL_NAME } from './activity-executor'
import { isReservedTaskFieldName } from './task-form-schema'

export const ENGINE_INTERNAL_SIGNAL_NAMES: readonly string[] = [
  INVOKE_AGENT_SIGNAL_NAME,
  SUB_WORKFLOW_SIGNAL_NAME,
]

export const RESERVED_SIGNAL_NAME_CODE = 'RESERVED_SIGNAL_NAME'
export const RESERVED_SIGNAL_PAYLOAD_KEY_CODE = 'RESERVED_SIGNAL_PAYLOAD_KEY'
export const RESERVED_SIGNAL_TARGET_CODE = 'RESERVED_SIGNAL_TARGET'

export type ExternalSignalViolation =
  | { code: typeof RESERVED_SIGNAL_NAME_CODE; signalName: string }
  | { code: typeof RESERVED_SIGNAL_PAYLOAD_KEY_CODE; reservedKeys: string[] }

export function isEngineInternalSignalName(signalName: string): boolean {
  return ENGINE_INTERNAL_SIGNAL_NAMES.includes(signalName)
}

/**
 * Every `__`-prefixed key and `_pendingAsyncActivities` — the same name rule
 * user-task completion applies (#9142), which covers every entry of
 * `RESERVED_WORKFLOW_CONTEXT_KEYS` plus the agent outcome and guardrail markers.
 */
export function findReservedSignalPayloadKeys(
  payload: Record<string, unknown> | null | undefined,
): string[] {
  if (!payload || typeof payload !== 'object') return []
  return Object.keys(payload).filter(isReservedTaskFieldName)
}

export function findExternalSignalViolation(input: {
  signalName: string
  payload?: Record<string, unknown> | null
}): ExternalSignalViolation | null {
  if (isEngineInternalSignalName(input.signalName)) {
    return { code: RESERVED_SIGNAL_NAME_CODE, signalName: input.signalName }
  }
  const reservedKeys = findReservedSignalPayloadKeys(input.payload)
  if (reservedKeys.length > 0) {
    return { code: RESERVED_SIGNAL_PAYLOAD_KEY_CODE, reservedKeys }
  }
  return null
}

export function isExternalSignalRefusalCode(code: unknown): boolean {
  return (
    code === RESERVED_SIGNAL_NAME_CODE ||
    code === RESERVED_SIGNAL_PAYLOAD_KEY_CODE ||
    code === RESERVED_SIGNAL_TARGET_CODE
  )
}
