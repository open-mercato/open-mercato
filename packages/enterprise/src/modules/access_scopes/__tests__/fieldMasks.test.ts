/** @jest-environment node */

import { describe, expect, test } from '@jest/globals'
import {
  ACCESS_SCOPE_DEFAULT_MASK,
  ACCESS_SCOPE_MASK_FIXED_TEXT_MAX,
  ACCESS_SCOPE_MASK_PATTERN_MAX,
  ACCESS_SCOPE_MASK_REGEX_INPUT_MAX,
  applyMaskRule,
  isMaskPatternSafe,
  readMaskRule,
  validateMaskRule,
} from '../lib/fieldMasks'
import { accessScopeMaskRuleSchema } from '../data/validators'

describe('mask rules', () => {
  test('keep_last shows a constant prefix and the kept suffix', () => {
    expect(applyMaskRule({ kind: 'keep_last', count: 4 }, '4111111111111234')).toBe(`${ACCESS_SCOPE_DEFAULT_MASK}1234`)
    expect(applyMaskRule({ kind: 'keep_last', count: 4 }, '12345678901')).toBe(`${ACCESS_SCOPE_DEFAULT_MASK}8901`)
  })

  test('keep_last never discloses the length', () => {
    const short = applyMaskRule({ kind: 'keep_last', count: 2 }, '12345')
    const long = applyMaskRule({ kind: 'keep_last', count: 2 }, '1234567890123')
    expect(short.length).toBe(long.length)
  })

  test('keep_last shows nothing for a value not longer than twice the suffix', () => {
    expect(applyMaskRule({ kind: 'keep_last', count: 4 }, '12345678')).toBe(ACCESS_SCOPE_DEFAULT_MASK)
    expect(applyMaskRule({ kind: 'keep_last', count: 4 }, null)).toBe(ACCESS_SCOPE_DEFAULT_MASK)
  })

  test('keep_last masks numbers and Date instances through their string form', () => {
    expect(applyMaskRule({ kind: 'keep_last', count: 2 }, 1234567)).toBe(`${ACCESS_SCOPE_DEFAULT_MASK}67`)
    expect(applyMaskRule({ kind: 'keep_last', count: 4 }, new Date('2026-12-28T12:34:56.789Z'))).toBe(`${ACCESS_SCOPE_DEFAULT_MASK}789Z`)
  })

  test('fixed always returns its text, whatever the value', () => {
    expect(applyMaskRule({ kind: 'fixed', text: 'hidden' }, 'abc')).toBe('hidden')
    expect(applyMaskRule({ kind: 'fixed', text: 'hidden' }, null)).toBe('hidden')
    expect(applyMaskRule({ kind: 'fixed', text: 'hidden' }, { nested: true })).toBe('hidden')
  })

  test('no rule uses the default mask', () => {
    expect(applyMaskRule(null, 'secret')).toBe(ACCESS_SCOPE_DEFAULT_MASK)
  })

  test('regex replaces every match deterministically', () => {
    const rule = { kind: 'regex' as const, pattern: '^[^@]+', replacement: '***' }
    expect(applyMaskRule(rule, 'jane.doe@example.com')).toBe('***@example.com')
    expect(applyMaskRule(rule, 'jane.doe@example.com')).toBe(applyMaskRule(rule, 'jane.doe@example.com'))
  })

  test('regex falls back to the default mask for long inputs and non-scalars', () => {
    const rule = { kind: 'regex' as const, pattern: '\\d', replacement: '#' }
    expect(applyMaskRule(rule, '1'.repeat(ACCESS_SCOPE_MASK_REGEX_INPUT_MAX + 1))).toBe(ACCESS_SCOPE_DEFAULT_MASK)
    expect(applyMaskRule(rule, ['1'])).toBe(ACCESS_SCOPE_DEFAULT_MASK)
  })

  test('an unsafe stored regex is never evaluated', () => {
    expect(applyMaskRule({ kind: 'regex', pattern: '(a+)+$', replacement: '' }, 'aaaa')).toBe(ACCESS_SCOPE_DEFAULT_MASK)
  })
})

describe('mask rule validation', () => {
  test('accepts the three rule kinds within their caps', () => {
    expect(validateMaskRule({ kind: 'keep_last', count: 4 })).toBeNull()
    expect(validateMaskRule({ kind: 'fixed', text: '••' })).toBeNull()
    expect(validateMaskRule({ kind: 'regex', pattern: '\\d{4}$', replacement: '####' })).toBeNull()
  })

  test('rejects out-of-range counts, long texts and long patterns', () => {
    expect(validateMaskRule({ kind: 'keep_last', count: 0 })).toBe('invalid_count')
    expect(validateMaskRule({ kind: 'keep_last', count: 9 })).toBe('invalid_count')
    expect(validateMaskRule({ kind: 'keep_last', count: 1.5 })).toBe('invalid_count')
    expect(validateMaskRule({ kind: 'fixed', text: 'x'.repeat(ACCESS_SCOPE_MASK_FIXED_TEXT_MAX + 1) })).toBe('text_too_long')
    expect(validateMaskRule({ kind: 'regex', pattern: 'a'.repeat(ACCESS_SCOPE_MASK_PATTERN_MAX + 1), replacement: '' })).toBe('pattern_too_long')
    expect(validateMaskRule({ kind: 'regex', pattern: 'a', replacement: 'x'.repeat(65) })).toBe('replacement_too_long')
    expect(validateMaskRule({ kind: 'regex', pattern: '', replacement: '' })).toBe('pattern_empty')
    expect(validateMaskRule({ kind: 'other' })).toBe('invalid_kind')
  })

  test('rejects a pattern that does not compile', () => {
    expect(validateMaskRule({ kind: 'regex', pattern: '([a-z]', replacement: '' })).toBe('pattern_invalid')
  })

  test.each([
    '(a+)+$',
    '(a*)*b',
    '(a|aa)+',
    '(?:x+y?)*',
    '((ab)+)+',
    '(\\w+\\s?)+$',
    '(a)\\1',
    '(?<x>a)\\k<x>',
    'a{1,1000}',
    '(ab){2,}',
    '\\d*\\d*\\d*\\d*x',
    '.*.*x',
    '\\d+\\d+x',
    'a*a*a*b',
    '(a|aa)(a|aa)(a|aa)(a|aa)(a|aa)b',
    '[a-z]+[a-z]+@',
    '\\d{0,30}\\d{0,30}x',
    'a?a?a?a?a?aaaaa',
    '(a?){24}b',
    '(?:a?){24}b',
    '(a?a?a?a?){8}b',
    '(.?){32}x',
    '([a-z]?[a-z]?[a-z]?){10}!',
    '(a{0,1}){32}b',
  ])('rejects the catastrophic or unbounded pattern %s', (pattern) => {
    expect(isMaskPatternSafe(pattern)).toBe(false)
  })

  test.each([
    '^[^@]+',
    '\\d(?=\\d{4})',
    '(\\d{3})-(\\d{4})',
    '[a-z]+@',
    '(ab)?c',
    'a{2,8}',
    '[(+*)]+',
    '\\(+',
    '(?<=.{3}).',
    '[^@](?=[^@]*@)',
    '^(.{2}).*(.{2})$',
  ])('accepts the linear pattern %s', (pattern) => {
    expect(isMaskPatternSafe(pattern)).toBe(true)
  })

  test('an accepted pattern masks a capped input in linear time', () => {
    const started = Date.now()
    const masked = applyMaskRule({ kind: 'regex', pattern: '\\d*x', replacement: '' }, '1'.repeat(ACCESS_SCOPE_MASK_REGEX_INPUT_MAX))
    expect(masked).toBe(ACCESS_SCOPE_DEFAULT_MASK)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  test('a regex rule that does not match falls back to the default mask instead of the plain value', () => {
    const rule = { kind: 'regex' as const, pattern: '\\d{4}$', replacement: '####' }
    expect(applyMaskRule(rule, 'ACME-12')).toBe(ACCESS_SCOPE_DEFAULT_MASK)
    expect(applyMaskRule(rule, 'ACME-1234')).toBe('ACME-####')
  })

  test('the zod schema reports unsafe patterns with a translatable message', () => {
    const parsed = accessScopeMaskRuleSchema.safeParse({ kind: 'regex', pattern: '(a+)+', replacement: '' })
    expect(parsed.success).toBe(false)
    const issue = parsed.success ? null : parsed.error.issues[0]
    expect((issue as { params?: { i18nKey?: string } } | null)?.params?.i18nKey).toBe('access_scopes.errors.maskPatternUnsafe')
  })

  test('readMaskRule drops invalid stored rules', () => {
    expect(readMaskRule({ kind: 'keep_last', count: 99 })).toBeNull()
    expect(readMaskRule({ kind: 'fixed', text: 'x', extra: true })).toEqual({ kind: 'fixed', text: 'x' })
    expect(readMaskRule(null)).toBeNull()
  })
})
