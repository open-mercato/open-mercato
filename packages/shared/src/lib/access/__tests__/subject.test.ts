import { accessSubjectFingerprint, buildAccessSubject, systemAccessSubject } from '../subject'

describe('buildAccessSubject', () => {
  test('builds a principal from a user session', () => {
    expect(buildAccessSubject({
      auth: { sub: 'user-1', tenantId: 'ten-1', orgId: 'org-1' },
      requiredFeatures: ['customers.deals.view', 'customers.deals.view', ''],
    })).toEqual({
      kind: 'principal',
      userId: 'user-1',
      tenantId: 'ten-1',
      apiKeyId: null,
      requiredFeatures: ['customers.deals.view'],
      effectiveOrganizationId: 'org-1',
    })
  })

  test('explicit effective organization wins, including null', () => {
    const auth = { sub: 'user-1', tenantId: 'ten-1', orgId: 'org-1' }
    expect(buildAccessSubject({ auth, effectiveOrganizationId: 'org-2' })?.effectiveOrganizationId).toBe('org-2')
    expect(buildAccessSubject({ auth, effectiveOrganizationId: null })?.effectiveOrganizationId).toBeNull()
  })

  test('handles API key principals with and without a bound user', () => {
    expect(buildAccessSubject({
      auth: { sub: 'api_key:k1', tenantId: 'ten', orgId: null, isApiKey: true, keyId: 'k1', userId: 'user-9' },
    })).toMatchObject({ userId: 'user-9', apiKeyId: 'k1', effectiveOrganizationId: null })
    expect(buildAccessSubject({
      auth: { sub: 'api_key:k1', tenantId: 'ten', orgId: null, isApiKey: true, keyId: 'k1' },
    })).toMatchObject({ userId: 'api_key:k1', apiKeyId: 'k1' })
  })

  test('returns null without auth or tenant', () => {
    expect(buildAccessSubject({ auth: null })).toBeNull()
    expect(buildAccessSubject({ auth: undefined })).toBeNull()
    expect(buildAccessSubject({ auth: { sub: 'u', tenantId: null, orgId: null } })).toBeNull()
  })
})

describe('systemAccessSubject', () => {
  test('requires a non-empty reason', () => {
    expect(systemAccessSubject('ten', 'search-reindex')).toEqual({ kind: 'system', tenantId: 'ten', reason: 'search-reindex' })
    expect(systemAccessSubject(null, 'storefront').tenantId).toBeNull()
    expect(() => systemAccessSubject('ten', '')).toThrow('[internal]')
    expect(() => systemAccessSubject('ten', '   ')).toThrow('[internal]')
  })
})

describe('accessSubjectFingerprint', () => {
  test('is stable across feature order and distinguishes subjects', () => {
    const base = buildAccessSubject({ auth: { sub: 'u', tenantId: 't', orgId: 'o' }, requiredFeatures: ['b', 'a'] })
    const reordered = buildAccessSubject({ auth: { sub: 'u', tenantId: 't', orgId: 'o' }, requiredFeatures: ['a', 'b'] })
    const otherOrg = buildAccessSubject({ auth: { sub: 'u', tenantId: 't', orgId: 'o2' }, requiredFeatures: ['a', 'b'] })
    if (!base || !reordered || !otherOrg) throw new Error('expected subjects')
    expect(accessSubjectFingerprint(base)).toBe(accessSubjectFingerprint(reordered))
    expect(accessSubjectFingerprint(base)).not.toBe(accessSubjectFingerprint(otherOrg))
    expect(accessSubjectFingerprint(systemAccessSubject('t', 'a')))
      .not.toBe(accessSubjectFingerprint(systemAccessSubject('t', 'b')))
  })
})
