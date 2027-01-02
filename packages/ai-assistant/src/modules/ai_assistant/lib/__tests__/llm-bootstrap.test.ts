import { llmProviderRegistry } from '@open-mercato/shared/lib/ai/llm-provider-registry'
import {
  registerBuiltInLlmProviders,
  resetLlmBootstrapState,
} from '../llm-bootstrap'

describe('llm-bootstrap — built-in provider registration', () => {
  beforeEach(() => {
    llmProviderRegistry.reset()
    resetLlmBootstrapState()
  })

  it('registers the three native providers and all OpenAI-compatible presets', () => {
    registerBuiltInLlmProviders()
    const ids = llmProviderRegistry.list().map((p) => p.id)

    // Native protocol adapters.
    expect(ids).toContain('anthropic')
    expect(ids).toContain('google')

    // OpenAI-compatible presets.
    expect(ids).toContain('openai')
    expect(ids).toContain('deepinfra')
    expect(ids).toContain('atlas-cloud')
    expect(ids).toContain('groq')
    expect(ids).toContain('together')
    expect(ids).toContain('fireworks')
    expect(ids).toContain('azure')
    expect(ids).toContain('litellm')
    expect(ids).toContain('ollama')
    expect(ids).toContain('cheaperinference')
    expect(ids).toContain('aiapi-network')

    expect(ids.length).toBeGreaterThanOrEqual(10)
  })

  it('is idempotent — calling twice does not duplicate entries', () => {
    registerBuiltInLlmProviders()
    const afterFirst = llmProviderRegistry.list().length
    registerBuiltInLlmProviders()
    const afterSecond = llmProviderRegistry.list().length
    expect(afterSecond).toBe(afterFirst)
  })

  it('re-registers after registry reset when bootstrap state is reset', () => {
    registerBuiltInLlmProviders()
    expect(llmProviderRegistry.list().length).toBeGreaterThan(0)

    llmProviderRegistry.reset()
    resetLlmBootstrapState()
    expect(llmProviderRegistry.list().length).toBe(0)

    registerBuiltInLlmProviders()
    expect(llmProviderRegistry.list().length).toBeGreaterThan(0)
  })

  it('anthropic provider comes from the AnthropicAdapter factory', () => {
    registerBuiltInLlmProviders()
    const anthropic = llmProviderRegistry.get('anthropic')
    expect(anthropic).not.toBeNull()
    expect(anthropic?.name).toBe('Anthropic')
    expect(anthropic?.envKeys).toEqual(['ANTHROPIC_API_KEY'])
    expect(anthropic?.defaultModel).toBe('claude-haiku-4-5-20251001')
  })

  it('deepinfra provider comes from the OpenAI-compatible preset', () => {
    registerBuiltInLlmProviders()
    const deepinfra = llmProviderRegistry.get('deepinfra')
    expect(deepinfra).not.toBeNull()
    expect(deepinfra?.envKeys).toEqual(['DEEPINFRA_API_KEY'])
    expect(deepinfra?.defaultModel).toBe('zai-org/GLM-5.1')
    const modelIds = deepinfra?.defaultModels.map((m) => m.id) ?? []
    expect(modelIds).toContain('zai-org/GLM-5.1')
    expect(modelIds).toContain('Qwen/Qwen3-235B-A22B-Instruct-2507')
  })

  it('cheaperinference provider comes from the OpenAI-compatible preset', () => {
    registerBuiltInLlmProviders()
    const cheaperInference = llmProviderRegistry.get('cheaperinference')
    expect(cheaperInference).not.toBeNull()
    expect(cheaperInference?.name).toBe('Cheaper Inference')
    expect(cheaperInference?.envKeys).toEqual(['CHEAPER_INFERENCE_API_KEY'])
    expect(cheaperInference?.defaultModel).toBe('gpt-5.4-mini')
    expect(cheaperInference?.defaultModels.map((model) => model.id)).toEqual(['gpt-5.4-mini'])
    expect(cheaperInference?.usesVendorPrefixedModelIds).toBe(false)
  })

  it('resolveFirstConfigured picks a configured Cheaper Inference provider', () => {
    registerBuiltInLlmProviders()
    const picked = llmProviderRegistry.resolveFirstConfigured({
      env: { CHEAPER_INFERENCE_API_KEY: 'cheaper-key' },
    })
    expect(picked?.id).toBe('cheaperinference')
  })

  it('keeps LM Studio first when both LM Studio and Cheaper Inference are configured', () => {
    registerBuiltInLlmProviders()
    const picked = llmProviderRegistry.resolveFirstConfigured({
      env: { LM_STUDIO_API_KEY: 'local-key', CHEAPER_INFERENCE_API_KEY: 'cheaper-key' },
    })
    expect(picked?.id).toBe('lm-studio')
  })

  it('aiapi-network provider comes from the OpenAI-compatible preset', () => {
    registerBuiltInLlmProviders()
    const aiapi = llmProviderRegistry.get('aiapi-network')
    expect(aiapi).not.toBeNull()
    expect(aiapi?.name).toBe('AI API (aiapi.network)')
    expect(aiapi?.envKeys).toEqual(['AIAPI_NETWORK_API_KEY'])
    expect(aiapi?.defaultModel).toBe('glm-5.3-flash')
    expect(aiapi?.usesVendorPrefixedModelIds).toBe(false)
  })

  it('keeps an already configured provider ahead of AI API', () => {
    registerBuiltInLlmProviders()
    const picked = llmProviderRegistry.resolveFirstConfigured({
      env: { ATLASCLOUD_API_KEY: 'atlas-key', AIAPI_NETWORK_API_KEY: 'aiapi-key' },
    })
    expect(picked?.id).toBe('atlas-cloud')
  })

  it('atlas-cloud provider comes from the OpenAI-compatible preset', () => {
    registerBuiltInLlmProviders()
    const atlasCloud = llmProviderRegistry.get('atlas-cloud')
    expect(atlasCloud).not.toBeNull()
    expect(atlasCloud?.envKeys).toEqual(['ATLASCLOUD_API_KEY'])
    expect(atlasCloud?.defaultModel).toBe('qwen/qwen3.7-plus')
  })

  it('resolveFirstConfigured picks a configured provider from the registry', () => {
    registerBuiltInLlmProviders()
    const picked = llmProviderRegistry.resolveFirstConfigured({
      env: { DEEPINFRA_API_KEY: 'deepinfra-key' },
    })
    expect(picked?.id).toBe('deepinfra')
  })
})
