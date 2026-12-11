import { orderByActivity } from '../backend/agents/agentListFilters'

describe('orderByActivity', () => {
  it('puts the busiest agents first and keeps registration order for ties', () => {
    const ordered = orderByActivity([
      { id: 'idle-a', runs: 0 },
      { id: 'busy', runs: 7 },
      { id: 'idle-b', runs: 0 },
      { id: 'some', runs: 2 },
    ])
    expect(ordered.map((row) => row.id)).toEqual(['busy', 'some', 'idle-a', 'idle-b'])
  })
})
