import { pickExampleOwner } from '../exampleOwners'

describe('pickExampleOwner', () => {
  it('spreads records evenly over the owners', () => {
    const owners = ['u1', 'u2', 'u3']
    expect([0, 1, 2, 3, 4, 5].map((index) => pickExampleOwner(owners, index))).toEqual(['u1', 'u2', 'u3', 'u1', 'u2', 'u3'])
  })

  it('leaves records without an owner when the organization has no users', () => {
    expect(pickExampleOwner([], 0)).toBeNull()
  })
})
