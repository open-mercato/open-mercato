import type { Module } from '../../modules/registry'
import { getModules } from '../../lib/modules/registry'
import {
  applyAclFeatureOverrides,
  resetModuleContractOverridesForTests,
} from '../../modules/overrides'
import {
  authorizeFeatures,
  authorizeFeaturesWithLegacy,
  checkFeatureSetsWithLegacy,
  getRemovedAclFeatureIds,
  isAclFeatureRemoved,
  readLegacyFeatureSets,
  resolveEffectiveFeatures,
} from '../featurePolicy'

jest.mock('../../lib/modules/registry', () => ({
  getModules: jest.fn(),
}))

const mockGetModules = jest.mocked(getModules)

const modules: Module[] = [
  {
    id: 'auth',
    features: [
      { id: 'auth.users.view', title: 'View users', module: 'auth' },
      { id: 'auth.users.manage', title: 'Manage users', module: 'auth' },
    ],
  },
  {
    id: 'dashboards',
    features: [
      { id: 'analytics.view', title: 'View analytics', module: 'dashboards' },
    ],
  },
  {
    id: 'customer_accounts',
    setup: {
      defaultCustomerRoleFeatures: {
        portal_admin: ['portal.*'],
        buyer: ['portal.orders.view', 'portal.account.manage'],
      },
    },
    frontendRoutes: [
      {
        Component: () => null,
        requireCustomerFeatures: ['portal.quotes.view'],
      },
    ],
  },
]

describe('featurePolicy', () => {
  beforeEach(() => {
    mockGetModules.mockReturnValue(modules)
    resetModuleContractOverridesForTests()
  })

  afterEach(() => {
    resetModuleContractOverridesForTests()
    jest.resetAllMocks()
  })

  it('reports exact removals and lets a later replacement restore the feature', () => {
    applyAclFeatureOverrides({
      'auth.users.manage': null,
      'legacy.feature': null,
    })

    expect(getRemovedAclFeatureIds()).toEqual(['auth.users.manage', 'legacy.feature'])
    expect(isAclFeatureRemoved('auth.users.manage')).toBe(true)

    applyAclFeatureOverrides({
      'auth.users.manage': {
        id: 'auth.users.manage',
        title: 'Manage users',
        module: 'auth',
      },
    })

    expect(isAclFeatureRemoved('auth.users.manage')).toBe(false)
    expect(getRemovedAclFeatureIds()).toEqual(['legacy.feature'])
  })

  it.each([
    { grantedFeatures: ['auth.users.manage'], unrestricted: false, siblingAllowed: false },
    { grantedFeatures: ['auth.*'], unrestricted: false, siblingAllowed: true },
    { grantedFeatures: ['*'], unrestricted: false, siblingAllowed: true },
    { grantedFeatures: [], unrestricted: true, siblingAllowed: true },
  ])('denies a removed requirement before grants or unrestricted access', ({
    siblingAllowed,
    ...subject
  }) => {
    applyAclFeatureOverrides({ 'auth.users.manage': null })

    expect(authorizeFeatures(['auth.users.manage'], subject)).toBe(false)
    expect(authorizeFeatures(['auth.users.view'], subject)).toBe(siblingAllowed)
  })

  it('enforces invalid scope before unrestricted access', () => {
    expect(authorizeFeatures(['auth.users.view'], {
      grantedFeatures: ['*'],
      unrestricted: true,
      scopeAllowed: false,
    })).toBe(false)
  })

  it('accepts a complete primary or legacy set without combining partial sets', () => {
    const required = ['auth.users.view', 'auth.users.manage']
    const alternatives = [['auth.view', 'analytics.view'], ['auth.old.read']]
    expect(authorizeFeaturesWithLegacy(required, alternatives, { grantedFeatures: required })).toBe(true)
    for (const grantedFeatures of alternatives) {
      expect(authorizeFeaturesWithLegacy(required, alternatives, { grantedFeatures })).toBe(true)
    }
    expect(authorizeFeaturesWithLegacy(required, alternatives, {
      grantedFeatures: ['auth.users.view', 'auth.view'],
    })).toBe(false)
    expect(authorizeFeatures(required, { grantedFeatures: ['auth.old.read'] })).toBe(false)
    expect(authorizeFeaturesWithLegacy([], undefined, { grantedFeatures: [] })).toBe(true)
  })

  it('applies scope, module enablement and ACL removals to each alternative', () => {
    const required = ['auth.users.manage']
    const alternatives = [['auth.old.read'], ['search.old.read']]
    const subject = { grantedFeatures: ['auth.*'] }
    applyAclFeatureOverrides({ 'auth.users.manage': null })
    expect(authorizeFeaturesWithLegacy(required, alternatives, subject)).toBe(true)
    expect(authorizeFeaturesWithLegacy(required, alternatives, {
      ...subject, scopeAllowed: false, unrestricted: true,
    })).toBe(false)
    applyAclFeatureOverrides({ 'auth.old.read': null })
    expect(authorizeFeaturesWithLegacy(required, alternatives, {
      grantedFeatures: ['*'], unrestricted: true,
    })).toBe(false)
  })

  it('rejects empty or malformed alternatives as a whole', () => {
    expect(readLegacyFeatureSets('auth.view')).toEqual([])
    expect(readLegacyFeatureSets([[], 'auth.view', ['auth.view', null], [' '], ['auth.old.read']]))
      .toEqual([['auth.old.read']])
    expect(authorizeFeaturesWithLegacy(['auth.users.manage'], [[]], { grantedFeatures: [] })).toBe(false)
  })

  it('stops scoped RBAC checks at the first complete grant set', async () => {
    const required = ['auth.users.view', 'auth.users.manage']
    const alternatives = [[], ['auth.view', 'analytics.view'], ['auth.old.read'], ['auth.old.manage']]
    const subject = { grantedFeatures: ['auth.view', 'auth.old.read'] }
    const check = jest.fn(async (features: string[]) => authorizeFeatures(features, subject))
    await expect(checkFeatureSetsWithLegacy(required, alternatives, check)).resolves.toBe(true)
    expect(check.mock.calls.map(([features]) => features)).toEqual([
      required, ['auth.view', 'analytics.view'], ['auth.old.read'],
    ])
  })

  it('authorizes nested wildcards without bypassing scope or feature removals', () => {
    const subject = { grantedFeatures: ['auth.users.*'] }
    expect(authorizeFeatures(['auth.users.manage'], subject)).toBe(true)
    expect(resolveEffectiveFeatures(subject.grantedFeatures)).toEqual(['auth.users.view', 'auth.users.manage'])
    expect(authorizeFeatures(['auth.users.manage'], { ...subject, scopeAllowed: false })).toBe(false)

    applyAclFeatureOverrides({ 'auth.users.manage': null })
    expect(authorizeFeatures(['auth.users.manage'], subject)).toBe(false)
    expect(authorizeFeatures(['auth.users.view'], subject)).toBe(true)
    expect(resolveEffectiveFeatures(subject.grantedFeatures)).toEqual(['auth.users.view'])
  })

  it('maps feature ids of a renamed module on both the requirement and the grant side', () => {
    mockGetModules.mockReturnValue([
      ...modules,
      {
        id: 'ledger_invoices',
        features: [{ id: 'ledger_invoices.settings.manage', title: 'Manage settings', module: 'ledger_invoices' }],
      },
    ])
    expect(authorizeFeatures(['sales_invoices_gl_posting.settings.manage'], {
      grantedFeatures: ['ledger_invoices.settings.manage'],
    })).toBe(true)
    expect(authorizeFeatures(['ledger_invoices.settings.manage'], {
      grantedFeatures: ['sales_invoices_gl_posting.*'],
    })).toBe(true)
    expect(authorizeFeatures(['sales_invoices_gl_posting.settings.manage'], {
      grantedFeatures: ['auth.users.view'],
    })).toBe(false)
    expect(resolveEffectiveFeatures(['sales_invoices_gl_posting.settings.manage'])).toContain('ledger_invoices.settings.manage')
  })

  it('denies requirements owned by disabled modules', () => {
    expect(authorizeFeatures(['search.global'], {
      grantedFeatures: ['*'],
      unrestricted: true,
    })).toBe(false)
  })

  it('expands wildcards into a deterministic concrete set including portal sources', () => {
    expect(resolveEffectiveFeatures(['*'])).toEqual([
      'auth.users.view',
      'auth.users.manage',
      'analytics.view',
      'portal.orders.view',
      'portal.account.manage',
      'portal.quotes.view',
    ])
    expect(resolveEffectiveFeatures(['portal.*'])).toEqual([
      'portal.orders.view',
      'portal.account.manage',
      'portal.quotes.view',
    ])
  })

  it('removes nulled features while preserving siblings and explicit custom grants', () => {
    applyAclFeatureOverrides({
      'auth.users.manage': null,
      'auth.custom.audit': null,
    })

    expect(resolveEffectiveFeatures([
      'auth.*',
      'auth.custom.export',
      'auth.custom.audit',
    ])).toEqual([
      'auth.users.view',
      'auth.custom.export',
    ])
  })

  it('uses declared ownership for off-convention features', () => {
    expect(resolveEffectiveFeatures(['analytics.*'])).toEqual(['analytics.view'])
    expect(authorizeFeatures(['analytics.view'], {
      grantedFeatures: ['analytics.*'],
    })).toBe(true)
  })

  it('fails closed for wildcards when the module registry is unavailable', () => {
    mockGetModules.mockImplementation(() => {
      throw new Error('registry unavailable')
    })
    applyAclFeatureOverrides({ 'legacy.removed': null })

    expect(resolveEffectiveFeatures([
      '*',
      'legacy.*',
      'legacy.explicit',
      'legacy.removed',
      'legacy.explicit',
    ])).toEqual(['legacy.explicit'])
  })
})
