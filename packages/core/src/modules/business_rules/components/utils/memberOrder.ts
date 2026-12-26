type Member = { id: string; sequence: number }

export function computeNextMemberSequence(members: readonly Pick<Member, 'sequence'>[]): number {
  if (members.length === 0) return 0
  return Math.max(...members.map((member) => member.sequence)) + 1
}

export function buildMemberReorderUpdates(
  members: readonly Pick<Member, 'id' | 'sequence'>[],
  fromIndex: number,
  toIndex: number,
): Array<{ memberId: string; sequence: number }> {
  if (
    fromIndex < 0
    || toIndex < 0
    || fromIndex >= members.length
    || toIndex >= members.length
    || fromIndex === toIndex
  ) {
    return []
  }

  const current = members[fromIndex]
  const neighbor = members[toIndex]

  if (Math.abs(fromIndex - toIndex) === 1 && new Set(members.map(({ sequence }) => sequence)).size === members.length) {
    return [
      { memberId: current.id, sequence: neighbor.sequence },
      { memberId: neighbor.id, sequence: current.sequence },
    ]
  }

  // Tied sequences (for example both default to 0): normalize into distinct ordered sequences.
  const reordered = [...members]
  const [moved] = reordered.splice(fromIndex, 1)
  reordered.splice(toIndex, 0, moved)

  const updates: Array<{ memberId: string; sequence: number }> = []
  reordered.forEach((member, idx) => {
    if (member.sequence !== idx) {
      updates.push({ memberId: member.id, sequence: idx })
    }
  })
  return updates
}
