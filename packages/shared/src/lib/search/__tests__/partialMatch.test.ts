import { preferFullMatches } from '../partialMatch'

describe('preferFullMatches (#11484)', () => {
  it('keeps only the full matches when any exist', () => {
    expect(preferFullMatches([{ id: 'a' }, { id: 'b', partialMatch: true }, { id: 'c', partialMatch: false }])).toEqual([
      { id: 'a' },
      { id: 'c', partialMatch: false },
    ])
  })

  it('keeps every partial match when no full match is left', () => {
    const partial = [{ id: 'a', partialMatch: true }, { id: 'b', partialMatch: true }]
    expect(preferFullMatches(partial)).toEqual(partial)
    expect(preferFullMatches([])).toEqual([])
  })
})
