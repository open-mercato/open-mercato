import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { CustomerEntity, CustomerEntityKind } from '../../../data/entities'
import { lockCompanyHierarchy } from '../../companyHierarchy'
import { authorizeContactPointParent, callerFeatureGate, parentKindFeatures } from '../access'
import { loadLockedContactPointParent, lockCompanyHierarchyThenParent, lockContactPointParent, resolveTrustedTenantId } from '../lock'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('../../companyHierarchy', () => ({ lockCompanyHierarchy: jest.fn() }))

const em = {} as EntityManager
const tenantId = 'tenant'
const auth = { sub: 'user', tenantId, orgId: 'home' }
const parent = { kind: 'person' as const, tenantId, organizationId: 'branch' }
const scope = { tenantId, selectedId: 'home', allowedIds: ['home', 'branch'], filterIds: ['home'] }
const denied = { status: 404, body: { error: 'customers.contactPoints.errors.notFound' } }
const checkFeatures = jest.fn(async (_em: EntityManager, _actorId: string, _features: string[]) => true)
const resolve = jest.fn(() => ({ userHasAllFeaturesWithEntityManager: checkFeatures }))
const context = (overrides: Partial<CommandRuntimeContext> = {}): CommandRuntimeContext => ({
  auth, organizationScope: scope, organizationIds: ['home'], selectedOrganizationId: 'home',
  container: { resolve } as unknown as CommandRuntimeContext['container'],
  ...overrides,
})

beforeEach(() => {
  jest.clearAllMocks()
  checkFeatures.mockResolvedValue(true)
})

describe('command parent access', () => {
  it.each(['person', 'company'] as const)('checks both %s grants in the locked parent organization', async (kind) => {
    await authorizeContactPointParent(em, { ...parent, kind }, context())
    const { view, manage } = parentKindFeatures(kind)
    expect(checkFeatures).toHaveBeenCalledTimes(1)
    expect(checkFeatures).toHaveBeenCalledWith(em, auth.sub, [view, manage], { tenantId, organizationId: 'branch' })
  })

  it.each([
    { grants: ['customers.people.view'], allowed: false },
    { grants: ['customers.people.manage'], allowed: false },
    { grants: ['customers.people.view', 'customers.people.manage'], allowed: true },
    { grants: ['customers.people.*'], allowed: true },
    { grants: ['customers.companies.*'], allowed: false },
  ])('applies parent-kind feature policy for $grants', async ({ grants, allowed }) => {
    checkFeatures.mockImplementationOnce(async (_em, _actorId, required) => authorizeFeatures(required, { grantedFeatures: grants }))
    const decision = authorizeContactPointParent(em, parent, context())
    if (allowed) await expect(decision).resolves.toBeUndefined()
    else await expect(decision).rejects.toMatchObject(denied)
  })

  it('resolves a tenant only from authenticated or system scope', () => {
    expect(resolveTrustedTenantId(context())).toBe(tenantId)
    expect(resolveTrustedTenantId(context({ auth: null, systemActor: true }))).toBe(tenantId)
    expect(resolveTrustedTenantId(context({ auth: { ...auth, tenantId: null }, systemActor: true }))).toBeNull()
    expect(resolveTrustedTenantId(context({ auth: null, tenantId }))).toBeNull()
    expect(resolveTrustedTenantId(context({ auth: null, tenantId, organizationScope: null, systemActor: true }))).toBeNull()
  })

  it('gives the same denial for a missing, deleted, unsupported, or foreign-tenant parent', async () => {
    for (const candidate of [null, { ...parent, deletedAt: new Date() }, { ...parent, kind: 'deal' as CustomerEntityKind },
      { ...parent, tenantId: 'foreign' }]) {
      await expect(authorizeContactPointParent(em, candidate, context())).rejects.toMatchObject(denied)
    }
    expect(resolve).not.toHaveBeenCalled()
  })

  it('gives the same denial for an empty, mismatched, or excluded organization scope', async () => {
    for (const organizationScope of [{ ...scope, filterIds: [] }, { ...scope, allowedIds: [] },
      { ...scope, tenantId: 'foreign' }, { ...scope, allowedIds: ['home'] }]) {
      await expect(authorizeContactPointParent(em, parent, context({ organizationScope }))).rejects.toMatchObject(denied)
    }
    await expect(authorizeContactPointParent(em, parent, context({
      auth: { ...auth, isSuperAdmin: true }, organizationScope: { ...scope, allowedIds: [] },
    }))).rejects.toMatchObject(denied)
    expect(checkFeatures).not.toHaveBeenCalled()
  })

  it('requires a current organization without resolved scope even with strict scope disabled', async () => {
    const previous = process.env.OM_ENFORCE_ORG_SCOPE_STRICT
    process.env.OM_ENFORCE_ORG_SCOPE_STRICT = 'off'
    try {
      const current = context({ organizationScope: null, selectedOrganizationId: null, auth: { ...auth, orgId: null } })
      await expect(authorizeContactPointParent(em, parent, current)).rejects.toMatchObject(denied)
      await expect(authorizeContactPointParent(em, parent, { ...current, auth })).rejects.toMatchObject(denied)
      await expect(authorizeContactPointParent(em, parent, {
        ...current, auth: { ...auth, orgId: parent.organizationId }, selectedOrganizationId: 'other',
      })).rejects.toMatchObject(denied)
      await authorizeContactPointParent(em, parent, { ...current, selectedOrganizationId: parent.organizationId })
      await authorizeContactPointParent(em, parent, { ...current, auth: { ...auth, orgId: parent.organizationId } })
      await authorizeContactPointParent(em, parent, { ...current, auth: { ...auth, isSuperAdmin: true } })
    } finally {
      if (previous === undefined) delete process.env.OM_ENFORCE_ORG_SCOPE_STRICT
      else process.env.OM_ENFORCE_ORG_SCOPE_STRICT = previous
    }
  })

  it('exempts only a scoped system actor with no auth from the feature check', async () => {
    const system = context({ auth: null, systemActor: true })
    await authorizeContactPointParent(em, parent, system)
    await expect(authorizeContactPointParent(em, parent, { ...system, organizationScope: null })).rejects.toMatchObject(denied)
    await expect(authorizeContactPointParent(em, parent, {
      ...system, organizationScope: { ...scope, allowedIds: [] },
    })).rejects.toMatchObject(denied)
    expect(resolve).not.toHaveBeenCalled()
    checkFeatures.mockResolvedValue(false)
    await expect(authorizeContactPointParent(em, parent, { ...system, auth })).rejects.toMatchObject(denied)
    expect(checkFeatures).toHaveBeenCalledTimes(1)
  })

  it('collapses missing services, failed checks, and RBAC exceptions to the same 404', async () => {
    resolve.mockImplementationOnce(() => { throw new Error('unregistered') })
    await expect(authorizeContactPointParent(em, parent, context())).rejects.toMatchObject(denied)
    checkFeatures.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(false)
    await expect(authorizeContactPointParent(em, parent, context())).rejects.toMatchObject(denied)
    await expect(authorizeContactPointParent(em, parent, context())).rejects.toMatchObject(denied)
  })
})

describe('caller feature gate', () => {
  const grant = (...features: string[]) => ({
    userHasAllFeatures: jest.fn(async (_user: string, required: string[]) => authorizeFeatures(required, { grantedFeatures: features })),
  })

  it('requires a complete feature pair for one kind and accepts either view grant for reads', async () => {
    const rbac = grant('customers.people.view', 'customers.companies.manage')
    expect(await callerFeatureGate(rbac, auth, 'read', 'org-1')).toBe(true)
    expect(await callerFeatureGate(rbac, auth, 'write', 'org-1')).toBe(false)
    expect(await callerFeatureGate(grant('customers.companies.view', 'customers.companies.manage'), auth, 'write', 'org-1')).toBe(true)
    expect(await callerFeatureGate(grant('customers.companies.view'), auth, 'read', 'org-1')).toBe(true)
    expect(await callerFeatureGate(grant('customers.people.*'), auth, 'write', 'org-1')).toBe(true)
  })

  it('evaluates the features in the organization the caller resolves for feature checks', async () => {
    const rbac = grant('customers.people.view')
    expect(await callerFeatureGate(rbac, auth, 'read', 'org-2')).toBe(true)
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith(auth.sub, ['customers.people.view'], { tenantId: auth.tenantId, organizationId: 'org-2' })
    expect(await callerFeatureGate(rbac, auth, 'read', null)).toBe(true)
    expect(rbac.userHasAllFeatures).toHaveBeenLastCalledWith(auth.sub, ['customers.people.view'], { tenantId: auth.tenantId, organizationId: null })
  })

  it('fails closed without RBAC, an actor, or an available feature decision', async () => {
    const rbac = grant()
    expect(await callerFeatureGate(null, auth, 'read', 'org-1')).toBe(false)
    expect(await callerFeatureGate(rbac, null, 'read', 'org-1')).toBe(false)
    expect(rbac.userHasAllFeatures).not.toHaveBeenCalled()
    rbac.userHasAllFeatures.mockRejectedValue(new Error('unavailable'))
    expect(await callerFeatureGate(rbac, auth, 'read', 'org-1')).toBe(false)
  })
})

describe('parent locks', () => {
  it('locks a live parent by its plain access columns, then refreshes the full record without a second lock', async () => {
    jest.mocked(findOneWithDecryption).mockResolvedValue(null)
    const lock = { tenantId, parentId: 'parent', organizationId: 'branch' }
    await expect(lockContactPointParent(em, lock)).resolves.toBeNull()
    await expect(loadLockedContactPointParent(em, lock)).resolves.toBeNull()
    const where = { id: 'parent', tenantId, organizationId: 'branch', kind: { $in: ['person', 'company'] }, deletedAt: null }
    expect(jest.mocked(findOneWithDecryption).mock.calls).toStrictEqual([
      [em, expect.any(Function), where, {
        fields: ['id', 'tenantId', 'organizationId', 'kind', 'deletedAt'], lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true,
      }, { tenantId, organizationId: 'branch' }],
      [em, expect.any(Function), where, { refresh: true }, { tenantId, organizationId: 'branch' }],
    ])
    expect(lockCompanyHierarchy).not.toHaveBeenCalled()
  })

  it('locks the company hierarchy before locking and refreshing the scoped company', async () => {
    const company = { ...parent, kind: 'company' } as CustomerEntity
    jest.mocked(findOneWithDecryption).mockResolvedValueOnce(company)
    await expect(lockCompanyHierarchyThenParent(em, {
      tenantId, parentId: 'parent', organizationId: parent.organizationId,
    })).resolves.toBe(company)
    expect(lockCompanyHierarchy).toHaveBeenCalledWith(em, { tenantId, organizationId: 'branch' }, expect.any(Function))
    expect(jest.mocked(lockCompanyHierarchy).mock.invocationCallOrder[0])
      .toBeLessThan(jest.mocked(findOneWithDecryption).mock.invocationCallOrder[0])
    expect(findOneWithDecryption).toHaveBeenCalledWith(em, expect.any(Function), {
      id: 'parent', tenantId, organizationId: 'branch', kind: 'company', deletedAt: null,
    }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true }, { tenantId, organizationId: 'branch' })
  })
})
