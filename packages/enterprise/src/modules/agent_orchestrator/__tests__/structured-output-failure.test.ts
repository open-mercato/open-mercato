import { z } from 'zod'
import {
  buildStructuredOutputRepairPrompt,
  formatZodValidationErrors,
  parseModelAnswerText,
  readStructuredOutputFailure,
  readStructuredOutputRawText,
} from '../lib/runtime/structuredOutputFailure'

function named(name: string, fields: Record<string, unknown> = {}): Error {
  const error = new Error(name)
  error.name = name
  return Object.assign(error, fields)
}

describe('readStructuredOutputFailure', () => {
  it('recovers the answer text of a no-object failure, with its usage', () => {
    expect(
      readStructuredOutputFailure(
        named('AI_NoObjectGeneratedError', { text: '{"kind":"research","data":{}}', usage: { inputTokens: 3, outputTokens: 1 } }),
      ),
    ).toEqual({ reason: 'no_object', recovered: { kind: 'research', data: {} }, usage: { inputTokens: 3, outputTokens: 1 } })
  })

  it('reports a tool loop that ended without an answer, with nothing recovered', () => {
    expect(readStructuredOutputFailure(named('AI_NoOutputGeneratedError'))).toEqual({
      reason: 'no_output',
      recovered: undefined,
      usage: null,
    })
  })

  it('finds the failure one level down the cause chain', () => {
    const wrapped = named('Error', { cause: named('AI_NoObjectGeneratedError', { text: 'not json' }) })
    expect(readStructuredOutputFailure(wrapped)).toMatchObject({ reason: 'no_object', recovered: undefined })
  })

  it('ignores every other error', () => {
    expect(readStructuredOutputFailure(named('AI_APICallError'))).toBeNull()
    expect(readStructuredOutputFailure(new TypeError('boom'))).toBeNull()
    expect(readStructuredOutputFailure('boom')).toBeNull()
  })
})

describe('parseModelAnswerText', () => {
  it('parses plain and fenced JSON and gives up on prose', () => {
    expect(parseModelAnswerText(' {"a":1} ')).toEqual({ a: 1 })
    expect(parseModelAnswerText('Here it is:\n```json\n{"a":2}\n```')).toEqual({ a: 2 })
    expect(parseModelAnswerText('I could not decide.')).toBeUndefined()
    expect(parseModelAnswerText(undefined)).toBeUndefined()
  })
})

describe('readStructuredOutputRawText', () => {
  it('extracts trimmed raw text from direct or wrapped AI_NoObjectGeneratedError', () => {
    expect(readStructuredOutputRawText(named('AI_NoObjectGeneratedError', { text: '  raw prose  ' }))).toBe('raw prose')
    expect(
      readStructuredOutputRawText(named('Error', { cause: named('AI_NoObjectGeneratedError', { text: '{"broken":' }) })),
    ).toBe('{"broken":')
    expect(readStructuredOutputRawText(named('AI_NoOutputGeneratedError'))).toBeUndefined()
    expect(readStructuredOutputRawText(named('AI_NoObjectGeneratedError', { text: '   ' }))).toBeUndefined()
  })
})

describe('formatZodValidationErrors', () => {
  it('formats paths and codes, caps issue count, and redacts secret-like strings', () => {
    const schema = z.object({
      kind: z.literal('research'),
      data: z.object({
        summary: z.string().min(1),
        score: z.number(),
      }),
    })
    const parsed = schema.safeParse({ kind: 'research', data: { summary: '', score: 'high' } })
    expect(parsed.success).toBe(false)
    if (parsed.success) return

    const formatted = formatZodValidationErrors(parsed.error)
    expect(formatted).toContain('- data.summary:')
    expect(formatted).toContain('- data.score:')

    const withSecrets = formatZodValidationErrors({
      issues: Array.from({ length: 20 }, (_, i) => ({
        path: ['items', i],
        code: 'custom',
        message: `bad token Bearer secret-token-12345678 and sk-proj-abcdef1234567890`,
      })),
    }, 3)
    expect(withSecrets).not.toContain('secret-token-12345678')
    expect(withSecrets).not.toContain('sk-proj-abcdef1234567890')
    expect(withSecrets).toContain('[REDACTED]')
    expect(withSecrets).toContain('and 17 more validation issue(s)')
  })
})

describe('buildStructuredOutputRepairPrompt', () => {
  it('is deterministic, bounded, and includes prior tool observations and validation errors', () => {
    const args = {
      renderedInput: '{"dealId":"d1"}',
      failureReason: 'no_output' as const,
      validationSummary: '- data.summary: Required (invalid_type)',
      toolCalls: [
        { toolName: 'lookup' },
        { toolName: 'customers.get_deal', result: { id: 'd1', title: 'Enterprise renewal', apiKey: 'sk-ant-1234567890abcdef' } },
      ],
    }
    const first = buildStructuredOutputRepairPrompt(args)
    const second = buildStructuredOutputRepairPrompt(args)
    expect(first).toBe(second)
    expect(first).toContain('{"dealId":"d1"}')
    expect(first).toContain('[PRIOR_TOOL_OBSERVATIONS]')
    expect(first).toContain('lookup: result=null')
    expect(first).toContain('customers.get_deal')
    expect(first).toContain('[REDACTED]')
    expect(first).not.toContain('sk-ant-1234567890abcdef')
    expect(first).toContain('[STRUCTURED_OUTPUT_REPAIR]')
    expect(first).toContain('Do NOT call any tools.')
    expect(first).toContain('- data.summary: Required (invalid_type)')
  })
})
