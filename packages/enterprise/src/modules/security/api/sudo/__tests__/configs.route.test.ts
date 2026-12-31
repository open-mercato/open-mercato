import { asValue, createContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ChallengeMethod, type SudoChallengeConfig } from '../../../data/entities'
import { requireSudo } from '../../../lib/sudo-middleware'
import { attachSudoConfigScopeNames } from '../_shared'
import { DELETE, GET, PUT } from '../configs/[id]/route'
import { GET as listConfigsRoute, POST } from '../configs/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn((em: EntityManager, entity: unknown, where: unknown, options: unknown) =>
    em.find(entity as never, where as never, options as never)),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))
jest.mock('../../../lib/sudo-middleware', () => ({
  requireSudo: jest.fn(),
  isSudoRequiredError: jest.fn(() => false),
}))

const id = '11111111-1111-4111-8111-111111111111'
const tenantId = '22222222-2222-4222-8222-222222222222'
const orgId = '33333333-3333-4333-8333-333333333333'
const otherOrgId = '44444444-4444-4444-8444-444444444444'
const auth = { sub: 'user-1', tenantId, orgId }
const endpoint = 'https://example.test/api/security/sudo/configs'

const params = { params: Promise.resolve({ id }) }
const cases = [
  {
    method: 'POST',
    command: 'security.sudo.config.create',
    run: POST,
    body: { targetIdentifier: 'security.sudo.manage' },
    input: expect.objectContaining({ targetIdentifier: 'security.sudo.manage' }),
    result: { id },
    status: 201,
  },
  {
    method: 'PUT',
    command: 'security.sudo.config.update',
    run: (request: Request) => PUT(request, params),
    body: { isEnabled: false },
    input: { id, data: expect.objectContaining({ isEnabled: false }) },
    result: { ok: true },
    status: 200,
  },
  {
    method: 'DELETE',
    command: 'security.sudo.config.delete',
    run: (request: Request) => DELETE(request, params),
    body: undefined,
    input: { id },
    result: { ok: true },
    status: 200,
  },
] as const

const execute = jest.fn()
const getConfigById = jest.fn()
const listConfigs = jest.fn()
const loadAcl = jest.fn()
const resolveFeatureOrganizationAccess = jest.fn()
const find = jest.fn()

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(findWithDecryption).mockImplementation(((em: EntityManager, entity: unknown, where: unknown, options: unknown) =>
    em.find(entity as never, where as never, options as never)) as typeof findWithDecryption)
  jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
  loadAcl.mockResolvedValue({ isSuperAdmin: false, organizations: null })
  resolveFeatureOrganizationAccess.mockResolvedValue({
    unrestricted: true,
    filterOrganizationIds: (organizations: readonly { id: string }[]) => organizations.map((item) => item.id),
  })
  find.mockResolvedValue([
    { id: orgId, ancestorIds: [] },
    { id: otherOrgId, ancestorIds: [] },
  ])
  listConfigs.mockResolvedValue([])
  const container = createContainer()
  container.register({
    commandBus: asValue({ execute }),
    sudoChallengeService: asValue({ getConfigById, listConfigs }),
    rbacService: asValue({ loadAcl, resolveFeatureOrganizationAccess }),
    em: asValue({ find }),
  })
  jest.mocked(createRequestContainer).mockResolvedValue(container as Awaited<ReturnType<typeof createRequestContainer>>)
})

test.each(cases)('$method checks sudo before dispatching the scoped command', async ({ method, command, run, body, input, result, status }) => {
  const request = new Request(endpoint, { method, body: JSON.stringify(body) })
  execute.mockImplementation(async () => {
    expect(requireSudo).toHaveBeenCalledWith(
      request,
      'security.sudo.manage',
      expect.objectContaining({ auth, request, selectedOrganizationId: orgId, organizationIds: [orgId] }),
    )
    return { result }
  })

  const response = await run(request)

  expect(response.status).toBe(status)
  await expect(response.json()).resolves.toEqual(result)
  expect(execute).toHaveBeenCalledWith(command, {
    input,
    ctx: expect.objectContaining({ auth, request, selectedOrganizationId: orgId, organizationIds: [orgId] }),
  })
})

test.each([
  { state: 'malformed', body: '{', consumed: false },
  { state: 'unreadable', body: JSON.stringify({ targetIdentifier: 'security.sudo.manage' }), consumed: true },
])('rejects a $state create body before dispatch', async ({ body, consumed }) => {
  const request = new Request(endpoint, { method: 'POST', body })
  if (consumed) await request.text()

  const response = await POST(request)

  expect(response.status).toBe(400)
  expect(execute).not.toHaveBeenCalled()
})

test('a rejected sudo check never dispatches the update', async () => {
  const request = new Request(endpoint, { method: 'PUT', body: JSON.stringify({ label: 'New label' }) })
  jest.mocked(requireSudo).mockRejectedValueOnce(new CrudHttpError(403, { error: 'Forbidden' }))

  const response = await PUT(request, params)

  expect(response.status).toBe(403)
  expect(execute).not.toHaveBeenCalled()
})

test('the item route passes the resolved read scope and keeps missing rows indistinguishable', async () => {
  getConfigById.mockResolvedValueOnce(null)
  const response = await GET(new Request(endpoint), params)

  expect(response.status).toBe(404)
  expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith('user-1', ['security.sudo.view'], { tenantId })
  expect(getConfigById).toHaveBeenCalledWith(id, {
    tenantId,
    organizationId: null,
    isSuperAdmin: false,
    allowedOrganizationIds: null,
  })
})

test('list and item GET routes pass per-feature allowedOrganizationIds for an org-restricted admin', async () => {
  resolveFeatureOrganizationAccess.mockResolvedValue({
    unrestricted: false,
    filterOrganizationIds: (organizations: readonly { id: string }[]) =>
      organizations.filter((item) => item.id === orgId).map((item) => item.id),
  })
  getConfigById.mockResolvedValueOnce(null)

  const listResponse = await listConfigsRoute(new Request(endpoint, { method: 'GET' }))
  expect(listResponse.status).toBe(200)
  expect(listConfigs).toHaveBeenCalledWith({
    tenantId,
    organizationId: null,
    isSuperAdmin: false,
    allowedOrganizationIds: [orgId],
  })

  const itemResponse = await GET(new Request(`${endpoint}/${id}`, { method: 'GET' }), params)
  expect(itemResponse.status).toBe(404)
  expect(getConfigById).toHaveBeenCalledWith(id, {
    tenantId,
    organizationId: null,
    isSuperAdmin: false,
    allowedOrganizationIds: [orgId],
  })
})

test('list route skips organization narrowing for a superadmin', async () => {
  loadAcl.mockResolvedValue({ isSuperAdmin: true, organizations: null })

  const listResponse = await listConfigsRoute(new Request(endpoint, { method: 'GET' }))
  expect(listResponse.status).toBe(200)
  expect(resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
  expect(listConfigs).toHaveBeenCalledWith({
    tenantId,
    organizationId: orgId,
    isSuperAdmin: true,
  })
})

test('list and item GET routes fail closed when a non-superadmin has no tenantId', async () => {
  jest.mocked(getAuthFromRequest).mockResolvedValue({ sub: 'user-1', tenantId: null, orgId: null })
  getConfigById.mockResolvedValueOnce(null)

  const listResponse = await listConfigsRoute(new Request(endpoint, { method: 'GET' }))
  expect(listResponse.status).toBe(200)
  expect(resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
  expect(listConfigs).toHaveBeenCalledWith({
    tenantId: null,
    organizationId: null,
    isSuperAdmin: false,
    allowedOrganizationIds: [],
  })

  const itemResponse = await GET(new Request(`${endpoint}/${id}`, { method: 'GET' }), params)
  expect(itemResponse.status).toBe(404)
  expect(getConfigById).toHaveBeenCalledWith(id, {
    tenantId: null,
    organizationId: null,
    isSuperAdmin: false,
    allowedOrganizationIds: [],
  })
})

describe('attachSudoConfigScopeNames', () => {
  const foreignTenantId = '44444444-4444-4444-8444-444444444444'
  const deletedTenantId = '66666666-6666-4666-8666-666666666666'
  const foreignOrgId = '55555555-5555-4555-8555-555555555555'
  const deletedOrgId = '77777777-7777-4777-8777-777777777777'
  const orgOfDeletedTenantId = '88888888-8888-4888-8888-888888888888'
  const whitespaceOrgId = '99999999-9999-4999-8999-999999999999'
  const now = new Date('2026-01-01T00:00:00.000Z')

  function makeConfig(overrides: Partial<SudoChallengeConfig>): SudoChallengeConfig {
    return {
      id,
      tenantId,
      organizationId: orgId,
      label: null,
      targetIdentifier: 'security.sudo.manage',
      isEnabled: true,
      isDeveloperDefault: false,
      ttlSeconds: 300,
      challengeMethod: ChallengeMethod.PASSWORD,
      configuredBy: 'user-1',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      ...overrides,
    } as SudoChallengeConfig
  }

  function makeScopeContainer() {
    const tenantsDb = [
      { id: tenantId, name: '  Tenant One  ', deletedAt: null },
      { id: foreignTenantId, name: 'Tenant Two', deletedAt: null },
      { id: deletedTenantId, name: 'Deleted Tenant', deletedAt: now },
    ]
    const orgsDb = [
      { id: orgId, name: '  Own Organization  ', tenant: { id: tenantId }, deletedAt: null },
      { id: foreignOrgId, name: 'Secret Foreign Org', tenant: foreignTenantId, deletedAt: null },
      { id: deletedOrgId, name: 'Deleted Org', tenant: { id: tenantId }, deletedAt: now },
      { id: orgOfDeletedTenantId, name: 'Org Of Deleted Tenant', tenant: { id: deletedTenantId }, deletedAt: null },
      { id: whitespaceOrgId, name: '   ', tenant: { id: tenantId }, deletedAt: null },
    ]
    const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Tenant) {
        const ids = (where.id as { $in?: string[] } | undefined)?.$in ?? []
        return tenantsDb.filter((tenant) => ids.includes(tenant.id) && ('deletedAt' in where ? tenant.deletedAt === where.deletedAt : true))
      }
      if (entity === Organization) {
        const pairs = (where.$or as Array<{ id: string; tenant: { id: string; deletedAt: null } }> | undefined) ?? []
        return orgsDb.filter((org) => {
          if ('deletedAt' in where && org.deletedAt !== where.deletedAt) return false
          const orgTenantId = typeof org.tenant === 'string' ? org.tenant : org.tenant.id
          const parentTenant = tenantsDb.find((tenant) => tenant.id === orgTenantId)
          return pairs.some((pair) => (
            pair.id === org.id
            && pair.tenant.id === orgTenantId
            && (parentTenant?.deletedAt ?? null) === pair.tenant.deletedAt
          ))
        })
      }
      return []
    })
    const container = createContainer()
    container.register({ em: asValue({ find }) })
    return { container: container as Awaited<ReturnType<typeof createRequestContainer>>, find }
  }

  beforeEach(() => {
    jest.mocked(findWithDecryption).mockImplementation((em, entity, where, options) =>
      em.find(entity as never, where as never, options as never))
  })

  test('uses findWithDecryption with exact tenant-org pairs and never exposes foreign, deleted, or whitespace-only names', async () => {
    const { container, find } = makeScopeContainer()

    const tenantItems = await attachSudoConfigScopeNames(container, [
      makeConfig({ id: '11111111-1111-4111-8111-111111111111', tenantId, organizationId: orgId }),
      makeConfig({ id: '11111111-1111-4111-8111-111111111112', tenantId, organizationId: foreignOrgId }),
      makeConfig({ id: '11111111-1111-4111-8111-111111111113', tenantId, organizationId: deletedOrgId }),
      makeConfig({ id: '11111111-1111-4111-8111-111111111114', tenantId, organizationId: whitespaceOrgId }),
      makeConfig({ id: '11111111-1111-4111-8111-111111111115', tenantId: deletedTenantId, organizationId: orgOfDeletedTenantId }),
    ])

    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      Organization,
      {
        deletedAt: null,
        $or: [
          { id: orgId, tenant: { id: tenantId, deletedAt: null } },
          { id: foreignOrgId, tenant: { id: tenantId, deletedAt: null } },
          { id: deletedOrgId, tenant: { id: tenantId, deletedAt: null } },
          { id: whitespaceOrgId, tenant: { id: tenantId, deletedAt: null } },
          { id: orgOfDeletedTenantId, tenant: { id: deletedTenantId, deletedAt: null } },
        ],
      },
      undefined,
      { tenantId: null, organizationId: null },
    )
    expect(tenantItems[0]).toMatchObject({ tenantName: 'Tenant One', organizationName: 'Own Organization' })
    expect(tenantItems[1]).toMatchObject({ tenantName: 'Tenant One', organizationName: foreignOrgId })
    expect(tenantItems[2]).toMatchObject({ tenantName: 'Tenant One', organizationName: deletedOrgId })
    expect(tenantItems[3]).toMatchObject({ tenantName: 'Tenant One', organizationName: whitespaceOrgId })
    expect(tenantItems[4]).toMatchObject({ tenantName: deletedTenantId, organizationName: orgOfDeletedTenantId })

    // Multi-tenant listing (e.g. superadmin): even when foreignTenantId is present,
    // a mismatched (tenantId, foreignOrgId) row must NOT resolve Tenant Two's organization name.
    const multiTenantItems = await attachSudoConfigScopeNames(container, [
      makeConfig({ id: '11111111-1111-4111-8111-111111111112', tenantId, organizationId: foreignOrgId }),
      makeConfig({ id: '11111111-1111-4111-8111-111111111116', tenantId: foreignTenantId, organizationId: foreignOrgId }),
    ])
    expect(multiTenantItems[0]).toMatchObject({ tenantName: 'Tenant One', organizationName: foreignOrgId })
    expect(multiTenantItems[1]).toMatchObject({ tenantName: 'Tenant Two', organizationName: 'Secret Foreign Org' })
    expect(find).toHaveBeenCalled()
  })

  test('skips Organization query and falls back to organizationId for corrupted rows with null tenantId', async () => {
    const { container, find } = makeScopeContainer()

    const items = await attachSudoConfigScopeNames(container, [
      makeConfig({ id: '11111111-1111-4111-8111-111111111117', tenantId: null, organizationId: foreignOrgId }),
    ])

    expect(find).not.toHaveBeenCalled()
    expect(items[0]).toMatchObject({ tenantName: null, organizationName: foreignOrgId })
  })
})
