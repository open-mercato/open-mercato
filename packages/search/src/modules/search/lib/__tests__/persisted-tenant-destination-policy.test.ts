import { resolveEmbeddingConfig } from '../embedding-config'
import { EmbeddingService } from '../../../../vector/services/embedding'
import { UnsafeOllamaBaseUrlError } from '../../../../vector/lib/ollama-url-safety'

describe('persisted tenant Ollama destination policy at load and embed time', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.OLLAMA_BASE_URL
    delete process.env.OM_SEARCH_OLLAMA_BASE_URL_ALLOWLIST
    delete process.env.OM_SEARCH_OLLAMA_ALLOW_PRIVATE
  })

  afterAll(() => {
    process.env = originalEnv
  })

  const disallowedTenantConfig = {
    providerId: 'ollama' as const,
    model: 'nomic-embed-text',
    dimension: 768,
    baseUrl: 'https://unapproved.attacker.example:11434',
    updatedAt: '2026-10-01T00:00:00.000Z',
  }

  it('refuses a pre-existing disallowed tenant Ollama baseUrl at resolveEmbeddingConfig load time', async () => {
    const resolver = {
      resolve: () => ({
        getRecord: jest.fn(async () => ({
          value: disallowedTenantConfig,
          source: 'tenant' as const,
        })),
        getValue: jest.fn(),
      }),
    }

    await expect(
      resolveEmbeddingConfig(resolver, { defaultValue: null, scope: { tenantId: 'tenant-legacy' } }),
    ).rejects.toMatchObject({
      name: 'UnsafeOllamaBaseUrlError',
      reason: 'operator_not_allowed',
    })
  })

  it('still allows reading a pre-existing disallowed tenant URL when allowDisallowedPersistedTenantBaseUrl is set for admin recovery', async () => {
    const resolver = {
      resolve: () => ({
        getRecord: jest.fn(async () => ({
          value: disallowedTenantConfig,
          source: 'tenant' as const,
        })),
        getValue: jest.fn(),
      }),
    }

    const loaded = await resolveEmbeddingConfig(resolver, {
      defaultValue: null,
      scope: { tenantId: 'tenant-legacy' },
      allowDisallowedPersistedTenantBaseUrl: true,
    })
    expect(loaded).toEqual(disallowedTenantConfig)
  })

  it('preserves a trusted instance-level fallback row when source is instance', async () => {
    const instanceConfig = {
      providerId: 'ollama' as const,
      model: 'nomic-embed-text',
      dimension: 768,
      baseUrl: 'https://instance-ollama.example.com:11434',
      updatedAt: '2026-10-01T00:00:00.000Z',
    }
    const resolver = {
      resolve: () => ({
        getRecord: jest.fn(async () => ({
          value: instanceConfig,
          source: 'instance' as const,
        })),
        getValue: jest.fn(),
      }),
    }

    const loaded = await resolveEmbeddingConfig(resolver, {
      defaultValue: null,
      scope: { tenantId: 'tenant-a' },
    })
    expect(loaded).toEqual(instanceConfig)
  })

  it('allows a persisted tenant Ollama baseUrl that is explicitly allowlisted over HTTPS', async () => {
    process.env.OM_SEARCH_OLLAMA_BASE_URL_ALLOWLIST = 'approved-ollama.example.com:11434'
    const allowedTenantConfig = {
      ...disallowedTenantConfig,
      baseUrl: 'https://approved-ollama.example.com:11434',
    }
    const resolver = {
      resolve: () => ({
        getRecord: jest.fn(async () => ({
          value: allowedTenantConfig,
          source: 'tenant' as const,
        })),
        getValue: jest.fn(),
      }),
    }

    const loaded = await resolveEmbeddingConfig(resolver, {
      defaultValue: null,
      scope: { tenantId: 'tenant-a' },
    })
    expect(loaded).toEqual(allowedTenantConfig)
  })

  it('fails closed when moduleConfigService only implements getValue and returns a disallowed tenant Ollama baseUrl', async () => {
    const resolver = {
      resolve: () => ({
        getValue: jest.fn(async () => disallowedTenantConfig),
      }),
    }

    await expect(
      resolveEmbeddingConfig(resolver, { defaultValue: null, scope: { tenantId: 'tenant-legacy' } }),
    ).rejects.toBeInstanceOf(UnsafeOllamaBaseUrlError)
  })

  it('refuses a disallowed tenant Ollama baseUrl at EmbeddingService embed/client-construction time', async () => {
    const service = new EmbeddingService({ enforceTenantDestinationPolicy: true })
    service.updateConfig(disallowedTenantConfig)

    await expect(service.createEmbedding('sensitive tenant query')).rejects.toThrow(
      'Ollama base URL rejected (operator_not_allowed)',
    )
  })
})
