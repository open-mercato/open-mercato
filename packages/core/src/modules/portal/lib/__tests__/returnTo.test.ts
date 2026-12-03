import {
  buildPortalLoginHref,
  extractPortalReturnTo,
  resolvePortalPostLoginHref,
  sanitizePortalReturnTo,
} from '../returnTo'

describe('sanitizePortalReturnTo', () => {
  it.each([
    '/quotes',
    '/quotes/0b6f2a4e-9c1d-4b7a-8f3e-2d5c6a7b8c9d',
    '/claims/new',
    '/profile',
    '/a.b_c~d-e',
  ])('accepts the portal-relative path %s', (value) => {
    expect(sanitizePortalReturnTo(value)).toBe(value)
  })

  it.each([
    ['protocol-relative', '//evil.example'],
    ['protocol-relative with path', '//evil.example/quotes'],
    ['backslash host', '/\\evil.example'],
    ['double backslash', '\\\\evil.example'],
    ['absolute https url', 'https://evil.example'],
    ['scheme only', 'https:'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['scheme after slash', '/https://evil.example'],
    ['parent segment', '/../evil'],
    ['nested parent segment', '/quotes/../../evil'],
    ['trailing parent segment', '/quotes/..'],
    ['encoded slash', '/%2F%2Fevil.example'],
    ['encoded backslash', '/%5Cevil.example'],
    ['encoded parent segment', '/%2e%2e/evil'],
    ['double encoded', '/%252F%252Fevil.example'],
    ['encoded scheme', '/https%3A%2F%2Fevil.example'],
    ['embedded double slash', '/quotes//evil.example'],
    ['login page', '/login'],
    ['login sub path', '/login/again'],
    ['login prefix', '/login?returnTo=/quotes'],
    ['query string', '/quotes?x=1'],
    ['fragment', '/quotes#x'],
    ['whitespace', '/quotes /x'],
    ['newline', '/quotes\n/x'],
    ['bare slash', '/'],
    ['relative path', 'quotes'],
    ['empty string', ''],
    ['too long', `/${'a'.repeat(513)}`],
  ])('rejects %s', (_label, value) => {
    expect(sanitizePortalReturnTo(value)).toBeNull()
  })

  it.each([null, undefined, 42, {}, ['/quotes']])('rejects the non-string value %p', (value) => {
    expect(sanitizePortalReturnTo(value)).toBeNull()
  })

  it('accepts a path of exactly 512 characters after the leading slash', () => {
    const value = `/${'a'.repeat(512)}`
    expect(sanitizePortalReturnTo(value)).toBe(value)
  })
})

describe('extractPortalReturnTo', () => {
  it('returns the path after /{orgSlug}/portal', () => {
    expect(extractPortalReturnTo('/acme/portal/quotes/q-1', 'acme')).toBe('/quotes/q-1')
  })

  it('returns null for the portal root, another org or an unsafe suffix', () => {
    expect(extractPortalReturnTo('/acme/portal', 'acme')).toBeNull()
    expect(extractPortalReturnTo('/acme/portal/', 'acme')).toBeNull()
    expect(extractPortalReturnTo('/other/portal/quotes', 'acme')).toBeNull()
    expect(extractPortalReturnTo('/acme/portal/login', 'acme')).toBeNull()
    expect(extractPortalReturnTo('/acme/portal/quotes', '')).toBeNull()
  })
})

describe('buildPortalLoginHref', () => {
  it('adds an encoded returnTo only for a safe path', () => {
    expect(buildPortalLoginHref('acme', '/quotes/q-1')).toBe('/acme/portal/login?returnTo=%2Fquotes%2Fq-1')
    expect(buildPortalLoginHref('acme', '//evil.example')).toBe('/acme/portal/login')
    expect(buildPortalLoginHref('acme', null)).toBe('/acme/portal/login')
  })
})

describe('resolvePortalPostLoginHref', () => {
  it('prefixes a safe returnTo with the portal root', () => {
    expect(resolvePortalPostLoginHref('acme', '/quotes/q-1')).toBe('/acme/portal/quotes/q-1')
  })

  it('falls back to the dashboard for a malicious or missing returnTo', () => {
    expect(resolvePortalPostLoginHref('acme', '//evil.example')).toBe('/acme/portal/dashboard')
    expect(resolvePortalPostLoginHref('acme', 'https://evil.example')).toBe('/acme/portal/dashboard')
    expect(resolvePortalPostLoginHref('acme', null)).toBe('/acme/portal/dashboard')
  })
})
