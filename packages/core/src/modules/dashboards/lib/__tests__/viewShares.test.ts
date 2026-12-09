import { isOrganizationShare, planViewShares, summarizeViewShares } from '../viewShares'

const user = (id: string) => ({ id: `row-u-${id}`, recipientUserId: id, recipientRoleId: null })
const role = (id: string) => ({ id: `row-r-${id}`, recipientUserId: null, recipientRoleId: id })
const everyone = (id = 'row-all') => ({ id, recipientUserId: null, recipientRoleId: null })

describe('planViewShares', () => {
  it('keeps matching rows, removes the rest and lists what to create', () => {
    const plan = planViewShares([user('a'), user('b'), role('x')], { userIds: ['b', 'c'], roleIds: ['y'], everyone: false })
    expect(plan.keep.map((row) => row.id)).toEqual(['row-u-b'])
    expect(plan.remove.map((row) => row.id)).toEqual(['row-u-a', 'row-r-x'])
    expect(plan.addUserIds).toEqual(['c'])
    expect(plan.addRoleIds).toEqual(['y'])
    expect(plan.addEveryone).toBe(false)
  })

  it('creates one organization row when the view is opened to everyone', () => {
    const plan = planViewShares([user('a')], { userIds: ['a'], roleIds: [], everyone: true })
    expect(plan.keep.map((row) => row.id)).toEqual(['row-u-a'])
    expect(plan.addEveryone).toBe(true)
  })

  it('keeps a single organization row and drops duplicates', () => {
    const plan = planViewShares([everyone('first'), everyone('second')], { userIds: [], roleIds: [], everyone: true })
    expect(plan.keep.map((row) => row.id)).toEqual(['first'])
    expect(plan.remove.map((row) => row.id)).toEqual(['second'])
    expect(plan.addEveryone).toBe(false)
  })

  it('removes the organization row when the view is no longer open to everyone', () => {
    const plan = planViewShares([everyone(), role('x')], { userIds: [], roleIds: ['x'], everyone: false })
    expect(plan.remove.map((row) => row.id)).toEqual(['row-all'])
    expect(plan.keep.map((row) => row.id)).toEqual(['row-r-x'])
  })
})

describe('summarizeViewShares', () => {
  it('names the audience of every shared view, the whole organization first', () => {
    const rows = [
      { presetId: 'a', recipientUserId: 'u1', recipientRoleId: null },
      { presetId: 'b', recipientUserId: null, recipientRoleId: 'r1' },
      { presetId: 'b', recipientUserId: null, recipientRoleId: null },
      { presetId: 'c', recipientUserId: null, recipientRoleId: null },
      { presetId: 'c', recipientUserId: 'u2', recipientRoleId: null },
    ]
    expect(summarizeViewShares(rows)).toEqual({ a: 'selected', b: 'organization', c: 'organization' })
  })
})

describe('isOrganizationShare', () => {
  it('is true only for a row without a recipient user and role', () => {
    expect(isOrganizationShare(everyone())).toBe(true)
    expect(isOrganizationShare(user('a'))).toBe(false)
    expect(isOrganizationShare(role('x'))).toBe(false)
  })
})
