import { EnforcementScope } from '../../data/constants'
import { resolveEffectiveEnforcement } from '../enforcement-precedence'

const early = new Date('2026-01-01T00:00:00Z')
const late = new Date('2027-01-01T00:00:00Z')

describe('resolveEffectiveEnforcement', () => {
  test('returns nothing when no policy applies', () => {
    expect(resolveEffectiveEnforcement([null, undefined])).toEqual({
      enforced: false,
      policy: null,
      allowedMethods: null,
      enforcementDeadline: null,
    })
  })

  test('a narrower non-enforced policy cannot exempt a broader mandate', () => {
    const tenant = { scope: EnforcementScope.TENANT, isEnforced: true }
    const organisation = { scope: EnforcementScope.ORGANISATION, isEnforced: false }
    const platform = { scope: EnforcementScope.PLATFORM, isEnforced: true }

    expect(resolveEffectiveEnforcement([organisation, tenant])).toMatchObject({ enforced: true, policy: tenant })
    expect(resolveEffectiveEnforcement([platform, { ...tenant, isEnforced: false }])).toMatchObject({
      enforced: true,
      policy: platform,
    })
  })

  test('reports the most specific policy when nothing is enforced', () => {
    const tenant = { scope: EnforcementScope.TENANT, isEnforced: false }
    const organisation = { scope: EnforcementScope.ORGANISATION, isEnforced: false }
    expect(resolveEffectiveEnforcement([organisation, tenant])).toMatchObject({ enforced: false, policy: organisation })
  })

  test('narrower allowed methods intersect broader ones and never widen them', () => {
    const platform = { scope: EnforcementScope.PLATFORM, isEnforced: true, allowedMethods: ['totp', 'passkey'] }
    const tenant = { scope: EnforcementScope.TENANT, isEnforced: true, allowedMethods: ['passkey', 'otp_email'] }
    const organisation = { scope: EnforcementScope.ORGANISATION, isEnforced: true, allowedMethods: ['otp_email'] }

    expect(resolveEffectiveEnforcement([platform, tenant]).allowedMethods).toEqual(['passkey'])
    expect(resolveEffectiveEnforcement([platform, tenant, organisation]).allowedMethods).toEqual(['passkey'])
    expect(resolveEffectiveEnforcement([{ ...platform, allowedMethods: null }, organisation]).allowedMethods).toEqual(['otp_email'])
  })

  test('the strictest deadline wins and a missing deadline means immediate enforcement', () => {
    const tenant = { scope: EnforcementScope.TENANT, isEnforced: true, enforcementDeadline: early }
    const organisation = { scope: EnforcementScope.ORGANISATION, isEnforced: true, enforcementDeadline: late }

    expect(resolveEffectiveEnforcement([tenant, organisation]).enforcementDeadline).toEqual(early)
    expect(resolveEffectiveEnforcement([{ ...tenant, enforcementDeadline: null }, organisation]).enforcementDeadline).toBeNull()
    expect(
      resolveEffectiveEnforcement([tenant, { ...organisation, isEnforced: false, enforcementDeadline: null }]).enforcementDeadline,
    ).toEqual(early)
  })
})
