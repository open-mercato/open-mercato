import { getScorerDefinition, parseScorerConfig } from '../lib/eval/registry'
import {
  findConfigLengthError,
  mapAssertionConfigError,
} from '../backend/agents/[id]/components/assertionConfigErrors'

const dictionary: Record<string, string> = {
  'agent_orchestrator.evalAssertions.form.errors.invalidConfig': 'Check the scorer settings.',
  'agent_orchestrator.evalAssertions.form.errors.invalidConfigField': 'This setting is not valid.',
  'agent_orchestrator.evalAssertions.form.errors.tooLong': 'At most {max} UTF-16 code units.',
}

const translate = (key: string, fallback?: string, params?: Record<string, string | number>) => {
  const template = dictionary[key] ?? fallback ?? key
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (params && name in params ? String(params[name]) : match))
}
const toFieldId = (configField: string) => `cfg__regex__${configField}`
const regexFields = getScorerDefinition('regex')!.fields

function serverError(issues: unknown, status = 422) {
  return Object.assign(new Error('[internal] invalid assertion configuration'), { status, issues })
}

describe('eval assertion config errors', () => {
  it('declares the write limit on the regex pattern field', () => {
    const pattern = regexFields.find((field) => field.name === 'pattern')
    expect(pattern && 'maxLength' in pattern ? pattern.maxLength : undefined).toBe(500)
  })

  it('keeps a readable server issue for non-form consumers', () => {
    const parsed = parseScorerConfig('regex', { pattern: 'a'.repeat(501) }, 'write')
    if (parsed.ok) throw new Error('expected invalid config')
    expect(parsed.issues).toHaveLength(1)
    expect(parsed.issues[0]).toMatch(/^pattern: /)
    expect(parsed.issues[0]).not.toContain('agent_orchestrator.')
  })

  it('flags a new pattern over the limit with a translated field error naming the limit', () => {
    const values: Record<string, unknown> = { pattern: 'a'.repeat(501) }
    expect(findConfigLengthError(regexFields, (name) => values[name], null, toFieldId, translate)).toEqual({
      message: 'Check the scorer settings.',
      fieldErrors: { cfg__regex__pattern: 'At most 500 UTF-16 code units.' },
    })
  })

  it('accepts the limit and an unchanged legacy value, but not a changed oversized one', () => {
    const atLimit: Record<string, unknown> = { pattern: 'a'.repeat(500) }
    expect(findConfigLengthError(regexFields, (name) => atLimit[name], null, toFieldId, translate)).toBeNull()

    const legacy = { pattern: 'b'.repeat(600) }
    expect(findConfigLengthError(regexFields, (name) => legacy[name as 'pattern'], legacy, toFieldId, translate)).toBeNull()

    const changed: Record<string, unknown> = { pattern: 'c'.repeat(600) }
    expect(findConfigLengthError(regexFields, (name) => changed[name], legacy, toFieldId, translate)).not.toBeNull()
  })

  it('maps the write 422 onto config fields without exposing the raw server message', () => {
    const parsed = parseScorerConfig('regex', { pattern: 'a'.repeat(501) }, 'write')
    if (parsed.ok) throw new Error('expected invalid config')
    expect(mapAssertionConfigError(serverError(parsed.issues), toFieldId, translate)).toEqual({
      message: 'Check the scorer settings.',
      fieldErrors: { cfg__regex__pattern: 'This setting is not valid.' },
    })
  })

  it('still replaces the raw message when no issue maps to a field', () => {
    expect(mapAssertionConfigError(serverError(['.: Invalid input', 'unknown scorer "x"']), toFieldId, translate)).toEqual({
      message: 'Check the scorer settings.',
      fieldErrors: {},
    })
  })

  it('ignores errors that are not config validation failures', () => {
    expect(mapAssertionConfigError(serverError(['pattern: x'], 409), toFieldId, translate)).toBeNull()
    expect(mapAssertionConfigError(new Error('boom'), toFieldId, translate)).toBeNull()
    expect(mapAssertionConfigError(null, toFieldId, translate)).toBeNull()
  })
})
