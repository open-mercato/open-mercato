import { buildRecordsHref } from '../recordsLink'

describe('buildRecordsHref', () => {
  const range = { from: '2026-11-01', to: '2026-11-07' }

  it('opens the list on the same period when the module names its date parameters', () => {
    const records = { href: '/backend/example/records', dateFromParam: 'createdFrom', dateToParam: 'createdTo' }
    expect(buildRecordsHref(records, range)).toBe('/backend/example/records?createdFrom=2026-11-01&createdTo=2026-11-07')
  })

  it('opens the plain list without date parameters or without a range', () => {
    expect(buildRecordsHref({ href: '/backend/example/records' }, range)).toBe('/backend/example/records')
    expect(buildRecordsHref({ href: '/backend/example/records', dateFromParam: 'createdFrom', dateToParam: 'createdTo' })).toBe('/backend/example/records')
  })

  it('gives no address when the module declared none', () => {
    expect(buildRecordsHref(null, range)).toBeNull()
    expect(buildRecordsHref(undefined)).toBeNull()
  })
})
