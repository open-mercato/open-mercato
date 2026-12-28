import { describe, expect, it } from '@jest/globals'
import {
  extractSingleBracedToken,
  findBracedTokens,
  hasBracedToken,
  replaceBracedTokens,
} from '../bracedTokens'

const LEGACY_GLOBAL_PATTERN = /\{\{([^}]+)\}\}/g
const LEGACY_TEST_PATTERN = /\{\{[^}]+\}\}/
const LEGACY_SINGLE_PATTERN = /^\{\{([^}]+)\}\}$/

function legacyFindAll(source: string) {
  const matches: Array<{ start: number; end: number; match: string; token: string }> = []
  LEGACY_GLOBAL_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = LEGACY_GLOBAL_PATTERN.exec(source)) !== null) {
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      match: match[0],
      token: match[1],
    })
  }
  return matches
}

describe('bracedTokens', () => {
  const edgeCases = [
    '',
    'plain text',
    '{',
    '{{',
    '}}}',
    '{{a}}',
    '{{{a}}}',
    '{{}}',
    '{{{}}',
    '{{a}}}',
    '{{a}b}}',
    '{{a}{{b}}',
    '{{}{{a}}',
    '{{a{{b}}',
    '{{a{{b}c}}',
    "prefix {{ x | default('{') }} suffix",
    "{{ x | default('{') }}",
    '{{first}} and {{second}}',
    '{{a} {{b}} {{c}d}}',
    '{{{a}b{{c}}}',
  ]

  it.each(edgeCases)('matches legacy regex behavior for %j', (sample) => {
    const replacer = (_match: string, token: string) => `<${token}>`
    expect(replaceBracedTokens(sample, replacer)).toBe(
      sample.replace(LEGACY_GLOBAL_PATTERN, replacer),
    )
    expect(hasBracedToken(sample)).toBe(LEGACY_TEST_PATTERN.test(sample))
    expect(findBracedTokens(sample)).toEqual(legacyFindAll(sample))
    expect(extractSingleBracedToken(sample)).toBe(
      sample.match(LEGACY_SINGLE_PATTERN)?.[1] ?? null,
    )
  })

  it('matches legacy regex behavior across 2,000 deterministic pseudo-random short inputs', () => {
    const alphabet = ['{', '}', 'a', ' ']
    let state = 0x12345678
    const nextInt = (max: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state % max
    }
    const replacer = (_match: string, token: string) => `[${token}]`

    for (let index = 0; index < 2000; index += 1) {
      const length = nextInt(20)
      let sample = ''
      for (let pos = 0; pos < length; pos += 1) {
        sample += alphabet[nextInt(alphabet.length)]
      }

      expect(replaceBracedTokens(sample, replacer)).toBe(
        sample.replace(LEGACY_GLOBAL_PATTERN, replacer),
      )
      expect(hasBracedToken(sample)).toBe(LEGACY_TEST_PATTERN.test(sample))
      expect(findBracedTokens(sample)).toEqual(legacyFindAll(sample))
      expect(extractSingleBracedToken(sample)).toBe(
        sample.match(LEGACY_SINGLE_PATTERN)?.[1] ?? null,
      )
    }
  })

  it('handles large adversarial open-brace inputs in linear time', () => {
    const adversarial = '{'.repeat(200_000)
    const start = performance.now()

    expect(replaceBracedTokens(adversarial, (_match, token) => token)).toBe(adversarial)
    expect(hasBracedToken(adversarial)).toBe(false)
    expect(findBracedTokens(adversarial)).toEqual([])
    expect(extractSingleBracedToken(adversarial)).toBeNull()

    expect(performance.now() - start).toBeLessThan(1_000)
  })

  it('handles large alternating unclosed-brace sequences in linear time', () => {
    const adversarial = '{{a}'.repeat(50_000)
    const start = performance.now()

    expect(replaceBracedTokens(adversarial, (_match, token) => token)).toBe(adversarial)
    expect(hasBracedToken(adversarial)).toBe(false)
    expect(findBracedTokens(adversarial)).toEqual([])

    expect(performance.now() - start).toBeLessThan(1_000)
  })
})
