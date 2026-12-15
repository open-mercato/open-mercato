import {
  SELECTED_ORGANIZATION_COOKIE,
  isAllOrganizationsSelection,
  parseSelectedOrganizationCookie,
  parseSelectedTenantCookie,
  readScopeCookieRaw,
} from '../cookies'

describe('scope cookies', () => {
  it('distinguishes a missing cookie from a blank cookie when reading the raw value', () => {
    expect(readScopeCookieRaw('other=value', SELECTED_ORGANIZATION_COOKIE)).toBeUndefined()
    expect(readScopeCookieRaw('om_selected_org=; om_selected_org=second', SELECTED_ORGANIZATION_COOKIE)).toBe('')
    expect(parseSelectedOrganizationCookie('om_selected_org=; om_selected_org=second')).toBeNull()
  })

  it('reads exact names and decodes each selection', () => {
    const header = 'om_selected_org_backup=ignore; om_selected_org=%5F%5Fall%5F%5F; om_selected_tenant=tenant%2Fid'
    expect(isAllOrganizationsSelection(parseSelectedOrganizationCookie(header))).toBe(true)
    expect(parseSelectedTenantCookie(header)).toBe('tenant/id')
  })

  it('preserves malformed encoding and embedded equals signs', () => {
    expect(parseSelectedOrganizationCookie('om_selected_org=%ZZ=value')).toBe('%ZZ=value')
  })
})
