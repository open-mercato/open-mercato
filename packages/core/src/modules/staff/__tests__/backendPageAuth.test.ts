import { metadata as member } from '../backend/staff/team-members/[id]/page.meta'
import { metadata as role } from '../backend/staff/team-roles/[id]/edit/page.meta'

describe('staff detail route metadata', () => {
  it.each([['member', member], ['role', role]] as const)('requires team management before rendering a %s', (_, metadata) => {
    expect(metadata.requireAuth).toBe(true)
    expect(metadata.requireFeatures).toContain('staff.manage_team')
  })
})
