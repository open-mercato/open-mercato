/**
 * Server-owned initiator markers for workflow runs that have no human actor.
 *
 * Event triggers already stamp `trigger:<id>`. Error handlers and process
 * event/schedule starts use the same pattern so CALL_API and INVOKE_AGENT
 * cannot borrow the definition author's roles.
 */

const UNATTENDED_INITIATOR_PREFIXES = ['trigger:', 'error-handler:', 'process:'] as const

export function isUnattendedWorkflowInitiator(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  return UNATTENDED_INITIATOR_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

export function normalizeWorkflowUserId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || isUnattendedWorkflowInitiator(trimmed)) return null
  return trimmed
}

export function errorHandlerInitiator(failedInstanceId: string): string {
  return `error-handler:${failedInstanceId}`
}

export function processInitiator(executionId: string): string {
  return `process:${executionId}`
}

export function resolveErrorHandlerInitiatedBy(
  parentInitiatedBy: unknown,
  failedInstanceId: string,
): string {
  if (typeof parentInitiatedBy === 'string') {
    const trimmed = parentInitiatedBy.trim()
    if (trimmed) return trimmed
  }
  return errorHandlerInitiator(failedInstanceId)
}
