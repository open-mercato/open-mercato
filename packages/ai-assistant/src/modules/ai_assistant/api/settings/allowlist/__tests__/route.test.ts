const resolveAuthorizedOrganizationIdMock = jest.fn(async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null)

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) =>
    resolveAuthorizedOrganizationIdMock(...(args as [{ auth: { orgId?: string } }])),
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({
    filterIds: auth.orgId ? [auth.orgId] : null,
  }),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'

const authMock = jest.fn()
const userHasAllFeaturesMock = jest.fn()
const resolveFeatureOrganizationAccessMock = jest.fn()
const createRequestContainerMock = jest.fn()
const upsertMock = jest.fn()
const clearMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => authMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('../../../../data/repositories/AiTenantModelAllowlistRepository', () => ({
  AiTenantModelAllowlistRepository: jest.fn().mockImplementation(() => ({
    upsert: upsertMock,
    clear: clearMock,
  })),
}))

jest.mock('@open-mercato/shared/lib/ai/llm-provider-registry', () => ({
  llmProviderRegistry: {
    list: jest.fn(() => [
      { id: 'openai', name: 'OpenAI' },
      { id: 'anthropic', name: 'Anthropic' },
    ]),
  },
}))

jest.mock('../../../../lib/report-ai-assistant-error', () => ({
  reportAiAssistantError: jest.fn(),
}))

import { DELETE, PUT } from '../route'

function buildRequest(method: 'PUT' | 'DELETE', body?: unknown): Request {
  return new Request('http://localhost/api/ai_assistant/settings/allowlist', {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  })
}

describe('/api/ai_assistant/settings/allowlist', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    jest.clearAllMocks()
    process.env = { ...originalEnv }
    delete process.env.OM_AI_AVAILABLE_PROVIDERS
    delete process.env.OM_AI_AVAILABLE_MODELS_OPENAI
    authMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    resolveAuthorizedOrganizationIdMock.mockImplementation(
      async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null,
    )
    userHasAllFeaturesMock.mockResolvedValue(true)
    resolveFeatureOrganizationAccessMock.mockResolvedValue({
      unrestricted: true,
      filterOrganizationIds: () => [],
    })
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => {
        if (name === 'rbacService') {
          return {
            userHasAllFeatures: userHasAllFeaturesMock,
            resolveFeatureOrganizationAccess: resolveFeatureOrganizationAccessMock,
          }
        }
        if (name === 'em') return {}
        return null
      },
    })
    upsertMock.mockResolvedValue({
      id: 'allowlist-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      allowedProviders: ['openai'],
      allowedModelsByProvider: { openai: ['gpt-5-mini'] },
      updatedAt: new Date('2026-05-08T00:00:00Z'),
    })
    clearMock.mockResolvedValue(true)
  })

  afterAll(() => {
    process.env = originalEnv
  })

  describe('PUT', () => {
    it('returns 401 when unauthenticated', async () => {
      authMock.mockResolvedValueOnce(null)

      const response = await PUT(buildRequest('PUT', { allowedProviders: ['openai'] }) as Parameters<typeof PUT>[0])

      expect(response.status).toBe(401)
      expect(upsertMock).not.toHaveBeenCalled()
    })

    it('returns 403 when caller lacks ai_assistant.settings.manage before env allowlist validation', async () => {
      process.env.OM_AI_AVAILABLE_PROVIDERS = 'anthropic'
      userHasAllFeaturesMock.mockResolvedValueOnce(false)

      const response = await PUT(buildRequest('PUT', { allowedProviders: ['openai'] }) as Parameters<typeof PUT>[0])

      expect(response.status).toBe(403)
      expect(await response.json()).toMatchObject({ code: 'forbidden' })
      expect(upsertMock).not.toHaveBeenCalled()
    })

    it('returns 403 when caller has ai_assistant.settings.manage only for a subset of organizations', async () => {
      process.env.OM_AI_AVAILABLE_PROVIDERS = 'anthropic'
      resolveFeatureOrganizationAccessMock.mockResolvedValueOnce({
        unrestricted: false,
        filterOrganizationIds: () => ['org-1'],
      })

      const response = await PUT(buildRequest('PUT', { allowedProviders: ['openai'] }) as Parameters<typeof PUT>[0])

      expect(response.status).toBe(403)
      expect(upsertMock).not.toHaveBeenCalled()
    })

    it('returns 403 when caller uses an API key or has no tenant context', async () => {
      authMock.mockResolvedValueOnce({ sub: 'api_key:1', tenantId: 'tenant-1', orgId: 'org-1', isApiKey: true })
      const apiKeyResponse = await PUT(buildRequest('PUT', { allowedProviders: ['openai'] }) as Parameters<typeof PUT>[0])
      expect(apiKeyResponse.status).toBe(403)

      authMock.mockResolvedValueOnce({ sub: 'user-1', tenantId: null, orgId: null })
      const noTenantResponse = await PUT(buildRequest('PUT', { allowedProviders: ['openai'] }) as Parameters<typeof PUT>[0])
      expect(noTenantResponse.status).toBe(403)
      expect(upsertMock).not.toHaveBeenCalled()
    })

    it('propagates CrudHttpError from organization scope resolution', async () => {
      resolveAuthorizedOrganizationIdMock.mockRejectedValueOnce(
        new CrudHttpError(422, { error: 'Invalid organization', code: 'organization_selection_invalid' }),
      )

      const response = await PUT(buildRequest('PUT', { allowedProviders: ['openai'] }) as Parameters<typeof PUT>[0])

      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
      expect(upsertMock).not.toHaveBeenCalled()
    })

    it('rejects providers outside OM_AI_AVAILABLE_PROVIDERS for a tenant-wide admin', async () => {
      process.env.OM_AI_AVAILABLE_PROVIDERS = 'anthropic'

      const response = await PUT(buildRequest('PUT', { allowedProviders: ['openai'] }) as Parameters<typeof PUT>[0])

      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 'provider_not_in_env_allowlist' })
      expect(upsertMock).not.toHaveBeenCalled()
    })

    it('persists the allowlist for an unrestricted tenant-wide admin', async () => {
      const response = await PUT(
        buildRequest('PUT', {
          allowedProviders: ['openai'],
          allowedModelsByProvider: { openai: ['gpt-5-mini'] },
        }) as Parameters<typeof PUT>[0],
      )

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        allowedProviders: ['openai'],
        allowedModelsByProvider: { openai: ['gpt-5-mini'] },
      })
      expect(upsertMock).toHaveBeenCalledWith(
        { allowedProviders: ['openai'], allowedModelsByProvider: { openai: ['gpt-5-mini'] } },
        expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' }),
      )
    })
  })

  describe('DELETE', () => {
    it('returns 401 when unauthenticated', async () => {
      authMock.mockResolvedValueOnce(null)

      const response = await DELETE(buildRequest('DELETE') as Parameters<typeof DELETE>[0])

      expect(response.status).toBe(401)
      expect(clearMock).not.toHaveBeenCalled()
    })

    it('returns 403 when caller has ai_assistant.settings.manage only for a subset of organizations', async () => {
      resolveFeatureOrganizationAccessMock.mockResolvedValueOnce({
        unrestricted: false,
        filterOrganizationIds: () => ['org-1'],
      })

      const response = await DELETE(buildRequest('DELETE') as Parameters<typeof DELETE>[0])

      expect(response.status).toBe(403)
      expect(clearMock).not.toHaveBeenCalled()
    })

    it('clears the allowlist for an unrestricted tenant-wide admin', async () => {
      const response = await DELETE(buildRequest('DELETE') as Parameters<typeof DELETE>[0])

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ cleared: true })
      expect(clearMock).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
    })
  })
})
