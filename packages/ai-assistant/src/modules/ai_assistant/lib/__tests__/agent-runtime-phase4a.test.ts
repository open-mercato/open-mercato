/**
 * Phase 4a unit tests — per-turn tenant override hydration in agent-runtime.
 *
 * Verifies that `resolveRuntimeModelOverride` is called once per turn (both
 * `runAiAgentText` and `runAiAgentObject`), that its return value is threaded
 * into `createModelFactory.resolveModel`, and that a repository failure
 * stops the turn before any model can run.
 */

import type { AiAgentDefinition } from '../ai-agent-definition'

const streamTextMock = jest.fn()
const convertToModelMessagesMock = jest.fn((messages: unknown) => messages)
const generateObjectMock = jest.fn()
const stepCountIsMock = jest.fn((count: number) => ({ __stopWhen: 'stepCount', count }))

jest.mock('ai', () => {
  const actual = jest.requireActual('ai')
  return {
    ...actual,
    streamText: (...args: unknown[]) => streamTextMock(...args),
    generateObject: (...args: unknown[]) => generateObjectMock(...args),
    stepCountIs: (...args: unknown[]) => stepCountIsMock(...(args as [number])),
    convertToModelMessages: (...args: unknown[]) => convertToModelMessagesMock(...args),
  }
})

const createModelMock = jest.fn(
  (options: { modelId: string }) => ({ id: options.modelId }),
)
const resolveApiKeyMock = jest.fn(() => 'test-api-key')

jest.mock('@open-mercato/shared/lib/ai/llm-provider-registry', () => ({
  llmProviderRegistry: {
    resolveFirstConfigured: (options?: { order?: readonly string[] }) => {
      const order = options?.order
      if (order && order.includes('tenant-provider')) {
        return {
          id: 'tenant-provider',
          defaultModel: 'tenant-default-model',
          resolveApiKey: resolveApiKeyMock,
          createModel: createModelMock,
          isConfigured: () => true,
        }
      }
      return {
        id: 'test-provider',
        defaultModel: 'provider-default-model',
        resolveApiKey: resolveApiKeyMock,
        createModel: createModelMock,
        isConfigured: () => true,
      }
    },
    get: (id: string) => {
      if (id === 'tenant-provider') {
        return {
          id: 'tenant-provider',
          defaultModel: 'tenant-default-model',
          resolveApiKey: resolveApiKeyMock,
          createModel: createModelMock,
          isConfigured: () => true,
        }
      }
      return null
    },
    list: () => [],
  },
}))

const getDefaultMock = jest.fn()
const getExactMock = jest.fn()
const getAllowlistSnapshotMock = jest.fn()

jest.mock(
  '../../data/repositories/AiAgentRuntimeOverrideRepository',
  () => {
    return {
      AiAgentRuntimeOverrideRepository: jest.fn().mockImplementation(() => ({
        getDefault: getDefaultMock,
        getExact: getExactMock,
      })),
    }
  },
)

jest.mock(
  '../../data/repositories/AiTenantModelAllowlistRepository',
  () => {
    return {
      AiTenantModelAllowlistRepository: jest.fn().mockImplementation(() => ({
        getSnapshot: getAllowlistSnapshotMock,
      })),
    }
  },
)

import { z } from 'zod'
import { resetAgentRegistryForTests, seedAgentRegistryForTests } from '../agent-registry'
import { toolRegistry } from '../tool-registry'
import { runAiAgentText, runAiAgentObject, type RunAiAgentTextInput } from '../agent-runtime'

jest.mock('@open-mercato/shared/lib/logger', () => {
  const mocked = {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    child: jest.fn(),
  }
  mocked.child.mockImplementation(() => mocked)
  return { createLogger: jest.fn(() => mocked) }
})

const testLogger = jest
  .requireMock('@open-mercato/shared/lib/logger')
  .createLogger('test') as Record<'debug' | 'info' | 'warn' | 'error', jest.Mock>


function makeAgent(
  overrides: Partial<AiAgentDefinition> & Pick<AiAgentDefinition, 'id' | 'moduleId'>,
): AiAgentDefinition {
  return {
    label: `${overrides.id} label`,
    description: `${overrides.id} description`,
    systemPrompt: 'System prompt base.',
    allowedTools: [],
    ...overrides,
  }
}

const baseAuth = {
  tenantId: 'tenant-1',
  organizationId: 'org-1',
  userId: 'user-1',
  features: ['*'],
  isSuperAdmin: true,
}

const baseMessages = [{ role: 'user' as const, id: 'm1', parts: [{ type: 'text' as const, text: 'hi' }] }]

function fakeStreamResult() {
  return {
    toUIMessageStreamResponse: jest.fn(
      () => new Response('streamed', { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    ),
  }
}

function makeFakeEm() {
  return {
    findOne: jest.fn(),
    fork: jest.fn(),
  }
}

function makeContainer(em: ReturnType<typeof makeFakeEm>) {
  return {
    resolve: jest.fn((key: string) => {
      if (key === 'em') return em
      throw new Error(`Unknown DI key: ${key}`)
    }),
  }
}

describe('Phase 4a — runtime model override hydration in agent-runtime', () => {
  const originalBaseUrlAllowlist = process.env.AI_RUNTIME_BASEURL_ALLOWLIST
  let warnSpy: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    resetAgentRegistryForTests()
    toolRegistry.clear()
    getExactMock.mockResolvedValue(null)
    getDefaultMock.mockResolvedValue(null)
    getAllowlistSnapshotMock.mockResolvedValue(null)
    streamTextMock.mockImplementation(() => fakeStreamResult())
    generateObjectMock.mockResolvedValue({ object: { result: 'ok' }, finishReason: 'stop', usage: {} })
    warnSpy = testLogger.warn
    warnSpy.mockClear()
  })

  afterEach(() => {
    warnSpy.mockRestore()
    if (originalBaseUrlAllowlist === undefined) delete process.env.AI_RUNTIME_BASEURL_ALLOWLIST
    else process.env.AI_RUNTIME_BASEURL_ALLOWLIST = originalBaseUrlAllowlist
  })

  afterAll(() => {
    resetAgentRegistryForTests()
    toolRegistry.clear()
  })

  describe('runAiAgentText', () => {
    it('reads per-agent exact row and org/tenant default row separately per turn', async () => {
      getExactMock.mockResolvedValue(null)
      getDefaultMock.mockResolvedValue(null)
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const fakeEm = makeFakeEm()
      const container = makeContainer(fakeEm)

      await runAiAgentText({
        agentId: 'customers.assistant',
        messages: baseMessages as never,
        authContext: baseAuth,
        container: container as never,
      })

      expect(getExactMock).toHaveBeenCalledTimes(1)
      expect(getExactMock).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        agentId: 'customers.assistant',
      })
      expect(getDefaultMock).toHaveBeenCalledTimes(1)
      expect(getDefaultMock).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        agentId: null,
      })
    })

    it('uses model from org/tenant default row when agent has no explicit defaultModel', async () => {
      getDefaultMock.mockResolvedValue({
        providerId: 'tenant-provider',
        modelId: 'tenant-model-from-db',
        baseUrl: null,
      })
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const container = makeContainer(makeFakeEm())

      await runAiAgentText({
        agentId: 'customers.assistant',
        messages: baseMessages as never,
        authContext: baseAuth,
        container: container as never,
      })

      expect(createModelMock).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 'tenant-model-from-db' }),
      )
    })

    it('lets agentDefaultModel beat org/tenant default DB row (agentId: null)', async () => {
      getExactMock.mockResolvedValue(null)
      getDefaultMock.mockResolvedValue({
        providerId: 'tenant-provider',
        modelId: 'tenant-default-model-from-db',
        baseUrl: null,
      })
      seedAgentRegistryForTests([
        makeAgent({
          id: 'customers.assistant',
          moduleId: 'customers',
          defaultModel: 'agent-pinned-model',
        }),
      ])

      const container = makeContainer(makeFakeEm())

      await runAiAgentText({
        agentId: 'customers.assistant',
        messages: baseMessages as never,
        authContext: baseAuth,
        container: container as never,
      })

      expect(createModelMock).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 'agent-pinned-model' }),
      )
    })

    it('lets per-agent DB override (agentId !== null) beat agentDefaultModel and org/tenant default', async () => {
      getExactMock.mockResolvedValue({
        agentId: 'customers.assistant',
        providerId: 'tenant-provider',
        modelId: 'per-agent-override-model',
        baseUrl: null,
      })
      getDefaultMock.mockResolvedValue({
        agentId: null,
        providerId: 'tenant-provider',
        modelId: 'tenant-default-model-from-db',
        baseUrl: null,
      })
      seedAgentRegistryForTests([
        makeAgent({
          id: 'customers.assistant',
          moduleId: 'customers',
          defaultModel: 'agent-pinned-model',
        }),
      ])

      const container = makeContainer(makeFakeEm())

      await runAiAgentText({
        agentId: 'customers.assistant',
        messages: baseMessages as never,
        authContext: baseAuth,
        container: container as never,
      })

      expect(createModelMock).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 'per-agent-override-model' }),
      )
    })

    it('lets org/tenant default DB row beat module_env and global_env when agent has no explicit model', async () => {
      const prevModuleEnv = process.env.OM_AI_CUSTOMERS_MODEL
      const prevGlobalEnv = process.env.OM_AI_MODEL
      process.env.OM_AI_CUSTOMERS_MODEL = 'module-env-model'
      process.env.OM_AI_MODEL = 'global-env-model'
      try {
        getExactMock.mockResolvedValue(null)
        getDefaultMock.mockResolvedValue({
          agentId: null,
          providerId: 'tenant-provider',
          modelId: 'tenant-default-beats-env',
          baseUrl: null,
        })
        seedAgentRegistryForTests([
          makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
        ])

        await runAiAgentText({
          agentId: 'customers.assistant',
          messages: baseMessages as never,
          authContext: baseAuth,
          container: makeContainer(makeFakeEm()) as never,
        })

        expect(createModelMock).toHaveBeenCalledWith(
          expect.objectContaining({ modelId: 'tenant-default-beats-env' }),
        )
      } finally {
        if (prevModuleEnv === undefined) delete process.env.OM_AI_CUSTOMERS_MODEL
        else process.env.OM_AI_CUSTOMERS_MODEL = prevModuleEnv
        if (prevGlobalEnv === undefined) delete process.env.OM_AI_MODEL
        else process.env.OM_AI_MODEL = prevGlobalEnv
      }
    })

    it('still overrides a disallowed agentDefaultModel via the tenant allowlist', async () => {
      getAllowlistSnapshotMock.mockResolvedValue({
        allowedProviders: ['tenant-provider'],
        allowedModelsByProvider: { 'tenant-provider': ['allowed-only-model'] },
      })
      seedAgentRegistryForTests([
        makeAgent({
          id: 'customers.assistant',
          moduleId: 'customers',
          defaultModel: 'disallowed-agent-model',
        }),
      ])

      await runAiAgentText({
        agentId: 'customers.assistant',
        messages: baseMessages as never,
        authContext: baseAuth,
        container: makeContainer(makeFakeEm()) as never,
      })

      expect(createModelMock).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 'allowed-only-model' }),
      )
    })

    it('forwards requestOverride from input through to model factory', async () => {
      getDefaultMock.mockResolvedValue(null)
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const container = makeContainer(makeFakeEm())

      await runAiAgentText({
        agentId: 'customers.assistant',
        messages: baseMessages as never,
        authContext: baseAuth,
        container: container as never,
        requestOverride: { providerId: null, modelId: 'request-override-model', baseURL: null },
      })

      expect(createModelMock).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 'request-override-model' }),
      )
    })

    it('requestOverride wins over tenantOverride when both are present', async () => {
      getDefaultMock.mockResolvedValue({
        providerId: null,
        modelId: 'tenant-model',
        baseUrl: null,
      })
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      const container = makeContainer(makeFakeEm())

      await runAiAgentText({
        agentId: 'customers.assistant',
        messages: baseMessages as never,
        authContext: baseAuth,
        container: container as never,
        requestOverride: { providerId: null, modelId: 'request-wins-model', baseURL: null },
      })

      expect(createModelMock).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 'request-wins-model' }),
      )
    })

    it('refuses chat when operator policy cannot be read', async () => {
      getDefaultMock.mockRejectedValue(new Error('DB connection failed'))
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers', defaultModel: 'agent-default' }),
      ])

      const container = makeContainer(makeFakeEm())

      await expect(runAiAgentText({
        agentId: 'customers.assistant',
        messages: baseMessages as never,
        authContext: baseAuth,
        container: container as never,
      })).rejects.toMatchObject({ code: 'tenant_allowlist_unavailable' })
      expect(createModelMock).not.toHaveBeenCalled()
    })

    it('skips getDefault when no container is provided', async () => {
      seedAgentRegistryForTests([
        makeAgent({ id: 'customers.assistant', moduleId: 'customers' }),
      ])

      await runAiAgentText({
        agentId: 'customers.assistant',
        messages: baseMessages as never,
        authContext: baseAuth,
      })

      expect(getDefaultMock).not.toHaveBeenCalled()
    })

    it('suppresses request, per-agent, and org/tenant default overrides when allowRuntimeOverride is false', async () => {
      getExactMock.mockResolvedValue({
        agentId: 'customers.assistant',
        providerId: null,
        modelId: 'per-agent-model-should-be-suppressed',
        baseUrl: null,
      })
      getDefaultMock.mockResolvedValue({
        agentId: null,
        providerId: null,
        modelId: 'tenant-model-should-be-suppressed',
        baseUrl: null,
      })
      seedAgentRegistryForTests([
        makeAgent({
          id: 'customers.assistant',
          moduleId: 'customers',
          defaultModel: 'pinned-agent-model',
          allowRuntimeOverride: false,
        }),
      ])

      const container = makeContainer(makeFakeEm())

      await runAiAgentText({
        agentId: 'customers.assistant',
        messages: baseMessages as never,
        authContext: baseAuth,
        container: container as never,
        requestOverride: { providerId: null, modelId: 'request-model-should-be-suppressed', baseURL: null },
      })

      // requestOverride, per-agent override, and org/tenant default are all skipped; agent default wins
      expect(createModelMock).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 'pinned-agent-model' }),
      )
    })

    describe('stored base URL selection', () => {
      function runWithStoredBaseUrl(
        baseUrl: string | null,
        overrides: Pick<RunAiAgentTextInput, 'baseUrlOverride' | 'requestOverride'> = {},
        agentOverrides: Pick<AiAgentDefinition, 'allowRuntimeOverride' | 'defaultBaseUrl'> = {},
      ) {
        getDefaultMock.mockResolvedValue({ providerId: null, modelId: null, baseUrl })
        seedAgentRegistryForTests([
          makeAgent({ id: 'customers.assistant', moduleId: 'customers', ...agentOverrides }),
        ])
        return runAiAgentText({
          agentId: 'customers.assistant',
          messages: baseMessages as never,
          authContext: baseAuth,
          container: makeContainer(makeFakeEm()) as never,
          ...overrides,
        })
      }

      it.each([
        ['a disallowed origin', 'approved.example.invalid', 'http://approved.example.invalid/v1'],
        ['an empty allowlist', '', 'https://approved.example.invalid/v1'],
      ])('refuses the selected per-agent saved URL with %s before calling a provider', async (_label, allowlist, baseUrl) => {
        process.env.AI_RUNTIME_BASEURL_ALLOWLIST = allowlist
        getExactMock.mockResolvedValue({ agentId: 'customers.assistant', providerId: null, modelId: null, baseUrl })

        await expect(runWithStoredBaseUrl(null, {
          requestOverride: { modelId: 'requested-model', baseURL: '   ' },
        }, {
          defaultBaseUrl: 'https://fallback.example.invalid/v1',
        })).rejects.toMatchObject({ code: 'baseurl_not_allowlisted' })
        expect(createModelMock).not.toHaveBeenCalled()
        expect(streamTextMock).not.toHaveBeenCalled()
      })

      it.each([
        ['a disallowed origin', 'approved.example.invalid', 'http://approved.example.invalid/v1'],
        ['an empty allowlist', '', 'https://approved.example.invalid/v1'],
      ])('refuses the selected org/tenant default saved URL with %s when agent has no defaultBaseUrl', async (_label, allowlist, baseUrl) => {
        process.env.AI_RUNTIME_BASEURL_ALLOWLIST = allowlist

        await expect(runWithStoredBaseUrl(baseUrl, {
          requestOverride: { modelId: 'requested-model', baseURL: '   ' },
        })).rejects.toMatchObject({ code: 'baseurl_not_allowlisted' })
        expect(createModelMock).not.toHaveBeenCalled()
        expect(streamTextMock).not.toHaveBeenCalled()
      })

      it('prefers agent defaultBaseUrl over org/tenant default saved URL', async () => {
        process.env.AI_RUNTIME_BASEURL_ALLOWLIST = ''

        await runWithStoredBaseUrl('https://retired.example.invalid/v1', {}, {
          defaultBaseUrl: 'https://agent-pinned.example.invalid/v1',
        })
        expect(createModelMock).toHaveBeenCalledWith(expect.objectContaining({
          baseURL: 'https://agent-pinned.example.invalid/v1',
        }))
      })

      it('uses an allowed saved URL', async () => {
        process.env.AI_RUNTIME_BASEURL_ALLOWLIST = 'approved.example.invalid'

        await runWithStoredBaseUrl('  https://approved.example.invalid/v1  ')
        expect(createModelMock).toHaveBeenCalledWith(expect.objectContaining({
          baseURL: 'https://approved.example.invalid/v1',
        }))
      })

      it.each([null, '   '])('uses normal defaults for an unset saved URL (%s)', async (baseUrl) => {
        process.env.AI_RUNTIME_BASEURL_ALLOWLIST = ''

        await runWithStoredBaseUrl(baseUrl)
        expect(createModelMock).toHaveBeenCalledWith(expect.objectContaining({ baseURL: undefined }))
      })

      it('prefers the explicit request URL over the caller and saved URLs', async () => {
        process.env.AI_RUNTIME_BASEURL_ALLOWLIST = 'approved.example.invalid'

        await runWithStoredBaseUrl('https://retired.example.invalid/v1', {
          requestOverride: { baseURL: ' https://approved.example.invalid/v1 ' },
          baseUrlOverride: 'https://caller.example.invalid/v1',
        })
        expect(createModelMock).toHaveBeenCalledWith(expect.objectContaining({
          baseURL: 'https://approved.example.invalid/v1',
        }))
      })

      it('keeps a programmatic caller URL independent of the saved URL allowlist', async () => {
        process.env.AI_RUNTIME_BASEURL_ALLOWLIST = ''

        await runWithStoredBaseUrl('https://retired.example.invalid/v1', {
          baseUrlOverride: ' https://caller.example.invalid/v1 ',
        })
        expect(createModelMock).toHaveBeenCalledWith(expect.objectContaining({
          baseURL: 'https://caller.example.invalid/v1',
        }))
      })

      it('keeps runtime-disabled agents on their pinned URL', async () => {
        process.env.AI_RUNTIME_BASEURL_ALLOWLIST = 'approved.example.invalid'

        await runWithStoredBaseUrl('https://retired.example.invalid/v1', {
          requestOverride: { baseURL: 'https://approved.example.invalid/v1' },
        }, {
          allowRuntimeOverride: false,
          defaultBaseUrl: 'https://pinned.example.invalid/v1',
        })
        expect(createModelMock).toHaveBeenCalledWith(expect.objectContaining({
          baseURL: 'https://pinned.example.invalid/v1',
        }))
      })
    })
  })

  describe('runAiAgentObject', () => {
    const objectSchema = z.object({ result: z.string() })

    it('refuses a disallowed saved URL before generating structured output', async () => {
      process.env.AI_RUNTIME_BASEURL_ALLOWLIST = ''
      getDefaultMock.mockResolvedValue({ baseUrl: 'https://retired.example.invalid/v1' })
      seedAgentRegistryForTests([
        makeAgent({ id: 'catalog.extractor', moduleId: 'catalog', executionMode: 'object' }),
      ])

      await expect(runAiAgentObject({
        agentId: 'catalog.extractor',
        input: 'extract data',
        authContext: baseAuth,
        container: makeContainer(makeFakeEm()) as never,
        output: { schemaName: 'ExtractionResult', schema: objectSchema },
      })).rejects.toMatchObject({ code: 'baseurl_not_allowlisted' })
      expect(createModelMock).not.toHaveBeenCalled()
      expect(generateObjectMock).not.toHaveBeenCalled()
    })

    it('reads per-agent exact row and org/tenant default row separately per turn', async () => {
      getExactMock.mockResolvedValue(null)
      getDefaultMock.mockResolvedValue(null)
      seedAgentRegistryForTests([
        makeAgent({ id: 'catalog.extractor', moduleId: 'catalog', executionMode: 'object' }),
      ])

      const container = makeContainer(makeFakeEm())

      await runAiAgentObject({
        agentId: 'catalog.extractor',
        input: 'extract data',
        authContext: baseAuth,
        container: container as never,
        output: { schemaName: 'ExtractionResult', schema: objectSchema },
      })

      expect(getExactMock).toHaveBeenCalledTimes(1)
      expect(getExactMock).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        agentId: 'catalog.extractor',
      })
      expect(getDefaultMock).toHaveBeenCalledTimes(1)
      expect(getDefaultMock).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        agentId: null,
      })
    })

    it('forwards requestOverride to model factory in object mode', async () => {
      getDefaultMock.mockResolvedValue(null)
      seedAgentRegistryForTests([
        makeAgent({ id: 'catalog.extractor', moduleId: 'catalog', executionMode: 'object' }),
      ])

      const container = makeContainer(makeFakeEm())

      await runAiAgentObject({
        agentId: 'catalog.extractor',
        input: 'extract data',
        authContext: baseAuth,
        container: container as never,
        output: { schemaName: 'ExtractionResult', schema: objectSchema },
        requestOverride: { providerId: null, modelId: 'object-request-model', baseURL: null },
      })

      expect(createModelMock).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: 'object-request-model' }),
      )
    })

    it('refuses object when operator policy cannot be read', async () => {
      getDefaultMock.mockRejectedValue(new Error('Table not found'))
      seedAgentRegistryForTests([
        makeAgent({ id: 'catalog.extractor', moduleId: 'catalog', defaultModel: 'catalog-default', executionMode: 'object' }),
      ])

      const container = makeContainer(makeFakeEm())

      await expect(runAiAgentObject({
        agentId: 'catalog.extractor',
        input: 'extract data',
        authContext: baseAuth,
        container: container as never,
        output: { schemaName: 'ExtractionResult', schema: objectSchema },
      })).rejects.toMatchObject({ code: 'tenant_allowlist_unavailable' })
      expect(createModelMock).not.toHaveBeenCalled()
    })
  })
})
