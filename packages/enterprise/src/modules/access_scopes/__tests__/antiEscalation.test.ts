/** @jest-environment node */

import { describe, it, expect } from '@jest/globals'
import {
  findCrossCompanyRestrictionWidening,
  findGrantEscalation,
  listProposalFeatures,
  type FeatureReach,
  type GrantProposal,
  type GrantorReach,
} from '../lib/antiEscalation'

const ORG_A = 'org-a'
const ORG_A_CHILD = 'org-a-child'
const ORG_B = 'org-b'

const options = {
  expandDescendants: (ids: string[]) => ids.flatMap((id) => (id === ORG_A ? [ORG_A, ORG_A_CHILD] : [id])),
}

function reach(byFeature: Record<string, FeatureReach>): GrantorReach {
  return {
    isSuperAdmin: false,
    forFeature: (feature) => byFeature[feature] ?? { held: false, organizations: [], restrictions: {} },
  }
}

function proposal(overrides: Partial<GrantProposal> = {}): GrantProposal {
  return {
    subjectKind: 'role_assignment',
    subjectFeatures: ['transport.orders.view', 'transport.orders.edit'],
    featurePatterns: null,
    organizationIds: [ORG_A],
    includeDescendants: false,
    restrictions: {},
    ...overrides,
  }
}

const fullReach = reach({
  'transport.orders.view': { held: true, organizations: [ORG_A, ORG_A_CHILD, ORG_B], restrictions: {} },
  'transport.orders.edit': { held: true, organizations: [ORG_A, ORG_A_CHILD], restrictions: {} },
})

describe('listProposalFeatures', () => {
  it('uses the role features narrowed by patterns for role-derived subjects', () => {
    expect(listProposalFeatures(proposal({ featurePatterns: ['transport.orders.view'] }))).toEqual(['transport.orders.view'])
    expect(listProposalFeatures(proposal())).toEqual(['transport.orders.edit', 'transport.orders.view'])
  })

  it('uses the grant patterns for user subjects', () => {
    expect(listProposalFeatures(proposal({ subjectKind: 'user', subjectFeatures: [], featurePatterns: ['sales.*'] }))).toEqual(['sales.*'])
    expect(listProposalFeatures(proposal({ subjectKind: 'user', subjectFeatures: [], featurePatterns: null }))).toEqual([])
  })
})

describe('findGrantEscalation', () => {
  it('accepts a grant inside the grantor reach for every covered feature', () => {
    expect(findGrantEscalation(proposal({ includeDescendants: true }), fullReach, options)).toBeNull()
  })

  it('rejects an organization the grantor does not reach for the same feature', () => {
    expect(findGrantEscalation(proposal({ organizationIds: [ORG_B] }), fullReach, options)).toEqual({
      reason: 'organization',
      feature: 'transport.orders.edit',
      organizationId: ORG_B,
    })
  })

  it('accepts the same organization when the grant only covers a feature the grantor reaches there', () => {
    expect(findGrantEscalation(
      proposal({ organizationIds: [ORG_B], featurePatterns: ['transport.orders.view'] }),
      fullReach,
      options,
    )).toBeNull()
  })

  it('rejects descendants outside the grantor reach', () => {
    const narrow = reach({
      'transport.orders.view': { held: true, organizations: [ORG_A], restrictions: {} },
      'transport.orders.edit': { held: true, organizations: [ORG_A], restrictions: {} },
    })
    expect(findGrantEscalation(proposal({ includeDescendants: true }), narrow, options)).toMatchObject({
      reason: 'organization',
      organizationId: ORG_A_CHILD,
    })
  })

  it('rejects all organizations unless the grantor is unrestricted', () => {
    expect(findGrantEscalation(proposal({ organizationIds: ['__all__'] }), fullReach, options)).toMatchObject({ reason: 'organization' })
    const unrestricted = reach({
      'transport.orders.view': { held: true, organizations: null, restrictions: {} },
      'transport.orders.edit': { held: true, organizations: null, restrictions: {} },
    })
    expect(findGrantEscalation(proposal({ organizationIds: ['__all__'] }), unrestricted, options)).toBeNull()
  })

  it('validates inherited role organizations when organizationIds is null and rejects user grants', () => {
    expect(findGrantEscalation(proposal({ organizationIds: null, subjectOrganizations: [ORG_A] }), fullReach, options)).toBeNull()
    expect(findGrantEscalation(proposal({ organizationIds: null, subjectOrganizations: null }), fullReach, options)).toMatchObject({
      reason: 'organization',
      organizationId: null,
    })
    expect(findGrantEscalation(proposal({ organizationIds: null, subjectOrganizations: [ORG_B] }), fullReach, options)).toMatchObject({
      reason: 'organization',
      feature: 'transport.orders.edit',
      organizationId: ORG_B,
    })
    expect(findGrantEscalation(
      proposal({ subjectKind: 'user', subjectFeatures: [], featurePatterns: ['transport.orders.view'], organizationIds: null }),
      fullReach,
      options,
    )).toMatchObject({ reason: 'organization', organizationId: null })
  })

  it('rejects features the grantor does not hold', () => {
    expect(findGrantEscalation(
      proposal({ subjectKind: 'user', subjectFeatures: [], featurePatterns: ['sales.orders.view'] }),
      fullReach,
      options,
    )).toEqual({ reason: 'feature', feature: 'sales.orders.view' })
  })

  it('rejects restriction values outside the grantor restriction for the feature', () => {
    const restricted = reach({
      'transport.orders.view': { held: true, organizations: null, restrictions: { region: ['north'] } },
    })
    const base = proposal({ subjectFeatures: ['transport.orders.view'] })
    expect(findGrantEscalation(base, restricted, options)).toMatchObject({ reason: 'restriction', dimension: 'region', value: null })
    expect(findGrantEscalation({ ...base, restrictions: { region: ['south'] } }, restricted, options)).toMatchObject({ value: 'south' })
    expect(findGrantEscalation({ ...base, restrictions: { region: ['__all__'] } }, restricted, options)).toMatchObject({ value: '__all__' })
    expect(findGrantEscalation({ ...base, restrictions: { region: ['north'] } }, restricted, options)).toBeNull()
  })

  it('never rejects a super admin grantor', () => {
    const superAdmin: GrantorReach = { isSuperAdmin: true, forFeature: () => ({ held: false, organizations: [], restrictions: {} }) }
    expect(findGrantEscalation(proposal({ organizationIds: ['__all__'] }), superAdmin, options)).toBeNull()
  })

  it('rejects a wildcard over a role whose features are all within reach, and accepts the same features listed', () => {
    const grantor = reach({
      'customers.deals.view': { held: true, organizations: [ORG_A], restrictions: {} },
      'customers.deals.manage': { held: true, organizations: [ORG_A], restrictions: {} },
    })
    const subjectFeatures = ['customers.deals.view', 'customers.deals.manage']
    expect(findGrantEscalation(proposal({ subjectFeatures, featurePatterns: ['customers.deals.*'] }), grantor, options))
      .toEqual({ reason: 'feature', feature: 'customers.deals.*' })
    expect(findGrantEscalation(proposal({ subjectFeatures, featurePatterns: subjectFeatures }), grantor, options)).toBeNull()
  })

  it('M1: fails closed when proposal features are empty and checks wider wildcard featurePatterns directly', () => {
    // Empty role with no feature patterns cannot be granted by a non-super-admin
    expect(findGrantEscalation(
      proposal({ subjectFeatures: [], featurePatterns: null, organizationIds: ['__all__'] }),
      fullReach,
      options,
    )).toEqual({ reason: 'feature', feature: '*' })

    // Disjoint pattern on a role still checks the declared pattern against grantor reach
    expect(findGrantEscalation(
      proposal({ subjectFeatures: ['sales.orders.view'], featurePatterns: ['customers.*'], organizationIds: [ORG_A] }),
      fullReach,
      options,
    )).toEqual({ reason: 'feature', feature: 'customers.*' })

    // Wider wildcard pattern on a role holding a narrower feature checks the wildcard itself
    expect(findGrantEscalation(
      proposal({ subjectFeatures: ['transport.orders.view'], featurePatterns: ['transport.*'], organizationIds: [ORG_B] }),
      fullReach,
      options,
    )).toEqual({ reason: 'feature', feature: 'transport.*' })
  })
})

describe('findCrossCompanyRestrictionWidening', () => {
  const companyAReach = reach({
    'customers.deals.view': { held: true, organizations: [ORG_A], restrictions: {} },
  })

  it('rejects widening a restriction when the subject also reaches a company outside grantor reach', () => {
    expect(findCrossCompanyRestrictionWidening({
      features: ['customers.deals.view'],
      reach: companyAReach,
      beforeForFeature: () => ({ organizations: [ORG_A, ORG_B], restrictions: { sales_pipeline: ['p1'] } }),
      afterForFeature: () => ({ organizations: [ORG_A, ORG_B], restrictions: {} }),
    })).toEqual({ reason: 'restriction', feature: 'customers.deals.view', dimension: 'sales_pipeline', value: '__all__' })

    expect(findCrossCompanyRestrictionWidening({
      features: ['customers.deals.view'],
      reach: companyAReach,
      beforeForFeature: () => ({ organizations: [ORG_A, ORG_B], restrictions: { sales_pipeline: ['p1'] } }),
      afterForFeature: () => ({ organizations: [ORG_A, ORG_B], restrictions: { sales_pipeline: ['p1', 'p2'] } }),
    })).toEqual({ reason: 'restriction', feature: 'customers.deals.view', dimension: 'sales_pipeline', value: 'p2' })
  })

  it('allows widening when the subject only reaches companies inside grantor reach, or when restrictions do not widen', () => {
    expect(findCrossCompanyRestrictionWidening({
      features: ['customers.deals.view'],
      reach: companyAReach,
      beforeForFeature: () => ({ organizations: [ORG_A], restrictions: { sales_pipeline: ['p1'] } }),
      afterForFeature: () => ({ organizations: [ORG_A], restrictions: {} }),
    })).toBeNull()

    expect(findCrossCompanyRestrictionWidening({
      features: ['customers.deals.view'],
      reach: companyAReach,
      beforeForFeature: () => ({ organizations: [ORG_A, ORG_B], restrictions: {} }),
      afterForFeature: () => ({ organizations: [ORG_A, ORG_B], restrictions: { sales_pipeline: ['p1'] } }),
    })).toBeNull()
  })
})
