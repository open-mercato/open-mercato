import { metadata } from '../backend/planner/availability-rulesets/[id]/page.meta'

it('requires authenticated planner access before rendering a rule set', () => {
  expect(metadata.requireAuth).toBe(true)
  expect(metadata.requireFeatures).toContain('planner.view')
})
