import { asValue, createContainer } from 'awilix'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { requireSudo } from '../../../lib/sudo-middleware'
import { DELETE, GET, PUT } from '../configs/[id]/route'
import { GET as listConfigsRoute, POST } from '../configs/route'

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
  loadAcl.mockResolvedValueOnce({ isSuperAdmin: true, organizations: null })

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
