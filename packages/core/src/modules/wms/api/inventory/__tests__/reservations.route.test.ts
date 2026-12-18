import { buildAdvancedFilterFieldPolicy } from '@open-mercato/shared/lib/crud/advanced-filter-integration'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import '../reservations/route'

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: jest.fn(() => ({ GET: jest.fn() })),
}))

it('keeps internal reservation metadata outside the list projection and filter policy', () => {
  const { list } = jest.mocked(makeCrudRoute).mock.calls[0][0]
  const fields = list?.fields
  const advancedFields = list?.advancedFilterFields

  expect(fields).toContain('status')
  expect(fields).not.toContain('metadata')
  const allows = buildAdvancedFilterFieldPolicy(
    Array.isArray(fields) ? fields : [],
    Array.isArray(advancedFields) ? advancedFields : [],
    { allowCustomFields: false },
  )
  expect(allows('status')).toBe(true)
  expect(allows('metadata')).toBe(false)
})
