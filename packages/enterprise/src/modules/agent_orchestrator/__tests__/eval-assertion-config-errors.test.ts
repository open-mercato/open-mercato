import { parseScorerConfig } from '../lib/eval/registry'
import { mapAssertionConfigError } from '../backend/agents/[id]/components/assertionConfigErrors'

const PATTERN_TOO_LONG = 'agent_orchestrator.evalAssertions.scorer.regex.errors.patternTooLong'

const dictionary: Record<string, string> = {
  [PATTERN_TOO_LONG]: 'Pattern can be at most 500 UTF-16 code units.',
  'agent_orchestrator.evalAssertions.form.errors.invalidConfig': 'Check the highlighted scorer settings.',
  'agent_orchestrator.evalAssertions.form.errors.invalidConfigField': 'This setting is not valid.',
}

const translate = (key: string, fallback?: string) => dictionary[key] ?? fallback ?? key
const toFieldId = (configField: string) => `config__regex__${configField}`

function serverError(issues: unknown, status = 422) {
  return Object.assign(new Error('[internal] invalid assertion configuration'), { status, issues })
}

describe('eval assertion config errors', () => {
  it('reports an oversized regex pattern with a translatable message on the pattern path', () => {
    const parsed = parseScorerConfig('regex', { pattern: 'a'.repeat(501) }, 'write')
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.issues).toEqual([`pattern: ${PATTERN_TOO_LONG}`])
  })

  it('maps the write 422 to a translated form error on the scorer field', () => {
    const parsed = parseScorerConfig('regex', { pattern: 'a'.repeat(501) }, 'write')
    if (parsed.ok) throw new Error('expected invalid config')
    const mapped = mapAssertionConfigError(serverError(parsed.issues), toFieldId, translate)
    expect(mapped).toEqual({
      message: 'Check the highlighted scorer settings.',
      fieldErrors: { config__regex__pattern: 'Pattern can be at most 500 UTF-16 code units.' },
    })
    expect(mapped?.message).not.toContain('[internal]')
  })

  it('falls back to a generic field message for untranslated issue text', () => {
    const mapped = mapAssertionConfigError(serverError(['path.deep: Invalid input', 'unknown scorer "x"']), toFieldId, translate)
    expect(mapped).toEqual({
      message: 'Check the highlighted scorer settings.',
      fieldErrors: { config__regex__path: 'This setting is not valid.' },
    })
  })

  it('ignores errors that are not config validation failures', () => {
    expect(mapAssertionConfigError(serverError(['pattern: x'], 409), toFieldId, translate)).toBeNull()
    expect(mapAssertionConfigError(new Error('boom'), toFieldId, translate)).toBeNull()
    expect(mapAssertionConfigError(null, toFieldId, translate)).toBeNull()
  })
})
