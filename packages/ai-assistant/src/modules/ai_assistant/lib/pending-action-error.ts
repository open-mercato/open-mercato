import type { AiPendingActionExecutionErrorDetails, AiPendingActionExecutionResult } from './pending-action-types'

type ActionError = NonNullable<AiPendingActionExecutionResult['error']>
type ValidationIssue = NonNullable<AiPendingActionExecutionErrorDetails['issues']>[number]

const errorNames = new Set(['Error', 'ZodError', 'ValidationError', 'TypeError', 'RangeError', 'SyntaxError', 'CrudHttpError'])
const issueCodes = new Set([
  'invalid_type', 'invalid_value', 'invalid_format', 'invalid_union', 'invalid_key', 'invalid_element',
  'invalid_string', 'invalid_literal', 'invalid_enum_value', 'too_small', 'too_big', 'not_multiple_of',
  'unrecognized_keys', 'custom',
])
const valueTypes = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'date', 'null', 'undefined'])
const actionCodes = new Set([
  'cancelled_by_user', 'reconciled_not_applied', 'invalid_status', 'execution_still_active', 'execution_failed',
  'not_found', 'schema_drift', 'stale_version', 'tool_features_denied', 'expired',
])
const maxIssues = 12

// A Zod path can include an arbitrary map key. Retain only short field
// identifiers and small array indices. Never echo values or diagnostic text.
function validationPath(value: unknown): (string | number)[] {
  if (!Array.isArray(value) || value.length > 8) return []
  const path: (string | number)[] = []
  for (const part of value) {
    if (typeof part === 'number' && Number.isInteger(part) && part >= 0 && part <= 9999) {
      path.push(part)
    } else if (typeof part === 'string' && /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(part)
      && !/(password|secret|token|credential|authorization|cookie|api_?key|^omk_|^sess_|^constructor$|^prototype$)/i.test(part)) {
      path.push(part)
    } else {
      return []
    }
  }
  return path
}

function validationDetails(source: unknown): AiPendingActionExecutionErrorDetails {
  if (!source || typeof source !== 'object') return {}
  const issues: ValidationIssue[] = []
  const fieldErrors: Record<string, string[]> = {}
  if ('issues' in source && Array.isArray(source.issues)) {
    const candidates: readonly unknown[] = source.issues
    for (const raw of candidates.slice(0, maxIssues)) {
      if (!raw || typeof raw !== 'object') continue
      const issue = raw as Record<string, unknown>
      const path = validationPath(issue.path)
      const code = typeof issue.code === 'string' && issueCodes.has(issue.code) ? issue.code : 'validation_error'
      issues.push({
        path, code, message: code,
        ...(typeof issue.expected === 'string' && valueTypes.has(issue.expected) ? { expected: issue.expected } : {}),
        ...(typeof issue.received === 'string' && valueTypes.has(issue.received) ? { received: issue.received } : {}),
      })
      if (path.length) fieldErrors[path.join('.')] = [code]
    }
  }
  if ('fieldErrors' in source && source.fieldErrors && typeof source.fieldErrors === 'object') {
    let count = 0
    for (const key in source.fieldErrors) {
      if (++count > maxIssues) break
      if (!Object.hasOwn(source.fieldErrors, key) || key.length > 128) continue
      const path = validationPath(key.split('.'))
      if (path.length) fieldErrors[path.join('.')] ??= ['validation_error']
    }
  }
  return {
    ...(issues.length ? { issues } : {}),
    ...(Object.keys(fieldErrors).length ? { fieldErrors } : {}),
  }
}

function handlerError(code: unknown, name: unknown, details?: unknown): ActionError {
  const safeName = typeof name === 'string' && errorNames.has(name) ? name : 'Error'
  const validation = code === 'validation_error' || safeName === 'ZodError' || safeName === 'ValidationError'
  const failure = code === 'optimistic_lock_conflict'
    ? { code: 'optimistic_lock_conflict', message: 'The record changed before this update.' }
    : validation
      ? { code: 'validation_error', message: 'Tool input validation failed.' }
      : { code: 'handler_error', message: 'Tool execution failed.' }
  return {
    ...failure,
    ...(name !== undefined ? { name: safeName } : {}),
    ...(details !== undefined ? { details: validationDetails(details) } : {}),
  }
}

/** Only validation structure is suitable for storage and the confirmation event. */
export function buildHandlerErrorFromThrown(error: unknown): ActionError {
  if (!error || typeof error !== 'object') return handlerError(undefined, undefined)
  const hasIssues = ('issues' in error && Array.isArray(error.issues)) || 'fieldErrors' in error
  const code = hasIssues ? 'validation_error' : 'code' in error ? error.code : undefined
  return handlerError(code, 'name' in error ? error.name : undefined, hasIssues ? error : undefined)
}

/** Re-project historical diagnostics before exposing them to a client or model. */
export function serializePendingActionError(error: ActionError): ActionError {
  // Cancellation reasons, reconciliation notes and localized action outcomes
  // are produced by the approval flow itself, separately from handler errors.
  if (actionCodes.has(error.code) && typeof error.message === 'string'
    && error.input === undefined && error.stack === undefined && error.details === undefined && error.name === undefined) {
    return { code: error.code, message: error.message.slice(0, 1024) }
  }
  return {
    ...handlerError(error.code, error.name, error.details),
    // Keep legacy optional keys with inert values. The repair UI skips empty arguments.
    ...(error.input !== undefined ? { input: {} } : {}),
    ...(error.stack !== undefined ? { stack: '' } : {}),
  }
}
