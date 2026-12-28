/** @jest-environment node */
import { POST } from '@open-mercato/core/modules/directory/api/tenants/purge/route'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { runTenantHardPurge, TenantHardPurgeError } from '@open-mercato/core/modules/directory/lib/tenantHardPurge'

const OWN_TENANT = '11111111-1111-4111-8111-111111111111'
const TARGET = '22222222-2222-4222-8222-222222222222'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: () => ({}) }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
const runAfterSuccessMock = jest.fn(async () => undefined)
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn(async () => ({ ok: true, runAfterSuccess: runAfterSuccessMock })),
}))
jest.mock('@open-mercato/core/modules/auth/lib/tenantAccess', () => ({ resolveIsSuperAdmin: jest.fn() }))
jest.mock('@open-mercato/core/modules/directory/lib/tenantHardPurge', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/directory/lib/tenantHardPurge')
  return { ...actual, runTenantHardPurge: jest.fn() }
})

const authMock = getAuthFromRequest as jest.MockedFunction<typeof getAuthFromRequest>
const superAdminMock = resolveIsSuperAdmin as jest.MockedFunction<typeof resolveIsSuperAdmin>
const purgeMock = runTenantHardPurge as jest.MockedFunction<typeof runTenantHardPurge>
const ORIGINAL_ENV = { ...process.env }

function request(body: Record<string, unknown>) {
  return new Request('http://localhost/api/directory/tenants/purge', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/directory/tenants/purge', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...ORIGINAL_ENV, OM_TENANT_PURGE_API_ENABLED: 'true' }
    authMock.mockResolvedValue({ sub: 'root', tenantId: OWN_TENANT, orgId: null })
    superAdminMock.mockResolvedValue(true)
    purgeMock.mockResolvedValue({
      tenantId: TARGET, dryRun: true, tables: [], totalRows: 0, externalCleanup: { cacheCleared: false, searchPurgedEntities: 0 },
    })
  })

  afterAll(() => {
    process.env = { ...ORIGINAL_ENV }
  })

  test('is hidden while disabled', async () => {
    process.env.OM_TENANT_PURGE_API_ENABLED = 'false'
    expect((await POST(request({ tenantId: TARGET }))).status).toBe(404)
    expect(purgeMock).not.toHaveBeenCalled()
  })

  test('defaults to a dry run', async () => {
    const res = await POST(request({ tenantId: TARGET }))
    expect(res.status).toBe(200)
    expect(purgeMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ tenantId: TARGET, dryRun: true }))
    expect(runAfterSuccessMock).not.toHaveBeenCalled()
  })

  test('requires super admin', async () => {
    superAdminMock.mockResolvedValue(false)
    expect((await POST(request({ tenantId: TARGET }))).status).toBe(403)
  })

  test('refuses the caller tenant', async () => {
    expect((await POST(request({ tenantId: OWN_TENANT }))).status).toBe(409)
  })

  test('requires confirmation for a real purge', async () => {
    expect((await POST(request({ tenantId: TARGET, dryRun: false }))).status).toBe(422)
    expect(purgeMock).not.toHaveBeenCalled()
    const res = await POST(request({ tenantId: TARGET, dryRun: false, confirm: TARGET }))
    expect(res.status).toBe(200)
    expect(purgeMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ dryRun: false, confirm: TARGET, actorId: 'root' }))
    expect(runAfterSuccessMock).toHaveBeenCalledWith(TARGET)
  })

  test('maps purge refusals to client errors', async () => {
    purgeMock.mockRejectedValueOnce(new TenantHardPurgeError('foreign_key_blocked', '[internal] blocked'))
    expect((await POST(request({ tenantId: TARGET }))).status).toBe(409)
    purgeMock.mockRejectedValueOnce(new TenantHardPurgeError('tenant_not_found', '[internal] missing'))
    expect((await POST(request({ tenantId: TARGET }))).status).toBe(404)
  })
})
