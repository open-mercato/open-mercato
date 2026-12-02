import {
  isDomainOwnershipVerificationDisabled,
  isLegacyInitiationEnabled,
  getDnsLookupTimeoutMs,
  getDomainChallengeTtlMs,
} from '../domain-ownership-policy'
import { normalizeTxtRecords, parseConfiguredDnsServers } from '../dns-resolver'
import {
  buildDomainTxtRecordName,
  computeChallengeDigest,
  deriveDomainChallengeValue,
  matchesChallengeDigest,
  resolveDomainProofStatus,
  toDomainProofPublic,
} from '../domain-proof'
import type { SsoDomainProof } from '../../data/entities'

describe('domain ownership policy flags', () => {
  it('enforces ownership when unset, empty, false, or invalid, and disables only on explicit true', () => {
    expect(isDomainOwnershipVerificationDisabled(undefined)).toBe(false)
    expect(isDomainOwnershipVerificationDisabled('')).toBe(false)
    expect(isDomainOwnershipVerificationDisabled('   ')).toBe(false)
    expect(isDomainOwnershipVerificationDisabled('false')).toBe(false)
    expect(isDomainOwnershipVerificationDisabled('TRUE')).toBe(false)
    expect(isDomainOwnershipVerificationDisabled('1')).toBe(false)
    expect(isDomainOwnershipVerificationDisabled('yes')).toBe(false)
    expect(isDomainOwnershipVerificationDisabled('invalid')).toBe(false)
    expect(isDomainOwnershipVerificationDisabled('true')).toBe(true)
    expect(isDomainOwnershipVerificationDisabled(' true ')).toBe(true)
  })

  it('defaults legacy initiation to off and enables only on explicit true', () => {
    expect(isLegacyInitiationEnabled(undefined)).toBe(false)
    expect(isLegacyInitiationEnabled('')).toBe(false)
    expect(isLegacyInitiationEnabled('false')).toBe(false)
    expect(isLegacyInitiationEnabled('1')).toBe(false)
    expect(isLegacyInitiationEnabled('true')).toBe(true)
  })

  it('bounds challenge TTL and DNS timeout settings safely', () => {
    expect(getDomainChallengeTtlMs(undefined)).toBe(72 * 60 * 60 * 1000)
    expect(getDomainChallengeTtlMs('0')).toBe(72 * 60 * 60 * 1000)
    expect(getDomainChallengeTtlMs('24')).toBe(24 * 60 * 60 * 1000)
    expect(getDnsLookupTimeoutMs(undefined)).toBe(5_000)
    expect(getDnsLookupTimeoutMs('100')).toBe(5_000)
    expect(getDnsLookupTimeoutMs('2500')).toBe(2_500)
  })
})

describe('DNS TXT resolver helpers', () => {
  it('joins split RFC 1035 TXT record chunks into exact strings', () => {
    const res = normalizeTxtRecords(
      [['open-mercato-sso-verify=', 'abc123', 'def456'], ['v=spf1 -all']],
      64,
      16_384,
    )
    expect(res).toEqual({
      ok: true,
      records: ['open-mercato-sso-verify=abc123def456', 'v=spf1 -all'],
    })
  })

  it('rejects responses exceeding max record count or total byte limit', () => {
    expect(normalizeTxtRecords([['a'], ['b'], ['c']], 2, 100)).toMatchObject({
      ok: false,
      code: 'response_too_large',
    })
    expect(normalizeTxtRecords([['a'.repeat(50)], ['b'.repeat(60)]], 10, 100)).toMatchObject({
      ok: false,
      code: 'response_too_large',
    })
  })

  it('parses only valid IP and IP:port DNS server entries', () => {
    expect(parseConfiguredDnsServers('127.0.0.1:5353, 8.8.8.8, [::1]:5353, invalid-host, 127.0.0.1:99999')).toEqual([
      '127.0.0.1:5353',
      '8.8.8.8',
      '[::1]:5353',
    ])
  })
})

describe('domain proof derivation and status helpers', () => {
  const savedSecret = process.env.SSO_STATE_SECRET
  beforeAll(() => {
    process.env.SSO_STATE_SECRET = 'test-secret-0123456789abcdef0123456789abcdef'
  })
  afterAll(() => {
    if (savedSecret === undefined) delete process.env.SSO_STATE_SECRET
    else process.env.SSO_STATE_SECRET = savedSecret
  })

  it('binds challenge values deterministically to config, tenant, org, exact domain, version, and expiry', () => {
    const base = {
      ssoConfigId: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      organizationId: '33333333-3333-4333-8333-333333333333',
      normalizedDomain: 'northwind.example',
      challengeVersion: 1,
      expiresAt: new Date('2026-12-05T12:00:00.000Z'),
    }
    const v1 = deriveDomainChallengeValue(base)
    const v1Again = deriveDomainChallengeValue(base)
    const v2 = deriveDomainChallengeValue({ ...base, challengeVersion: 2 })
    const otherOrg = deriveDomainChallengeValue({
      ...base,
      organizationId: '44444444-4444-4444-8444-444444444444',
    })

    expect(v1).toBe(v1Again)
    expect(v1).toMatch(/^open-mercato-sso-verify=[0-9a-f]{40}$/)
    expect(v2).not.toBe(v1)
    expect(otherOrg).not.toBe(v1)
    expect(buildDomainTxtRecordName(' Northwind.EXAMPLE ')).toBe('_open-mercato-sso.northwind.example')

    const digest = computeChallengeDigest(v1)
    expect(matchesChallengeDigest(['unrelated', v1], digest)).toBe(true)
    expect(matchesChallengeDigest(['unrelated', v2], digest)).toBe(false)
  })

  it('resolves proof statuses and exposes recordValue only while pending with matching digest', () => {
    const now = new Date('2026-12-02T12:00:00.000Z')
    const expiresAt = new Date('2026-12-05T12:00:00.000Z')
    const baseIdentity = {
      ssoConfigId: '11111111-1111-4111-8111-111111111111',
      tenantId: '22222222-2222-4222-8222-222222222222',
      organizationId: '33333333-3333-4333-8333-333333333333',
      normalizedDomain: 'northwind.example',
      challengeVersion: 1,
      expiresAt,
    }
    const expectedValue = deriveDomainChallengeValue(baseIdentity)
    const pendingProof = {
      id: '55555555-5555-4555-8555-555555555555',
      ...baseIdentity,
      challengeDigest: computeChallengeDigest(expectedValue),
      verifiedAt: null,
      releasedAt: null,
      lastCheckAt: null,
      lastCheckStatus: null,
      createdAt: now,
      updatedAt: now,
    } as SsoDomainProof

    expect(resolveDomainProofStatus(null, now)).toBe('unverified')
    expect(resolveDomainProofStatus(pendingProof, now)).toBe('pending')
    expect(toDomainProofPublic('northwind.example', pendingProof, now).recordValue).toBe(expectedValue)

    const expiredAt = new Date('2026-12-06T00:00:00.000Z')
    expect(resolveDomainProofStatus(pendingProof, expiredAt)).toBe('expired')
    expect(toDomainProofPublic('northwind.example', pendingProof, expiredAt).recordValue).toBeNull()

    const verifiedProof = { ...pendingProof, verifiedAt: now } as SsoDomainProof
    expect(resolveDomainProofStatus(verifiedProof, now)).toBe('verified')
    expect(toDomainProofPublic('northwind.example', verifiedProof, now).recordValue).toBeNull()

    const releasedProof = { ...verifiedProof, releasedAt: now } as SsoDomainProof
    expect(resolveDomainProofStatus(releasedProof, now)).toBe('unverified')
  })
})
