import type { TranslateWithFallbackFn } from '@open-mercato/shared/lib/i18n/translate'
import type { ScorerField } from '../../../../lib/eval/types'

export type AssertionConfigFormError = {
  message: string
  fieldErrors: Record<string, string>
}

const ISSUE_SEPARATOR = ': '

function invalidConfigMessage(t: TranslateWithFallbackFn): string {
  return t('agent_orchestrator.evalAssertions.form.errors.invalidConfig', 'Check the scorer settings.')
}

/**
 * Checks the scorer's declared `maxLength` limits before submit so the drawer can
 * name the limit on the field. A value equal to the stored one is left to the
 * server, which keeps accepting legacy configs that are only re-saved unchanged.
 */
export function findConfigLengthError(
  fields: ReadonlyArray<ScorerField>,
  readValue: (configField: string) => unknown,
  storedConfig: Record<string, unknown> | null,
  toFieldId: (configField: string) => string,
  t: TranslateWithFallbackFn,
): AssertionConfigFormError | null {
  const fieldErrors: Record<string, string> = {}
  for (const field of fields) {
    if (!('maxLength' in field) || typeof field.maxLength !== 'number') continue
    const value = readValue(field.name)
    if (typeof value !== 'string' || value.length <= field.maxLength) continue
    if (storedConfig && storedConfig[field.name] === value) continue
    fieldErrors[toFieldId(field.name)] = t(
      'agent_orchestrator.evalAssertions.form.errors.tooLong',
      'At most {max} UTF-16 code units.',
      { max: field.maxLength },
    )
  }
  return Object.keys(fieldErrors).length ? { message: invalidConfigMessage(t), fieldErrors } : null
}

/**
 * Turns the eval-assertions write 422 (`issues: ["<config path>: <message>"]`) into
 * a translated form error so the drawer marks the offending scorer setting instead
 * of surfacing the raw server message.
 */
export function mapAssertionConfigError(
  err: unknown,
  toFieldId: (configField: string) => string,
  t: TranslateWithFallbackFn,
): AssertionConfigFormError | null {
  if (!err || typeof err !== 'object') return null
  const { status, issues } = err as { status?: unknown; issues?: unknown }
  if (status !== 422 || !Array.isArray(issues)) return null
  const fieldMessage = t('agent_orchestrator.evalAssertions.form.errors.invalidConfigField', 'This setting is not valid.')
  const fieldErrors: Record<string, string> = {}
  for (const issue of issues) {
    if (typeof issue !== 'string') continue
    const separatorIndex = issue.indexOf(ISSUE_SEPARATOR)
    if (separatorIndex <= 0) continue
    const configField = issue.slice(0, separatorIndex).split('.')[0]
    if (!configField || configField === '.') continue
    fieldErrors[toFieldId(configField)] = fieldMessage
  }
  return { message: invalidConfigMessage(t), fieldErrors }
}
