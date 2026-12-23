export const WORKFLOWS_UNAVAILABLE_CODE = 'workflows_unavailable'

type RegistrationAware = { hasRegistration: (name: string) => boolean }

/**
 * Whether the workflows module's executor is registered in DI. It is the ONE
 * availability check for starting a process: the start command rejects up front
 * with it, and the execution-starter worker re-checks it as a backstop, so both
 * layers agree on what "workflows is unavailable" means.
 */
export function isWorkflowExecutorAvailable(container: RegistrationAware): boolean {
  return container.hasRegistration('workflowExecutor')
}
