import { secretEqual } from '../secretCompare'

describe('secretEqual', () => {
  it.each([
    ['token', 'token', true],
    ['token', 'taken', false],
    ['short', 'longer', false],
    [null, 'token', false],
    [undefined, 'token', false],
    ['', 'token', false],
    ['token', '', false],
    ['', '', false],
    ['pässwørd-🔐', 'pässwørd-🔐', true],
    ['é', 'aa', false],
    ['é', 'a', false],
  ] as const)('compares %p against %p safely', (supplied, expected, matches) => {
    expect(secretEqual(supplied, expected)).toBe(matches)
  })
})
