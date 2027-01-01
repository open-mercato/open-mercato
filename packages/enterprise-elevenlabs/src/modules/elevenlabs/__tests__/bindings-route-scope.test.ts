import type { AwilixContainer } from 'awilix'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockResolveOrganizationScopeForRequest = jest.fn()
const mockIsSelectionRejectedByFeatureScope = jest.fn((_scope?: unknown) => false)
const mockIsEnterpriseEnabled = jest.fn(() => true)
const mockIsIntegrationEnabled = jest.fn(async () => true)
const mockFindAndCountWithDecryption = jest.fn(async () => [[], 0])
const mockFindOneWithDecryption = jest.fn(async () => null)
const mockCommandExecute = jest.fn(async () => ({ result: { bindingId: '55555555-5555-4555-8555-555555555555' } }))
const mockRunRouteMutationGuards = jest.fn(async () => ({ ok: true, runAfterSuccess: async () => undefined }))

let capturedCrudOptions: Record<string, unknown> | null = null
const mockCrudPost = jest.fn(async () => Response.json({ id: '55555555-5555-4555-8555-555555555555' }, { status: 201 }))
const mockCrudPut = jest.fn(async () => Response.json({ ok: true }))
const mockCrudDelete = jest.fn(async () => Response.json({ ok: true }))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrganizationScopeForRequest(...args),
  isSelectionRejectedByFeatureScope: (...args: unknown[]) => mockIsSelectionRejectedByFeatureScope(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findAndCountWithDecryption: (...args: unknown[]) => mockFindAndCountWithDecryption(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: jest.fn(async () => []),
}))

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: (...args: unknown[]) => mockRunRouteMutationGuards(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: (options: Record<string, unknown>) => {
    capturedCrudOptions = options
    return {
      POST: (...args: unknown[]) => mockCrudPost(...args),
      PUT: (...args: unknown[]) => mockCrudPut(...args),
      DELETE: (...args: unknown[]) => mockCrudDelete(...args),
    }
  },
}))

jest.mock('../lib/enterprise', () => ({
  isElevenLabsEnterpriseEnabled: () => mockIsEnterpriseEnabled(),
}))

jest.mock('@open-mercato/enterprise/modules/agent_orchestrator/lib/runtime/agentRunHttp', () => ({
  agentRunErrorResponse: jest.fn(() => Response.json({ error: 'run failed' }, { status: 500 })),
}))

import { GET as getBindings, POST as postBindings, PUT as putBindings, DELETE as deleteBindings } from '../api/bindings/route'
import { POST as postProvisionTools } from '../api/bindings/[id]/provision-tools/route'
import { POST as postStartConversation } from '../api/conversations/start/route'
import { GET as getStatus } from '../api/status/route'

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const BINDING_ID = '44444444-4444-4444-8444-444444444444'

function makeContainer(): AwilixContainer {
  const em = { fork: () => em }
  const services: Record<string, unknown> = {
    integrationStateService: { isEnabled: mockIsIntegrationEnabled },
    em,
    integrationCredentialsService: { getRaw: jest.fn(async () => null) },
    elevenLabsClientFactory: jest.fn(),
    commandBus: { execute: mockCommandExecute },
  }
  return {
    resolve: (name: string) => services[name],
  } as unknown as AwilixContainer
}

function makeReq(method: string, url: string, options: { cookie?: string; body?: unknown } = {}): Request {
  const headers = new Headers()
  if (options.cookie) headers.set('cookie', options.cookie)
  if (options.body !== undefined) headers.set('content-type', 'application/json')
  return new Request(url, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockIsEnterpriseEnabled.mockReturnValue(true)
  mockIsIntegrationEnabled.mockResolvedValue(true)
  mockIsSelectionRejectedByFeatureScope.mockReturnValue(false)
  mockCreateRequestContainer.mockResolvedValue(makeContainer())
  mockFindAndCountWithDecryption.mockResolvedValue([[], 0])
  mockFindOneWithDecryption.mockResolvedValue(null)
})

describe('ElevenLabs staff routes — authorized org scope enforcement', () => {
  it('GET /api/elevenlabs/bindings queries the authorized selected org (orgB), never home orgA', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT, orgId: ORG_A })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT,
    } satisfies OrganizationScope)

    const res = await getBindings(makeReq('GET', 'https://om.example.com/api/elevenlabs/bindings', { cookie: `om_selected_org=${ORG_B}` }))
    expect(res.status).toBe(200)
    expect(mockFindAndCountWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT, organizationId: ORG_B, deletedAt: null }),
      expect.anything(),
      { tenantId: TENANT, organizationId: ORG_B },
    )
  })

  it('api/bindings makeCrudRoute mapInput uses authorized orgB and rejects raw auth.orgId fallback or body orgA mismatch', async () => {
    const actions = (capturedCrudOptions as {
      actions: {
        create: { mapInput: (args: { parsed: Record<string, unknown>; raw: unknown; ctx: unknown }) => Promise<Record<string, unknown>> }
        update: { mapInput: (args: { parsed: Record<string, unknown>; raw: unknown; ctx: unknown }) => Promise<Record<string, unknown>> }
        delete: { mapInput: (args: { raw: unknown; ctx: unknown }) => Promise<Record<string, unknown>> }
      }
    }).actions

    const validCtx = {
      container: makeContainer(),
      auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG_A },
      organizationScope: { selectedId: ORG_B, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT },
      selectedOrganizationId: ORG_B,
      organizationIds: [ORG_B],
      request: makeReq('POST', 'https://om.example.com/api/elevenlabs/bindings', { cookie: `om_selected_org=${ORG_B}` }),
    }

    const mapped = await actions.create.mapInput({
      parsed: { key: 'voice-b', name: 'Voice B', remoteAgentId: 'agent_1' },
      raw: { key: 'voice-b', name: 'Voice B', remoteAgentId: 'agent_1' },
      ctx: validCtx,
    })
    expect(mapped).toMatchObject({ tenantId: TENANT, organizationId: ORG_B })

    await expect(
      actions.create.mapInput({
        parsed: { key: 'voice-b', organizationId: ORG_A },
        raw: { key: 'voice-b', organizationId: ORG_A },
        ctx: validCtx,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      actions.update.mapInput({
        parsed: { id: BINDING_ID, organizationId: ORG_A },
        raw: { id: BINDING_ID, organizationId: ORG_A },
        ctx: validCtx,
      }),
    ).rejects.toMatchObject({ status: 403 })

    await expect(
      actions.delete.mapInput({
        raw: { body: {}, query: { id: BINDING_ID, organizationId: ORG_A } },
        ctx: validCtx,
      }),
    ).rejects.toMatchObject({ status: 403 })

    const fallbackCtx = {
      ...validCtx,
      organizationScope: { selectedId: null, filterIds: [ORG_B], allowedIds: [ORG_B], tenantId: TENANT },
      selectedOrganizationId: null,
    }
    await expect(
      actions.create.mapInput({
        parsed: { key: 'voice-b' },
        raw: { key: 'voice-b' },
        ctx: fallbackCtx,
      }),
    ).rejects.toMatchObject({ status: 400, body: { code: 'organization_scope_required' } })
  })

  it('POST/PUT/DELETE /api/elevenlabs/bindings block __all__ and stale selections before hitting crud handler', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'sa-1', tenantId: TENANT, orgId: ORG_A, isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT,
    })

    for (const [method, handler] of [
      ['POST', postBindings],
      ['PUT', putBindings],
      ['DELETE', deleteBindings],
    ] as const) {
      const res = await handler(makeReq(method, 'https://om.example.com/api/elevenlabs/bindings', { cookie: 'om_selected_org=__all__' }))
      expect(res.status).toBe(400)
      await expect(res.json()).resolves.toMatchObject({ code: 'organization_scope_required' })
    }
    expect(mockCrudPost).not.toHaveBeenCalled()
    expect(mockCrudPut).not.toHaveBeenCalled()
    expect(mockCrudDelete).not.toHaveBeenCalled()
  })

  it('POST /api/elevenlabs/bindings/[id]/provision-tools rejects explicit body organizationId mismatch with 403', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT, orgId: ORG_A })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT,
    })

    const res = await postProvisionTools(
      makeReq('POST', `https://om.example.com/api/elevenlabs/bindings/${BINDING_ID}/provision-tools`, {
        cookie: `om_selected_org=${ORG_B}`,
        body: { dryRun: true, organizationId: ORG_A },
      }),
      { params: { id: BINDING_ID } },
    )
    expect(res.status).toBe(403)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('POST /api/elevenlabs/conversations/start rejects explicit body organizationId mismatch with 403', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT, orgId: ORG_A })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: ORG_B,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT,
    })

    const res = await postStartConversation(
      makeReq('POST', 'https://om.example.com/api/elevenlabs/conversations/start', {
        cookie: `om_selected_org=${ORG_B}`,
        body: { bindingId: BINDING_ID, organizationId: ORG_A },
      }),
    )
    expect(res.status).toBe(403)
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
  })

  it('GET /api/elevenlabs/status returns 422 + clears om_selected_org cookie on stale selection', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'user-1', tenantId: TENANT, orgId: ORG_A })
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [ORG_B],
      allowedIds: [ORG_B],
      tenantId: TENANT,
      selectionRejected: true,
    })

    const res = await getStatus(makeReq('GET', 'https://om.example.com/api/elevenlabs/status', { cookie: 'om_selected_org=stale-id' }))
    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(res.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('POST/PUT/DELETE /api/elevenlabs/bindings forward resolved superadmin default org cookie when request has no om_selected_org cookie', async () => {
    mockGetAuthFromRequest.mockResolvedValue({ sub: 'sa-1', tenantId: TENANT, orgId: ORG_A, isSuperAdmin: true })
    mockResolveOrganizationScopeForRequest
      .mockResolvedValueOnce({ selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT })
      .mockResolvedValueOnce({ selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null, tenantId: TENANT })

    const putReq = makeReq('PUT', 'https://om.example.com/api/elevenlabs/bindings', {
      body: { id: BINDING_ID, name: 'Renamed' },
    })
    const putRes = await putBindings(putReq)
    expect(putRes.status).toBe(200)
    expect(mockCrudPut).toHaveBeenCalledTimes(1)
    const forwardedPut = (mockCrudPut.mock.calls[0] as unknown as [Request])[0]
    expect(forwardedPut.headers.get('cookie')).toContain(`om_selected_org=${ORG_A}`)
    await expect(forwardedPut.json()).resolves.toEqual({ id: BINDING_ID, name: 'Renamed' })

    mockResolveOrganizationScopeForRequest
      .mockResolvedValueOnce({ selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT })
      .mockResolvedValueOnce({ selectedId: ORG_A, filterIds: [ORG_A], allowedIds: null, tenantId: TENANT })

    const delRes = await deleteBindings(
      makeReq('DELETE', `https://om.example.com/api/elevenlabs/bindings?id=${BINDING_ID}`, {
        cookie: 'om_selected_org=; session=abc',
      }),
    )
    expect(delRes.status).toBe(200)
    expect(mockCrudDelete).toHaveBeenCalledTimes(1)
    const forwardedDel = (mockCrudDelete.mock.calls[0] as unknown as [Request])[0]
    expect(forwardedDel.headers.get('cookie')).toBe(`session=abc; om_selected_org=${ORG_A}`)
  })
})
