/** @jest-environment node */

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockLoadAcl = jest.fn()
const mockResolveEnvironment = jest.fn()
const mockReadTillioIntegrationState = jest.fn()
const mockReadOperatorsBlob = jest.fn()
const mockResolvePullContext = jest.fn()
const mockDetachOperator = jest.fn()
const mockRunRouteMutationGuards = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    t: (_key: string, fallback?: string) => fallback ?? _key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))
jest.mock('../lib/operators', () => ({
  ...jest.requireActual('../lib/operators'),
  resolveEnvironment: (...args: unknown[]) => mockResolveEnvironment(...args),
  readTillioIntegrationState: (...args: unknown[]) => mockReadTillioIntegrationState(...args),
  detachOperator: (...args: unknown[]) => mockDetachOperator(...args),
}))
jest.mock('../lib/operators-store', () => ({
  ...jest.requireActual('../lib/operators-store'),
  readOperatorsBlob: (...args: unknown[]) => mockReadOperatorsBlob(...args),
}))
jest.mock('../lib/locking', () => ({
  createTillioLock: () => async <T>(fn: () => Promise<T>) => fn(),
  tillioOperatorLockKey: () => 'lock-key',
}))
jest.mock('../lib/pull-job', () => ({
  TILLIO_PULL_JOB_TYPE: 'tillio.calls.pull',
  resolvePullContext: (...args: unknown[]) => mockResolvePullContext(...args),
}))

import { GET as listOperators, POST as attachOperator } from '../api/operators/route'
import { DELETE as deleteOperator } from '../api/operators/[id]/route'
import { GET as getPullStatus, POST as startPull } from '../api/pull/route'

describe('Tillio API org isolation (#13899: home org A, limited role on org B)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockResolveEnvironment.mockResolvedValue(null)
    mockReadTillioIntegrationState.mockResolvedValue({ enabled: false, healthy: false })
    mockReadOperatorsBlob.mockResolvedValue({ operators: [] })
    mockResolvePullContext.mockResolvedValue({ readiness: { blocker: 'integration_disabled' }, environment: null, operator: null })
    mockDetachOperator.mockResolvedValue({ detached: true, revoked: true })
    mockRunRouteMutationGuards.mockResolvedValue({
      ok: true,
      runAfterSuccess: jest.fn(async () => undefined),
    })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-a-limited-to-b',
      tenantId: TENANT_ID,
      orgId: ORG_A,
      roles: ['org-b-tillio'],
      isSuperAdmin: false,
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['tillio.manage', 'integrations.manage'],
      organizations: [ORG_B],
    })
    const em = {
      find: jest.fn(async (Entity: { name?: string }) => {
        if (Entity?.name === 'Organization') {
          return [
            { id: ORG_A, isActive: true, descendantIds: [] },
            { id: ORG_B, isActive: true, descendantIds: [] },
          ]
        }
        return []
      }),
    }
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'rbacService') return { loadAcl: mockLoadAcl }
        if (name === 'integrationCredentialsService') return {}
        throw new Error(`Unexpected dependency: ${name}`)
      },
    })
  })

  it('GET /api/tillio/operators and GET /api/tillio/pull act in org B, never home org A', async () => {
    const opsRes = await listOperators(new Request('http://localhost/api/tillio/operators'))
    expect(opsRes.status).toBe(200)
    expect(mockReadOperatorsBlob).toHaveBeenCalledWith(expect.anything(), {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })

    const pullRes = await getPullStatus(new Request('http://localhost/api/tillio/pull'))
    expect(pullRes.status).toBe(200)
    expect(mockResolvePullContext).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })
  })

  it('mutating routes (POST operators, DELETE operators/[id], POST pull) scope to org B and reject org A with 422', async () => {
    const postOpsRes = await attachOperator(
      new Request('http://localhost/api/tillio/operators', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Cookie: `om_selected_org=${ORG_B}` },
        body: JSON.stringify({ plugin: 'Ringostat', config: { key: 'test-key' } }),
      }),
    )
    expect(postOpsRes.status).toBe(409)
    expect(mockReadTillioIntegrationState).toHaveBeenCalledWith(expect.anything(), {
      tenantId: TENANT_ID,
      organizationId: ORG_B,
    })

    const delOpRes = await deleteOperator(
      new Request('http://localhost/api/tillio/operators/op-1', {
        method: 'DELETE',
        headers: { Cookie: `om_selected_org=${ORG_B}` },
      }),
      { params: Promise.resolve({ id: 'op-1' }) },
    )
    expect(delOpRes.status).toBe(200)
    expect(mockDetachOperator).toHaveBeenCalledWith(
      expect.objectContaining({ scope: { tenantId: TENANT_ID, organizationId: ORG_B } }),
      'op-1',
      expect.anything(),
    )

    const pullPostRes = await startPull(
      new Request('http://localhost/api/tillio/pull', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Cookie: `om_selected_org=${ORG_A}` },
        body: JSON.stringify({ from: '2026-08-01', to: '2026-08-02' }),
      }),
    )
    expect(pullPostRes.status).toBe(422)
    expect(mockResolvePullContext).not.toHaveBeenCalled()
  })

  it('rejects unauthorized home org A selection with 422 + Set-Cookie clear and empty scope with 403', async () => {
    const opsRes = await listOperators(
      new Request('http://localhost/api/tillio/operators', {
        headers: { Cookie: `om_selected_org=${ORG_A}` },
      }),
    )
    expect(opsRes.status).toBe(422)
    expect(opsRes.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(mockReadOperatorsBlob).not.toHaveBeenCalled()

    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['tillio.manage', 'integrations.manage'],
      organizations: [],
    })
    const emptyRes = await listOperators(new Request('http://localhost/api/tillio/operators'))
    expect(emptyRes.status).toBe(403)
    expect(mockReadOperatorsBlob).not.toHaveBeenCalled()
  })

  it('supports superadmin own-tenant fallback and rejects foreign-tenant null org with 400', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    const ownRes = await listOperators(new Request('http://localhost/api/tillio/operators'))
    expect(ownRes.status).toBe(200)
    expect(mockReadOperatorsBlob).toHaveBeenCalledWith(expect.anything(), {
      tenantId: TENANT_ID,
      organizationId: ORG_A,
    })

    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: 'superadmin-1',
      tenantId: FOREIGN_TENANT_ID,
      actorTenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_A,
      roles: ['superadmin'],
      isSuperAdmin: true,
    })
    const foreignRes = await listOperators(new Request('http://localhost/api/tillio/operators'))
    expect(foreignRes.status).toBe(400)
    expect(await foreignRes.json()).toMatchObject({ code: 'organization_scope_required' })
  })
})
