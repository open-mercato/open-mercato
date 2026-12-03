import { extractAssuranceClaims, isIdpMfaAssuranceSatisfied } from '../mfa-assurance'

describe('SSO IdP MFA assurance', () => {
  it('extracts acr and normalizes amr from verified ID token claims', () => {
    expect(extractAssuranceClaims({ acr: ' urn:mfa ', amr: ['pwd', 'mfa', 'mfa', 7] })).toEqual({ acr: 'urn:mfa', amr: ['pwd', 'mfa'] })
    expect(extractAssuranceClaims({ amr: 'otp' })).toEqual({ amr: ['otp'] })
    expect(extractAssuranceClaims({})).toEqual({})
  })

  it('is never satisfied without an explicit policy', () => {
    expect(isIdpMfaAssuranceSatisfied({}, { acr: 'urn:mfa', amr: ['mfa'] })).toBe(false)
    expect(isIdpMfaAssuranceSatisfied({ mfaAssuranceAcrValues: [], mfaAssuranceAmrValues: [' '] }, { amr: ['mfa'] })).toBe(false)
  })

  it('requires the acr to match one accepted value', () => {
    const policy = { mfaAssuranceAcrValues: ['urn:mfa', 'urn:phr'] }
    expect(isIdpMfaAssuranceSatisfied(policy, { acr: 'urn:phr' })).toBe(true)
    expect(isIdpMfaAssuranceSatisfied(policy, { acr: 'urn:pwd' })).toBe(false)
    expect(isIdpMfaAssuranceSatisfied(policy, {})).toBe(false)
  })

  it('requires every configured amr value', () => {
    const policy = { mfaAssuranceAmrValues: ['mfa', 'hwk'] }
    expect(isIdpMfaAssuranceSatisfied(policy, { amr: ['pwd', 'mfa', 'hwk'] })).toBe(true)
    expect(isIdpMfaAssuranceSatisfied(policy, { amr: ['mfa'] })).toBe(false)
  })
})
