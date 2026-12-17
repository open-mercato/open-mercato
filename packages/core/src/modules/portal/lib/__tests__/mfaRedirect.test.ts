import { isSafeRelativePortalPath, resolveMfaRedirect } from '../mfaRedirect'

describe('resolveMfaRedirect', () => {
  it('returns the redirect for a same-origin relative path when mfa_required is true', () => {
    expect(resolveMfaRedirect({ mfa_required: true, redirect: '/acme/portal/mfa/challenge' })).toBe('/acme/portal/mfa/challenge')
  })

  it('keeps query strings on a safe relative path', () => {
    expect(resolveMfaRedirect({ mfa_required: true, redirect: '/acme/portal/mfa/enroll?step=1' })).toBe('/acme/portal/mfa/enroll?step=1')
  })

  it.each([
    ['protocol-relative', '//evil.com/portal'],
    ['absolute https', 'https://evil.com/portal'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['backslash host', '/\\evil.com'],
    ['tab-smuggled protocol-relative', '/\t/evil.com'],
    ['newline', '/acme\n/portal'],
    ['relative without leading slash', 'acme/portal/mfa/challenge'],
    ['empty string', ''],
  ])('rejects an unsafe redirect (%s)', (_label, redirect) => {
    expect(resolveMfaRedirect({ mfa_required: true, redirect })).toBeNull()
  })

  it.each([
    ['number', 42],
    ['object', { path: '/acme' }],
    ['null', null],
    ['undefined', undefined],
  ])('rejects a non-string redirect (%s)', (_label, redirect) => {
    expect(resolveMfaRedirect({ mfa_required: true, redirect })).toBeNull()
  })

  it('returns null when mfa_required is missing', () => {
    expect(resolveMfaRedirect({ redirect: '/acme/portal/mfa/challenge' })).toBeNull()
  })

  it('returns null when mfa_required is not strictly true', () => {
    expect(resolveMfaRedirect({ mfa_required: 'true', redirect: '/acme/portal/mfa/challenge' })).toBeNull()
    expect(resolveMfaRedirect({ mfa_required: false, redirect: '/acme/portal/mfa/challenge' })).toBeNull()
  })

  it('returns null for an absent result', () => {
    expect(resolveMfaRedirect(null)).toBeNull()
    expect(resolveMfaRedirect(undefined)).toBeNull()
  })
})

describe('isSafeRelativePortalPath', () => {
  it('accepts a root-relative path', () => {
    expect(isSafeRelativePortalPath('/acme/portal/dashboard')).toBe(true)
  })

  it('rejects protocol-relative and absolute URLs', () => {
    expect(isSafeRelativePortalPath('//evil.com')).toBe(false)
    expect(isSafeRelativePortalPath('https://evil.com')).toBe(false)
  })
})

describe('portal-root restriction with an org slug', () => {
  it.each([
    ['the org portal challenge page', '/acme/portal/mfa/challenge'],
    ['the org portal setup page with a query', '/acme/portal/mfa/setup?from=login'],
    ['the slugless portal root used when the org slug is unknown', '/portal/mfa/challenge'],
  ])('accepts %s', (_label, redirect) => {
    expect(resolveMfaRedirect({ mfa_required: true, redirect }, 'acme')).toBe(redirect)
    expect(isSafeRelativePortalPath(redirect, 'acme')).toBe(true)
  })

  it.each([
    ['another organization portal', '/other/portal/mfa/challenge'],
    ['a backoffice page', '/backend/users'],
    ['the bare portal root without a trailing segment', '/acme/portal'],
    ['a dot-segment escape', '/acme/portal/../../backend'],
    ['an encoded dot-segment escape', '/acme/portal/%2e%2e/%2E%2E/backend'],
    ['a slug prefix collision', '/acme-evil/portal/mfa/challenge'],
  ])('rejects %s', (_label, redirect) => {
    expect(resolveMfaRedirect({ mfa_required: true, redirect }, 'acme')).toBeNull()
    expect(isSafeRelativePortalPath(redirect, 'acme')).toBe(false)
  })

  it('keeps the same-origin check only when no org slug is given', () => {
    expect(isSafeRelativePortalPath('/backend/users')).toBe(true)
    expect(isSafeRelativePortalPath('/backend/users', null)).toBe(true)
  })
})
