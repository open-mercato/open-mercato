const resolveAuthorizedOrganizationIdMock = jest.fn(async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null)

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveAuthorizedOrganizationIdForRequest: (...args: unknown[]) => resolveAuthorizedOrganizationIdMock(...args as [{ auth: { orgId?: string } }]),
  resolveOrganizationScopeForRequest: async ({ auth }: { auth: { orgId?: string } }) => ({ filterIds: auth.orgId ? [auth.orgId] : null }),
}))

import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AwilixContainer } from 'awilix'
import type { AiAgentRuntimeOverrideContext, AiAgentRuntimeOverrideInput } from '../../../data/repositories/AiAgentRuntimeOverrideRepository'

/**
 * Tests for /api/ai_assistant/settings:
 *   - GET /api/ai_assistant/settings — registry-backed provider resolution + allowlists
 *   - PUT /api/ai_assistant/settings — upsert + ACL gate
 *   - DELETE /api/ai_assistant/settings — clear + ACL gate
 */

const mockFindApiKeyBySecret = jest.fn()
jest.mock('@open-mercato/core/modules/api_keys/services/apiKeyService', () => ({
  findApiKeyBySecret: (...args: unknown[]) => mockFindApiKeyBySecret(...args),
}))

const authMock = jest.fn()
const userHasAllFeaturesMock = jest.fn()
const resolveFeatureOrganizationAccessMock = jest.fn()
const createRequestContainerMock = jest.fn()
const getSnapshotMock = jest.fn().mockResolvedValue(null)
const upsertDefaultMock = jest.fn()
const clearDefaultMock = jest.fn()
const getDefaultMock = jest.fn()
const getExactMock = jest.fn()
const listForAgentsMock = jest.fn()
const resolveModelMock = jest.fn()
const listAgentsMock = jest.fn()
const resolveAllowRuntimeOverrideMock = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => authMock(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => createRequestContainerMock(...args),
}))

jest.mock('../../../data/repositories/AiAgentRuntimeOverrideRepository', () => {
  return {
    AiAgentRuntimeOverrideRepository: jest.fn().mockImplementation(() => ({
      upsertDefault: upsertDefaultMock,
      clearDefault: clearDefaultMock,
      getDefault: getDefaultMock,
      getExact: getExactMock,
      listForAgents: (ctx: unknown, ids: string[]) => listForAgentsMock(ctx, ids),
    })),
    AiAgentRuntimeOverrideValidationError: class AiAgentRuntimeOverrideValidationError extends Error {
      constructor(message: string) {
        super(message)
        this.name = 'AiAgentRuntimeOverrideValidationError'
      }
    },
  }
})

const readBaseurlAllowlistMock = jest.fn()
const isBaseurlAllowlistedMock = jest.fn()

jest.mock('../../../lib/baseurl-allowlist', () => ({
  ...jest.requireActual('../../../lib/baseurl-allowlist'),
  readBaseurlAllowlist: (...args: unknown[]) => readBaseurlAllowlistMock(...args),
  isBaseurlAllowlisted: (...args: unknown[]) => isBaseurlAllowlistedMock(...args),
}))

jest.mock('../../../data/repositories/AiTenantModelAllowlistRepository', () => ({
  AiTenantModelAllowlistRepository: jest.fn().mockImplementation(() => ({
    getSnapshot: getSnapshotMock,
  })),
}))

jest.mock('@open-mercato/shared/lib/ai/llm-provider-registry', () => ({
  llmProviderRegistry: {
    get: jest.fn(),
    list: jest.fn(() => []),
    resolveFirstConfigured: jest.fn(),
  },
}))

jest.mock('../../../lib/agent-registry', () => ({
  loadAgentRegistry: jest.fn().mockResolvedValue(undefined),
  listAgents: (...args: unknown[]) => listAgentsMock(...args),
}))

jest.mock('../../../lib/model-factory', () => ({
  ...jest.requireActual('../../../lib/model-factory'),
  createModelFactory: jest.fn(() => ({
    resolveModel: (...args: unknown[]) => resolveModelMock(...args),
  })),
  resolveAllowRuntimeOverride: (...args: unknown[]) => resolveAllowRuntimeOverrideMock(...args),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/i18n/server'),
  resolveTranslations: async () => {
    const { createTranslator, createFallbackTranslator } = jest.requireActual('@open-mercato/shared/lib/i18n/translate')
    const dict = jest.requireActual('../../../i18n/pl.json')
    return { t: createTranslator(dict), translate: createFallbackTranslator(dict) }
  },
}))

import { AiModelFactoryError } from '../../../lib/model-factory'
import { NextRequest } from 'next/server'
import { llmProviderRegistry } from '@open-mercato/shared/lib/ai/llm-provider-registry'
import { GET, PUT, DELETE } from '../route'

const actualBaseurlAllowlist = jest.requireActual<typeof import('../../../lib/baseurl-allowlist')>(
  '../../../lib/baseurl-allowlist',
)

beforeEach(() => {
  listAgentsMock.mockReturnValue([])
  resolveAllowRuntimeOverrideMock.mockImplementation((agent: { allowRuntimeOverride?: boolean }) => agent.allowRuntimeOverride !== false)
  resolveModelMock.mockImplementation(() => ({
    providerId: 'openai',
    modelId: 'gpt-4o-mini',
    baseURL: null,
    source: 'provider_default',
  }))
})

function buildRequest(method: 'PUT' | 'DELETE', body: unknown): Request {
  return new Request('http://localhost/api/ai_assistant/settings', {
    method,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })
}

describe('PUT /api/ai_assistant/settings', () => {
  let consoleErrorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    authMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    resolveAuthorizedOrganizationIdMock.mockImplementation(async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null)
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
    upsertDefaultMock.mockResolvedValue({
      id: 'row-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      agentId: null,
      providerId: 'openai',
      modelId: 'gpt-5-mini',
      baseUrl: null,
      updatedAt: new Date('2026-05-08T00:00:00Z'),
    })
    readBaseurlAllowlistMock.mockReturnValue(['openrouter.ai'])
    isBaseurlAllowlistedMock.mockReturnValue(true)
  })


  it('transports a stale settings save as the shared structured409', async () => {
    const expected = '2026-11-29T00:00:00.000Z'
    const current = '2026-11-29T00:00:01.000Z'
    upsertDefaultMock.mockRejectedValueOnce(new CrudHttpError(409, { code: 'optimistic_lock_conflict', currentUpdatedAt: current, expectedUpdatedAt: expected }))
    const request = buildRequest('PUT', { modelId: 'gpt-4o-mini' })
    request.headers.set('x-om-ext-optimistic-lock-expected-updated-at', expected)
    const response = await PUT(request as Parameters<typeof PUT>[0])
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'optimistic_lock_conflict', currentUpdatedAt: current, expectedUpdatedAt: expected })
    expect(upsertDefaultMock).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ expectedUpdatedAt: expected }))
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
  })

  it('returns 401 when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null)

    const response = await PUT(buildRequest('PUT', { providerId: 'openai' }) as any)

    expect(response.status).toBe(401)
  })

  it('returns 403 when caller lacks ai_assistant.settings.manage', async () => {
    userHasAllFeaturesMock.mockResolvedValueOnce(false)

    const response = await PUT(buildRequest('PUT', { providerId: 'openai' }) as any)

    expect(response.status).toBe(403)
    const json = await response.json()
    expect(json.code).toBe('forbidden')
  })

  it('returns 403 when caller has ai_assistant.settings.manage only for a subset of organizations', async () => {
    resolveFeatureOrganizationAccessMock.mockResolvedValueOnce({
      unrestricted: false,
      filterOrganizationIds: () => ['org-1'],
    })

    const response = await PUT(buildRequest('PUT', { providerId: 'openai' }) as any)

    expect(response.status).toBe(403)
    expect(upsertDefaultMock).not.toHaveBeenCalled()
  })

  it('propagates CrudHttpError from organization scope resolution on PUT', async () => {
    resolveAuthorizedOrganizationIdMock.mockRejectedValueOnce(
      new CrudHttpError(422, { error: 'Invalid organization', code: 'organization_selection_invalid' }),
    )

    const response = await PUT(buildRequest('PUT', { providerId: 'openai' }) as any)

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(upsertDefaultMock).not.toHaveBeenCalled()
  })

  it('returns 400 with validation_error for invalid body', async () => {
    const response = await PUT(buildRequest('PUT', 'not-json') as any)

    expect(response.status).toBe(400)
  })

  it('returns a localized service error when the tenant allowlist is unavailable', async () => {
    getSnapshotMock.mockRejectedValueOnce(new Error('Failed to read tenant allowlist'))
    const response = await PUT(buildRequest('PUT', { modelId: 'gpt-5-mini' }) as NextRequest)

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({ error: 'Wybór modelu jest niedostępny.' })
    expect(upsertDefaultMock).not.toHaveBeenCalled()
  })

  it('keeps the factory error code when localizing a rejected model selection', async () => {
    upsertDefaultMock.mockRejectedValueOnce(new AiModelFactoryError('allowlist_no_allowed_model', 'Internal detail'))
    const response = await PUT(buildRequest('PUT', { modelId: 'gpt-5-mini' }) as NextRequest)

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      code: 'allowlist_no_allowed_model',
      error: 'Wybór modelu jest niedostępny.',
    })
  })

  it('upserts the override and returns the saved row on success', async () => {
    const response = await PUT(
      buildRequest('PUT', { providerId: 'openai', modelId: 'gpt-5-mini', agentId: null }) as any,
    )

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.providerId).toBe('openai')
    expect(json.modelId).toBe('gpt-5-mini')
    expect(upsertDefaultMock).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'openai', modelId: 'gpt-5-mini' }),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' }),
    )
  })

  it('forwards inputModeration to the override upsert and echoes it back', async () => {
    upsertDefaultMock.mockResolvedValueOnce({
      id: 'row-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      agentId: 'catalog.catalog_assistant',
      providerId: null,
      modelId: null,
      baseUrl: null,
      inputModeration: true,
      updatedAt: new Date('2026-06-10T00:00:00Z'),
    })

    const response = await PUT(
      buildRequest('PUT', { agentId: 'catalog.catalog_assistant', inputModeration: true }) as any,
    )

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.inputModeration).toBe(true)
    expect(upsertDefaultMock).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'catalog.catalog_assistant', inputModeration: true }),
      expect.objectContaining({ tenantId: 'tenant-1' }),
    )
  })

  it('passes inputModeration: null (inherit) through to the upsert', async () => {
    upsertDefaultMock.mockResolvedValueOnce({
      id: 'row-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      agentId: 'catalog.catalog_assistant',
      providerId: null,
      modelId: null,
      baseUrl: null,
      inputModeration: null,
      updatedAt: new Date('2026-06-10T00:00:00Z'),
    })

    const response = await PUT(
      buildRequest('PUT', { agentId: 'catalog.catalog_assistant', inputModeration: null }) as any,
    )

    expect(response.status).toBe(200)
    expect(upsertDefaultMock).toHaveBeenCalledWith(
      expect.objectContaining({ inputModeration: null }),
      expect.anything(),
    )
  })

  it('saves per-agent chat override allowlist without requiring a model override', async () => {
    upsertDefaultMock.mockResolvedValueOnce({
      id: 'row-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      agentId: 'catalog.catalog_assistant',
      providerId: null,
      modelId: null,
      baseUrl: null,
      allowedOverrideProviders: ['openai'],
      allowedOverrideModelsByProvider: { openai: ['gpt-5-mini'] },
      updatedAt: new Date('2026-05-08T00:00:00Z'),
    })

    const response = await PUT(
      buildRequest('PUT', {
        agentId: 'catalog.catalog_assistant',
        allowedOverrideProviders: ['openai'],
        allowedOverrideModelsByProvider: { openai: ['gpt-5-mini'] },
      }) as any,
    )

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.allowedOverrideProviders).toEqual(['openai'])
    expect(json.allowedOverrideModelsByProvider).toEqual({ openai: ['gpt-5-mini'] })
    expect(upsertDefaultMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'catalog.catalog_assistant',
        allowedOverrideProviders: ['openai'],
        allowedOverrideModelsByProvider: { openai: ['gpt-5-mini'] },
      }),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' }),
    )
  })

  it('saves per-agent chat override allowlist with inherited providers and no provider override', async () => {
    upsertDefaultMock.mockResolvedValueOnce({
      id: 'row-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      agentId: 'catalog.catalog_assistant',
      providerId: null,
      modelId: null,
      baseUrl: null,
      allowedOverrideProviders: null,
      allowedOverrideModelsByProvider: {},
      updatedAt: new Date('2026-05-08T00:00:00Z'),
    })

    const response = await PUT(
      buildRequest('PUT', {
        agentId: 'catalog.catalog_assistant',
        allowedOverrideProviders: null,
        allowedOverrideModelsByProvider: {},
      }) as any,
    )

    expect(response.status).toBe(200)
    expect(upsertDefaultMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'catalog.catalog_assistant',
        allowedOverrideProviders: null,
        allowedOverrideModelsByProvider: {},
      }),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: 'org-1', userId: 'user-1' }),
    )
  })

  it('requires agentId when saving per-agent chat override allowlist', async () => {
    const response = await PUT(
      buildRequest('PUT', { allowedOverrideProviders: ['openai'] }) as any,
    )

    expect(response.status).toBe(400)
    const json = await response.json()
    expect(json.code).toBe('agent_required')
    expect(upsertDefaultMock).not.toHaveBeenCalled()
  })

  it('returns 400 baseurl_not_allowlisted when baseURL fails allowlist check', async () => {
    isBaseurlAllowlistedMock.mockReturnValue(false)

    const response = await PUT(
      buildRequest('PUT', { baseURL: 'https://evil.example.com/v1' }) as any,
    )

    expect(response.status).toBe(400)
    const json = await response.json()
    expect(json.code).toBe('baseurl_not_allowlisted')
    expect(upsertDefaultMock).not.toHaveBeenCalled()
  })

  describe('with the real AI_RUNTIME_BASEURL_ALLOWLIST helper (issue #7228)', () => {
    const originalAllowlist = process.env.AI_RUNTIME_BASEURL_ALLOWLIST

    beforeEach(() => {
      process.env.AI_RUNTIME_BASEURL_ALLOWLIST = 'api.openai.com'
      readBaseurlAllowlistMock.mockImplementation(actualBaseurlAllowlist.readBaseurlAllowlist)
      isBaseurlAllowlistedMock.mockImplementation(actualBaseurlAllowlist.isBaseurlAllowlisted)
    })

    afterEach(() => {
      if (originalAllowlist === undefined) delete process.env.AI_RUNTIME_BASEURL_ALLOWLIST
      else process.env.AI_RUNTIME_BASEURL_ALLOWLIST = originalAllowlist
    })

    it('rejects an http:// baseURL whose host is allowlisted host-only', async () => {
      const response = await PUT(buildRequest('PUT', { baseURL: 'http://api.openai.com/v1' }) as any)

      expect(response.status).toBe(400)
      const json = await response.json()
      expect(json.code).toBe('baseurl_not_allowlisted')
      expect(upsertDefaultMock).not.toHaveBeenCalled()
    })

    it('rejects an unexpected port for a host-only entry', async () => {
      const response = await PUT(buildRequest('PUT', { baseURL: 'https://api.openai.com:8443/v1' }) as any)

      expect(response.status).toBe(400)
      expect(upsertDefaultMock).not.toHaveBeenCalled()
    })

    it('saves the https baseURL on the default port', async () => {
      const response = await PUT(buildRequest('PUT', { baseURL: 'https://api.openai.com/v1' }) as any)

      expect(response.status).toBe(200)
      expect(upsertDefaultMock).toHaveBeenCalledWith(
        expect.objectContaining({ baseURL: 'https://api.openai.com/v1' }),
        expect.anything(),
      )
    })
  })

  it('returns 400 provider_unknown when upsert throws AiAgentRuntimeOverrideValidationError', async () => {
    const { AiAgentRuntimeOverrideValidationError } = await import('../../../data/repositories/AiAgentRuntimeOverrideRepository')
    upsertDefaultMock.mockRejectedValueOnce(
      new AiAgentRuntimeOverrideValidationError('Unknown provider id "unknown"'),
    )

    const response = await PUT(buildRequest('PUT', { providerId: 'unknown' }) as any)

    expect(response.status).toBe(400)
    const json = await response.json()
    expect(json.code).toBe('provider_unknown')
  })

  describe('provider-scoped baseURL writes', () => {
    const originalAllowlist = process.env.AI_RUNTIME_BASEURL_ALLOWLIST
    const baseURL = 'https://settings-proxy.example.invalid/v1'
    const persistSelection = jest.fn()
    let lockedProvider: string
    const providers = ['fixture-primary', 'fixture-secondary'].map((id) => ({
      id,
      isConfigured: () => true,
      defaultModel: 'fixture-model',
      createModel: jest.fn(),
      name: id,
      envKeys: [],
      defaultModels: [],
      resolveApiKey: jest.fn(() => 'fixture'),
    }))

    beforeEach(() => {
      process.env.AI_RUNTIME_BASEURL_ALLOWLIST = 'fixture-primary=https://settings-proxy.example.invalid'
      readBaseurlAllowlistMock.mockImplementation(actualBaseurlAllowlist.readBaseurlAllowlist)
      isBaseurlAllowlistedMock.mockImplementation(actualBaseurlAllowlist.isBaseurlAllowlisted)
      jest.mocked(llmProviderRegistry.list).mockImplementation(() => providers)
      jest.mocked(llmProviderRegistry.get).mockImplementation((id) =>
        providers.find((provider) => provider.id === id) ?? null,
      )
      jest.mocked(llmProviderRegistry.resolveFirstConfigured).mockImplementation(({ order } = {}) =>
        providers.find((provider) => provider.id === order?.[0]) ?? providers[0],
      )
      lockedProvider = 'fixture-primary'
      upsertDefaultMock.mockImplementation(async (
        input: AiAgentRuntimeOverrideInput,
        context: AiAgentRuntimeOverrideContext,
      ) => {
        context.validateModelSelection?.({
          providerId: input.providerId === undefined ? lockedProvider : input.providerId,
          modelId: input.modelId === undefined ? 'fixture-model' : input.modelId,
        })
        persistSelection()
        return { id: 'row-1', baseUrl: input.baseURL }
      })
    })

    afterEach(() => {
      if (originalAllowlist === undefined) delete process.env.AI_RUNTIME_BASEURL_ALLOWLIST
      else process.env.AI_RUNTIME_BASEURL_ALLOWLIST = originalAllowlist
    })

    it('validates a partial update against the locked provider', async () => {
      const response = await PUT(buildRequest('PUT', { baseURL }) as Parameters<typeof PUT>[0])

      expect(response.status).toBe(200)
      expect(upsertDefaultMock).toHaveBeenCalledWith({ agentId: null, baseURL }, expect.anything())
      expect(getExactMock).not.toHaveBeenCalled()
      expect(persistSelection).toHaveBeenCalledTimes(1)
      expect(providers[0].createModel).not.toHaveBeenCalled()
    })

    it('rejects a partial update when the provider locked at write time differs', async () => {
      lockedProvider = 'fixture-secondary'

      const response = await PUT(buildRequest('PUT', { baseURL }) as Parameters<typeof PUT>[0])

      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 'baseurl_not_allowlisted' })
      expect(persistSelection).not.toHaveBeenCalled()
      expect(providers[1].createModel).not.toHaveBeenCalled()
    })

    it('checks the provider selected by the model when the provider override is cleared', async () => {
      const response = await PUT(buildRequest('PUT', {
        baseURL,
        providerId: null,
        modelId: 'fixture-secondary/fixture-model',
      }) as Parameters<typeof PUT>[0])

      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 'baseurl_not_allowlisted' })
      expect(persistSelection).not.toHaveBeenCalled()
    })
  })

  it('allows superAdmin even without the manage feature', async () => {
    userHasAllFeaturesMock.mockResolvedValueOnce(true)

    const response = await PUT(buildRequest('PUT', { providerId: 'openai' }) as any)

    expect(response.status).toBe(200)
  })
})

describe('GET /api/ai_assistant/settings', () => {
  let consoleWarnSpy: jest.SpyInstance
  let originalEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    jest.clearAllMocks()
    originalEnv = { ...process.env }
    readBaseurlAllowlistMock.mockImplementation(actualBaseurlAllowlist.readBaseurlAllowlist)
    consoleWarnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {})
    authMock.mockResolvedValue({ sub: 'user-1', tenantId: null, orgId: null })
    resolveAuthorizedOrganizationIdMock.mockImplementation(async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null)
    createRequestContainerMock.mockResolvedValue({ resolve: () => null })
  })

  it('propagates CrudHttpError status and headers from organization scope resolution on GET', async () => {
    resolveAuthorizedOrganizationIdMock.mockRejectedValueOnce(
      new CrudHttpError(
        422,
        { error: 'Invalid organization', code: 'organization_selection_invalid' },
        { headers: { 'set-cookie': 'om_selected_org=; Path=/; Max-Age=0; SameSite=Lax' } },
      ),
    )

    const response = await GET(new Request('http://localhost/api/ai_assistant/settings') as Parameters<typeof GET>[0])

    expect(response.status).toBe(422)
    expect(response.headers.get('set-cookie')).toContain('om_selected_org=;')
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
  })

  afterEach(() => {
    process.env = originalEnv
    consoleWarnSpy.mockRestore()
  })

  it('returns retryable overload instead of reporting a configured MCP key as missing', async () => {
    const directory = await fs.mkdtemp(join(tmpdir(), 'mcp-settings-throttle-'))
    const secretPath = join(directory, 'mcp-key')
    await fs.writeFile(secretPath, 'omk_fixture.secret')
    delete process.env.MCP_SERVER_API_KEY
    process.env.MCP_SERVER_API_KEY_FILE = secretPath
    mockFindApiKeyBySecret.mockRejectedValueOnce(new ApiKeyVerificationRateLimitError(1200))
    try {
      const response = await GET(new Request('http://localhost/api/ai_assistant/settings') as Parameters<typeof GET>[0])
      expect(response.status).toBe(429)
      expect(response.headers.get('retry-after')).toBe('2')
      expect(response.headers.get('x-om-api-key-verification-throttled')).toBe('1')
      const body = await response.json()
      expect(body).not.toHaveProperty('mcpKeyConfigured', false)
    } finally {
      await fs.rm(directory, { recursive: true, force: true })
    }
  })

  it('preserves LM Studio slashy model ids via llmProviderRegistry', async () => {
    process.env.OM_AI_PROVIDER = 'lm_studio'
    process.env.OM_AI_MODEL = 'qwen/qwen3.5-9b'
    process.env.OM_AI_AVAILABLE_PROVIDERS = 'openai,lm_studio'
    process.env.OM_AI_AVAILABLE_MODELS_LM_STUDIO = 'qwen/qwen3.5-9b'
    process.env.LM_STUDIO_API_KEY = 'lm-studio'

    const provider = {
      id: 'lm-studio',
      name: 'LM Studio (local)',
      defaultModel: '',
      defaultModels: [],
      isConfigured: jest.fn(() => true),
      resolveApiKey: jest.fn(() => 'lm-studio'),
      getConfiguredEnvKey: jest.fn(() => 'LM_STUDIO_API_KEY'),
      createModel: jest.fn(),
      envKeys: ['LM_STUDIO_API_KEY'],
    }
    ;(llmProviderRegistry.list as jest.Mock).mockReturnValue([provider])
    ;(llmProviderRegistry.get as jest.Mock).mockImplementation((id: string) =>
      id === 'lm-studio' ? provider : null,
    )

    const response = await GET(new Request('http://localhost/api/ai_assistant/settings') as any)
    const json = await response.json()

    expect(response.status).toBe(200)
    expect(json.provider.id).toBe('lm-studio')
    expect(json.provider.model).toBe('lm-studio/qwen/qwen3.5-9b')
    expect(json.allowlistProviders[0].id).toBe('lm-studio')
    expect(json.allowlistProviders[0].defaultModel).toBe('qwen/qwen3.5-9b')
    expect(json.allowlistProviders[0].defaultModels).toEqual([
      { id: 'qwen/qwen3.5-9b', name: 'qwen/qwen3.5-9b' },
    ])
  })

  it('falls back deterministically to first configured provider or openai when OM_AI_PROVIDER is unset', async () => {
    delete process.env.OM_AI_PROVIDER
    delete process.env.OM_AI_MODEL
    const anthropicProvider = {
      id: 'anthropic',
      name: 'Anthropic',
      defaultModel: 'claude-haiku-4-5-20251001',
      defaultModels: [{ id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5', contextWindow: 200000 }],
      isConfigured: jest.fn(() => true),
      resolveApiKey: jest.fn(() => 'sk-ant-test'),
      getConfiguredEnvKey: jest.fn(() => 'ANTHROPIC_API_KEY'),
      createModel: jest.fn(),
      envKeys: ['ANTHROPIC_API_KEY'],
    }
    const openaiProvider = {
      id: 'openai',
      name: 'OpenAI',
      defaultModel: 'gpt-4o-mini',
      defaultModels: [{ id: 'gpt-4o-mini', name: 'GPT-4o Mini', contextWindow: 128000 }],
      isConfigured: jest.fn(() => false),
      resolveApiKey: jest.fn(() => null),
      getConfiguredEnvKey: jest.fn(() => 'OPENAI_API_KEY'),
      createModel: jest.fn(),
      envKeys: ['OPENAI_API_KEY'],
    }
    ;(llmProviderRegistry.list as jest.Mock).mockReturnValue([openaiProvider, anthropicProvider])
    ;(llmProviderRegistry.get as jest.Mock).mockImplementation((id: string) =>
      id === 'openai' ? openaiProvider : id === 'anthropic' ? anthropicProvider : null,
    )
    ;(llmProviderRegistry.resolveFirstConfigured as jest.Mock).mockReturnValueOnce(anthropicProvider)

    const response1 = await GET(new Request('http://localhost/api/ai_assistant/settings') as any)
    const json1 = await response1.json()
    expect(response1.status).toBe(200)
    expect(json1.provider).toMatchObject({
      id: 'anthropic',
      configured: true,
      envKey: 'ANTHROPIC_API_KEY',
    })

    ;(llmProviderRegistry.resolveFirstConfigured as jest.Mock).mockReturnValueOnce(null)
    const response2 = await GET(new Request('http://localhost/api/ai_assistant/settings') as any)
    const json2 = await response2.json()
    expect(response2.status).toBe(200)
    expect(json2.provider).toMatchObject({
      id: 'openai',
      configured: false,
      envKey: 'OPENAI_API_KEY',
    })
  })

  describe('stored baseURL resolution', () => {
    const actualFactory = jest.requireActual<typeof import('../../../lib/model-factory')>('../../../lib/model-factory')
    const provider = {
      id: 'fixture-primary',
      name: 'Fixture provider',
      envKeys: [],
      defaultModel: 'fixture-model',
      defaultModels: [],
      isConfigured: () => true,
      resolveApiKey: () => 'fixture',
      createModel: jest.fn(),
    }
    const updatedAt = new Date('2026-10-17T00:00:00Z')

    beforeEach(() => {
      readBaseurlAllowlistMock.mockImplementation(actualBaseurlAllowlist.readBaseurlAllowlist)
      resolveModelMock.mockImplementation(actualFactory.createModelFactory({} as AwilixContainer, {
        registry: {
          resolveFirstConfigured: () => provider,
          get: (id) => id === provider.id ? provider : null,
          list: () => [provider],
        },
      }).resolveModel)
      authMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
      createRequestContainerMock.mockResolvedValue({
        resolve: (name: string) => (name === 'em' ? {} : null),
      })
      getDefaultMock.mockResolvedValue({
        organizationId: 'org-1',
        providerId: 'fixture-primary',
        modelId: 'fixture-model',
        baseUrl: 'http://settings-proxy.example.invalid/v1',
        agentId: null,
        inputModeration: null,
        updatedAt,
      })
      getExactMock.mockResolvedValue({
        organizationId: 'org-1',
        providerId: 'fixture-primary',
        modelId: 'fixture-model',
        baseUrl: 'http://settings-proxy.example.invalid/v1',
        agentId: null,
        inputModeration: null,
        updatedAt,
      })
      listForAgentsMock.mockImplementation(async (_ctx: unknown, ids: string[]) => new Map(
        ids.map((id) => [id, {
          providerId: null,
          modelId: null,
          baseUrl: 'https://settings-proxy.example.invalid:8443/v1',
          allowedOverrideProviders: null,
          allowedOverrideModelsByProvider: {},
          inputModeration: null,
          updatedAt,
        }]),
      ))
      listAgentsMock.mockReturnValue([{ id: 'customers.assistant', moduleId: 'customers' }])
    })

    it('resolves without a stored baseURL the allowlist no longer permits, but still shows the saved value', async () => {
      process.env.AI_RUNTIME_BASEURL_ALLOWLIST = 'settings-proxy.example.invalid'

      const response = await GET(new NextRequest('http://localhost/api/ai_assistant/settings'))
      const json = await response.json()

      expect(response.status).toBe(200)
      expect(json.resolvedDefault).toMatchObject({ baseURL: null, baseURLBlocked: true })
      expect(json.agents[0]).toMatchObject({ baseURL: null, baseURLBlocked: true })
      expect(json.tenantOverride.baseURL).toBe('http://settings-proxy.example.invalid/v1')
      expect(json.agents[0].override.baseURL).toBe('https://settings-proxy.example.invalid:8443/v1')
    })

    it('shows an inherited blocked endpoint only for agents that use runtime overrides', async () => {
      process.env.AI_RUNTIME_BASEURL_ALLOWLIST = 'settings-proxy.example.invalid'
      listForAgentsMock.mockResolvedValue(new Map())
      listAgentsMock.mockReturnValue([
        { id: 'customers.assistant', moduleId: 'customers' },
        { id: 'customers.fixed', moduleId: 'customers', allowRuntimeOverride: false },
      ])

      const response = await GET(new NextRequest('http://localhost/api/ai_assistant/settings'))
      const { agents } = await response.json()

      expect(agents[0]).toMatchObject({ baseURL: null, baseURLBlocked: true, override: null })
      expect(agents[1]).toMatchObject({ allowRuntimeOverride: false, override: null })
      expect(agents[1]).not.toHaveProperty('baseURLBlocked')
    })

    it('keeps a stored baseURL that still matches an explicit origin entry', async () => {
      process.env.AI_RUNTIME_BASEURL_ALLOWLIST =
        'fixture-primary=http://settings-proxy.example.invalid,fixture-other=https://settings-proxy.example.invalid:8443'

      const response = await GET(new Request('http://localhost/api/ai_assistant/settings') as Parameters<typeof GET>[0])
      const json = await response.json()

      expect(response.status).toBe(200)
      expect(json.resolvedDefault.baseURL).toBe('http://settings-proxy.example.invalid/v1')
      expect(json.resolvedDefault).not.toHaveProperty('baseURLBlocked')
      expect(json.agents[0]).toMatchObject({ baseURL: null, baseURLBlocked: true })
    })

    it('resolves per-agent rows above agentDefaultModel and org/tenant defaults below it (Option A)', async () => {
      process.env.AI_RUNTIME_BASEURL_ALLOWLIST = ''
      getDefaultMock.mockResolvedValue({
        providerId: 'fixture-primary',
        modelId: 'tenant-default-model',
        baseUrl: null,
        agentId: null,
        inputModeration: null,
        updatedAt,
      })
      listForAgentsMock.mockResolvedValue(new Map([
        ['customers.overridden', {
          providerId: 'fixture-primary',
          modelId: 'per-agent-override-model',
          baseUrl: null,
          allowedOverrideProviders: null,
          allowedOverrideModelsByProvider: {},
          inputModeration: null,
          updatedAt,
        }],
      ]))
      listAgentsMock.mockReturnValue([
        { id: 'customers.overridden', moduleId: 'customers', defaultModel: 'agent-pinned-model' },
        { id: 'customers.pinned', moduleId: 'customers', defaultModel: 'agent-pinned-model' },
        { id: 'customers.unpinned', moduleId: 'customers' },
      ])

      const response = await GET(new NextRequest('http://localhost/api/ai_assistant/settings'))
      const json = await response.json()

      expect(response.status).toBe(200)
      expect(json.agents).toEqual(expect.arrayContaining([
        expect.objectContaining({
          agentId: 'customers.overridden',
          modelId: 'per-agent-override-model',
          source: 'agent_override',
        }),
        expect.objectContaining({
          agentId: 'customers.pinned',
          modelId: 'agent-pinned-model',
          source: 'agent_default',
        }),
        expect.objectContaining({
          agentId: 'customers.unpinned',
          modelId: 'tenant-default-model',
          source: 'tenant_override',
        }),
      ]))
    })

    it('uses inherited tenant-wide fallback for resolution without exposing its updatedAt as an org-scoped tenantOverride', async () => {
      process.env.AI_RUNTIME_BASEURL_ALLOWLIST = ''
      getDefaultMock.mockResolvedValue({
        organizationId: null,
        providerId: 'fixture-primary',
        modelId: 'tenant-fallback-model',
        baseUrl: null,
        agentId: null,
        inputModeration: null,
        updatedAt,
      })
      getExactMock.mockResolvedValue(null)
      listForAgentsMock.mockResolvedValue(new Map())
      listAgentsMock.mockReturnValue([{ id: 'customers.unpinned', moduleId: 'customers' }])

      const response = await GET(new NextRequest('http://localhost/api/ai_assistant/settings'))
      const json = await response.json()

      expect(response.status).toBe(200)
      expect(json.tenantOverride).toBeNull()
      expect(json.resolvedDefault).toMatchObject({
        providerId: 'fixture-primary',
        modelId: 'tenant-fallback-model',
        source: 'tenant_override',
      })
      expect(json.agents[0]).toMatchObject({
        agentId: 'customers.unpinned',
        modelId: 'tenant-fallback-model',
        source: 'tenant_override',
      })
    })

    it('keeps org tenantOverride limited to the exact org row when getDefault merges inherited tenant model fields onto a policy-only org row', async () => {
      process.env.AI_RUNTIME_BASEURL_ALLOWLIST = ''
      const orgUpdatedAt = new Date('2026-10-18T00:00:00Z')
      getDefaultMock.mockResolvedValue({
        organizationId: 'org-1',
        providerId: 'fixture-primary',
        modelId: 'tenant-fallback-model',
        baseUrl: null,
        agentId: null,
        inputModeration: true,
        updatedAt: orgUpdatedAt,
      })
      getExactMock.mockResolvedValue({
        organizationId: 'org-1',
        providerId: null,
        modelId: null,
        baseUrl: null,
        agentId: null,
        inputModeration: true,
        updatedAt: orgUpdatedAt,
      })
      listForAgentsMock.mockResolvedValue(new Map())
      listAgentsMock.mockReturnValue([{ id: 'customers.unpinned', moduleId: 'customers' }])

      const response = await GET(new NextRequest('http://localhost/api/ai_assistant/settings'))
      const json = await response.json()

      expect(response.status).toBe(200)
      expect(json.tenantOverride).toEqual({
        providerId: null,
        modelId: null,
        baseURL: null,
        agentId: null,
        updatedAt: orgUpdatedAt.toISOString(),
      })
      expect(json.resolvedDefault).toMatchObject({
        providerId: 'fixture-primary',
        modelId: 'tenant-fallback-model',
        source: 'tenant_override',
      })
      expect(json.agents[0]).toMatchObject({
        agentId: 'customers.unpinned',
        modelId: 'tenant-fallback-model',
        source: 'tenant_override',
      })
    })
  })
})

describe('DELETE /api/ai_assistant/settings', () => {
  let consoleErrorSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    authMock.mockResolvedValue({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' })
    resolveAuthorizedOrganizationIdMock.mockImplementation(async ({ auth }: { auth: { orgId?: string } }) => auth.orgId ?? null)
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
    clearDefaultMock.mockResolvedValue(true)
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
  })

  it('returns 401 when unauthenticated', async () => {
    authMock.mockResolvedValueOnce(null)

    const response = await DELETE(buildRequest('DELETE', {}) as any)

    expect(response.status).toBe(401)
  })

  it('returns 403 when caller lacks ai_assistant.settings.manage', async () => {
    userHasAllFeaturesMock.mockResolvedValueOnce(false)

    const response = await DELETE(buildRequest('DELETE', {}) as any)

    expect(response.status).toBe(403)
    const json = await response.json()
    expect(json.code).toBe('forbidden')
  })

  it('returns 403 when caller has ai_assistant.settings.manage only for a subset of organizations', async () => {
    resolveFeatureOrganizationAccessMock.mockResolvedValueOnce({
      unrestricted: false,
      filterOrganizationIds: () => ['org-1'],
    })

    const response = await DELETE(buildRequest('DELETE', {}) as any)

    expect(response.status).toBe(403)
    expect(clearDefaultMock).not.toHaveBeenCalled()
  })

  it('returns 403 when caller authenticates with an API key', async () => {
    authMock.mockResolvedValueOnce({ sub: 'api_key:1', tenantId: 'tenant-1', orgId: 'org-1', isApiKey: true })

    const response = await DELETE(buildRequest('DELETE', {}) as any)

    expect(response.status).toBe(403)
    expect(clearDefaultMock).not.toHaveBeenCalled()
  })

  it('clears the tenant-wide override and returns { cleared: true }', async () => {
    const response = await DELETE(buildRequest('DELETE', {}) as any)

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.cleared).toBe(true)
    expect(clearDefaultMock).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      agentId: null,
    })
  })

  it('clears an agent-specific override when agentId is given', async () => {
    const response = await DELETE(buildRequest('DELETE', { agentId: 'customers.assistant' }) as any)

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.cleared).toBe(true)
    expect(clearDefaultMock).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      agentId: 'customers.assistant',
    })
  })

  it('returns { cleared: false } when no active row was found (idempotent)', async () => {
    clearDefaultMock.mockResolvedValueOnce(false)

    const response = await DELETE(buildRequest('DELETE', {}) as any)

    expect(response.status).toBe(200)
    const json = await response.json()
    expect(json.cleared).toBe(false)
  })
})
