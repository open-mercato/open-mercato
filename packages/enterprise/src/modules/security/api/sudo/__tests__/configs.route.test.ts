import { asValue, createContainer } from 'awilix'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { ChallengeMethod, type SudoChallengeConfig } from '../../../data/entities'
import { requireSudo } from '../../../lib/sudo-middleware'
import { attachSudoConfigScopeNames } from '../_shared'
import { DELETE, GET, PUT } from '../configs/[id]/route'
import { POST } from '../configs/route'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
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

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(getAuthFromRequest).mockResolvedValue(auth)
  const container = createContainer()
  container.register({
    commandBus: asValue({ execute }),
    sudoChallengeService: asValue({ getConfigById }),
  })
  jest.mocked(createRequestContainer).mockResolvedValue(container as Awaited<ReturnType<typeof createRequestContainer>>)
})

test.each(cases)('$method checks sudo before dispatching the scoped command', async ({ method, command, run, body, input, result, status }) => {
  const request = new Request(endpoint, { method, body: JSON.stringify(body) })
  execute.mockImplementation(async () => {
    expect(requireSudo).toHaveBeenCalledWith(request, 'security.sudo.manage')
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

test('the item route passes the authenticated scope and keeps missing rows indistinguishable', async () => {
  getConfigById.mockResolvedValueOnce(null)
  const response = await GET(new Request(endpoint), params)

  expect(response.status).toBe(404)
  expect(getConfigById).toHaveBeenCalledWith(id, { tenantId, organizationId: orgId, isSuperAdmin: false })
})

describe('attachSudoConfigScopeNames', () => {
  const foreignTenantId = '44444444-4444-4444-8444-444444444444'
  const foreignOrgId = '55555555-5555-4555-8555-555555555555'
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

  test('scopes Organization lookup by tenant and never exposes a foreign tenant organization name', async () => {
    const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Tenant) {
        return [
          { id: tenantId, name: 'Tenant One' },
          { id: foreignTenantId, name: 'Tenant Two' },
        ]
      }
      if (entity === Organization) {
        const requestedTenants = ((where.tenant as { $in?: string[] } | undefined)?.$in) ?? []
        const allOrgs = [
          { id: orgId, name: 'Own Organization', tenant: { id: tenantId } },
          { id: foreignOrgId, name: 'Secret Foreign Org', tenant: { id: foreignTenantId } },
        ]
        return allOrgs.filter((org) => requestedTenants.includes(org.tenant.id))
      }
      return []
    })
    const container = createContainer()
    container.register({ em: asValue({ find }) })

    // Single-tenant listing containing a legacy cross-tenant row
    const tenantItems = await attachSudoConfigScopeNames(
      container as Awaited<ReturnType<typeof createRequestContainer>>,
      [
        makeConfig({ id: '11111111-1111-4111-8111-111111111111', tenantId, organizationId: orgId }),
        makeConfig({ id: '11111111-1111-4111-8111-111111111112', tenantId, organizationId: foreignOrgId }),
      ],
    )

    expect(find).toHaveBeenCalledWith(Organization, {
      id: { $in: [orgId, foreignOrgId] },
      tenant: { $in: [tenantId] },
      deletedAt: null,
    })
    expect(tenantItems[0]).toMatchObject({ tenantName: 'Tenant One', organizationName: 'Own Organization' })
    expect(tenantItems[1]).toMatchObject({ tenantName: 'Tenant One', organizationName: foreignOrgId })

    // Multi-tenant listing (e.g. superadmin): even when foreignTenantId is in the query,
    // a mismatched (tenantId, foreignOrgId) row must NOT resolve Tenant Two's organization name.
    const multiTenantItems = await attachSudoConfigScopeNames(
      container as Awaited<ReturnType<typeof createRequestContainer>>,
      [
        makeConfig({ id: '11111111-1111-4111-8111-111111111112', tenantId, organizationId: foreignOrgId }),
        makeConfig({ id: '11111111-1111-4111-8111-111111111113', tenantId: foreignTenantId, organizationId: foreignOrgId }),
      ],
    )

    expect(multiTenantItems[0]).toMatchObject({ tenantName: 'Tenant One', organizationName: foreignOrgId })
    expect(multiTenantItems[1]).toMatchObject({ tenantName: 'Tenant Two', organizationName: 'Secret Foreign Org' })
  })
})
