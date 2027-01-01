/** @jest-environment node */

import { describe, it, expect, jest } from '@jest/globals'
import { ACCESS_SCOPE_ALL } from '../data/validators'
import { assembleResolvedGrants, type AssemblyGrantRow } from '../lib/grantAssembly'
import {
  clampFeatureScopeToOwner,
  collectGrantOrganizationIds,
  featureFingerprint,
  grantCoversFeature,
  grantFingerprint,
  hasUnrestrictedSuperAdminGrant,
  isOrganizationAllowedForFeatures,
  normalizeRequiredFeatures,
  pickAdjustedSelection,
  resolveFeatureRestrictions,
  resolveFeatureScope,
  resolveRestrictionsForFeature,
  type ResolutionOptions,
  type ResolvedGrant,
} from '../lib/resolution'

const NORTH = 'org-north'
const SOUTH = 'org-south'
const EAST = 'org-east'
const EAST_SERVICE = 'org-east-service'
const WEST = 'org-west'

const ORG_CHILDREN: Record<string, string[]> = {
  [EAST]: [EAST_SERVICE],
}

const TREE_ORDER = [NORTH, SOUTH, EAST, EAST_SERVICE, WEST]

const identityOptions: ResolutionOptions = {
  expandDescendants: (organizationIds) => organizationIds,
}

const treeOptions: ResolutionOptions = {
  expandDescendants: (organizationIds) =>
    organizationIds.flatMap((organizationId) => [organizationId, ...(ORG_CHILDREN[organizationId] ?? [])]),
}

function makeGrant(overrides: Partial<ResolvedGrant>): ResolvedGrant {
  return {
    origin: 'oss_role_acl',
    features: [],
    featurePatterns: null,
    organizationIds: null,
    includeDescendants: false,
    replacesGeneral: false,
    restrictions: {},
    isSuperAdmin: false,
    ...overrides,
  }
}

const employeeGrant = makeGrant({
  origin: 'oss_role_acl',
  subjectId: 'role-employee',
  features: ['sales.*'],
  organizationIds: [NORTH],
})

const coordinatorGrant = makeGrant({
  origin: 'role_assignment',
  subjectId: 'assignment-transport',
  features: ['transport.*'],
  organizationIds: [NORTH, SOUTH, EAST],
  replacesGeneral: true,
})

const coordinatorGrants = [employeeGrant, coordinatorGrant]

describe('grantCoversFeature', () => {
  it('matches exact and module wildcard features', () => {
    expect(grantCoversFeature(makeGrant({ features: ['sales.orders.view'] }), 'sales.orders.view')).toBe(true)
    expect(grantCoversFeature(makeGrant({ features: ['sales.*'] }), 'sales.orders.edit')).toBe(true)
    expect(grantCoversFeature(makeGrant({ features: ['sales.*'] }), 'transport.tours.view')).toBe(false)
  })

  it('narrows through feature patterns', () => {
    const grant = makeGrant({ features: ['*'], featurePatterns: ['transport.*'] })
    expect(grantCoversFeature(grant, 'transport.tours.view')).toBe(true)
    expect(grantCoversFeature(grant, 'sales.orders.view')).toBe(false)
  })

  it('never lets patterns add features the subject lacks', () => {
    const grant = makeGrant({ features: ['sales.*'], featurePatterns: ['transport.*', 'sales.orders.*'] })
    expect(grantCoversFeature(grant, 'transport.tours.view')).toBe(false)
    expect(grantCoversFeature(grant, 'sales.orders.view')).toBe(true)
    expect(grantCoversFeature(grant, 'sales.quotes.view')).toBe(false)
  })

  it('treats an empty pattern list as covering nothing', () => {
    expect(grantCoversFeature(makeGrant({ features: ['*'], featurePatterns: [] }), 'sales.orders.view')).toBe(false)
  })

  it('gives view reach without edit reach for a view-only pattern', () => {
    const grant = makeGrant({ features: ['sales.*'], featurePatterns: ['sales.orders.view'] })
    expect(grantCoversFeature(grant, 'sales.orders.view')).toBe(true)
    expect(grantCoversFeature(grant, 'sales.orders.edit')).toBe(false)
  })
})

describe('resolveFeatureScope', () => {
  it('returns an unrestricted intersection for no required features', () => {
    expect(resolveFeatureScope(coordinatorGrants, [], identityOptions)).toEqual({ perFeature: {}, intersection: null })
  })

  it('resolves per module for a coordinator', () => {
    expect(resolveFeatureScope(coordinatorGrants, ['sales.orders.view'], identityOptions)).toEqual({
      perFeature: { 'sales.orders.view': [NORTH] },
      intersection: [NORTH],
    })
    expect(resolveFeatureScope(coordinatorGrants, ['transport.tours.view'], identityOptions).intersection).toEqual([
      NORTH,
      SOUTH,
      EAST,
    ])
  })

  it('does not shrink features the replacing grant does not cover', () => {
    expect(resolveFeatureScope(coordinatorGrants, ['sales.orders.view'], identityOptions).intersection).toEqual([NORTH])
  })

  it('unions organizations across non-replacing covering grants', () => {
    const grants = [
      makeGrant({ features: ['sales.*'], organizationIds: [NORTH] }),
      makeGrant({ origin: 'user', features: ['sales.orders.*'], organizationIds: [SOUTH, NORTH] }),
    ]
    expect(resolveFeatureScope(grants, ['sales.orders.view'], identityOptions).intersection).toEqual([NORTH, SOUTH])
    expect(resolveFeatureScope(grants, ['sales.quotes.view'], identityOptions).intersection).toEqual([NORTH])
  })

  it('keeps only replacing grants for features they cover', () => {
    const grants = [
      makeGrant({ features: ['transport.*'], organizationIds: [NORTH, WEST] }),
      makeGrant({ origin: 'role', features: ['transport.*'], organizationIds: [SOUTH], replacesGeneral: true }),
    ]
    expect(resolveFeatureScope(grants, ['transport.tours.view'], identityOptions).intersection).toEqual([SOUTH])
  })

  it('unions multiple replacing grants', () => {
    const grants = [
      makeGrant({ features: ['transport.*'], organizationIds: [WEST] }),
      makeGrant({ features: ['transport.*'], organizationIds: [SOUTH], replacesGeneral: true }),
      makeGrant({ features: ['transport.tours.*'], organizationIds: [NORTH], replacesGeneral: true }),
    ]
    expect(resolveFeatureScope(grants, ['transport.tours.view'], identityOptions).intersection).toEqual([SOUTH, NORTH])
    expect(resolveFeatureScope(grants, ['transport.fleet.view'], identityOptions).intersection).toEqual([SOUTH])
  })

  it('lets a replacing grant with null organizations open everything', () => {
    const grants = [
      makeGrant({ features: ['transport.*'], organizationIds: [NORTH] }),
      makeGrant({ features: ['transport.*'], organizationIds: null, replacesGeneral: true }),
    ]
    expect(resolveFeatureScope(grants, ['transport.tours.view'], identityOptions).intersection).toBeNull()
  })

  it('ignores a non-replacing all-organizations grant when a replacing grant covers the feature', () => {
    const grants = [
      makeGrant({ features: ['transport.*'], organizationIds: null }),
      makeGrant({ features: ['transport.*'], organizationIds: [SOUTH], replacesGeneral: true }),
    ]
    expect(resolveFeatureScope(grants, ['transport.tours.view'], identityOptions).intersection).toEqual([SOUTH])
  })

  it('narrows a replacing grant through its feature patterns', () => {
    const grants = [
      makeGrant({ features: ['transport.*'], organizationIds: [NORTH] }),
      makeGrant({
        origin: 'role_assignment',
        features: ['transport.*'],
        featurePatterns: ['transport.tours.*'],
        organizationIds: [SOUTH],
        replacesGeneral: true,
      }),
    ]
    expect(resolveFeatureScope(grants, ['transport.tours.view'], identityOptions).intersection).toEqual([SOUTH])
    expect(resolveFeatureScope(grants, ['transport.fleet.view'], identityOptions).intersection).toEqual([NORTH])
  })

  it('supports several grants on one assignment with different reach per company', () => {
    const viewOnly = [
      makeGrant({ origin: 'role_assignment', features: ['transport.*'], featurePatterns: ['transport.tours.view'], organizationIds: [EAST], replacesGeneral: true }),
      makeGrant({ origin: 'role_assignment', features: ['transport.*'], featurePatterns: ['transport.tours.edit'], organizationIds: [NORTH], replacesGeneral: true }),
    ]
    expect(resolveFeatureScope(viewOnly, ['transport.tours.view'], identityOptions).intersection).toEqual([EAST])
    expect(resolveFeatureScope(viewOnly, ['transport.tours.edit'], identityOptions).intersection).toEqual([NORTH])
  })

  it('treats null organizations as all organizations', () => {
    const grants = [
      makeGrant({ features: ['sales.*'], organizationIds: [NORTH] }),
      makeGrant({ features: ['sales.*'], organizationIds: null }),
    ]
    expect(resolveFeatureScope(grants, ['sales.orders.view'], identityOptions).intersection).toBeNull()
  })

  it('treats the __all__ token as all organizations', () => {
    const grants = [makeGrant({ features: ['sales.*'], organizationIds: [ACCESS_SCOPE_ALL] })]
    expect(resolveFeatureScope(grants, ['sales.orders.view'], identityOptions)).toEqual({
      perFeature: { 'sales.orders.view': null },
      intersection: null,
    })
  })

  it('denies when no grant covers the feature', () => {
    expect(resolveFeatureScope(coordinatorGrants, ['catalog.products.view'], identityOptions)).toEqual({
      perFeature: { 'catalog.products.view': [] },
      intersection: [],
    })
  })

  it('denies when all kept grants have empty organizations', () => {
    const grants = [
      makeGrant({ features: ['sales.*'], organizationIds: [NORTH] }),
      makeGrant({ features: ['sales.*'], organizationIds: [], replacesGeneral: true }),
    ]
    expect(resolveFeatureScope(grants, ['sales.orders.view'], identityOptions).intersection).toEqual([])
  })

  it('keeps an empty feature scope final in the intersection', () => {
    const result = resolveFeatureScope(coordinatorGrants, ['transport.tours.view', 'catalog.products.view'], identityOptions)
    expect(result.perFeature).toEqual({
      'transport.tours.view': [NORTH, SOUTH, EAST],
      'catalog.products.view': [],
    })
    expect(result.intersection).toEqual([])
  })

  it('intersects scopes across required features', () => {
    const result = resolveFeatureScope(coordinatorGrants, ['transport.tours.view', 'sales.orders.view'], identityOptions)
    expect(result.intersection).toEqual([NORTH])
  })

  it('treats unrestricted features as the identity of the intersection', () => {
    const grants = [
      makeGrant({ features: ['sales.*'], organizationIds: null }),
      makeGrant({ features: ['transport.*'], organizationIds: [SOUTH, NORTH] }),
    ]
    expect(resolveFeatureScope(grants, ['sales.orders.view', 'transport.tours.view'], identityOptions).intersection).toEqual([
      SOUTH,
      NORTH,
    ])
    expect(resolveFeatureScope(grants, ['sales.orders.view', 'sales.quotes.view'], identityOptions).intersection).toBeNull()
  })

  it('returns an empty intersection for disjoint feature scopes', () => {
    const grants = [
      makeGrant({ features: ['sales.*'], organizationIds: [NORTH] }),
      makeGrant({ features: ['transport.*'], organizationIds: [SOUTH] }),
    ]
    expect(resolveFeatureScope(grants, ['sales.orders.view', 'transport.tours.view'], identityOptions).intersection).toEqual([])
  })

  it('de-duplicates repeated required features', () => {
    const result = resolveFeatureScope(coordinatorGrants, ['sales.orders.view', 'sales.orders.view'], identityOptions)
    expect(Object.keys(result.perFeature)).toEqual(['sales.orders.view'])
  })

  it('expands descendants only for grants that request it', () => {
    expect(resolveFeatureScope(coordinatorGrants, ['transport.tours.view'], treeOptions).intersection).toEqual([
      NORTH,
      SOUTH,
      EAST,
    ])
    const withDescendants = [employeeGrant, { ...coordinatorGrant, includeDescendants: true }]
    expect(resolveFeatureScope(withDescendants, ['transport.tours.view'], treeOptions).intersection).toEqual([
      NORTH,
      SOUTH,
      EAST,
      EAST_SERVICE,
    ])
  })

  it('de-duplicates organizations after descendant expansion', () => {
    const grants = [makeGrant({ features: ['transport.*'], organizationIds: [EAST, EAST_SERVICE], includeDescendants: true })]
    expect(resolveFeatureScope(grants, ['transport.tours.view'], treeOptions).intersection).toEqual([EAST, EAST_SERVICE])
  })

  it('does not call descendant expansion for all-organizations or empty scopes', () => {
    const expandDescendants = jest.fn((organizationIds: string[]) => organizationIds)
    resolveFeatureScope([makeGrant({ features: ['sales.*'], organizationIds: null, includeDescendants: true })], ['sales.orders.view'], {
      expandDescendants,
    })
    resolveFeatureScope([makeGrant({ features: ['sales.*'], organizationIds: [], includeDescendants: true })], ['sales.orders.view'], {
      expandDescendants,
    })
    expect(expandDescendants).not.toHaveBeenCalled()
  })

  it('fails closed when the expansion drops deleted organizations', () => {
    const known = new Set([NORTH])
    const options: ResolutionOptions = {
      expandDescendants: (organizationIds) => organizationIds.filter((organizationId) => known.has(organizationId)),
    }
    const grants = [makeGrant({ features: ['transport.*'], organizationIds: ['org-deleted'], includeDescendants: true })]
    expect(resolveFeatureScope(grants, ['transport.tours.view'], options).intersection).toEqual([])
  })

  it('limits a restricted super admin grant to its organizations', () => {
    const grants = [makeGrant({ features: ['*'], isSuperAdmin: true, organizationIds: [SOUTH] })]
    expect(resolveFeatureScope(grants, ['sales.orders.view', 'transport.tours.view'], identityOptions).intersection).toEqual([SOUTH])
  })

  it('keeps an unrestricted super admin unrestricted even next to replacing grants', () => {
    const grants = [
      makeGrant({ features: ['*'], isSuperAdmin: true, organizationIds: null }),
      makeGrant({ features: ['transport.*'], organizationIds: [SOUTH], replacesGeneral: true }),
    ]
    expect(resolveFeatureScope(grants, ['transport.tours.view'], identityOptions).intersection).toBeNull()
  })

  it('denies with no grants', () => {
    expect(resolveFeatureScope([], ['sales.orders.view'], identityOptions).intersection).toEqual([])
  })

  it('behaves like OSS when only OSS grants exist', () => {
    const grants = [
      makeGrant({ origin: 'oss_role_acl', features: ['sales.*', 'catalog.*'], organizationIds: [NORTH, SOUTH] }),
      makeGrant({ origin: 'oss_role_acl', features: ['sales.orders.*'], organizationIds: [EAST] }),
    ]
    expect(resolveFeatureScope(grants, ['sales.orders.view'], treeOptions).intersection).toEqual([NORTH, SOUTH, EAST])
    expect(resolveFeatureScope(grants, ['catalog.products.view'], treeOptions).intersection).toEqual([NORTH, SOUTH])
    expect(resolveFeatureRestrictions(grants, ['sales.orders.view']).intersection).toEqual({})
  })
})

describe('isOrganizationAllowedForFeatures', () => {
  it('allows an organization inside every feature scope', () => {
    expect(isOrganizationAllowedForFeatures(coordinatorGrants, ['transport.tours.view'], SOUTH, identityOptions)).toBe(true)
    expect(isOrganizationAllowedForFeatures(coordinatorGrants, ['sales.orders.view'], NORTH, identityOptions)).toBe(true)
  })

  it('denies an organization outside a feature scope', () => {
    expect(isOrganizationAllowedForFeatures(coordinatorGrants, ['sales.orders.view'], SOUTH, identityOptions)).toBe(false)
    expect(isOrganizationAllowedForFeatures(coordinatorGrants, ['transport.tours.view'], WEST, identityOptions)).toBe(false)
  })

  it('requires the organization in every required feature scope', () => {
    const features = ['transport.tours.view', 'sales.orders.view']
    expect(isOrganizationAllowedForFeatures(coordinatorGrants, features, NORTH, identityOptions)).toBe(true)
    expect(isOrganizationAllowedForFeatures(coordinatorGrants, features, SOUTH, identityOptions)).toBe(false)
  })

  it('allows any organization for all-organizations scopes', () => {
    const grants = [makeGrant({ features: ['sales.*'], organizationIds: [ACCESS_SCOPE_ALL] })]
    expect(isOrganizationAllowedForFeatures(grants, ['sales.orders.view'], WEST, identityOptions)).toBe(true)
  })

  it('passes without an organization only when every feature scope is non-empty', () => {
    expect(isOrganizationAllowedForFeatures(coordinatorGrants, ['transport.tours.view', 'sales.orders.view'], null, identityOptions)).toBe(true)
    expect(isOrganizationAllowedForFeatures(coordinatorGrants, ['sales.orders.view', 'catalog.products.view'], null, identityOptions)).toBe(false)
  })

  it('passes vacuously for no required features', () => {
    expect(isOrganizationAllowedForFeatures([], [], null, identityOptions)).toBe(true)
    expect(isOrganizationAllowedForFeatures([], [], NORTH, identityOptions)).toBe(true)
  })
})

describe('resolveRestrictionsForFeature', () => {
  it('leaves a dimension unrestricted when no covering grant mentions it', () => {
    const grants = [makeGrant({ features: ['sales.*'], organizationIds: [NORTH] })]
    expect(resolveRestrictionsForFeature(grants, 'sales.orders.view')).toEqual({})
  })

  it('unions values of grants that mention the dimension and ignores grants that do not', () => {
    const grants = [
      makeGrant({ features: ['sales.*'], restrictions: { region: ['north'] } }),
      makeGrant({ features: ['sales.*'], restrictions: { region: ['south'], brand: ['alpha'] } }),
      makeGrant({ features: ['sales.*'] }),
    ]
    expect(resolveRestrictionsForFeature(grants, 'sales.orders.view')).toEqual({
      region: ['north', 'south'],
      brand: ['alpha'],
    })
  })

  it('treats __all__ as unrestricted for that dimension', () => {
    const grants = [
      makeGrant({ features: ['sales.*'], restrictions: { region: ['north'] } }),
      makeGrant({ features: ['sales.*'], restrictions: { region: [ACCESS_SCOPE_ALL] } }),
    ]
    expect(resolveRestrictionsForFeature(grants, 'sales.orders.view')).toEqual({})
  })

  it('evaluates restrictions on the grants surviving the companies step', () => {
    const grants = [
      makeGrant({ features: ['transport.*'], restrictions: { region: ['north'] } }),
      makeGrant({ features: ['transport.*'], organizationIds: [SOUTH], replacesGeneral: true, restrictions: { brand: ['alpha'] } }),
    ]
    expect(resolveRestrictionsForFeature(grants, 'transport.tours.view')).toEqual({ brand: ['alpha'] })
  })

  it('ignores grants that do not cover the feature', () => {
    const grants = [
      makeGrant({ features: ['sales.*'] }),
      makeGrant({ features: ['transport.*'], restrictions: { region: ['north'] } }),
    ]
    expect(resolveRestrictionsForFeature(grants, 'sales.orders.view')).toEqual({})
  })

  it('is unrestricted for an unrestricted super admin', () => {
    const grants = [
      makeGrant({ features: ['*'], isSuperAdmin: true }),
      makeGrant({ features: ['sales.*'], restrictions: { region: ['north'] } }),
    ]
    expect(resolveRestrictionsForFeature(grants, 'sales.orders.view')).toEqual({})
  })
})

describe('resolveFeatureRestrictions', () => {
  it('intersects values per dimension across features with unrestricted as identity', () => {
    const grants = [
      makeGrant({ features: ['sales.*'], restrictions: { region: ['north', 'south'] } }),
      makeGrant({ features: ['transport.*'], restrictions: { region: ['south', 'east'], brand: ['alpha'] } }),
    ]
    const result = resolveFeatureRestrictions(grants, ['sales.orders.view', 'transport.tours.view', 'catalog.products.view'])
    expect(result.perFeature['catalog.products.view']).toEqual({})
    expect(result.intersection).toEqual({ region: ['south'], brand: ['alpha'] })
  })

  it('yields an empty value list for disjoint dimension values', () => {
    const grants = [
      makeGrant({ features: ['sales.*'], restrictions: { region: ['north'] } }),
      makeGrant({ features: ['transport.*'], restrictions: { region: ['south'] } }),
    ]
    expect(resolveFeatureRestrictions(grants, ['sales.orders.view', 'transport.tours.view']).intersection).toEqual({ region: [] })
  })

  it('is empty for no required features', () => {
    expect(resolveFeatureRestrictions(coordinatorGrants, [])).toEqual({ perFeature: {}, intersection: {} })
  })
})

describe('clampFeatureScopeToOwner', () => {
  it('intersects the key scope with the owner scope per feature', () => {
    const features = ['transport.tours.view', 'sales.orders.view']
    const keyScope = resolveFeatureScope([makeGrant({ features: ['*'], organizationIds: null })], features, identityOptions)
    const ownerScope = resolveFeatureScope(coordinatorGrants, features, identityOptions)
    expect(clampFeatureScopeToOwner(keyScope, ownerScope)).toEqual({
      perFeature: { 'transport.tours.view': [NORTH, SOUTH, EAST], 'sales.orders.view': [NORTH] },
      intersection: [NORTH],
    })
  })

  it('never widens the key beyond its own scope', () => {
    const features = ['transport.tours.view']
    const keyScope = resolveFeatureScope([makeGrant({ features: ['transport.*'], organizationIds: [WEST, SOUTH] })], features, identityOptions)
    const ownerScope = resolveFeatureScope(coordinatorGrants, features, identityOptions)
    expect(clampFeatureScopeToOwner(keyScope, ownerScope).intersection).toEqual([SOUTH])
  })

  it('denies features the owner resolution does not list', () => {
    const keyScope = resolveFeatureScope([makeGrant({ features: ['*'] })], ['catalog.products.view'], identityOptions)
    expect(clampFeatureScopeToOwner(keyScope, { perFeature: {}, intersection: null }).intersection).toEqual([])
  })
})

describe('pickAdjustedSelection', () => {
  const allowed = [NORTH, SOUTH, EAST]

  it('keeps a preferred organization that is allowed', () => {
    expect(pickAdjustedSelection({ preferredId: SOUTH, allowedIds: allowed, homeOrgId: NORTH, orderedOrgIds: TREE_ORDER })).toEqual({
      effectiveId: SOUTH,
      adjusted: false,
    })
  })

  it('always keeps the __all__ selection', () => {
    expect(pickAdjustedSelection({ preferredId: ACCESS_SCOPE_ALL, allowedIds: [], homeOrgId: null, orderedOrgIds: [] })).toEqual({
      effectiveId: ACCESS_SCOPE_ALL,
      adjusted: false,
    })
  })

  it('keeps any preferred organization when unrestricted', () => {
    expect(pickAdjustedSelection({ preferredId: WEST, allowedIds: null, homeOrgId: NORTH, orderedOrgIds: TREE_ORDER })).toEqual({
      effectiveId: WEST,
      adjusted: false,
    })
  })

  it('does not adjust a missing preferred selection', () => {
    expect(pickAdjustedSelection({ preferredId: null, allowedIds: [SOUTH], homeOrgId: NORTH, orderedOrgIds: TREE_ORDER })).toEqual({
      effectiveId: null,
      adjusted: false,
    })
  })

  it('adjusts to the home organization, then tree order, then the first allowed id', () => {
    expect(pickAdjustedSelection({ preferredId: WEST, allowedIds: allowed, homeOrgId: NORTH, orderedOrgIds: TREE_ORDER })).toEqual({
      effectiveId: NORTH,
      adjusted: true,
    })
    expect(pickAdjustedSelection({ preferredId: NORTH, allowedIds: [EAST, SOUTH], homeOrgId: NORTH, orderedOrgIds: TREE_ORDER })).toEqual({
      effectiveId: SOUTH,
      adjusted: true,
    })
    expect(pickAdjustedSelection({ preferredId: WEST, allowedIds: [EAST, SOUTH], homeOrgId: null, orderedOrgIds: [] })).toEqual({
      effectiveId: EAST,
      adjusted: true,
    })
  })

  it('returns no selection when nothing is allowed', () => {
    expect(pickAdjustedSelection({ preferredId: NORTH, allowedIds: [], homeOrgId: NORTH, orderedOrgIds: TREE_ORDER })).toEqual({
      effectiveId: null,
      adjusted: true,
    })
  })

  it('moves a coordinator from a sales company to an allowed transport company', () => {
    const transportScope = resolveFeatureScope(
      [employeeGrant, makeGrant({ features: ['transport.*'], organizationIds: [SOUTH, EAST], replacesGeneral: true })],
      ['transport.tours.view'],
      identityOptions,
    ).intersection
    expect(pickAdjustedSelection({ preferredId: NORTH, allowedIds: transportScope, homeOrgId: NORTH, orderedOrgIds: TREE_ORDER })).toEqual({
      effectiveId: SOUTH,
      adjusted: true,
    })
  })
})

describe('grantFingerprint', () => {
  const base = {
    organizationIds: [SOUTH, NORTH],
    featurePatterns: ['b.*', 'a.*'],
    includeDescendants: false,
    replacesGeneral: true,
    restrictions: { region: ['south', 'north'], brand: ['alpha'] },
  }

  it('is stable regardless of order and duplicates', () => {
    expect(grantFingerprint(base)).toBe(
      grantFingerprint({
        ...base,
        organizationIds: [NORTH, SOUTH, NORTH],
        featurePatterns: ['a.*', 'b.*'],
        restrictions: { brand: ['alpha'], region: ['north', 'south'] },
      }),
    )
  })

  it('distinguishes every field and null from empty lists', () => {
    const fingerprint = grantFingerprint(base)
    expect(grantFingerprint({ ...base, organizationIds: null })).not.toBe(grantFingerprint({ ...base, organizationIds: [] }))
    expect(grantFingerprint({ ...base, includeDescendants: true })).not.toBe(fingerprint)
    expect(grantFingerprint({ ...base, replacesGeneral: false })).not.toBe(fingerprint)
    expect(grantFingerprint({ ...base, restrictions: {} })).not.toBe(fingerprint)
  })

  it('does not mutate its inputs', () => {
    const organizationIds = [SOUTH, NORTH]
    grantFingerprint({ ...base, organizationIds })
    expect(organizationIds).toEqual([SOUTH, NORTH])
  })
})

describe('featureFingerprint', () => {
  it('is sorted and de-duplicated', () => {
    expect(featureFingerprint(['sales.orders.view', 'catalog.view', 'sales.orders.view'])).toBe(
      featureFingerprint(['catalog.view', 'sales.orders.view']),
    )
    expect(featureFingerprint(['sales.orders.view'])).not.toBe(featureFingerprint(['sales.orders.edit']))
  })
})

describe('helpers', () => {
  it('detects only unrestricted super admin grants', () => {
    expect(hasUnrestrictedSuperAdminGrant([makeGrant({ isSuperAdmin: true, features: ['*'] })])).toBe(true)
    expect(hasUnrestrictedSuperAdminGrant([makeGrant({ isSuperAdmin: true, features: ['*'], organizationIds: [NORTH] })])).toBe(false)
    expect(hasUnrestrictedSuperAdminGrant(coordinatorGrants)).toBe(false)
  })

  it('collects unique concrete organization ids and skips the all token', () => {
    expect(
      collectGrantOrganizationIds([
        ...coordinatorGrants,
        makeGrant({ organizationIds: [ACCESS_SCOPE_ALL, WEST] }),
        makeGrant({ organizationIds: null }),
      ]),
    ).toEqual([NORTH, SOUTH, EAST, WEST])
  })

  it('normalizes required features', () => {
    expect(normalizeRequiredFeatures([' sales.view ', 'sales.view', '', 7, 'transport.*'])).toEqual(['sales.view', 'transport.*'])
    expect(normalizeRequiredFeatures(null)).toEqual([])
  })
})

describe('user grants that inherit their companies', () => {
  const row = (overrides: Partial<AssemblyGrantRow>): AssemblyGrantRow => ({
    subjectKind: 'role',
    subjectId: 'role-a',
    roleId: null,
    featurePatterns: null,
    organizationIds: null,
    includeDescendants: false,
    replacesGeneral: true,
    restrictions: {},
    ...overrides,
  })
  const userScopes = (roleGrants: AssemblyGrantRow[]) => assembleResolvedGrants({
    userId: 'user-1',
    isHomeTenant: true,
    userAcl: null,
    assignments: [{ roleId: 'role-a' }, { roleId: 'role-b' }],
    roleAcls: ['role-a', 'role-b'].map((roleId) => ({ roleId, isSuperAdmin: false, features: ['sales.*'], organizations: null })),
    grantRows: [
      ...roleGrants,
      row({ subjectKind: 'user', subjectId: 'user-1', includeDescendants: true, replacesGeneral: false, restrictions: { region: ['emea'] } }),
    ],
  }).filter((grant) => grant.origin === 'user').map(({ organizationIds, includeDescendants }) => ({ organizationIds, includeDescendants }))

  it('keep exact company reach exact', () => {
    expect(userScopes([row({ organizationIds: [EAST] }), row({ subjectId: 'role-b', organizationIds: [NORTH] })]))
      .toEqual([{ organizationIds: [EAST, NORTH], includeDescendants: false }])
  })

  it('expand only the companies whose role grant expands', () => {
    expect(userScopes([row({ organizationIds: [EAST] }), row({ subjectId: 'role-b', organizationIds: [NORTH], includeDescendants: true })]))
      .toEqual([{ organizationIds: [NORTH], includeDescendants: true }, { organizationIds: [EAST], includeDescendants: false }])
  })
})
