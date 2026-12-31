import { REFRESH_COOKIE, SESSION_COOKIE, buildAccountRequest, parseSessionCookies, safeNextPath } from '@/lib/api-core'

const environment = { apiUrl: 'http://api.test', devStoreSlug: null, organizationId: null }

describe('customer account requests', () => {
  it('sends the session as cookies and never caches', () => {
    const { url, init } = buildAccountRequest('/portal/profile', { host: 'shop.test', acceptLanguage: 'pl-PL', sessionToken: 'jwt' }, environment, { method: 'GET', refreshToken: 'raw' })
    expect(url).toBe('http://api.test/api/customer_accounts/portal/profile')
    expect(init.cache).toBe('no-store')
    expect(init.headers).toMatchObject({ Host: 'shop.test', Cookie: `${SESSION_COOKIE}=jwt; ${REFRESH_COOKIE}=raw` })
  })

  it('posts sign-in as JSON without a cookie header for a guest', () => {
    const { init } = buildAccountRequest('/login', { host: null, acceptLanguage: null, sessionToken: null }, environment, { method: 'POST', body: { email: 'a@b.test' } })
    expect(init.method).toBe('POST')
    expect(init.body).toBe('{"email":"a@b.test"}')
    expect(init.headers).not.toHaveProperty('Cookie')
  })

  it('keeps only the two session cookies and their lifetime', () => {
    const cookies = parseSessionCookies([
      `${SESSION_COOKIE}=jwt.value; Path=/; HttpOnly; SameSite=Lax; Max-Age=28800`,
      `${REFRESH_COOKIE}=raw; Path=/; HttpOnly`,
      'tracking=1; Path=/',
      `${SESSION_COOKIE}=; Max-Age=0`,
    ])
    expect(cookies).toEqual([
      { name: SESSION_COOKIE, value: 'jwt.value', maxAge: 28800 },
      { name: REFRESH_COOKIE, value: 'raw', maxAge: null },
    ])
  })

  it('returns only to an address on this site after sign-in', () => {
    expect(safeNextPath('/cart')).toBe('/cart')
    expect(safeNextPath('/products?sort=newest')).toBe('/products?sort=newest')
    expect(safeNextPath('/products/coffee?sort=newest#reviews')).toBe('/products/coffee?sort=newest#reviews')
    expect(safeNextPath('/foo/../cart?from=login#top')).toBe('/cart?from=login#top')
    expect(safeNextPath('/products/%C5%82%C3%B3d%C5%BA')).toBe('/products/%C5%82%C3%B3d%C5%BA')
    expect(safeNextPath('//evil.test')).toBe('/account')
    expect(safeNextPath('https://evil.test')).toBe('/account')
    expect(safeNextPath('/\\evil.test')).toBe('/account')
    expect(safeNextPath(undefined)).toBe('/account')
    for (const control of ['\t', '\r', '\n', '\u0000', '\u007f']) {
      expect(safeNextPath(`/${control}/elsewhere.example`)).toBe('/account')
    }
    for (const malicious of [
      '/..//evil.test',
      '/..//evil.test/%',
      '/./..//evil.test',
      '/./..//evil.test/%',
      '/foo/..//evil.test',
      '/foo/..//evil.test/%',
      '/%2e%2e//evil.test',
      '/%2e%2e//evil.test/%',
      '/.%2e//evil.test',
      '/%2e%2e%2f%2fevil.test',
      '/%2e%2e%2f/evil.test',
      '/..%2f/evil.test',
      '/..%2f%2fevil.test/%',
      '/%2f/evil.test',
      '/%5cevil.test',
      '/%09/evil.test',
      '/products/%',
      '/products/%ZZ',
      '/foo//bar',
    ]) {
      expect(safeNextPath(malicious)).toBe('/account')
    }
  })
})
