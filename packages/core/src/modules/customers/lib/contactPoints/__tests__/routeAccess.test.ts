import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { CustomerContactPoint, CustomerEntity } from '../../../data/entities'
import {
  assertTargetLive, buildContactPointCommandContext, requireContactPointFeatureGate, resolveContactPointParent,
  resolveContactPointRequestScope, resolveContactPointTarget,
} from '../access'

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({ resolveFeatureCheckContext: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const em = {} as EntityManager
const auth = { sub: 'user', tenantId: 'tenant', orgId: 'A' }
const parent = { id: 'parent', kind: 'company', tenantId: 'tenant', organizationId: 'B', deletedAt: null }
const target = { id: 'child', entity: { id: 'parent' }, tenantId: 'tenant', organizationId: 'B', deletedAt: new Date(), updatedAt: new Date('2026-10-12T00:00:00.000Z') }
const req = new Request('https://localhost/api/customers/contact-points')
const denied = { status: 404, body: { error: 'customers.contactPoints.errors.notFound' } }
const checkFeatures = jest.fn()
const gateFeatures = jest.fn()
const uncachedFeatures = jest.fn()
const resolve = jest.fn(() => ({ userHasAllFeatures: checkFeatures, userHasAllFeaturesWithEntityManager: uncachedFeatures }))
const container = { resolve } as unknown as AwilixContainer
const gateContainer = { resolve: jest.fn(() => ({ userHasAllFeatures: gateFeatures })) } as unknown as AwilixContainer
const read = jest.mocked(findOneWithDecryption)
const resolveContext = jest.mocked(resolveFeatureCheckContext)
const scope = { tenantId: 'tenant', filterIds: ['A', 'B'], allowedIds: ['A', 'B'], selectedId: 'A' }
const featureContext = (value: typeof scope | Record<string, unknown>, organizationId: string | null = 'A') =>
  resolveContext.mockResolvedValueOnce({ organizationId, scope: value as typeof scope, allowedOrganizationIds: null })
const lookup = { auth, filterIds: scope.filterIds, entityId: parent.id, mode: 'write' as const }
beforeEach(() => {
  jest.clearAllMocks()
  checkFeatures.mockResolvedValue(true)
  gateFeatures.mockResolvedValue(true)
})

it('requires either complete feature pair on writes and either view grant on reads before lookup', async () => {
  const grant = (...features: string[]) => ({
    userHasAllFeatures: jest.fn(async (_user: string, required: string[]) => authorizeFeatures(required, { grantedFeatures: features })),
  })
  for (const grants of [[], ['customers.companies.view'], ['customers.people.manage'], ['customers.people.view', 'customers.companies.manage']]) {
    await expect(requireContactPointFeatureGate(grant(...grants), auth, 'write', 'A')).rejects.toMatchObject({ status: 403 })
  }
  await requireContactPointFeatureGate(grant('customers.*'), auth, 'write', 'A')
  await requireContactPointFeatureGate(grant('customers.people.view'), auth, 'read', 'A')
  await expect(requireContactPointFeatureGate(grant('customers.*'), null, 'read', 'A')).rejects.toMatchObject({ status: 401 })
  expect(read).not.toHaveBeenCalled()
})

it('keeps the resolved filter and original request on the command while allowing a record in another visible organization', async () => {
  featureContext(scope)
  expect(await resolveContactPointRequestScope(gateContainer, auth, req, 'write')).toEqual({ scope, filterIds: scope.filterIds })
  expect(resolveContext).toHaveBeenCalledWith({ auth, container: gateContainer, request: req })
  expect(gateFeatures).toHaveBeenCalledWith(auth.sub, ['customers.people.view', 'customers.people.manage'], { tenantId: 'tenant', organizationId: 'A' })
  expect(buildContactPointCommandContext(req, auth, container, scope)).toEqual({
    request: req, container, auth, selectedOrganizationId: 'A', organizationIds: ['A', 'B'], organizationScope: scope,
  })
  read.mockResolvedValueOnce(parent).mockResolvedValueOnce(parent)
  expect(await resolveContactPointParent(em, container, lookup)).toBe(parent)
  expect(read.mock.calls[0]).toEqual([em, CustomerEntity, expect.objectContaining({
    tenantId: 'tenant', organizationId: { $in: ['A', 'B'] }, id: parent.id, deletedAt: null,
  }), { fields: ['id', 'tenantId', 'organizationId', 'kind', 'deletedAt'] }, { tenantId: 'tenant', organizationId: null }])
  expect(checkFeatures).toHaveBeenCalledWith(auth.sub, ['customers.companies.view', 'customers.companies.manage'], {
    tenantId: 'tenant', organizationId: 'B',
  })
  expect(uncachedFeatures).not.toHaveBeenCalled()
  expect(read.mock.calls[1]).toEqual([em, CustomerEntity, { tenantId: 'tenant', organizationId: 'B', id: parent.id, kind: 'company', deletedAt: null },
    expect.objectContaining({ refresh: true }), { tenantId: 'tenant', organizationId: 'B' }])
  expect(checkFeatures.mock.invocationCallOrder[0]).toBeLessThan(read.mock.invocationCallOrder[1])
})

it('permits a tenant-wide scope and restricts a single selected organization', async () => {
  featureContext({ ...scope, filterIds: null, allowedIds: null })
  expect((await resolveContactPointRequestScope(gateContainer, auth, req, 'read')).filterIds).toBeNull()
  read.mockResolvedValueOnce(parent).mockResolvedValueOnce(parent)
  await resolveContactPointParent(em, container, { ...lookup, filterIds: null, mode: 'read' })
  expect(read.mock.calls[0][2]).not.toHaveProperty('organizationId')
  expect(checkFeatures).toHaveBeenCalledWith(auth.sub, ['customers.companies.view'], { tenantId: 'tenant', organizationId: 'B' })
  read.mockResolvedValueOnce(parent)
  await expect(resolveContactPointParent(em, container, { ...lookup, filterIds: ['A'] })).rejects.toMatchObject(denied)
})

it('denies both explicitly empty scopes and a foreign tenant before any record lookup', async () => {
  for (const value of [{ ...scope, filterIds: [] }, { ...scope, allowedIds: [] }, { ...scope, tenantId: 'foreign' }]) {
    featureContext(value)
    await expect(resolveContactPointRequestScope(gateContainer, auth, req, 'read')).rejects.toMatchObject(denied)
  }
  await expect(resolveContactPointParent(em, container, { ...lookup, filterIds: [] })).rejects.toMatchObject(denied)
  expect(read).not.toHaveBeenCalled()
})

it('checks features in the organization resolved for feature checks, before the scope decides 404', async () => {
  featureContext({ ...scope, filterIds: ['B'], allowedIds: ['B'], selectedId: null }, 'B')
  expect((await resolveContactPointRequestScope(gateContainer, auth, req, 'read')).filterIds).toEqual(['B'])
  expect(gateFeatures).toHaveBeenCalledWith(auth.sub, ['customers.people.view'], { tenantId: 'tenant', organizationId: 'B' })
  gateFeatures.mockResolvedValue(false)
  featureContext({ ...scope, filterIds: [], allowedIds: [] }, null)
  await expect(resolveContactPointRequestScope(gateContainer, auth, req, 'read')).rejects.toMatchObject({ status: 403 })
  expect(read).not.toHaveBeenCalled()
})

it.each(['read', 'write'] as const)('returns the same 404 for every missing, inaccessible or unsupported parent on %s', async mode => {
  for (const row of [null, { ...parent, tenantId: 'foreign' }, { ...parent, organizationId: 'C' }, { ...parent, deletedAt: new Date() },
    { ...parent, id: 'other' }, { ...parent, kind: 'deal' }]) {
    read.mockResolvedValueOnce(row)
    await expect(resolveContactPointParent(em, container, { ...lookup, mode })).rejects.toMatchObject(denied)
  }
  expect(checkFeatures).not.toHaveBeenCalled()
  checkFeatures.mockResolvedValueOnce(false)
  read.mockResolvedValueOnce(parent)
  await expect(resolveContactPointParent(em, container, { ...lookup, mode })).rejects.toMatchObject(denied)
  expect(read).toHaveBeenCalledTimes(7)
  for (const projected of [null, { ...parent, organizationId: 'A' }]) {
    read.mockResolvedValueOnce(parent).mockResolvedValueOnce(projected)
    await expect(resolveContactPointParent(em, container, { ...lookup, mode })).rejects.toMatchObject(denied)
  }
})

it('authorizes a child through its actual parent, including tombstones, inside tenant and organization predicates', async () => {
  const childLookup = { ...lookup, id: target.id }
  read.mockResolvedValueOnce(target).mockResolvedValueOnce(parent).mockResolvedValueOnce(parent)
  await expect(resolveContactPointTarget(em, container, childLookup)).resolves.toEqual({ target, parent })
  expect(read.mock.calls[0]).toEqual([em, CustomerContactPoint, {
    id: target.id, tenantId: 'tenant', organizationId: { $in: ['A', 'B'] },
  }, expect.anything(), { tenantId: 'tenant', organizationId: null }])
  for (const row of [null, { ...target, organizationId: 'C' }, { ...target, tenantId: 'other' }]) {
    read.mockResolvedValueOnce(row)
    await expect(resolveContactPointTarget(em, container, childLookup)).rejects.toMatchObject(denied)
  }
  read.mockResolvedValueOnce(target).mockResolvedValueOnce({ ...parent, organizationId: 'A' }).mockResolvedValueOnce({ ...parent, organizationId: 'A' })
  await expect(resolveContactPointTarget(em, container, childLookup)).rejects.toMatchObject(denied)
  read.mockResolvedValueOnce(target).mockResolvedValueOnce(null)
  await expect(resolveContactPointTarget(em, container, childLookup)).rejects.toMatchObject(denied)
})

it('reports a gone child as a conflict only with an applicable client version', async () => {
  const withVersion = (version: string) => new Request(req.url, { headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: version } })
  const saved = process.env.OM_OPTIMISTIC_LOCK
  try {
    process.env.OM_OPTIMISTIC_LOCK = 'all'
    await assertTargetLive({ id: target.id, deletedAt: null, updatedAt: target.updatedAt }, req)
    for (const request of [req, withVersion('invalid'), withVersion('1970-01-01T00:00:00.000Z')]) {
      await expect(assertTargetLive(target, request)).rejects.toMatchObject(denied)
    }
    const request = withVersion('2026-10-10T00:00:00.000Z')
    await expect(assertTargetLive(target, request)).rejects.toMatchObject({ status: 409, body: {
      code: 'optimistic_lock_conflict', expectedUpdatedAt: '2026-10-10T00:00:00.000Z', currentUpdatedAt: target.updatedAt.toISOString(),
    } })
    process.env.OM_OPTIMISTIC_LOCK = 'customers.person'
    await expect(assertTargetLive(target, request)).rejects.toMatchObject(denied)
  } finally {
    if (saved === undefined) delete process.env.OM_OPTIMISTIC_LOCK
    else process.env.OM_OPTIMISTIC_LOCK = saved
  }
})
