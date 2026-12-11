export const INVOKE_AGENT_TRIGGER_GRANT_REQUIRED = 'invoke_agent_trigger_grant_required'
export const INVOKE_AGENT_TRIGGER_GRANT_MESSAGE_KEY = 'workflows.errors.invokeAgent.triggerGrantRequired'
export const INVOKE_AGENT_TRIGGER_GRANT_FALLBACK =
  'Grant this workflow the features the agent needs before running it from an event trigger.'

export const INVOKE_AGENT_INPUT_UNRESOLVED = 'invoke_agent_input_unresolved'

export type WorkflowFailureCode =
  | typeof INVOKE_AGENT_TRIGGER_GRANT_REQUIRED
  | typeof INVOKE_AGENT_INPUT_UNRESOLVED

export function resolveWorkflowFailureMessage(
  message: string | null | undefined,
  details: unknown,
  translate: (key: string, fallback: string) => string,
): string | null | undefined {
  if (
    message &&
    details &&
    typeof details === 'object' &&
    'code' in details &&
    details.code === INVOKE_AGENT_TRIGGER_GRANT_REQUIRED
  ) {
    return translate(INVOKE_AGENT_TRIGGER_GRANT_MESSAGE_KEY, INVOKE_AGENT_TRIGGER_GRANT_FALLBACK)
  }
  if (
    message &&
    details &&
    typeof details === 'object' &&
    'code' in details &&
    details.code === INVOKE_AGENT_INPUT_UNRESOLVED
  ) {
    const reference = message.match(/INVOKE_AGENT[^"]*"([^"]+)"/)?.[1]
    if (!reference) return message
    return translate(
      'workflows.errors.invokeAgent.unresolvedInput',
      'INVOKE_AGENT could not resolve the input reference "{reference}". Check the workflow context and input mapping.',
    ).replace('{reference}', () => reference)
  }
  return message
}
