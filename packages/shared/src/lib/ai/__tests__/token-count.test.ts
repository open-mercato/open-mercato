import { describe, expect, it } from '@jest/globals'
import { clearMergeCache, encode } from 'gpt-tokenizer/encoding/o200k_base'
import { countTokens, TOKEN_ENCODING } from '../token-count'

function buildUniqueLetterRun(length: number, seed: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz'
  const chars = new Array<string>(length)
  let state = seed >>> 0
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    chars[index] = alphabet[state % alphabet.length]
  }
  return chars.join('')
}

describe('countTokens', () => {
  it('returns 0 for empty / nullish input', () => {
    expect(countTokens('')).toBe(0)
    expect(countTokens(null)).toBe(0)
    expect(countTokens(undefined)).toBe(0)
  })

  it('counts more tokens for longer text and matches o200k_base on ordinary text', () => {
    const short = 'hello'
    const long = 'hello world, this is a noticeably longer sentence with punctuation, 12345, and UTF-8 café.'
    expect(countTokens(short)).toBe(encode(short).length)
    expect(countTokens(long)).toBe(encode(long).length)
    expect(countTokens(long)).toBeGreaterThan(countTokens(short))
  })

  it('exposes the encoding label', () => {
    expect(TOKEN_ENCODING).toBe('o200k_base')
  })

  it('counts special token literals as normal text instead of throwing', () => {
    const specialText = 'prefix <|endoftext|> <|im_start|>system<|im_end|> <|endofprompt|> suffix'
    const expected = encode(specialText, { disallowedSpecial: new Set() }).length
    expect(countTokens(specialText)).toBe(expected)
    expect(countTokens('<|endoftext|>')).toBeGreaterThan(0)
  })

  it('handles UTF-16 surrogate pairs across chunk boundaries without throwing', () => {
    const emojiRun = '🚀'.repeat(200)
    const boundaryText = `${'a'.repeat(127)}🚀${'b'.repeat(200)}`
    expect(countTokens(emojiRun)).toBeGreaterThan(0)
    expect(countTokens(boundaryText)).toBeGreaterThan(0)
  })

  it('stays fast and scales linearly on long pathological runs', () => {
    clearMergeCache()
    const repeated20k = 'q'.repeat(20_000)
    const repeated64k = 'z'.repeat(64_000)
    const whitespace64k = ' '.repeat(64_000)
    const newlineSlash64k = `!${'\n/'.repeat(32_000)}`

    const startRepeated20k = performance.now()
    const count20k = countTokens(repeated20k)
    const elapsedRepeated20k = performance.now() - startRepeated20k

    clearMergeCache()
    const startRepeated64k = performance.now()
    const count64k = countTokens(repeated64k)
    const elapsedRepeated64k = performance.now() - startRepeated64k

    clearMergeCache()
    const startWhitespace64k = performance.now()
    const countWhitespace64k = countTokens(whitespace64k)
    const elapsedWhitespace64k = performance.now() - startWhitespace64k

    clearMergeCache()
    const startNewlineSlash64k = performance.now()
    const countNewlineSlash64k = countTokens(newlineSlash64k)
    const elapsedNewlineSlash64k = performance.now() - startNewlineSlash64k

    expect(count20k).toBeGreaterThan(0)
    expect(count64k).toBeGreaterThan(count20k)
    expect(countWhitespace64k).toBeGreaterThan(0)
    expect(countNewlineSlash64k).toBeGreaterThan(0)

    // Quadratic BPE on 64k chars blocks for >1,000 ms; chunked counting stays in single-digit/tens of ms.
    expect(elapsedRepeated20k).toBeLessThan(500)
    expect(elapsedRepeated64k).toBeLessThan(500)
    expect(elapsedWhitespace64k).toBeLessThan(500)
    expect(elapsedNewlineSlash64k).toBeLessThan(500)

    // Verify sub-quadratic scaling on uncached unique runs where mergeCache cannot hide work.
    const unique16k = buildUniqueLetterRun(16_000, 1)
    const unique64k = buildUniqueLetterRun(64_000, 2)

    clearMergeCache()
    const start16k = performance.now()
    const uniqueCount16k = countTokens(unique16k)
    const elapsed16k = performance.now() - start16k

    clearMergeCache()
    const start64k = performance.now()
    const uniqueCount64k = countTokens(unique64k)
    const elapsed64k = performance.now() - start64k

    expect(uniqueCount16k).toBeGreaterThan(0)
    expect(uniqueCount64k).toBeGreaterThan(uniqueCount16k * 3)
    expect(elapsed64k).toBeLessThan(1_500)
    // Linear is ~4x; quadratic is ~16x. Apply a small floor so sub-ms jitter never flakes.
    expect(elapsed64k).toBeLessThan(Math.max(elapsed16k, 5) * 10)
  })
})
