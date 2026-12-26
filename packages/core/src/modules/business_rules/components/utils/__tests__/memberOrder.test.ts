import { buildMemberReorderUpdates, computeNextMemberSequence } from '../memberOrder'

describe('rule set order', () => {
  const members = (sequences: number[]) => sequences.map((sequence, id) => ({ id: String(id), sequence }))

  it('starts at zero and appends after the highest existing sequence', () => {
    expect(computeNextMemberSequence([])).toBe(0)
    expect(computeNextMemberSequence(members([6, 2]))).toBe(7)
  })

  it('moves an entry even when both sequences default to zero', () => {
    expect(buildMemberReorderUpdates(members([0, 0]), 1, 0)).toEqual([{ memberId: '0', sequence: 1 }])
  })

  it('resolves partial ties so the target cannot be reordered by the secondary sort', () => {
    expect(buildMemberReorderUpdates(members([0, 0, 1]), 2, 1)).toEqual([{ memberId: '1', sequence: 2 }])
  })

  it('keeps existing gaps for distinct adjacent entries', () => {
    expect(buildMemberReorderUpdates(members([3, 5, 9]), 0, 1)).toEqual([
      { memberId: '0', sequence: 5 },
      { memberId: '1', sequence: 3 },
    ])
  })

  it.each([[0, -1], [1, 2], [1, 1]])('ignores a move from %i to %i', (from, to) => {
    expect(buildMemberReorderUpdates(members([0, 1]), from, to)).toEqual([])
  })
})
