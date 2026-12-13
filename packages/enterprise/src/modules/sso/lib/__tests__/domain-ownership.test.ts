import {
  challengeRecordName,
  deriveChallengeValue,
  isDomainOwnershipEnforced,
  isLegacyInitiationEnabled,
  lookupTxtRecords,
  txtRecordsContain,
} from '../domain-ownership'
import { issueHrdHandoff, verifyHrdHandoff } from '../hrd-handoff'

const env = { JWT_SECRET: 'test-secret-for-domain-ownership-0123456789' }
const binding = {
  proofId: 'proof-1',
  ssoConfigId: 'config-1',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  domain: 'Example.com',
  challengeIssuedAt: new Date('2026-12-01T00:00:00.000Z'),
}

describe('SSO domain ownership enforcement flag', () => {
  it.each([undefined, '', 'false', 'yes', '1', 'TRUE', 'on'])('enforces ownership for %p', (value) => {
    expect(isDomainOwnershipEnforced({ OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION: value })).toBe(true)
  })

  it('only the exact value true selects compatibility mode', () => {
    expect(isDomainOwnershipEnforced({ OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION: 'true' })).toBe(false)
    expect(isDomainOwnershipEnforced({ OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION: ' true ' })).toBe(false)
  })

  it('keeps the legacy initiation bridge off by default', () => {
    expect(isLegacyInitiationEnabled({})).toBe(false)
    expect(isLegacyInitiationEnabled({ OM_SSO_LEGACY_INITIATION: 'true' })).toBe(true)
  })
})

describe('SSO domain TXT challenge', () => {
  it('derives the record name from the normalized exact domain', () => {
    expect(challengeRecordName(' Example.COM ')).toBe('_om-sso-challenge.example.com')
  })

  it('binds the value to proof, scope, domain and challenge version', () => {
    const value = deriveChallengeValue(binding, env)
    expect(value).toMatch(/^om-sso-domain-verification=[A-Za-z0-9_-]+$/)
    expect(deriveChallengeValue({ ...binding, domain: 'example.com' }, env)).toBe(value)
    expect(deriveChallengeValue({ ...binding, ssoConfigId: 'config-2' }, env)).not.toBe(value)
    expect(deriveChallengeValue({ ...binding, organizationId: 'org-2' }, env)).not.toBe(value)
    expect(deriveChallengeValue({ ...binding, challengeIssuedAt: new Date('2026-12-02T00:00:00.000Z') }, env)).not.toBe(value)
  })

  it('matches split TXT strings exactly and ignores other records', () => {
    const value = deriveChallengeValue(binding, env)
    const middle = Math.floor(value.length / 2)
    expect(txtRecordsContain([['v=spf1 -all'], [value.slice(0, middle), value.slice(middle)]], value)).toBe(true)
    expect(txtRecordsContain([[`${value}x`]], value)).toBe(false)
    expect(txtRecordsContain([['v=spf1 -all']], value)).toBe(false)
    expect(txtRecordsContain([], value)).toBe(false)
  })

  it('maps resolver outcomes without ever treating errors as proof', async () => {
    await expect(lookupTxtRecords({ resolveTxt: async () => [['a']] }, 'name')).resolves.toEqual({ status: 'found', records: [['a']] })
    await expect(lookupTxtRecords({ resolveTxt: async () => { throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }) } }, 'name'))
      .resolves.toEqual({ status: 'not_found' })
    await expect(lookupTxtRecords({ resolveTxt: async () => { throw Object.assign(new Error('fail'), { code: 'ESERVFAIL' }) } }, 'name'))
      .resolves.toEqual({ status: 'unavailable' })
    await expect(lookupTxtRecords({ resolveTxt: () => new Promise<string[][]>(() => undefined) }, 'name', 10))
      .resolves.toEqual({ status: 'unavailable' })
  })
})

describe('SSO HRD handoff', () => {
  it('round-trips a binding and rejects tampering and expiry', () => {
    const now = Date.parse('2026-12-02T10:00:00.000Z')
    const token = issueHrdHandoff({ configId: 'config-1', domain: 'Example.com', tenantId: 'tenant-1' }, now, env)
    expect(verifyHrdHandoff(token, now + 1000, env)).toMatchObject({ configId: 'config-1', domain: 'example.com', tenantId: 'tenant-1' })
    expect(verifyHrdHandoff(token, now + 6 * 60 * 1000, env)).toBeNull()
    const [payload, signature] = token.split('.')
    const forged = Buffer.from(JSON.stringify({ c: 'config-2', d: 'example.com', t: null, e: now + 60_000 })).toString('base64url')
    expect(verifyHrdHandoff(`${forged}.${signature}`, now, env)).toBeNull()
    expect(verifyHrdHandoff(`${payload}.${signature}x`, now, env)).toBeNull()
    expect(verifyHrdHandoff(token, now, { JWT_SECRET: 'another-secret-0123456789abcdef' })).toBeNull()
    expect(verifyHrdHandoff(null, now, env)).toBeNull()
  })
})
