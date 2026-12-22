import { resolveRecordResourceLink } from '../notificationHelpers'

describe('resolveRecordResourceLink', () => {
  it.each(['staff.timesheets.time_entry', 'staff.timesheets.time.entry'])(
    'links %s to the filtered time entries list',
    (resourceKind) => {
      const entryId = '20000000-0000-4000-8000-000000000001'
      expect(resolveRecordResourceLink(resourceKind, entryId)).toBe(
        `/backend/staff/time-tracking/entries?ids=${entryId}`,
      )
    },
  )

  it('URL-encodes resource ids for query and path links', () => {
    expect(resolveRecordResourceLink('staff.timesheets.time_entry', 'id with&space=1')).toBe(
      '/backend/staff/time-tracking/entries?ids=id%20with%26space%3D1',
    )
    expect(resolveRecordResourceLink('customers.company', 'company/1?x=2')).toBe(
      '/backend/customers/companies/company%2F1%3Fx%3D2',
    )
  })

  it('trims valid ids and returns undefined for blank ids or unknown resource kinds', () => {
    expect(resolveRecordResourceLink('sales.order', ' order-1 ')).toBe('/backend/sales/orders/order-1')
    expect(resolveRecordResourceLink('staff.timesheets.time_entry', '   ')).toBeUndefined()
    expect(resolveRecordResourceLink('unknown.resource', 'id-1')).toBeUndefined()
  })
})
