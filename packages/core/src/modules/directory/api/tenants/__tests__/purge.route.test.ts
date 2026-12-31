/** @jest-environment node */
import { NextResponse } from 'next/server'
import { POST } from '@open-mercato/core/modules/directory/api/tenants/purge/route'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { runRouteMutationGuards } from '@open-mercato/shared/lib/crud/route-mutation-guard'
import { enforceIpRateLimit } from '@open-mercato/shared/lib/ratelimit/helpers'
import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { runTenantHardPurge, TenantHardPurgeError } from '@open-mercato/core/modules/directory/lib/tenantHardPurge'

const OWN_TENANT = '11111111-1111-4111-8111-111111111111'
const TARGET = '22222222-2222-4222-8222-222222222222'
const THIRD_TENANT = '33333333-3333-4333-8333-333333333333'

const rbacMock = { loadAcl: jest.fn() }
const actionLogMock = { log: jest.fn(async () => undefined) }
jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: jest.fn() }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (name: string) => {
      if (name === 'rbacService') return rbacMock
      if (name === 'actionLogService') return actionLogMock
      return {}
    },
  }),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))
jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  enforceIpRateLimit: jest.fn(async () => null),
  getClientIp: jest.fn(() => '203.0.113.9'),
  RATE_LIMIT_FALLBACK_KEY: 'global',
  rateLimitErrorSchema: { _def: {} },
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
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: true, features: ['directory.tenants.purge'] })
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

  test('refuses the caller tenant and actor home tenant when switched', async () => {
    expect((await POST(request({ tenantId: OWN_TENANT }))).status).toBe(409)
    authMock.mockResolvedValue({ sub: 'root', tenantId: THIRD_TENANT, actorTenantId: OWN_TENANT, orgId: null })
    expect((await POST(request({ tenantId: OWN_TENANT }))).status).toBe(409)
    expect((await POST(request({ tenantId: THIRD_TENANT }))).status).toBe(409)
    const okRes = await POST(request({ tenantId: TARGET, dryRun: false, confirm: TARGET }))
    expect(okRes.status).toBe(200)
    expect(runRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      auth: expect.objectContaining({ tenantId: OWN_TENANT }),
    }))
  })

  test('refuses API keys that lack an explicit directory.tenants.purge grant', async () => {
    authMock.mockResolvedValue({ sub: 'api_key:1', isApiKey: true, tenantId: OWN_TENANT, orgId: null })
    rbacMock.loadAcl.mockResolvedValue({ isSuperAdmin: true, features: ['*'] })
    expect((await POST(request({ tenantId: TARGET }))).status).toBe(403)
  })

  test('requires confirmation for a real purge', async () => {
    expect((await POST(request({ tenantId: TARGET, dryRun: false }))).status).toBe(422)
    expect(purgeMock).not.toHaveBeenCalled()
    const res = await POST(request({ tenantId: TARGET, dryRun: false, confirm: TARGET }))
    expect(res.status).toBe(200)
    expect(purgeMock).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ dryRun: false, confirm: TARGET, actorId: 'root' }))
    expect(runAfterSuccessMock).toHaveBeenCalledWith(TARGET)
  })

  test('maps purge refusals and interlock conflicts to client errors', async () => {
    purgeMock.mockRejectedValueOnce(new TenantHardPurgeError('foreign_key_blocked', '[internal] blocked'))
    expect((await POST(request({ tenantId: TARGET }))).status).toBe(409)
    purgeMock.mockRejectedValueOnce(new TenantHardPurgeError('tenant_not_found', '[internal] missing'))
    expect((await POST(request({ tenantId: TARGET }))).status).toBe(404)
    purgeMock.mockRejectedValueOnce(new CrudHttpError(409, { error: 'Privacy purge active' }))
    expect((await POST(request({ tenantId: TARGET }))).status).toBe(409)
  })

  test('passes a direct-mode fallback rate-limit key, telemetry metadata, and returns no-store on 429', async () => {
    const rateLimitMock = enforceIpRateLimit as jest.MockedFunction<typeof enforceIpRateLimit>
    rateLimitMock.mockResolvedValueOnce(NextResponse.json({ error: 'Too many requests' }, { status: 429 }))
    const res = await POST(request({ tenantId: TARGET }))
    expect(res.status).toBe(429)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const options = rateLimitMock.mock.calls[0]?.[2]
    expect(options).toMatchObject({
      failClosed: true,
      telemetryModule: 'directory',
      telemetryCode: 'directory.tenant_purge_rate_limit_failed',
    })
    expect(typeof options?.key).toBe('function')
    const resolveKey = options?.key as (clientIp: string | null) => string | null
    expect(resolveKey(null)).toBe('actor:root')
    expect(resolveKey('203.0.113.5')).toBe('203.0.113.5')
  })

  test('sets Cache-Control: no-store on blocked mutation guard responses', async () => {
    const guardMock = runRouteMutationGuards as jest.MockedFunction<typeof runRouteMutationGuards>
    guardMock.mockResolvedValueOnce({
      ok: false,
      response: NextResponse.json({ error: 'Blocked by guard' }, { status: 422 }),
    } as never)
    const res = await POST(request({ tenantId: TARGET, dryRun: false, confirm: TARGET }))
    expect(res.status).toBe(422)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(purgeMock).not.toHaveBeenCalled()
  })

  test('writes a best-effort durable action log entry on real purges and skips it on dry runs', async () => {
    await POST(request({ tenantId: TARGET }))
    expect(actionLogMock.log).not.toHaveBeenCalled()

    const res = await POST(request({ tenantId: TARGET, dryRun: false, confirm: TARGET }))
    expect(res.status).toBe(200)
    expect(actionLogMock.log).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: OWN_TENANT,
      actorUserId: 'root',
      commandId: 'directory.tenants.purge',
      resourceKind: 'directory.tenant',
      resourceId: TARGET,
      context: expect.objectContaining({
        targetTenantId: TARGET,
        actorId: 'root',
        clientIp: '203.0.113.9',
      }),
    }))

    actionLogMock.log.mockRejectedValueOnce(new Error('audit db busy'))
    const okDespiteAuditError = await POST(request({ tenantId: TARGET, dryRun: false, confirm: TARGET }))
    expect(okDespiteAuditError.status).toBe(200)
  })
})
