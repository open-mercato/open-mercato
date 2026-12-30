import type { AwilixContainer } from 'awilix'
import {
  AiModelFactoryError,
  createModelFactory,
  parseSlashShorthand,
  parseTierModel,
  type AiModelFactoryInput,
  type AiModelFactoryRegistry,
  type CreateModelFactoryDependencies,
} from '../model-factory'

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


type FakeProvider = {
  id: string
  defaultModel: string
  resolveApiKey: () => string | null
  createModel: (options: { modelId: string; apiKey: string }) => unknown
  isConfigured: () => boolean
  usesVendorPrefixedModelIds?: boolean
}

function makeProvider(overrides: Partial<FakeProvider> = {}): FakeProvider {
  const createModel =
    overrides.createModel ??
    ((options: { modelId: string; apiKey: string }) => ({
      kind: 'fake-model',
      modelId: options.modelId,
      apiKey: options.apiKey,
    }))
  return {
    id: overrides.id ?? 'test-provider',
    defaultModel: overrides.defaultModel ?? 'provider-default-model',
    resolveApiKey: overrides.resolveApiKey ?? (() => 'test-api-key'),
    createModel,
    isConfigured: overrides.isConfigured ?? (() => true),
    ...(overrides.usesVendorPrefixedModelIds !== undefined
      ? { usesVendorPrefixedModelIds: overrides.usesVendorPrefixedModelIds }
      : {}),
  }
}

function makeFactoryDeps(
  provider: FakeProvider | null,
  env: Record<string, string | undefined> = {},
  options: { resolveFirstConfiguredSpy?: jest.Mock } = {},
): CreateModelFactoryDependencies {
  const spy =
    options.resolveFirstConfiguredSpy ??
    (jest.fn(() =>
      provider as unknown as ReturnType<
        NonNullable<CreateModelFactoryDependencies['registry']>['resolveFirstConfigured']
      >,
    ) as jest.Mock)
  return {
    registry: {
      resolveFirstConfigured: spy as unknown as NonNullable<
        CreateModelFactoryDependencies['registry']
      >['resolveFirstConfigured'],
    },
    env,
  }
}

/**
 * Builds a registry mock that simulates the real
 * `LlmProviderRegistry.resolveFirstConfigured({ order })` semantics —
 * walks the supplied order first, falls through registration order, only
 * returns providers whose `isConfigured` returns true. Used for the Phase
 * 0 cases that exercise `OM_AI_PROVIDER` resolution.
 */
function makeMultiProviderRegistry(
  providers: FakeProvider[],
): { registry: AiModelFactoryRegistry; spy: jest.Mock } {
  const spy = jest.fn(
    (
      options?: Parameters<AiModelFactoryRegistry['resolveFirstConfigured']>[0],
    ): FakeProvider | null => {
      const order = options?.order
      if (order && order.length > 0) {
        for (const id of order) {
          const found = providers.find((p) => p.id === id)
          if (found && found.isConfigured(options?.env)) return found
        }
        const listed = new Set(order)
        for (const provider of providers) {
          if (listed.has(provider.id)) continue
          if (provider.isConfigured(options?.env)) return provider
        }
        return null
      }
      for (const provider of providers) {
        if (provider.isConfigured(options?.env)) return provider
      }
      return null
    },
  )
  const registry: AiModelFactoryRegistry = {
    resolveFirstConfigured: (options) =>
      spy(options) as ReturnType<AiModelFactoryRegistry['resolveFirstConfigured']>,
    get: (id: string) => providers.find((p) => p.id === id) ?? null,
  }
  return { registry, spy }
}

const fakeContainer = {} as unknown as AwilixContainer

describe('createModelFactory', () => {
  it('returns the provider default when no override is supplied', () => {
    const provider = makeProvider()
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({})
    expect(resolution.source).toBe('provider_default')
    expect(resolution.modelId).toBe('provider-default-model')
    expect(resolution.providerId).toBe('test-provider')
    expect(resolution.model).toMatchObject({
      kind: 'fake-model',
      modelId: 'provider-default-model',
      apiKey: 'test-api-key',
    })
  })

  it('prefers agentDefaultModel over provider default', () => {
    const provider = makeProvider()
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({ agentDefaultModel: 'agent-pinned-model' })
    expect(resolution.source).toBe('agent_default')
    expect(resolution.modelId).toBe('agent-pinned-model')
  })

  it('prefers agentDefaultModel over OM_AI_<MODULE>_MODEL env override (Option A — most specific wins)', () => {
    const provider = makeProvider()
    const env = { OM_AI_INBOX_OPS_MODEL: 'env-pinned-model' }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    const resolution = factory.resolveModel({
      moduleId: 'inbox_ops',
      agentDefaultModel: 'agent-pinned-model',
    })
    expect(resolution.source).toBe('agent_default')
    expect(resolution.modelId).toBe('agent-pinned-model')
  })

  it('uses OM_AI_<MODULE>_MODEL when agentDefaultModel is unset', () => {
    const provider = makeProvider()
    const env = { OM_AI_INBOX_OPS_MODEL: 'env-pinned-model' }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    const resolution = factory.resolveModel({
      moduleId: 'inbox_ops',
    })
    expect(resolution.source).toBe('module_env')
    expect(resolution.modelId).toBe('env-pinned-model')
  })

  it('falls back to legacy <MODULE>_AI_MODEL when OM_AI_<MODULE>_MODEL and agentDefaultModel are unset', () => {
    const provider = makeProvider()
    const env = { INBOX_OPS_AI_MODEL: 'legacy-env-model' }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    const resolution = factory.resolveModel({
      moduleId: 'inbox_ops',
    })
    expect(resolution.source).toBe('module_env')
    expect(resolution.modelId).toBe('legacy-env-model')
  })

  it('prefers OM_AI_<MODULE>_MODEL over the legacy <MODULE>_AI_MODEL fallback', () => {
    const provider = makeProvider()
    const env = {
      OM_AI_INBOX_OPS_MODEL: 'canonical-model',
      INBOX_OPS_AI_MODEL: 'legacy-model',
    }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    const resolution = factory.resolveModel({ moduleId: 'inbox_ops' })
    expect(resolution.source).toBe('module_env')
    expect(resolution.modelId).toBe('canonical-model')
  })

  it('uppercases moduleId when deriving the env var name', () => {
    const provider = makeProvider()
    const env = { OM_AI_INBOX_OPS_MODEL: 'from-env' }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    const resolution = factory.resolveModel({ moduleId: 'inbox_ops' })
    expect(resolution.modelId).toBe('from-env')
  })

  it('prefers non-empty callerOverride over every other source', () => {
    const provider = makeProvider()
    const env = { OM_AI_INBOX_OPS_MODEL: 'env-pinned-model' }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    const resolution = factory.resolveModel({
      moduleId: 'inbox_ops',
      agentDefaultModel: 'agent-pinned-model',
      callerOverride: 'caller-wins',
    })
    expect(resolution.source).toBe('caller_override')
    expect(resolution.modelId).toBe('caller-wins')
  })

  it('treats empty callerOverride as "no override" and falls through to next tier', () => {
    const provider = makeProvider()
    const env = { OM_AI_INBOX_OPS_MODEL: 'env-pinned-model' }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    const withAgentDefault = factory.resolveModel({
      moduleId: 'inbox_ops',
      agentDefaultModel: 'agent-pinned-model',
      callerOverride: '   ',
    })
    expect(withAgentDefault.source).toBe('agent_default')
    expect(withAgentDefault.modelId).toBe('agent-pinned-model')

    const withoutAgentDefault = factory.resolveModel({
      moduleId: 'inbox_ops',
      callerOverride: '   ',
    })
    expect(withoutAgentDefault.source).toBe('module_env')
    expect(withoutAgentDefault.modelId).toBe('env-pinned-model')
  })

  it('skips env-override lookup when moduleId is undefined (does not crash)', () => {
    const provider = makeProvider()
    const env = { OM_AI_INBOX_OPS_MODEL: 'env-pinned-model' }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    const resolution = factory.resolveModel({
      agentDefaultModel: 'agent-pinned-model',
    } satisfies AiModelFactoryInput)
    expect(resolution.source).toBe('agent_default')
    expect(resolution.modelId).toBe('agent-pinned-model')
  })

  it('throws AiModelFactoryError with code "no_provider_configured" when no provider is configured', () => {
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(null))
    try {
      factory.resolveModel({})
      fail('expected AiModelFactoryError')
    } catch (err) {
      expect(err).toBeInstanceOf(AiModelFactoryError)
      const typed = err as AiModelFactoryError
      expect(typed.code).toBe('no_provider_configured')
      expect(typed.message).toMatch(/No LLM provider is configured/i)
    }
  })

  it('throws AiModelFactoryError with code "api_key_missing" when the provider returns no key', () => {
    const provider = makeProvider({ resolveApiKey: () => null })
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
    try {
      factory.resolveModel({})
      fail('expected AiModelFactoryError')
    } catch (err) {
      expect(err).toBeInstanceOf(AiModelFactoryError)
      expect((err as AiModelFactoryError).code).toBe('api_key_missing')
    }
  })

  it('prefers agent_default over OM_AI_MODEL env_default fallback', () => {
    const provider = makeProvider()
    const env = { OM_AI_MODEL: 'global-pinned-model' }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    const resolution = factory.resolveModel({
      moduleId: 'catalog',
      agentDefaultModel: 'agent-pinned-model',
    })
    expect(resolution.source).toBe('agent_default')
    expect(resolution.modelId).toBe('agent-pinned-model')
  })

  it('uses OM_AI_MODEL as the env_default when neither caller, module_env, nor agent default applies', () => {
    const provider = makeProvider()
    const env = { OM_AI_MODEL: 'global-pinned-model' }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    const resolution = factory.resolveModel({ moduleId: 'catalog' })
    expect(resolution.source).toBe('env_default')
    expect(resolution.modelId).toBe('global-pinned-model')
  })

  it('lets OM_AI_<MODULE>_MODEL win over OM_AI_MODEL global env', () => {
    const provider = makeProvider()
    const env = {
      OM_AI_MODEL: 'global-pinned-model',
      OM_AI_CATALOG_MODEL: 'catalog-env-model',
    }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    const resolution = factory.resolveModel({ moduleId: 'catalog' })
    expect(resolution.source).toBe('module_env')
    expect(resolution.modelId).toBe('catalog-env-model')
  })

  it('passes OM_AI_PROVIDER as the preferred provider order to the registry', () => {
    const provider = makeProvider({ id: 'openai' })
    const resolveFirstConfiguredSpy = jest.fn(() => provider as unknown as ReturnType<
      NonNullable<CreateModelFactoryDependencies['registry']>['resolveFirstConfigured']
    >)
    const env = { OM_AI_PROVIDER: 'openai' }
    const factory = createModelFactory(
      fakeContainer,
      makeFactoryDeps(provider, env, { resolveFirstConfiguredSpy }),
    )
    factory.resolveModel({})
    expect(resolveFirstConfiguredSpy).toHaveBeenCalledTimes(1)
    expect(resolveFirstConfiguredSpy).toHaveBeenCalledWith(
      expect.objectContaining({ order: ['openai'] }),
    )
  })

  it('omits the provider order when no AI provider env is set', () => {
    const provider = makeProvider()
    const resolveFirstConfiguredSpy = jest.fn(() => provider as unknown as ReturnType<
      NonNullable<CreateModelFactoryDependencies['registry']>['resolveFirstConfigured']
    >)
    const factory = createModelFactory(
      fakeContainer,
      makeFactoryDeps(provider, {}, { resolveFirstConfiguredSpy }),
    )
    factory.resolveModel({})
    const call = resolveFirstConfiguredSpy.mock.calls[0]?.[0]
    expect(call?.order).toBeUndefined()
  })

  it('passes the resolved modelId and apiKey through to provider.createModel', () => {
    const createModel = jest.fn((options: { modelId: string; apiKey: string }) => ({
      spy: true,
      ...options,
    }))
    const provider = makeProvider({ createModel })
    const env = { OM_AI_CATALOG_MODEL: 'catalog-env-model' }
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
    factory.resolveModel({ moduleId: 'catalog' })
    expect(createModel).toHaveBeenCalledWith({
      modelId: 'catalog-env-model',
      apiKey: 'test-api-key',
    })
  })

  describe('Phase 0 — OM_AI_PROVIDER + OM_AI_MODEL', () => {
    it('forwards OM_AI_PROVIDER to resolveFirstConfigured order', () => {
      const anthropic = makeProvider({ id: 'anthropic', defaultModel: 'claude-sonnet' })
      const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: { OM_AI_PROVIDER: 'openai' },
      })
      const resolution = factory.resolveModel({})
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['openai'] }),
      )
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-4o-mini')
      expect(resolution.source).toBe('provider_default')
    })

    it('uses OM_AI_MODEL as the env_default fallback when nothing higher applies', () => {
      const anthropic = makeProvider({ id: 'anthropic' })
      const { registry } = makeMultiProviderRegistry([anthropic])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: { OM_AI_MODEL: 'claude-haiku-4-5' },
      })
      const resolution = factory.resolveModel({})
      expect(resolution.source).toBe('env_default')
      expect(resolution.modelId).toBe('claude-haiku-4-5')
      expect(resolution.providerId).toBe('anthropic')
    })

    it('honors both OM_AI_PROVIDER and OM_AI_MODEL together', () => {
      const anthropic = makeProvider({ id: 'anthropic' })
      const openai = makeProvider({ id: 'openai' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: {
          OM_AI_PROVIDER: 'openai',
          OM_AI_MODEL: 'gpt-5-mini',
        },
      })
      const resolution = factory.resolveModel({})
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['openai'] }),
      )
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-5-mini')
      expect(resolution.source).toBe('env_default')
    })

    it('falls through when only OM_AI_PROVIDER is registered but unconfigured', () => {
      const anthropic = makeProvider({ id: 'anthropic', isConfigured: () => true })
      const openai = makeProvider({ id: 'openai', isConfigured: () => false })
      const { registry } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: {
          OM_AI_PROVIDER: 'openai',
        },
      })
      const resolution = factory.resolveModel({})
      expect(resolution.providerId).toBe('anthropic')
      expect(resolution.modelId).toBe('provider-default-model')
      expect(resolution.source).toBe('provider_default')
    })

    it('does not mix an OM_AI_PROVIDER/OM_AI_MODEL pair into a different configured provider', () => {
      const anthropic = makeProvider({ id: 'anthropic', isConfigured: () => false })
      const openai = makeProvider({ id: 'openai', isConfigured: () => true })
      const { registry } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: {
          OM_AI_PROVIDER: 'anthropic',
          OM_AI_MODEL: 'claude-sonnet-4-20250514',
        },
      })
      expect(() => factory.resolveModel({})).toThrow(AiModelFactoryError)
    })

    it('slash-qualified OM_AI_MODEL resets the provider for that resolution', () => {
      const anthropic = makeProvider({ id: 'anthropic' })
      const openai = makeProvider({ id: 'openai' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: { OM_AI_MODEL: 'openai/gpt-5-mini' },
      })
      const resolution = factory.resolveModel({})
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['openai'] }),
      )
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-5-mini')
      expect(resolution.source).toBe('env_default')
    })

    it('does not split DeepInfra-style model ids that look like slash shorthand', () => {
      const deepinfra = makeProvider({ id: 'deepinfra' })
      const { registry, spy } = makeMultiProviderRegistry([deepinfra])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: { OM_AI_MODEL: 'meta-llama/Llama-3.3-70B-Instruct-Turbo' },
      })
      const resolution = factory.resolveModel({})
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: undefined }),
      )
      expect(resolution.providerId).toBe('deepinfra')
      expect(resolution.modelId).toBe('meta-llama/Llama-3.3-70B-Instruct-Turbo')
      expect(resolution.source).toBe('env_default')
    })

    it('preserves slashy LM Studio model ids while honoring underscored provider env aliases', () => {
      const lmStudio = makeProvider({ id: 'lm-studio' })
      const openai = makeProvider({ id: 'openai' })
      const { registry, spy } = makeMultiProviderRegistry([openai, lmStudio])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: {
          OM_AI_PROVIDER: 'lm_studio',
          OM_AI_MODEL: 'qwen/qwen3.5-9b',
        },
      })
      const resolution = factory.resolveModel({})
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['lm-studio'] }),
      )
      expect(resolution.providerId).toBe('lm-studio')
      expect(resolution.modelId).toBe('qwen/qwen3.5-9b')
      expect(resolution.source).toBe('env_default')
    })

    it('honors underscore aliases for module and agent provider defaults', () => {
      const lmStudio = makeProvider({ id: 'lm-studio' })
      const openai = makeProvider({ id: 'openai' })
      const { registry, spy } = makeMultiProviderRegistry([openai, lmStudio])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: {
          OM_AI_CATALOG_PROVIDER: 'lm_studio',
        },
      })
      const moduleOnlyResolution = factory.resolveModel({
        moduleId: 'catalog',
      })
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['lm-studio'] }),
      )
      expect(moduleOnlyResolution.providerId).toBe('lm-studio')

      const agentAliasResolution = factory.resolveModel({
        moduleId: 'catalog',
        agentDefaultProvider: 'lm_studio',
        agentDefaultModel: 'agent-model',
      })
      expect(agentAliasResolution.providerId).toBe('lm-studio')
      expect(agentAliasResolution.modelId).toBe('agent-model')
    })

    it('agent_default still beats env_default at lower priority', () => {
      const anthropic = makeProvider({ id: 'anthropic' })
      const { registry } = makeMultiProviderRegistry([anthropic])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: { OM_AI_MODEL: 'fallback-model' },
      })
      const resolution = factory.resolveModel({ agentDefaultModel: 'agent-wins' })
      expect(resolution.modelId).toBe('agent-wins')
      expect(resolution.source).toBe('agent_default')
    })
  })

  describe('Phase 1 — agentDefaultProvider, OM_AI_<MODULE>_PROVIDER, providerOverride, slash-shorthand on every source', () => {
    it('agentDefaultProvider seeds the provider-axis order hint', () => {
      const anthropic = makeProvider({ id: 'anthropic', defaultModel: 'claude-sonnet' })
      const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, { registry, env: {} })
      const resolution = factory.resolveModel({ agentDefaultProvider: 'openai' })
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['openai'] }),
      )
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-4o-mini')
      expect(resolution.source).toBe('provider_default')
    })

    it('agentDefaultProvider beats OM_AI_<MODULE>_PROVIDER for the provider axis (Option A)', () => {
      const anthropic = makeProvider({ id: 'anthropic', defaultModel: 'claude-sonnet' })
      const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
      const google = makeProvider({ id: 'google', defaultModel: 'gemini-1.5-pro' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai, google])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: { OM_AI_CATALOG_PROVIDER: 'google' },
      })
      const resolution = factory.resolveModel({
        moduleId: 'catalog',
        agentDefaultProvider: 'openai',
      })
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['openai'] }),
      )
      expect(resolution.providerId).toBe('openai')
    })

    it('falls back to legacy <MODULE>_AI_PROVIDER when OM_AI_<MODULE>_PROVIDER and agentDefaultProvider are unset', () => {
      const anthropic = makeProvider({ id: 'anthropic', defaultModel: 'claude-sonnet' })
      const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
      const google = makeProvider({ id: 'google', defaultModel: 'gemini-1.5-pro' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai, google])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: { CATALOG_AI_PROVIDER: 'google' },
      })
      const resolution = factory.resolveModel({
        moduleId: 'catalog',
      })
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['google'] }),
      )
      expect(resolution.providerId).toBe('google')
    })

    it('prefers OM_AI_<MODULE>_PROVIDER over legacy <MODULE>_AI_PROVIDER', () => {
      const anthropic = makeProvider({ id: 'anthropic' })
      const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
      const google = makeProvider({ id: 'google', defaultModel: 'gemini-1.5-pro' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai, google])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: {
          OM_AI_CATALOG_PROVIDER: 'openai',
          CATALOG_AI_PROVIDER: 'google',
        },
      })
      const resolution = factory.resolveModel({ moduleId: 'catalog' })
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['openai'] }),
      )
      expect(resolution.providerId).toBe('openai')
    })

    it('providerOverride beats OM_AI_<MODULE>_PROVIDER for the provider axis', () => {
      const anthropic = makeProvider({ id: 'anthropic' })
      const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
      const google = makeProvider({ id: 'google', defaultModel: 'gemini-1.5-pro' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai, google])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: { OM_AI_CATALOG_PROVIDER: 'google' },
      })
      const resolution = factory.resolveModel({
        moduleId: 'catalog',
        providerOverride: 'openai',
      })
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['openai'] }),
      )
      expect(resolution.providerId).toBe('openai')
    })

    it('slash-qualified agentDefaultModel provides both provider hint and model id', () => {
      const anthropic = makeProvider({ id: 'anthropic' })
      const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, { registry, env: {} })
      const resolution = factory.resolveModel({
        agentDefaultModel: 'openai/gpt-5-mini',
      })
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['openai'] }),
      )
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-5-mini')
      expect(resolution.source).toBe('agent_default')
    })

    it('does not send a slash-qualified agent default model to a fallback provider', () => {
      const anthropic = makeProvider({ id: 'anthropic', isConfigured: () => false })
      const openai = makeProvider({ id: 'openai', isConfigured: () => true })
      const { registry } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, { registry, env: {} })
      expect(() =>
        factory.resolveModel({
          agentDefaultModel: 'anthropic/claude-sonnet-4-20250514',
        }),
      ).toThrow(AiModelFactoryError)
    })

    it('does not send an agent default provider/model pair to a fallback provider', () => {
      const anthropic = makeProvider({ id: 'anthropic', isConfigured: () => false })
      const openai = makeProvider({ id: 'openai', isConfigured: () => true })
      const { registry } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, { registry, env: {} })
      expect(() =>
        factory.resolveModel({
          agentDefaultProvider: 'anthropic',
          agentDefaultModel: 'claude-sonnet-4-20250514',
        }),
      ).toThrow(AiModelFactoryError)
    })

    it('slash-qualified OM_AI_<MODULE>_MODEL provides both provider hint and model id', () => {
      const anthropic = makeProvider({ id: 'anthropic' })
      const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: { OM_AI_CATALOG_MODEL: 'openai/gpt-5' },
      })
      const resolution = factory.resolveModel({ moduleId: 'catalog' })
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['openai'] }),
      )
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-5')
      expect(resolution.source).toBe('module_env')
    })

    it('slash-qualified callerOverride provides both provider hint and model id', () => {
      const anthropic = makeProvider({ id: 'anthropic' })
      const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, { registry, env: {} })
      const resolution = factory.resolveModel({ callerOverride: 'openai/gpt-5-mini' })
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['openai'] }),
      )
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-5-mini')
      expect(resolution.source).toBe('caller_override')
    })

    it('cross-axis tie-break: slash-qualified higher-priority model wins over lower-priority plain provider', () => {
      const anthropic = makeProvider({ id: 'anthropic', defaultModel: 'claude-sonnet' })
      const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
      const { registry, spy } = makeMultiProviderRegistry([anthropic, openai])
      const factory = createModelFactory(fakeContainer, { registry, env: {} })
      const resolution = factory.resolveModel({
        callerOverride: 'openai/gpt-5-mini',
        agentDefaultProvider: 'anthropic',
      })
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: ['openai'] }),
      )
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-5-mini')
    })

    it('DeepInfra-style model id in agentDefaultModel is not split (registry guard)', () => {
      const deepinfra = makeProvider({ id: 'deepinfra' })
      const { registry, spy } = makeMultiProviderRegistry([deepinfra])
      const factory = createModelFactory(fakeContainer, { registry, env: {} })
      const resolution = factory.resolveModel({
        agentDefaultModel: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
      })
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({ order: undefined }),
      )
      expect(resolution.modelId).toBe('meta-llama/Llama-3.3-70B-Instruct-Turbo')
      expect(resolution.source).toBe('agent_default')
    })
  })

  describe('Phase 2 — agentDefaultBaseUrl, <MODULE>_AI_BASE_URL, baseUrlOverride', () => {
    function makeBaseUrlProviderWithSpy(): {
      provider: FakeProvider
      createModel: jest.Mock<unknown, [{ modelId: string; apiKey: string; baseURL?: string }]>
    } {
      const createModel = jest.fn(
        (options: { modelId: string; apiKey: string; baseURL?: string }) => ({
          kind: 'fake-model',
          ...options,
        }),
      ) as jest.Mock<unknown, [{ modelId: string; apiKey: string; baseURL?: string }]>
      const provider = makeProvider({
        createModel: createModel as unknown as FakeProvider['createModel'],
      })
      return { provider, createModel }
    }

    it('omits baseURL from AiModelResolution when no caller-side source applies', () => {
      const { provider, createModel } = makeBaseUrlProviderWithSpy()
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
      const resolution = factory.resolveModel({})
      expect(resolution.baseURL).toBeUndefined()
      expect(createModel).toHaveBeenCalledWith(
        expect.objectContaining({ baseURL: undefined }),
      )
    })

    it('forwards agentDefaultBaseUrl to provider.createModel and surfaces it on AiModelResolution', () => {
      const { provider, createModel } = makeBaseUrlProviderWithSpy()
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
      const resolution = factory.resolveModel({
        agentDefaultBaseUrl: 'https://agent.example.com/v1',
      })
      expect(resolution.baseURL).toBe('https://agent.example.com/v1')
      expect(createModel).toHaveBeenCalledWith(
        expect.objectContaining({ baseURL: 'https://agent.example.com/v1' }),
      )
    })

    it('agentDefaultBaseUrl beats <MODULE>_AI_BASE_URL env for the baseURL axis (Option A)', () => {
      const { provider, createModel } = makeBaseUrlProviderWithSpy()
      const env = { CATALOG_AI_BASE_URL: 'https://catalog-env.example.com/v1' }
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
      const resolution = factory.resolveModel({
        moduleId: 'catalog',
        agentDefaultBaseUrl: 'https://agent.example.com/v1',
      })
      expect(resolution.baseURL).toBe('https://agent.example.com/v1')
      expect(createModel).toHaveBeenCalledWith(
        expect.objectContaining({ baseURL: 'https://agent.example.com/v1' }),
      )
    })

    it('baseUrlOverride beats <MODULE>_AI_BASE_URL env and agentDefaultBaseUrl', () => {
      const { provider, createModel } = makeBaseUrlProviderWithSpy()
      const env = { CATALOG_AI_BASE_URL: 'https://catalog-env.example.com/v1' }
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
      const resolution = factory.resolveModel({
        moduleId: 'catalog',
        agentDefaultBaseUrl: 'https://agent.example.com/v1',
        baseUrlOverride: 'https://caller.example.com/v1',
      })
      expect(resolution.baseURL).toBe('https://caller.example.com/v1')
      expect(createModel).toHaveBeenCalledWith(
        expect.objectContaining({ baseURL: 'https://caller.example.com/v1' }),
      )
    })

    it('uppercases moduleId when deriving the <MODULE>_AI_BASE_URL env var name', () => {
      const { provider, createModel } = makeBaseUrlProviderWithSpy()
      const env = { INBOX_OPS_AI_BASE_URL: 'https://inbox-env.example.com/v1' }
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
      const resolution = factory.resolveModel({ moduleId: 'inbox_ops' })
      expect(resolution.baseURL).toBe('https://inbox-env.example.com/v1')
      expect(createModel).toHaveBeenCalledWith(
        expect.objectContaining({ baseURL: 'https://inbox-env.example.com/v1' }),
      )
    })

    it('treats empty baseUrlOverride as "no override" and falls through to env', () => {
      const { provider, createModel } = makeBaseUrlProviderWithSpy()
      const env = { CATALOG_AI_BASE_URL: 'https://catalog-env.example.com/v1' }
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
      const resolution = factory.resolveModel({
        moduleId: 'catalog',
        baseUrlOverride: '   ',
      })
      expect(resolution.baseURL).toBe('https://catalog-env.example.com/v1')
      expect(createModel).toHaveBeenCalledWith(
        expect.objectContaining({ baseURL: 'https://catalog-env.example.com/v1' }),
      )
    })

    it('skips <MODULE>_AI_BASE_URL lookup when moduleId is undefined', () => {
      const { provider, createModel } = makeBaseUrlProviderWithSpy()
      const env = { CATALOG_AI_BASE_URL: 'https://catalog-env.example.com/v1' }
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
      const resolution = factory.resolveModel({
        agentDefaultBaseUrl: 'https://agent.example.com/v1',
      } satisfies AiModelFactoryInput)
      expect(resolution.baseURL).toBe('https://agent.example.com/v1')
      expect(createModel).toHaveBeenCalledWith(
        expect.objectContaining({ baseURL: 'https://agent.example.com/v1' }),
      )
    })

    it('baseURL axis is independent of model + provider axes (composes with caller_override)', () => {
      const { provider, createModel } = makeBaseUrlProviderWithSpy()
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
      const resolution = factory.resolveModel({
        callerOverride: 'caller-model',
        baseUrlOverride: 'https://caller.example.com/v1',
      })
      expect(resolution.source).toBe('caller_override')
      expect(resolution.modelId).toBe('caller-model')
      expect(resolution.baseURL).toBe('https://caller.example.com/v1')
      expect(createModel).toHaveBeenCalledWith({
        modelId: 'caller-model',
        apiKey: 'test-api-key',
        baseURL: 'https://caller.example.com/v1',
      })
    })
  })
})

describe('parseSlashShorthand', () => {
  const registry = {
    get: (id: string) =>
      id === 'openai'
        ? ({ id: 'openai', defaultModel: 'gpt-4o-mini' } as never)
        : null,
  }

  it('returns the model id unchanged when there is no slash', () => {
    expect(parseSlashShorthand('gpt-5-mini', registry)).toEqual({
      providerHint: null,
      modelId: 'gpt-5-mini',
    })
  })

  it('splits a slash-qualified token when the prefix matches a registered provider', () => {
    expect(parseSlashShorthand('openai/gpt-5-mini', registry)).toEqual({
      providerHint: 'openai',
      modelId: 'gpt-5-mini',
    })
  })

  it('returns the whole token when the prefix does not match a registered provider', () => {
    expect(parseSlashShorthand('meta-llama/Llama-3.3-70B', registry)).toEqual({
      providerHint: null,
      modelId: 'meta-llama/Llama-3.3-70B',
    })
    expect(parseSlashShorthand('qwen/qwen3.5-9b', registry)).toEqual({
      providerHint: null,
      modelId: 'qwen/qwen3.5-9b',
    })
  })

  it('treats empty prefixes or suffixes as plain model ids', () => {
    expect(parseSlashShorthand('/gpt-5-mini', registry)).toEqual({
      providerHint: null,
      modelId: '/gpt-5-mini',
    })
    expect(parseSlashShorthand('openai/', registry)).toEqual({
      providerHint: null,
      modelId: 'openai/',
    })
  })

  it('disables parsing when the registry does not expose `get`', () => {
    expect(parseSlashShorthand('openai/gpt-5-mini', {})).toEqual({
      providerHint: null,
      modelId: 'openai/gpt-5-mini',
    })
  })
})

describe('Phase 4a — tenantOverride, requestOverride, allowRuntimeOverride (renamed from allowRuntimeModelOverride)', () => {
  function makeMultiRegistry(providers: FakeProvider[]): AiModelFactoryRegistry {
    return {
      resolveFirstConfigured: (options) => {
        const order = options?.order
        if (order && order.length > 0) {
          for (const id of order) {
            const found = providers.find((p) => p.id === id)
            if (found && found.isConfigured()) return found as unknown as ReturnType<AiModelFactoryRegistry['resolveFirstConfigured']>
          }
          const listed = new Set(order)
          for (const p of providers) {
            if (!listed.has(p.id) && p.isConfigured()) return p as unknown as ReturnType<AiModelFactoryRegistry['resolveFirstConfigured']>
          }
          return null
        }
        return providers.find((p) => p.isConfigured()) as unknown as ReturnType<AiModelFactoryRegistry['resolveFirstConfigured']> ?? null
      },
      get: (id: string) => providers.find((p) => p.id === id) as unknown as ReturnType<NonNullable<AiModelFactoryRegistry['get']>> ?? null,
    }
  }

  it('requestOverride wins over callerOverride for both model and provider axes', () => {
    const anthropic = makeProvider({ id: 'anthropic' })
    const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
    const factory = createModelFactory({} as AwilixContainer, {
      registry: makeMultiRegistry([anthropic, openai]),
      env: {},
    })
    const resolution = factory.resolveModel({
      callerOverride: 'some-caller-model',
      requestOverride: { providerId: 'openai', modelId: 'gpt-5-mini' },
    })
    expect(resolution.source).toBe('request_override')
    expect(resolution.modelId).toBe('gpt-5-mini')
    expect(resolution.providerId).toBe('openai')
  })

  it('per-agent agentOverride beats agentDefaultModel and tenantOverride', () => {
    const anthropic = makeProvider({ id: 'anthropic' })
    const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
    const factory = createModelFactory({} as AwilixContainer, {
      registry: makeMultiRegistry([anthropic, openai]),
      env: {},
    })
    const resolution = factory.resolveModel({
      agentOverride: { providerId: 'openai', modelId: 'per-agent-model' },
      agentDefaultProvider: 'anthropic',
      agentDefaultModel: 'agent-model',
      tenantOverride: { providerId: 'anthropic', modelId: 'tenant-model' },
    })
    expect(resolution.source).toBe('agent_override')
    expect(resolution.modelId).toBe('per-agent-model')
    expect(resolution.providerId).toBe('openai')
  })

  it('agentDefaultModel beats org/tenant default tenantOverride (Option A)', () => {
    const anthropic = makeProvider({ id: 'anthropic' })
    const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
    const factory = createModelFactory({} as AwilixContainer, {
      registry: makeMultiRegistry([anthropic, openai]),
      env: {},
    })
    const resolution = factory.resolveModel({
      tenantOverride: { providerId: 'openai', modelId: 'tenant-model' },
      agentDefaultProvider: 'anthropic',
      agentDefaultModel: 'agent-model',
    })
    expect(resolution.source).toBe('agent_default')
    expect(resolution.modelId).toBe('agent-model')
    expect(resolution.providerId).toBe('anthropic')
  })

  it('agentDefaultProvider without agentDefaultModel does not inherit a different provider model from tenantOverride', () => {
    const anthropic = makeProvider({ id: 'anthropic', defaultModel: 'claude-default' })
    const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
    const factory = createModelFactory({} as AwilixContainer, {
      registry: makeMultiRegistry([anthropic, openai]),
      env: {},
    })
    const resolution = factory.resolveModel({
      agentDefaultProvider: 'anthropic',
      tenantOverride: { providerId: 'openai', modelId: 'gpt-5-mini' },
    })
    expect(resolution.providerId).toBe('anthropic')
    expect(resolution.modelId).toBe('claude-default')
    expect(resolution.source).toBe('provider_default')
  })

  it('tenantOverride beats module_env, global_env, and provider_default when agent has no explicit model', () => {
    const anthropic = makeProvider({ id: 'anthropic' })
    const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-4o-mini' })
    const factory = createModelFactory({} as AwilixContainer, {
      registry: makeMultiRegistry([anthropic, openai]),
      env: {
        OM_AI_CATALOG_MODEL: 'module-model',
        OM_AI_MODEL: 'global-model',
      },
    })
    const resolution = factory.resolveModel({
      moduleId: 'catalog',
      tenantOverride: { providerId: 'openai', modelId: 'tenant-model' },
    })
    expect(resolution.source).toBe('tenant_override')
    expect(resolution.modelId).toBe('tenant-model')
    expect(resolution.providerId).toBe('openai')
  })

  it('allowRuntimeOverride: false skips requestOverride, agentOverride, and tenantOverride', () => {
    const provider = makeProvider({ defaultModel: 'provider-default-model' })
    const factory = createModelFactory({} as AwilixContainer, makeFactoryDeps(provider, {
      OM_AI_CATALOG_MODEL: 'module-fallback-model',
    }))

    const withAgentDefault = factory.resolveModel({
      allowRuntimeOverride: false,
      requestOverride: { modelId: 'blocked-request-model' },
      agentOverride: { modelId: 'blocked-agent-override' },
      agentDefaultModel: 'agent-wins',
      tenantOverride: { modelId: 'blocked-tenant-model' },
      moduleId: 'catalog',
    })
    expect(withAgentDefault.source).toBe('agent_default')
    expect(withAgentDefault.modelId).toBe('agent-wins')

    const withoutAgentDefault = factory.resolveModel({
      allowRuntimeOverride: false,
      requestOverride: { modelId: 'blocked-request-model' },
      agentOverride: { modelId: 'blocked-agent-override' },
      tenantOverride: { modelId: 'blocked-tenant-model' },
      moduleId: 'catalog',
    })
    expect(withoutAgentDefault.source).toBe('module_env')
    expect(withoutAgentDefault.modelId).toBe('module-fallback-model')
  })

  it('allowlist still overrides disallowed agentDefaultModel', () => {
    const anthropic = makeProvider({ id: 'anthropic', defaultModel: 'claude-haiku-4-5' })
    const openai = makeProvider({ id: 'openai', defaultModel: 'gpt-5-mini' })
    const factory = createModelFactory({} as AwilixContainer, {
      registry: makeMultiRegistry([anthropic, openai]),
      env: {
        OM_AI_AVAILABLE_PROVIDERS: 'openai',
        OM_AI_AVAILABLE_MODELS_OPENAI: 'gpt-5-mini',
      },
    })
    const resolution = factory.resolveModel({
      agentDefaultProvider: 'anthropic',
      agentDefaultModel: 'claude-sonnet-4-5',
      tenantOverride: { providerId: 'openai', modelId: 'gpt-5-mini' },
    })
    expect(resolution.source).toBe('allowlist_fallback')
    expect(resolution.providerId).toBe('openai')
    expect(resolution.modelId).toBe('gpt-5-mini')
    expect(resolution.allowlistFallback?.originalProviderId).toBe('anthropic')
    expect(resolution.allowlistFallback?.originalModelId).toBe('claude-sonnet-4-5')

    // Slash-qualified agentDefaultModel pinned to a disallowed provider must not
    // bleed onto the replacement provider even when OM_AI_AVAILABLE_MODELS_<PROVIDER> is unset.
    const providerOnlyAllowlistFactory = createModelFactory({} as AwilixContainer, {
      registry: makeMultiRegistry([anthropic, openai]),
      env: {
        OM_AI_AVAILABLE_PROVIDERS: 'openai',
      },
    })
    const slashFallback = providerOnlyAllowlistFactory.resolveModel({
      agentDefaultModel: 'anthropic/claude-sonnet-4-5',
    })
    expect(slashFallback.source).toBe('allowlist_fallback')
    expect(slashFallback.providerId).toBe('openai')
    expect(slashFallback.modelId).toBe('gpt-5-mini')
  })

  it('allowRuntimeOverride: false skips requestOverride (step 1)', () => {
    const provider = makeProvider()
    const factory = createModelFactory({} as AwilixContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({
      allowRuntimeOverride: false,
      requestOverride: { modelId: 'blocked-model' },
      agentDefaultModel: 'agent-wins',
    })
    expect(resolution.source).toBe('agent_default')
    expect(resolution.modelId).toBe('agent-wins')
  })

  it('allowRuntimeOverride: false skips tenantOverride (step 3)', () => {
    const provider = makeProvider()
    const factory = createModelFactory({} as AwilixContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({
      allowRuntimeOverride: false,
      tenantOverride: { modelId: 'blocked-tenant-model' },
      agentDefaultModel: 'agent-wins',
    })
    expect(resolution.source).toBe('agent_default')
    expect(resolution.modelId).toBe('agent-wins')
  })

  it('allowRuntimeOverride: false still honors callerOverride (step 2)', () => {
    const provider = makeProvider()
    const factory = createModelFactory({} as AwilixContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({
      allowRuntimeOverride: false,
      callerOverride: 'caller-still-wins',
      tenantOverride: { modelId: 'blocked' },
    })
    expect(resolution.source).toBe('caller_override')
    expect(resolution.modelId).toBe('caller-still-wins')
  })

  it('allowRuntimeOverride: true (default) honors tenantOverride', () => {
    const provider = makeProvider()
    const factory = createModelFactory({} as AwilixContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({
      tenantOverride: { modelId: 'tenant-model' },
    })
    expect(resolution.source).toBe('tenant_override')
    expect(resolution.modelId).toBe('tenant-model')
  })

  it('requestOverride baseURL is resolved when runtimeOverrides are allowed', () => {
    const provider = makeProvider()
    const factory = createModelFactory({} as AwilixContainer, makeFactoryDeps(provider, {
      AI_RUNTIME_BASEURL_ALLOWLIST: 'custom.example.com',
    }))
    const resolution = factory.resolveModel({
      requestOverride: { baseURL: 'https://custom.example.com/v1' },
    })
    expect(resolution.baseURL).toBe('https://custom.example.com/v1')
  })

  it('agentOverride baseURL beats agentDefaultBaseUrl while agentDefaultBaseUrl beats tenantOverride baseURL', () => {
    const provider = makeProvider()
    const factory = createModelFactory({} as AwilixContainer, makeFactoryDeps(provider, {
      AI_RUNTIME_BASEURL_ALLOWLIST: 'agent-override.example.com,tenant.example.com',
    }))
    const withAgentOverride = factory.resolveModel({
      agentOverride: { baseURL: 'https://agent-override.example.com/v1' },
      agentDefaultBaseUrl: 'https://agent.example.com/v1',
      tenantOverride: { baseURL: 'https://tenant.example.com/v1' },
    })
    expect(withAgentOverride.baseURL).toBe('https://agent-override.example.com/v1')

    const withAgentDefault = factory.resolveModel({
      agentDefaultBaseUrl: 'https://agent.example.com/v1',
      tenantOverride: { baseURL: 'https://tenant.example.com/v1' },
    })
    expect(withAgentDefault.baseURL).toBe('https://agent.example.com/v1')

    const withTenantDefault = factory.resolveModel({
      moduleId: 'catalog',
      tenantOverride: { baseURL: 'https://tenant.example.com/v1' },
    })
    expect(withTenantDefault.baseURL).toBe('https://tenant.example.com/v1')
  })

  it('allowRuntimeOverride: false suppresses requestOverride baseURL', () => {
    const provider = makeProvider()
    const factory = createModelFactory({} as AwilixContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({
      allowRuntimeOverride: false,
      requestOverride: { baseURL: 'https://blocked.example.com/v1' },
    })
    expect(resolution.baseURL).toBeUndefined()
  })

  describe('provider-scoped runtime base URLs', () => {
    const baseURL = 'https://model-proxy.example.invalid/v1'
    const request = { providerId: 'fixture-primary', baseURL }
    const createPrimaryModel = jest.fn()
    const createSecondaryModel = jest.fn()
    const { registry } = makeMultiProviderRegistry([
      makeProvider({ id: 'fixture-primary', createModel: createPrimaryModel }),
      makeProvider({ id: 'fixture-secondary', createModel: createSecondaryModel }),
    ])

    beforeEach(() => {
      createPrimaryModel.mockClear()
      createSecondaryModel.mockClear()
    })

    function makeScopedFactory() {
      return createModelFactory({} as AwilixContainer, {
        registry,
        env: { AI_RUNTIME_BASEURL_ALLOWLIST: 'fixture-primary=https://model-proxy.example.invalid' },
      })
    }

    it('passes a matching request URL to the selected adapter', () => {
      expect(makeScopedFactory().resolveModel({ requestOverride: request }).baseURL).toBe(baseURL)
      expect(createPrimaryModel).toHaveBeenCalledWith(expect.objectContaining({ baseURL }))
    })

    it.each([
      { requestOverride: { ...request, modelId: 'fixture-secondary/model' } },
      {
        requestOverride: request,
        tenantAllowlist: { allowedProviders: ['fixture-secondary'], allowedModelsByProvider: {} },
      },
    ])('rejects a request when model selection changes the effective provider (%j)', (input) => {
      expect(() => makeScopedFactory().resolveModel(input)).toThrow(
        'AI_RUNTIME_BASEURL_ALLOWLIST for the effective provider',
      )
      expect(createPrimaryModel).not.toHaveBeenCalled()
      expect(createSecondaryModel).not.toHaveBeenCalled()
    })

    it('refuses a stored URL scoped to another provider before a runtime adapter is constructed', () => {
      expect(() => makeScopedFactory().resolveModel({
        requestOverride: { providerId: 'fixture-secondary' },
        tenantOverride: request,
        rejectDisallowedSavedBaseURL: true,
      })).toThrow('The saved AI endpoint is no longer allowed')
      expect(createPrimaryModel).not.toHaveBeenCalled()
      expect(createSecondaryModel).not.toHaveBeenCalled()
    })

    it('checks an inherited stored URL after request-time provider selection', () => {
      const factory = makeScopedFactory()
      expect(factory.resolveModel({ tenantOverride: request }).baseURL).toBe(baseURL)
      expect(factory.resolveModel({
        requestOverride: { providerId: 'fixture-secondary' },
        tenantOverride: request,
        agentDefaultBaseUrl: 'https://agent-default.example.invalid/v1',
      })).toMatchObject({
        providerId: 'fixture-secondary',
        baseURL: 'https://agent-default.example.invalid/v1',
      })
      expect(createSecondaryModel).toHaveBeenCalledWith(
        expect.objectContaining({ baseURL: 'https://agent-default.example.invalid/v1' }),
      )
    })
  })

  describe('Phase 1780-5 — OM_AI_AVAILABLE_PROVIDERS / OM_AI_AVAILABLE_MODELS_<PROVIDER>', () => {
    let warnSpy: jest.Mock
    beforeEach(() => {
      warnSpy = testLogger.warn
    warnSpy.mockClear()
    })
    afterEach(() => {
      warnSpy.mockRestore()
    })

    it('passes through unchanged when no allowlist is configured', () => {
      const provider = makeProvider({ id: 'openai', defaultModel: 'gpt-5-mini' })
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
      const resolution = factory.resolveModel({ callerOverride: 'gpt-4o' })
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-4o')
      expect(resolution.allowlistFallback).toBeUndefined()
      expect(warnSpy).not.toHaveBeenCalled()
    })

    it('falls back to the agent default model when the resolved model is not allowlisted for the provider', () => {
      const provider = makeProvider({
        id: 'openai',
        defaultModel: 'gpt-5-mini',
        createModel: ({ modelId }) => ({ modelId }),
      })
      const env = { OM_AI_AVAILABLE_MODELS_OPENAI: 'gpt-5-mini' }
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
      const resolution = factory.resolveModel({
        callerOverride: 'gpt-4o',
        agentDefaultModel: 'gpt-5-mini',
      })
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-5-mini')
      expect(resolution.source).toBe('allowlist_fallback')
      expect(resolution.allowlistFallback).toEqual({
        originalProviderId: 'openai',
        originalModelId: 'gpt-4o',
        reason: expect.stringContaining('OM_AI_AVAILABLE_MODELS_OPENAI'),
      })
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Allowlist'),
        expect.anything(),
      )
    })

    it('falls back to the first allowlisted model when neither the resolved nor the provider default is allowed', () => {
      const provider = makeProvider({
        id: 'openai',
        defaultModel: 'gpt-5-mini',
      })
      const env = { OM_AI_AVAILABLE_MODELS_OPENAI: 'gpt-4o,gpt-4-turbo' }
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
      const resolution = factory.resolveModel({ callerOverride: 'gpt-5-pro' })
      expect(resolution.modelId).toBe('gpt-4o')
      expect(resolution.allowlistFallback).toBeDefined()
    })

    it('swaps to the agent default provider when the resolved provider is not allowlisted', () => {
      const blocked = makeProvider({
        id: 'anthropic',
        defaultModel: 'claude-haiku-4-5',
      })
      const replacement = makeProvider({
        id: 'openai',
        defaultModel: 'gpt-5-mini',
      })
      const env = { OM_AI_AVAILABLE_PROVIDERS: 'openai' }
      const { registry } = makeMultiProviderRegistry([blocked, replacement])
      const factory = createModelFactory(fakeContainer, { registry, env })
      const resolution = factory.resolveModel({
        agentDefaultProvider: 'openai',
        agentDefaultModel: 'gpt-5-mini',
        providerOverride: 'anthropic',
      })
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-5-mini')
      expect(resolution.source).toBe('allowlist_fallback')
      expect(resolution.allowlistFallback?.originalProviderId).toBe('anthropic')
    })

    it('accepts allowlisted (provider, model) pairs without intervention', () => {
      const provider = makeProvider({ id: 'openai', defaultModel: 'gpt-5-mini' })
      const env = {
        OM_AI_AVAILABLE_PROVIDERS: 'openai',
        OM_AI_AVAILABLE_MODELS_OPENAI: 'gpt-5-mini,gpt-4o',
      }
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
      const resolution = factory.resolveModel({ callerOverride: 'gpt-4o' })
      expect(resolution.providerId).toBe('openai')
      expect(resolution.modelId).toBe('gpt-4o')
      expect(resolution.source).toBe('caller_override')
      expect(resolution.allowlistFallback).toBeUndefined()
      expect(warnSpy).not.toHaveBeenCalled()
    })
  })

  describe('Phase 1780-6 — tenantAllowlist clipping', () => {
    let warnSpy: jest.Mock
    beforeEach(() => {
      warnSpy = testLogger.warn
    warnSpy.mockClear()
    })
    afterEach(() => {
      warnSpy.mockRestore()
    })

    it('clips a tenant-blocked model down to the agent default', () => {
      const provider = makeProvider({ id: 'openai', defaultModel: 'gpt-5-mini' })
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
      const resolution = factory.resolveModel({
        callerOverride: 'gpt-4o',
        agentDefaultModel: 'gpt-5-mini',
        tenantAllowlist: {
          allowedProviders: null,
          allowedModelsByProvider: { openai: ['gpt-5-mini'] },
        },
      })
      expect(resolution.modelId).toBe('gpt-5-mini')
      expect(resolution.source).toBe('allowlist_fallback')
      expect(resolution.allowlistFallback?.originalModelId).toBe('gpt-4o')
      expect(resolution.allowlistFallback?.reason).toContain('effective allowlist (env ∩ tenant)')
    })

    it('passes through when the resolved pair satisfies env and tenant', () => {
      const provider = makeProvider({ id: 'openai', defaultModel: 'gpt-5-mini' })
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
      const resolution = factory.resolveModel({
        callerOverride: 'gpt-5-mini',
        tenantAllowlist: {
          allowedProviders: ['openai'],
          allowedModelsByProvider: { openai: ['gpt-5-mini'] },
        },
      })
      expect(resolution.modelId).toBe('gpt-5-mini')
      expect(resolution.allowlistFallback).toBeUndefined()
    })

    it('treats an empty tenant model list as "no models permitted" and fails closed (AI-09)', () => {
      const provider = makeProvider({ id: 'openai', defaultModel: 'gpt-5-mini' })
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
      expect(() =>
        factory.resolveModel({
          callerOverride: 'gpt-4o',
          tenantAllowlist: {
            allowedProviders: null,
            allowedModelsByProvider: { openai: [] },
          },
        }),
      ).toThrow(AiModelFactoryError)
    })

    it('clipping is the intersection of env and tenant — env stays the outer constraint', () => {
      const provider = makeProvider({ id: 'openai', defaultModel: 'gpt-5-mini' })
      const env = { OM_AI_AVAILABLE_MODELS_OPENAI: 'gpt-5-mini' }
      const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider, env))
      const resolution = factory.resolveModel({
        callerOverride: 'gpt-4o',
        tenantAllowlist: {
          allowedProviders: null,
          allowedModelsByProvider: { openai: ['gpt-4o', 'gpt-5-mini'] },
        },
      })
      expect(resolution.modelId).toBe('gpt-5-mini')
      expect(resolution.allowlistFallback).toBeDefined()
    })
  })

  it('deprecated allowRuntimeModelOverride alias: false skips requestOverride (backward compat)', () => {
    const provider = makeProvider()
    const factory = createModelFactory({} as AwilixContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({
      allowRuntimeModelOverride: false,
      requestOverride: { modelId: 'blocked-model' },
      agentDefaultModel: 'agent-wins',
    })
    expect(resolution.source).toBe('agent_default')
    expect(resolution.modelId).toBe('agent-wins')
  })

  it('allowRuntimeOverride wins over deprecated allowRuntimeModelOverride when both present', () => {
    const provider = makeProvider()
    const factory = createModelFactory({} as AwilixContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({
      allowRuntimeOverride: true,
      allowRuntimeModelOverride: false,
      requestOverride: { modelId: 'override-model' },
      agentDefaultModel: 'agent-default',
    })
    expect(resolution.source).toBe('request_override')
    expect(resolution.modelId).toBe('override-model')
  })
})

describe('createModelFactory — end-user safety identifier + moderation capability', () => {
  // The shared makeProvider helper lists fields explicitly and does not carry
  // the optional mapEndUserIdentifier / supportsInputModeration members, so we
  // build providers inline here.
  type IdentifierProvider = FakeProvider & {
    mapEndUserIdentifier?: (identifier: string) => Record<string, unknown>
    supportsInputModeration?: boolean
  }
  function makeIdentifierProvider(overrides: Partial<IdentifierProvider> = {}): IdentifierProvider {
    return {
      id: 'test-provider',
      defaultModel: 'provider-default-model',
      resolveApiKey: () => 'test-api-key',
      createModel: (options) => ({ kind: 'fake-model', ...options }),
      isConfigured: () => true,
      ...overrides,
    }
  }

  it('emits the provider-mapped providerOptions fragment when an identifier is supplied', () => {
    const mapEndUserIdentifier = jest.fn((id: string) => ({ openai: { safetyIdentifier: id } }))
    const provider = makeIdentifierProvider({ mapEndUserIdentifier, supportsInputModeration: true })
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({ endUserIdentifier: 'hashed-user' })
    expect(mapEndUserIdentifier).toHaveBeenCalledWith('hashed-user')
    expect(resolution.providerOptions).toEqual({ openai: { safetyIdentifier: 'hashed-user' } })
    expect(resolution.supportsInputModeration).toBe(true)
  })

  it('forwards the identifier to the adapter createModel options', () => {
    const createModel = jest.fn((options: { modelId: string; apiKey: string }) => ({ ...options }))
    const provider = makeIdentifierProvider({
      createModel,
      mapEndUserIdentifier: (id: string) => ({ openai: { safetyIdentifier: id } }),
    })
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
    factory.resolveModel({ endUserIdentifier: 'hashed-user' })
    expect(createModel).toHaveBeenCalledWith(
      expect.objectContaining({ endUserIdentifier: 'hashed-user' }),
    )
  })

  it('omits providerOptions when no identifier is supplied', () => {
    const mapEndUserIdentifier = jest.fn((id: string) => ({ openai: { safety_identifier: id } }))
    const provider = makeIdentifierProvider({ mapEndUserIdentifier })
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({})
    expect(mapEndUserIdentifier).not.toHaveBeenCalled()
    expect(resolution.providerOptions).toBeUndefined()
  })

  it('omits providerOptions when the provider has no mapping, and reports moderation unsupported', () => {
    const provider = makeIdentifierProvider()
    const factory = createModelFactory(fakeContainer, makeFactoryDeps(provider))
    const resolution = factory.resolveModel({ endUserIdentifier: 'hashed-user' })
    expect(resolution.providerOptions).toBeUndefined()
    expect(resolution.supportsInputModeration).toBe(false)
  })
})

describe('createModelFactory — vendor-prefix gateways', () => {
  function gatewayProviders(
    overrides: { openrouterConfigured?: boolean } = {},
  ): FakeProvider[] {
    return [
      makeProvider({
        id: 'openrouter',
        defaultModel: 'meta-llama/llama-3.3-70b-instruct',
        usesVendorPrefixedModelIds: true,
        isConfigured: () => overrides.openrouterConfigured ?? true,
      }),
      makeProvider({
        id: 'requesty',
        defaultModel: 'openai/gpt-4o-mini',
        usesVendorPrefixedModelIds: true,
      }),
      makeProvider({ id: 'anthropic', defaultModel: 'claude-haiku-4-5' }),
      makeProvider({ id: 'openai', defaultModel: 'gpt-5-mini' }),
      makeProvider({ id: 'deepinfra', defaultModel: 'zai-org/GLM-5.1' }),
    ]
  }

  it('routes a vendor-prefixed model to the configured gateway (the core bug)', () => {
    const { registry } = makeMultiProviderRegistry(gatewayProviders())
    const factory = createModelFactory(fakeContainer, {
      registry,
      env: { OM_AI_PROVIDER: 'openrouter', OM_AI_MODEL: 'anthropic/claude-sonnet-4.5' },
    })
    const resolution = factory.resolveModel({})
    expect(resolution.providerId).toBe('openrouter')
    expect(resolution.modelId).toBe('anthropic/claude-sonnet-4.5')
  })

  it('routes a requesty openai/gpt-4o-mini id to requesty, not native openai', () => {
    const { registry } = makeMultiProviderRegistry(gatewayProviders())
    const factory = createModelFactory(fakeContainer, {
      registry,
      env: { OM_AI_PROVIDER: 'requesty', OM_AI_MODEL: 'openai/gpt-4o-mini' },
    })
    const resolution = factory.resolveModel({})
    expect(resolution.providerId).toBe('requesty')
    expect(resolution.modelId).toBe('openai/gpt-4o-mini')
  })

  it('strips one leading gateway prefix (openrouter/anthropic/claude → anthropic/claude)', () => {
    const { registry } = makeMultiProviderRegistry(gatewayProviders())
    const factory = createModelFactory(fakeContainer, {
      registry,
      env: { OM_AI_PROVIDER: 'openrouter', OM_AI_MODEL: 'openrouter/anthropic/claude-sonnet-4.5' },
    })
    const resolution = factory.resolveModel({})
    expect(resolution.providerId).toBe('openrouter')
    expect(resolution.modelId).toBe('anthropic/claude-sonnet-4.5')
  })

  it('does NOT suppress when the gateway is unconfigured (falls back to native anthropic)', () => {
    const { registry } = makeMultiProviderRegistry(
      gatewayProviders({ openrouterConfigured: false }),
    )
    const factory = createModelFactory(fakeContainer, {
      registry,
      env: { OM_AI_PROVIDER: 'openrouter', OM_AI_MODEL: 'anthropic/claude-sonnet-4.5' },
    })
    const resolution = factory.resolveModel({})
    expect(resolution.providerId).toBe('anthropic')
    expect(resolution.modelId).toBe('claude-sonnet-4.5')
  })

  it('a caller slash-pin still wins over a global gateway', () => {
    const { registry } = makeMultiProviderRegistry(gatewayProviders())
    const factory = createModelFactory(fakeContainer, {
      registry,
      env: { OM_AI_PROVIDER: 'openrouter' },
    })
    const resolution = factory.resolveModel({ callerOverride: 'openai/gpt-5-mini' })
    expect(resolution.source).toBe('caller_override')
    expect(resolution.providerId).toBe('openai')
    expect(resolution.modelId).toBe('gpt-5-mini')
  })

  it('leaves a native (non-gateway) provider hint splitting unchanged', () => {
    const { registry } = makeMultiProviderRegistry(gatewayProviders())
    const factory = createModelFactory(fakeContainer, {
      registry,
      env: { OM_AI_PROVIDER: 'anthropic', OM_AI_MODEL: 'anthropic/claude-sonnet-4.5' },
    })
    const resolution = factory.resolveModel({})
    expect(resolution.providerId).toBe('anthropic')
    expect(resolution.modelId).toBe('claude-sonnet-4.5')
  })

  it('applies per-tier on the module axis (OM_AI_<MODULE>_PROVIDER gateway)', () => {
    const { registry } = makeMultiProviderRegistry(gatewayProviders())
    const factory = createModelFactory(fakeContainer, {
      registry,
      env: {
        OM_AI_INBOX_OPS_PROVIDER: 'openrouter',
        OM_AI_INBOX_OPS_MODEL: 'anthropic/claude-sonnet-4.5',
      },
    })
    const resolution = factory.resolveModel({ moduleId: 'inbox_ops' })
    expect(resolution.source).toBe('module_env')
    expect(resolution.providerId).toBe('openrouter')
    expect(resolution.modelId).toBe('anthropic/claude-sonnet-4.5')
  })

  it('keeps an unregistered vendor prefix whole even without the gateway flag (regression guard)', () => {
    const { registry } = makeMultiProviderRegistry(gatewayProviders())
    const factory = createModelFactory(fakeContainer, {
      registry,
      env: { OM_AI_PROVIDER: 'deepinfra', OM_AI_MODEL: 'meta-llama/Llama-3.3-70B-Instruct-Turbo' },
    })
    const resolution = factory.resolveModel({})
    expect(resolution.providerId).toBe('deepinfra')
    expect(resolution.modelId).toBe('meta-llama/Llama-3.3-70B-Instruct-Turbo')
  })
})

describe('parseTierModel', () => {
  const { registry } = makeMultiProviderRegistry([
    makeProvider({ id: 'openrouter', usesVendorPrefixedModelIds: true }),
    makeProvider({ id: 'anthropic' }),
  ])
  const env: Record<string, string | undefined> = {}

  it('keeps a vendor-prefixed token whole for a configured gateway hint', () => {
    expect(parseTierModel('anthropic/claude-sonnet-4.5', 'openrouter', registry, env)).toEqual({
      providerHint: 'openrouter',
      modelId: 'anthropic/claude-sonnet-4.5',
    })
  })

  it('strips one leading gateway prefix', () => {
    expect(parseTierModel('openrouter/anthropic/claude', 'openrouter', registry, env)).toEqual({
      providerHint: 'openrouter',
      modelId: 'anthropic/claude',
    })
  })

  it('falls back to parseSlashShorthand when the tier hint is not a gateway', () => {
    expect(parseTierModel('anthropic/claude', 'anthropic', registry, env)).toEqual(
      parseSlashShorthand('anthropic/claude', registry),
    )
  })

  it('falls back to parseSlashShorthand when there is no tier provider hint', () => {
    expect(parseTierModel('anthropic/claude', null, registry, env)).toEqual({
      providerHint: 'anthropic',
      modelId: 'claude',
    })
  })
})

describe('createModelFactory — fail-closed allowlist enforcement (AI-09)', () => {
  it('throws AiModelFactoryError(allowlist_no_allowed_model) when allowed provider is unconfigured and only disallowed provider is configured', () => {
    const { registry } = makeMultiProviderRegistry([
      makeProvider({ id: 'openai', defaultModel: 'gpt-5-mini', isConfigured: (e) => Boolean(e?.OPENAI_API_KEY) }),
      makeProvider({ id: 'anthropic', defaultModel: 'claude-haiku-4-5', isConfigured: (e) => Boolean(e?.ANTHROPIC_API_KEY) }),
    ])
    const factory = createModelFactory(fakeContainer, {
      registry,
      env: {
        OPENAI_API_KEY: 'sk-openai',
        OM_AI_AVAILABLE_PROVIDERS: 'anthropic',
      },
    })

    expect(() => factory.resolveModel({})).toThrow(AiModelFactoryError)
    try {
      factory.resolveModel({})
    } catch (error) {
      expect(error).toBeInstanceOf(AiModelFactoryError)
      expect((error as AiModelFactoryError).code).toBe('allowlist_no_allowed_model')
    }
  })

  it('throws AiModelFactoryError(allowlist_no_allowed_model) when tenant allowlist permits zero providers or zero models for the provider', () => {
    const { registry } = makeMultiProviderRegistry([
      makeProvider({ id: 'openai', defaultModel: 'gpt-5-mini' }),
    ])
    const factory = createModelFactory(fakeContainer, {
      registry,
      env: { OPENAI_API_KEY: 'sk-openai' },
    })

    expect(() => factory.resolveModel({
      tenantAllowlist: { allowedProviders: [], allowedModelsByProvider: null },
    })).toThrow(AiModelFactoryError)

    expect(() => factory.resolveModel({
      tenantAllowlist: { allowedProviders: ['openai'], allowedModelsByProvider: { openai: [] } },
    })).toThrow(AiModelFactoryError)
  })

  it('forwards custom deps.env into pickAllowedProvider instead of consulting process.env', () => {
    const prevAnthropic = process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_API_KEY
    try {
      const { registry } = makeMultiProviderRegistry([
        makeProvider({
          id: 'openai',
          defaultModel: 'gpt-5-mini',
          isConfigured: (e) => Boolean(e?.OPENAI_API_KEY),
          resolveApiKey: (e) => (e?.OPENAI_API_KEY ? String(e.OPENAI_API_KEY) : null),
        }),
        makeProvider({
          id: 'anthropic',
          defaultModel: 'claude-haiku-4-5',
          isConfigured: (e) => Boolean(e?.ANTHROPIC_API_KEY),
          resolveApiKey: (e) => (e?.ANTHROPIC_API_KEY ? String(e.ANTHROPIC_API_KEY) : null),
        }),
      ])
      const factory = createModelFactory(fakeContainer, {
        registry,
        env: {
          OPENAI_API_KEY: 'sk-openai',
          ANTHROPIC_API_KEY: 'sk-anthropic-from-deps-env',
          OM_AI_PROVIDER: 'openai',
          OM_AI_AVAILABLE_PROVIDERS: 'anthropic',
        },
      })
      const resolution = factory.resolveModel({})
      expect(resolution.providerId).toBe('anthropic')
      expect(resolution.source).toBe('allowlist_fallback')
    } finally {
      if (prevAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = prevAnthropic
    }
  })
})
