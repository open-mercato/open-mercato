import { z } from 'zod'
import { isRestrictedIssuePath, parseOmittingRestrictedFields } from '../crudFormAccess'
import { disableGuardedRowActionItems } from '../dataTableAccess'

describe('isRestrictedIssuePath', () => {
  const restricted = new Set(['address.city', 'salary'])

  it('matches a restricted root or dot-path prefix', () => {
    expect(isRestrictedIssuePath(['salary'], restricted)).toBe(true)
    expect(isRestrictedIssuePath(['address', 'city'], restricted)).toBe(true)
    expect(isRestrictedIssuePath(['address', 'city', 0], restricted)).toBe(true)
  })

  it('does not match unrelated paths', () => {
    expect(isRestrictedIssuePath(['address', 'street'], restricted)).toBe(false)
    expect(isRestrictedIssuePath([], restricted)).toBe(false)
  })
})

describe('parseOmittingRestrictedFields', () => {
  it('omits restricted keys from an object schema and parses the rest', () => {
    const schema = z.object({ name: z.string().trim(), amount: z.number() })
    const result = parseOmittingRestrictedFields(schema, { name: ' Ada ', amount: '••••' }, new Set(['amount']))
    expect(result.success).toBe(true)
    if (result.success) expect(result.data).toEqual({ name: 'Ada' })
  })
})

describe('disableGuardedRowActionItems', () => {
  it('disables edit, delete and destructive actions only', () => {
    const items = [
      { id: 'edit', label: 'Edit' },
      { id: 'archive', label: 'Archive', destructive: true },
      { id: 'open', label: 'Open' },
    ]
    const next = disableGuardedRowActionItems(items)
    expect(next.map((item) => Boolean(item.disabled))).toEqual([true, true, false])
  })
})
