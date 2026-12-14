import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'

export type AssertionConfigFormError = {
  message: string
  fieldErrors: Record<string, string>
}

const ISSUE_SEPARATOR = ': '

/**
 * Turns the eval-assertions write 422 (`issues: ["<config path>: <message>"]`) into
 * a translated form error so the drawer highlights the offending scorer setting
 * instead of surfacing the raw server message. A message that is an i18n key is
 * translated; any other message falls back to a generic per-field hint.
 */
export function mapAssertionConfigError(
  err: unknown,
  toFieldId: (configField: string) => string,
  t: TranslateWithFallbackFn,
): AssertionConfigFormError | null {
  if (!err || typeof err !== 'object') return null
  const { status, issues } = err as { status?: unknown; issues?: unknown }
  if (status !== 422 || !Array.isArray(issues)) return null
  const genericFieldMessage = t(
    'agent_orchestrator.evalAssertions.form.errors.invalidConfigField',
    'This setting is not valid.',
  )
  const fieldErrors: Record<string, string> = {}
  for (const issue of issues) {
    if (typeof issue !== 'string') continue
    const separatorIndex = issue.indexOf(ISSUE_SEPARATOR)
    if (separatorIndex <= 0) continue
    const configField = issue.slice(0, separatorIndex).split('.')[0]
    if (!configField || configField === '.') continue
    const fieldId = toFieldId(configField)
    if (fieldErrors[fieldId]) continue
    const detail = issue.slice(separatorIndex + ISSUE_SEPARATOR.length).trim()
    fieldErrors[fieldId] = detail ? t(detail, genericFieldMessage) : genericFieldMessage
  }
  return {
    message: t('agent_orchestrator.evalAssertions.form.errors.invalidConfig', 'Check the scorer settings.'),
    fieldErrors,
  }
}
