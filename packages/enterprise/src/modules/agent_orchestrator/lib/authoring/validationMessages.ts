export type AuthoringTranslator = (
  key: string,
  fallback?: string,
  params?: Record<string, string | number>,
) => string

export function translateAuthoringValidationMessage(
  message: string,
  translate: AuthoringTranslator,
): string {
  switch (message) {
    case 'Validation failed':
      return translate('agent_orchestrator.errors.validation_failed', 'Validation failed')
    case 'Invalid query parameters':
      return translate('agent_orchestrator.authoring.errors.invalidQuery', 'Invalid query parameters')
    case 'Label is required':
      return translate('agent_orchestrator.authoring.errors.labelRequired', 'Label is required')
    case 'Instructions are required':
      return translate('agent_orchestrator.authoring.errors.instructionsRequired', 'Instructions are required')
    case 'Slug must start with a lowercase letter and be 2-57 characters (a-z, 0-9, _, -)':
      return translate(
        'agent_orchestrator.authoring.errors.slugInvalid',
        'Slug must start with a lowercase letter and be 2-57 characters (a-z, 0-9, _, -)',
      )
    case 'Invalid JSON':
      return translate('agent_orchestrator.authoring.outcome.invalidJson', 'Invalid JSON')
    default:
      return message
  }
}

export function translateAuthoringFieldErrors(
  fieldErrors: Record<string, string[] | undefined> | undefined,
  translate: AuthoringTranslator,
): Record<string, string[]> {
  const localized: Record<string, string[]> = {}
  if (!fieldErrors) return localized
  for (const [field, messages] of Object.entries(fieldErrors)) {
    if (!Array.isArray(messages) || messages.length === 0) continue
    localized[field] = messages.map((msg) => translateAuthoringValidationMessage(msg, translate))
  }
  return localized
}
