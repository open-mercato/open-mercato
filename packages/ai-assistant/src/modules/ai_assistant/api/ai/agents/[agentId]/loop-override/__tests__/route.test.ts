const resolveAuthorizedOrganizationIdMock = jest.fn(async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null)

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) =>
    resolveAuthorizedOrganizationIdMock(...(args as [{ auth: { orgId?: string } }])),
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getAgent } from '../../../../../../lib/agent-registry'
import { reportAiAssistantError } from '../../../../../../lib/report-ai-assistant-error'
import { DELETE, GET, PUT } from '../route'

const getExact = jest.fn()
const upsertDefault = jest.fn()
const resolveFeatureOrganizationAccess = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server')
jest.mock('@open-mercato/shared/lib/di/container')
jest.mock('../../../../../../lib/agent-registry', () => ({
  getAgent: jest.fn(),
  loadAgentRegistry: jest.fn(),
}))
jest.mock('../../../../../../lib/report-ai-assistant-error')
jest.mock('../../../../../../data/repositories/AiAgentRuntimeOverrideRepository', () => ({
  ...jest.requireActual('../../../../../../data/repositories/AiAgentRuntimeOverrideRepository'),
  AiAgentRuntimeOverrideRepository: jest.fn().mockImplementation(() => ({ getExact, upsertDefault })),
}))

beforeEach(() => {
  jest.clearAllMocks()
  resolveAuthorizedOrganizationIdMock.mockImplementation(
    async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
  )
  resolveFeatureOrganizationAccess.mockResolvedValue({
    unrestricted: true,
    filterOrganizationIds: () => [],
  })
  jest.mocked(getAuthFromRequest).mockResolvedValue({
    sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1',
  } as NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>)
  jest.mocked(createRequestContainer).mockResolvedValue({
    resolve: () => ({
      loadAcl: async () => ({ features: [], isSuperAdmin: true }),
      resolveFeatureOrganizationAccess,
    }),
  } as unknown as Awaited<ReturnType<typeof createRequestContainer>>)
  jest.mocked(getAgent).mockReturnValue({
    id: 'catalog.assistant',
    moduleId: 'catalog',
    label: 'Catalog assistant',
    description: 'Test agent',
    systemPrompt: 'Test prompt',
    allowedTools: [],
  })
})

it.each([
  ['PUT', PUT],
  ['DELETE', DELETE],
] as const)('returns 403 on %s when caller is restricted to a subset of organizations', async (method, handler) => {
  resolveFeatureOrganizationAccess.mockResolvedValueOnce({
    unrestricted: false,
    filterOrganizationIds: () => ['org-1'],
  })

  const request = new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/loop-override', {
    method,
    body: method === 'PUT' ? JSON.stringify({ loopDisabled: true }) : undefined,
  })
  const response = await handler(request as Parameters<typeof handler>[0], {
    params: Promise.resolve({ agentId: 'catalog.assistant' }),
  })

  expect(response.status).toBe(403)
  expect(upsertDefault).not.toHaveBeenCalled()
  expect(getExact).not.toHaveBeenCalled()
})

it('propagates CrudHttpError from organization scope resolution on GET/PUT/DELETE', async () => {
  resolveAuthorizedOrganizationIdMock.mockRejectedValueOnce(
    new CrudHttpError(
      422,
      { error: 'Invalid organization', code: 'organization_selection_invalid' },
      { headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' } },
    ),
  )

  const request = new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/loop-override', {
    method: 'GET',
  })
  const response = await GET(request as Parameters<typeof GET>[0], {
    params: Promise.resolve({ agentId: 'catalog.assistant' }),
  })

  expect(response.status).toBe(422)
  expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
  expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
})

it('reports unexpected RBAC errors during tenant-wide write check as generic 500', async () => {
  const failure = new Error('Transient RBAC DB error')
  resolveFeatureOrganizationAccess.mockRejectedValueOnce(failure)

  const request = new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/loop-override', {
    method: 'PUT',
    body: JSON.stringify({ loopDisabled: true }),
  })
  const response = await PUT(request as Parameters<typeof PUT>[0], {
    params: Promise.resolve({ agentId: 'catalog.assistant' }),
  })

  expect(response.status).toBe(500)
  expect(await response.json()).toEqual({
    error: 'Failed to save loop override.',
    code: 'internal_error',
  })
  expect(reportAiAssistantError).toHaveBeenCalledWith(failure, 'ai_assistant.loop_override_save_failed')
})

it.each([
  ['GET', GET, getExact, 'load'],
  ['PUT', PUT, upsertDefault, 'save'],
  ['DELETE', DELETE, getExact, 'clear'],
] as const)('returns a generic 500 for an unexpected %s failure', async (method, handler, repository, operation) => {
  const failure = new Error('Mock repository failure')
  repository.mockRejectedValueOnce(failure)

  const request = new Request('http://localhost/api/ai_assistant/ai/agents/catalog.assistant/loop-override', {
    method,
    body: method === 'PUT' ? JSON.stringify({ loopDisabled: true }) : undefined,
  })
  const response = await handler(request as Parameters<typeof handler>[0], {
    params: Promise.resolve({ agentId: 'catalog.assistant' }),
  })

  expect(response.status).toBe(500)
  expect(await response.json()).toEqual({
    error: `Failed to ${operation} loop override.`,
    code: 'internal_error',
  })
  expect(reportAiAssistantError).toHaveBeenCalledWith(failure, `ai_assistant.loop_override_${operation}_failed`)
})
