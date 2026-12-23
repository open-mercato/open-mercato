import { decodeEntities } from '../entities'

describe('decodeEntities on adversarial input', () => {
  it('AC-1: decodes a long run of unterminated ampersands in linear time', () => {
    const run = '&'.repeat(1_200_000)
    const startedAt = performance.now()
    const decoded = decodeEntities(run)
    const elapsedMs = performance.now() - startedAt
    expect(decoded).toBe(run)
    expect(elapsedMs).toBeLessThan(1_000)
  }, 120_000)

  it('AC-1: keeps decoding references that follow a long unterminated run', () => {
    const run = '&'.repeat(1_000)
    expect(decodeEntities(`${run}&amp;&#65;`)).toBe(`${run}&A`)
  })

  it('AC-1: leaves a reference whose terminator is past the 32-character window verbatim', () => {
    const farReference = `&${'a'.repeat(32)};`
    expect(decodeEntities(farReference)).toBe(farReference)
    expect(decodeEntities(`&${'a'.repeat(31)};`)).toBe(`&${'a'.repeat(31)};`)
    expect(decodeEntities('&#65;')).toBe('A')
  })

  it('AC-1: decodes a numeric reference ending exactly at the window edge and rejects one a character past it', () => {
    const atEdge = `&#${'0'.repeat(28)}65;`
    const pastEdge = `&#${'0'.repeat(29)}65;`
    expect(atEdge.indexOf(';')).toBe(32)
    expect(pastEdge.indexOf(';')).toBe(33)
    expect(decodeEntities(atEdge)).toBe('A')
    expect(decodeEntities(pastEdge)).toBe(pastEdge)
  })
})
