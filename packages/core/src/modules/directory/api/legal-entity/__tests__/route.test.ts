import { GET, PUT } from '../route'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockRunRouteMutationGuards = jest.fn()
const mockEnforceCommandOptimisticLock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-command', () => ({
  enforceCommandOptimisticLock: (...args: unknown[]) => mockEnforceCommandOptimisticLock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

describe('/api/directory/legal-entity route', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  let legalEntityService: { resolve: jest.Mock; save: jest.Mock }
  let rbacService: { loadAcl: jest.Mock }

  beforeEach(() => {
    jest.clearAllMocks()
    legalEntityService = {
      resolve: jest.fn(async ({ scope }: { scope?: { tenantId?: string | null } }) => ({
        identity: scope?.tenantId ? { name: 'Tenant Ltd.' } : { name: 'Instance Inc.' },
        source: scope?.tenantId ? 'tenant' : 'instance',
        updatedAt: '2026-12-10T10:00:00.000Z',
      })),
      save: jest.fn(async ({ scope, identity }: { scope?: { tenantId?: string | null }; identity: unknown }) => ({
        identity,
        source: scope?.tenantId ? 'tenant' : 'instance',
        updatedAt: '2026-12-12T10:00:00.000Z',
      })),
    }
    rbacService = {
      loadAcl: jest.fn(async () => ({ isSuperAdmin: false })),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (key: string) => {
        if (key === 'legalEntityService') return legalEntityService
        if (key === 'rbacService') return rbacService
        throw new Error(`Unexpected key: ${key}`)
      },
    })
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      modifiedPayload: null,
      runAfterSuccess: jest.fn(async () => undefined),
    })
  })

  it('rejects unauthenticated requests with 401', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)
    const res = await GET(new Request('http://localhost/api/directory/legal-entity'))
    expect(res.status).toBe(401)
  })

  it('pins tenant admins to their own tenant and denies scope=instance with 403', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'u1', tenantId, orgId: 'o1', isSuperAdmin: false })
    const res = await GET(new Request('http://localhost/api/directory/legal-entity'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.scope).toBe('tenant')
    expect(body.canManageInstance).toBe(false)
    expect(legalEntityService.resolve).toHaveBeenCalledWith({ scope: { tenantId } })

    const forbidden = await GET(new Request('http://localhost/api/directory/legal-entity?scope=instance'))
    expect(forbidden.status).toBe(403)
  })

  it('allows super administrators to write instance scope', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'sa1', tenantId: null, orgId: null, isSuperAdmin: true })
    rbacService.loadAcl.mockResolvedValueOnce({ isSuperAdmin: true })

    const res = await PUT(
      new Request('http://localhost/api/directory/legal-entity', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Platform Co', email: 'privacy@platform.example', scope: 'instance' }),
      }),
    )

    expect(res.status).toBe(200)
    expect(legalEntityService.save).toHaveBeenCalledWith({
      scope: { tenantId: null },
      identity: { name: 'Platform Co', email: 'privacy@platform.example' },
    })
  })

  it('returns 409 when optimistic lock check fails', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'u1', tenantId, orgId: 'o1', isSuperAdmin: false })
    mockEnforceCommandOptimisticLock.mockImplementationOnce(() => {
      throw new CrudHttpError(409, { error: 'Conflict', code: 'RECORD_CONFLICT' })
    })

    const res = await PUT(
      new Request('http://localhost/api/directory/legal-entity', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Tenant Updated' }),
      }),
    )

    expect(res.status).toBe(409)
    expect(legalEntityService.save).not.toHaveBeenCalled()
  })

  it('returns 422 on schema validation failure', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'u1', tenantId, orgId: 'o1', isSuperAdmin: false })
    const res = await PUT(
      new Request('http://localhost/api/directory/legal-entity', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Acme', email: 'not-an-email' }),
      }),
    )
    expect(res.status).toBe(422)
    expect(legalEntityService.save).not.toHaveBeenCalled()
  })
})
