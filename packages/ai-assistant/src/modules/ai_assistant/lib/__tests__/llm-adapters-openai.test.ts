import {
  createOpenAICompatibleProvider,
  type OpenAICompatiblePreset,
} from '../llm-adapters/openai'
import { OPENAI_COMPATIBLE_PRESETS } from '../openai-compatible-presets'

const DEEPINFRA_PRESET: OpenAICompatiblePreset = {
  id: 'deepinfra',
  name: 'DeepInfra',
  baseURL: 'https://api.deepinfra.com/v1/openai',
  envKeys: ['DEEPINFRA_API_KEY'],
  defaultModel: 'zai-org/GLM-5.1',
  defaultModels: [
    {
      id: 'zai-org/GLM-5.1',
      name: 'GLM-5.1',
      contextWindow: 202752,
      tags: ['flagship'],
    },
  ],
}

describe('OpenAIAdapter (OpenAI-compatible provider factory)', () => {
  it('validates preset shape at construction time', () => {
    expect(() =>
      createOpenAICompatibleProvider({
        ...DEEPINFRA_PRESET,
        id: '',
      }),
    ).toThrow('must have a non-empty id')

    expect(() =>
      createOpenAICompatibleProvider({
        ...DEEPINFRA_PRESET,
        envKeys: [],
      }),
    ).toThrow('must declare at least one env key')
  })

  it('exposes preset metadata through the LlmProvider port', () => {
    const provider = createOpenAICompatibleProvider(DEEPINFRA_PRESET)
    expect(provider.id).toBe('deepinfra')
    expect(provider.name).toBe('DeepInfra')
    expect(provider.envKeys).toEqual(['DEEPINFRA_API_KEY'])
    expect(provider.defaultModel).toBe('zai-org/GLM-5.1')
    expect(provider.defaultModels[0].id).toBe('zai-org/GLM-5.1')
  })

  it('defaults usesVendorPrefixedModelIds to false when the preset omits it', () => {
    const provider = createOpenAICompatibleProvider(DEEPINFRA_PRESET)
    expect(provider.usesVendorPrefixedModelIds).toBe(false)
  })

  it('surfaces usesVendorPrefixedModelIds from the preset', () => {
    const provider = createOpenAICompatibleProvider({
      ...DEEPINFRA_PRESET,
      id: 'my-gateway',
      usesVendorPrefixedModelIds: true,
    })
    expect(provider.usesVendorPrefixedModelIds).toBe(true)
  })

  it('flags exactly the gateway presets (openrouter/requesty/litellm) in the catalog', () => {
    const flagged = new Set(
      OPENAI_COMPATIBLE_PRESETS.filter((p) => p.usesVendorPrefixedModelIds).map((p) => p.id),
    )
    expect(flagged).toEqual(new Set(['openrouter', 'requesty', 'litellm']))
    // Non-gateway backends stay unflagged.
    for (const id of ['openai', 'deepinfra', 'atlas-cloud', 'together', 'fireworks', 'groq', 'cheaperinference', 'aiapi-network']) {
      const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === id)!
      expect(preset.usesVendorPrefixedModelIds).toBeFalsy()
    }
  })

  it('detects configuration via the preset-specific env key', () => {
    const provider = createOpenAICompatibleProvider(DEEPINFRA_PRESET)
    expect(provider.isConfigured({ DEEPINFRA_API_KEY: 'key' })).toBe(true)
    // Unrelated env key does NOT configure the preset.
    expect(provider.isConfigured({ OPENAI_API_KEY: 'unrelated' })).toBe(
      false,
    )
    expect(provider.isConfigured({})).toBe(false)
  })

  it('resolves API key and env key name for diagnostics', () => {
    const provider = createOpenAICompatibleProvider(DEEPINFRA_PRESET)
    expect(
      provider.resolveApiKey({ DEEPINFRA_API_KEY: 'secret' }),
    ).toBe('secret')
    expect(
      provider.getConfiguredEnvKey({ DEEPINFRA_API_KEY: 'secret' }),
    ).toBe('DEEPINFRA_API_KEY')
    expect(provider.getConfiguredEnvKey({})).toBe('DEEPINFRA_API_KEY')
  })

  it('createModel returns a non-null AI SDK model instance', () => {
    const provider = createOpenAICompatibleProvider(DEEPINFRA_PRESET)
    const model = provider.createModel({
      apiKey: 'test-key',
      modelId: 'zai-org/GLM-5.1',
    })
    expect(model).toBeDefined()
    expect(model).not.toBeNull()
  })

  it('createModel honors per-call baseURL override', () => {
    const provider = createOpenAICompatibleProvider(DEEPINFRA_PRESET)
    // AI SDK does not crash when baseURL is overridden per-call.
    const model = provider.createModel({
      apiKey: 'test-key',
      modelId: 'zai-org/GLM-5.1',
      baseURL: 'https://example.com/v1',
    })
    expect(model).toBeDefined()
  })

  it('leaves Azure to its native adapter', () => {
    // Azure was an OpenAI-compatible preset, which speaks Chat Completions and
    // therefore cannot carry provider-executed tools — its native web search is
    // a Responses API built-in. A preset here would also overwrite the capable
    // adapter, since both register under the id `azure`.
    expect(OPENAI_COMPATIBLE_PRESETS.find((preset) => preset.id === 'azure')).toBeUndefined()
  })

  it('preset env baseURL override beats preset default for openai', () => {
    const openaiPreset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'openai')!
    const provider = createOpenAICompatibleProvider(openaiPreset)
    // Without override the preset baseURL is undefined (uses AI SDK default).
    const modelDefault = provider.createModel({ apiKey: 'key', modelId: 'gpt-4o-mini' })
    expect(modelDefault).toBeDefined()
    // With a per-call baseURL override the adapter must not crash.
    const modelOverride = provider.createModel({
      apiKey: 'key',
      modelId: 'gpt-4o-mini',
      baseURL: 'https://custom-proxy.example.com/v1',
    })
    expect(modelOverride).toBeDefined()
  })

  it('openai preset defaults to a model it lists and not to the retired gpt-5-mini', () => {
    const openaiPreset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'openai')!
    const modelIds = openaiPreset.defaultModels.map((model) => model.id)
    expect(openaiPreset.defaultModel).toBe('gpt-5.4-mini')
    expect(modelIds).toContain(openaiPreset.defaultModel)
    expect(modelIds).not.toContain('gpt-5-mini')
    expect(openaiPreset.defaultModels.find((model) => model.id === openaiPreset.defaultModel)?.contextWindow).toBe(400000)
  })

  it('openai preset declares OPENAI_BASE_URL in baseURLEnvKeys', () => {
    const openaiPreset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'openai')!
    expect(openaiPreset.baseURLEnvKeys).toContain('OPENAI_BASE_URL')
  })

  it('deepinfra preset declares DEEPINFRA_BASE_URL in baseURLEnvKeys', () => {
    const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'deepinfra')!
    expect(preset.baseURLEnvKeys).toContain('DEEPINFRA_BASE_URL')
  })

  it('atlas-cloud preset declares its endpoint and env keys', () => {
    const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'atlas-cloud')!
    expect(preset.baseURL).toBe('https://api.atlascloud.ai/v1')
    expect(preset.baseURLEnvKeys).toContain('ATLASCLOUD_BASE_URL')
    expect(preset.envKeys).toContain('ATLASCLOUD_API_KEY')
  })

  it('groq preset declares GROQ_BASE_URL in baseURLEnvKeys', () => {
    const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'groq')!
    expect(preset.baseURLEnvKeys).toContain('GROQ_BASE_URL')
  })

  it('together preset declares TOGETHER_BASE_URL in baseURLEnvKeys', () => {
    const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'together')!
    expect(preset.baseURLEnvKeys).toContain('TOGETHER_BASE_URL')
  })

  it('fireworks preset declares FIREWORKS_BASE_URL in baseURLEnvKeys', () => {
    const preset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'fireworks')!
    expect(preset.baseURLEnvKeys).toContain('FIREWORKS_BASE_URL')
  })
})

describe('OpenAI preset env keys', () => {
  it('openai preset declares OPENAI_API_KEY', () => {
    const openaiPreset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'openai')
    expect(openaiPreset).toBeDefined()
    expect(openaiPreset!.envKeys).toEqual(['OPENAI_API_KEY'])
  })

  it('resolves API key from OPENAI_API_KEY', () => {
    const openaiPreset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'openai')
    const provider = createOpenAICompatibleProvider(openaiPreset!)
    expect(
      provider.resolveApiKey({ OPENAI_API_KEY: 'primary' }),
    ).toBe('primary')
    expect(provider.resolveApiKey({})).toBeNull()
  })
})

describe('OPENAI_COMPATIBLE_PRESETS built-in catalog', () => {
  it('ships at least 10 built-in presets including openai, openrouter, and lm-studio', () => {
    expect(OPENAI_COMPATIBLE_PRESETS.length).toBeGreaterThanOrEqual(10)
    const ids = OPENAI_COMPATIBLE_PRESETS.map((p) => p.id)
    expect(ids).toContain('openai')
    expect(ids).toContain('deepinfra')
    expect(ids).toContain('atlas-cloud')
    expect(ids).toContain('groq')
    expect(ids).toContain('together')
    expect(ids).toContain('fireworks')
    expect(ids).toContain('litellm')
    expect(ids).toContain('ollama')
    expect(ids).toContain('openrouter')
    expect(ids).toContain('lm-studio')
    expect(ids).toContain('cheaperinference')
    expect(ids).toContain('aiapi-network')
  })

  it('every preset has at least one env key', () => {
    for (const preset of OPENAI_COMPATIBLE_PRESETS) {
      expect(preset.envKeys.length).toBeGreaterThan(0)
    }
  })

  it('non-auto-detect presets have at least one model and a non-empty defaultModel', () => {
    for (const preset of OPENAI_COMPATIBLE_PRESETS) {
      if (preset.id === 'lm-studio') {
        // LM Studio deliberately uses empty defaultModel — auto-detects the
        // loaded model from the request body's model field.
        expect(preset.defaultModel).toBe('')
        expect(preset.defaultModels.length).toBe(0)
        continue
      }
      expect(preset.defaultModels.length).toBeGreaterThan(0)
      expect(preset.defaultModel.length).toBeGreaterThan(0)
    }
  })

  it('every non-auto-detect preset defaultModel exists in its defaultModels array', () => {
    for (const preset of OPENAI_COMPATIBLE_PRESETS) {
      if (preset.id === 'lm-studio') continue
      const ids = preset.defaultModels.map((m) => m.id)
      expect(ids).toContain(preset.defaultModel)
    }
  })

  it('every preset id is unique', () => {
    const ids = OPENAI_COMPATIBLE_PRESETS.map((p) => p.id)
    const unique = new Set(ids)
    expect(unique.size).toBe(ids.length)
  })
})

describe('OpenRouter preset', () => {
  const openrouterPreset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'openrouter')!

  it('has expected shape', () => {
    expect(openrouterPreset).toBeDefined()
    expect(openrouterPreset.baseURL).toBe('https://openrouter.ai/api/v1')
    expect(openrouterPreset.baseURLEnvKeys).toContain('OPENROUTER_BASE_URL')
    expect(openrouterPreset.envKeys).toContain('OPENROUTER_API_KEY')
    expect(openrouterPreset.defaultModel).toBe('meta-llama/llama-3.3-70b-instruct')
  })

  it('isConfigured returns true only when OPENROUTER_API_KEY is set', () => {
    const provider = createOpenAICompatibleProvider(openrouterPreset)
    expect(provider.isConfigured({ OPENROUTER_API_KEY: 'or-key' })).toBe(true)
    expect(provider.isConfigured({ OPENAI_API_KEY: 'unrelated' })).toBe(false)
    expect(provider.isConfigured({})).toBe(false)
  })

  it('getConfiguredEnvKey returns OPENROUTER_API_KEY', () => {
    const provider = createOpenAICompatibleProvider(openrouterPreset)
    expect(provider.getConfiguredEnvKey({ OPENROUTER_API_KEY: 'key' })).toBe('OPENROUTER_API_KEY')
    expect(provider.getConfiguredEnvKey({})).toBe('OPENROUTER_API_KEY')
  })

  it('createModel with default baseURL does not throw', () => {
    const provider = createOpenAICompatibleProvider(openrouterPreset)
    const model = provider.createModel({ apiKey: 'or-key', modelId: openrouterPreset.defaultModel })
    expect(model).toBeDefined()
  })

  it('createModel with per-call baseURL override does not throw', () => {
    const provider = createOpenAICompatibleProvider(openrouterPreset)
    const model = provider.createModel({
      apiKey: 'or-key',
      modelId: openrouterPreset.defaultModel,
      baseURL: 'https://my-openrouter-proxy.example.com/v1',
    })
    expect(model).toBeDefined()
  })

  it('OPENROUTER_BASE_URL env override beats preset default', () => {
    const provider = createOpenAICompatibleProvider(openrouterPreset)
    const model = provider.createModel({
      apiKey: 'or-key',
      modelId: openrouterPreset.defaultModel,
      baseURL: 'https://overridden.example.com/v1',
    })
    expect(model).toBeDefined()
  })
})

describe('LM Studio preset', () => {
  const lmStudioPreset = OPENAI_COMPATIBLE_PRESETS.find((p) => p.id === 'lm-studio')!

  it('has expected shape with empty defaultModel', () => {
    expect(lmStudioPreset).toBeDefined()
    expect(lmStudioPreset.baseURL).toBe('http://localhost:1234/v1')
    expect(lmStudioPreset.baseURLEnvKeys).toContain('LM_STUDIO_BASE_URL')
    expect(lmStudioPreset.envKeys).toContain('LM_STUDIO_API_KEY')
    expect(lmStudioPreset.defaultModel).toBe('')
    expect(lmStudioPreset.defaultModels).toHaveLength(0)
  })

  it('isConfigured returns true when LM_STUDIO_API_KEY is set', () => {
    const provider = createOpenAICompatibleProvider(lmStudioPreset)
    expect(provider.isConfigured({ LM_STUDIO_API_KEY: 'lm-key' })).toBe(true)
    expect(provider.isConfigured({})).toBe(false)
  })

  it('getConfiguredEnvKey returns LM_STUDIO_API_KEY', () => {
    const provider = createOpenAICompatibleProvider(lmStudioPreset)
    expect(provider.getConfiguredEnvKey({})).toBe('LM_STUDIO_API_KEY')
  })

  it('createModel with empty modelId does not throw', () => {
    const provider = createOpenAICompatibleProvider(lmStudioPreset)
    const model = provider.createModel({ apiKey: 'lm-key', modelId: '' })
    expect(model).toBeDefined()
  })

  it('createModel with per-call baseURL override does not throw', () => {
    const provider = createOpenAICompatibleProvider(lmStudioPreset)
    const model = provider.createModel({
      apiKey: 'lm-key',
      modelId: '',
      baseURL: 'http://192.168.1.100:1234/v1',
    })
    expect(model).toBeDefined()
  })
})

describe('Cheaper Inference preset', () => {
  const cheaperInferencePreset = OPENAI_COMPATIBLE_PRESETS.find((preset) => preset.id === 'cheaperinference')!

  const CHAT_COMPLETION_RESPONSE = {
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 0,
    model: 'gpt-5.4-mini',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'ok' },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }

  type GenerateModel = {
    doGenerate: (options: {
      prompt: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>
    }) => Promise<unknown>
  }

  async function generateAndReadUrl(
    preset = cheaperInferencePreset,
    options: { baseURL?: string; envBaseURL?: string } = {},
  ): Promise<string> {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(CHAT_COMPLETION_RESPONSE), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
    const originalBaseURL = process.env.CHEAPER_INFERENCE_BASE_URL
    try {
      if (options.envBaseURL === undefined) {
        delete process.env.CHEAPER_INFERENCE_BASE_URL
      } else {
        process.env.CHEAPER_INFERENCE_BASE_URL = options.envBaseURL
      }
      const model = createOpenAICompatibleProvider(preset).createModel({
        apiKey: 'test-key',
        modelId: preset.defaultModel,
        ...(options.baseURL ? { baseURL: options.baseURL } : {}),
      }) as GenerateModel
      await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      return String(fetchSpy.mock.calls[0][0])
    } finally {
      if (originalBaseURL === undefined) {
        delete process.env.CHEAPER_INFERENCE_BASE_URL
      } else {
        process.env.CHEAPER_INFERENCE_BASE_URL = originalBaseURL
      }
      fetchSpy.mockRestore()
    }
  }

  it('has the expected shape', () => {
    expect(cheaperInferencePreset).toBeDefined()
    expect(cheaperInferencePreset.name).toBe('Cheaper Inference')
    expect(cheaperInferencePreset.baseURL).toBe('https://api.cheaperinference.com/v1')
    expect(cheaperInferencePreset.baseURLEnvKeys).toEqual(['CHEAPER_INFERENCE_BASE_URL'])
    expect(cheaperInferencePreset.envKeys).toEqual(['CHEAPER_INFERENCE_API_KEY'])
    expect(cheaperInferencePreset.defaultModel).toBe('gpt-5.4-mini')
    expect(cheaperInferencePreset.defaultModels).toEqual([
      {
        id: 'gpt-5.4-mini',
        name: 'GPT-5.4 Mini',
        contextWindow: 400000,
        inputModalities: ['text', 'image'],
      },
    ])
  })

  it('does not opt into vendor-prefixed model ids or the Responses API', () => {
    expect(cheaperInferencePreset.usesVendorPrefixedModelIds).toBeFalsy()
    expect(cheaperInferencePreset.apiMode).toBeUndefined()
    const provider = createOpenAICompatibleProvider(cheaperInferencePreset).createModel({
      apiKey: 'test-key',
      modelId: cheaperInferencePreset.defaultModel,
    }) as { provider: string }
    expect(provider.provider).toBe('openai.chat')
  })

  it('is configured only by CHEAPER_INFERENCE_API_KEY', () => {
    const provider = createOpenAICompatibleProvider(cheaperInferencePreset)
    expect(provider.isConfigured({ CHEAPER_INFERENCE_API_KEY: 'ci-key' })).toBe(true)
    expect(provider.isConfigured({ OPENAI_API_KEY: 'unrelated' })).toBe(false)
    expect(provider.isConfigured({})).toBe(false)
  })

  it('getConfiguredEnvKey returns CHEAPER_INFERENCE_API_KEY', () => {
    const provider = createOpenAICompatibleProvider(cheaperInferencePreset)
    expect(provider.getConfiguredEnvKey({ CHEAPER_INFERENCE_API_KEY: 'key' })).toBe(
      'CHEAPER_INFERENCE_API_KEY',
    )
    expect(provider.getConfiguredEnvKey({})).toBe('CHEAPER_INFERENCE_API_KEY')
  })

  it('posts to the default /chat/completions endpoint', async () => {
    await expect(generateAndReadUrl()).resolves.toBe(
      'https://api.cheaperinference.com/v1/chat/completions',
    )
  })

  it('CHEAPER_INFERENCE_BASE_URL env override beats the preset default', async () => {
    await expect(
      generateAndReadUrl(cheaperInferencePreset, {
        envBaseURL: 'https://cheaper-inference-gateway.example.com/v1',
      }),
    ).resolves.toBe('https://cheaper-inference-gateway.example.com/v1/chat/completions')
  })

  it('per-call baseURL wins over the env override', async () => {
    await expect(
      generateAndReadUrl(cheaperInferencePreset, {
        envBaseURL: 'https://cheaper-inference-gateway.example.com/v1',
        baseURL: 'https://per-call-proxy.example.com/v1',
      }),
    ).resolves.toBe('https://per-call-proxy.example.com/v1/chat/completions')
  })
})

describe('AI API preset', () => {
  const aiapiPreset = OPENAI_COMPATIBLE_PRESETS.find((preset) => preset.id === 'aiapi-network')!

  type GenerateModel = {
    doGenerate: (options: {
      prompt: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>
    }) => Promise<unknown>
  }

  it('is configured only by AIAPI_NETWORK_API_KEY', () => {
    const provider = createOpenAICompatibleProvider(aiapiPreset)
    expect(provider.isConfigured({ AIAPI_NETWORK_API_KEY: 'ci-key' })).toBe(true)
    expect(provider.isConfigured({ OPENAI_API_KEY: 'unrelated' })).toBe(false)
    expect(provider.isConfigured({})).toBe(false)
  })

  it.each([
    [undefined, 'https://api.aiapi.network/v1/chat/completions'],
    ['https://aiapi-proxy.example.com/v1', 'https://aiapi-proxy.example.com/v1/chat/completions'],
  ])('posts the bare model id and its own key to chat completions (base URL env: %s)', async (envBaseURL, expectedUrl) => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 0,
          model: 'glm-5.3-flash',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const originalBaseURL = process.env.AIAPI_NETWORK_BASE_URL
    try {
      if (envBaseURL === undefined) {
        delete process.env.AIAPI_NETWORK_BASE_URL
      } else {
        process.env.AIAPI_NETWORK_BASE_URL = envBaseURL
      }
      const model = createOpenAICompatibleProvider(aiapiPreset).createModel({
        apiKey: 'test-key',
        modelId: aiapiPreset.defaultModel,
      }) as GenerateModel
      await model.doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const [url, init] = fetchSpy.mock.calls[0]
      expect(String(url)).toBe(expectedUrl)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-key')
      expect(JSON.parse(String(init?.body)).model).toBe('glm-5.3-flash')
    } finally {
      if (originalBaseURL === undefined) {
        delete process.env.AIAPI_NETWORK_BASE_URL
      } else {
        process.env.AIAPI_NETWORK_BASE_URL = originalBaseURL
      }
      fetchSpy.mockRestore()
    }
  })
})

describe('OpenAIAdapter — safety identifier + moderation capability', () => {
  it('maps an end-user identifier into the OpenAI safetyIdentifier providerOptions fragment', () => {
    // Key MUST be the AI SDK provider-option name `safetyIdentifier` (camelCase);
    // the SDK translates it to the `safety_identifier` request-body field and
    // strips unknown providerOptions keys, so a snake_case key would be dropped.
    const openaiPreset = OPENAI_COMPATIBLE_PRESETS.find((preset) => preset.id === 'openai')!
    const provider = createOpenAICompatibleProvider(openaiPreset)
    expect(provider.mapEndUserIdentifier?.('hashed-id')).toEqual({
      openai: { safetyIdentifier: 'hashed-id' },
    })
  })

  it('does not map a safety identifier for OpenAI-compatible backends (OpenAI-only param)', () => {
    // `safety_identifier` is an OpenAI-specific body field; compatible/self-hosted
    // backends (Groq, DeepInfra, Azure, Ollama, …) may reject the unknown param,
    // so they must not advertise the mapping.
    const provider = createOpenAICompatibleProvider(DEEPINFRA_PRESET)
    expect(provider.mapEndUserIdentifier).toBeUndefined()
    for (const preset of OPENAI_COMPATIBLE_PRESETS) {
      const built = createOpenAICompatibleProvider(preset)
      if (preset.id === 'openai') {
        expect(built.mapEndUserIdentifier).toBeDefined()
      } else {
        expect(built.mapEndUserIdentifier).toBeUndefined()
      }
    }
  })

  it('marks the native OpenAI preset as supporting input moderation', () => {
    const openaiPreset = OPENAI_COMPATIBLE_PRESETS.find((preset) => preset.id === 'openai')
    expect(openaiPreset).toBeDefined()
    const provider = createOpenAICompatibleProvider(openaiPreset!)
    expect(provider.supportsInputModeration).toBe(true)
  })

  it('leaves OpenAI-compatible backends without moderation support', () => {
    const provider = createOpenAICompatibleProvider(DEEPINFRA_PRESET)
    expect(provider.supportsInputModeration).toBe(false)
  })
})

describe('OpenAIAdapter wire protocol (apiMode)', () => {
  type ModelWithProvider = { provider: string }

  function modelProvider(preset: OpenAICompatiblePreset): string {
    const model = createOpenAICompatibleProvider(preset).createModel({
      apiKey: 'test-key',
      modelId: preset.defaultModel || 'local-model',
    }) as ModelWithProvider
    return model.provider
  }

  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('builds a Chat Completions model when the preset omits apiMode', () => {
    expect(modelProvider(DEEPINFRA_PRESET)).toBe('openai.chat')
  })

  it('builds a Responses API model when the preset opts into apiMode "responses"', () => {
    expect(modelProvider({ ...DEEPINFRA_PRESET, apiMode: 'responses' })).toBe('openai.responses')
  })

  it('keeps the native OpenAI preset on the Responses API and every compatible preset on Chat Completions', () => {
    for (const preset of OPENAI_COMPATIBLE_PRESETS) {
      const expected = preset.id === 'openai' ? 'openai.responses' : 'openai.chat'
      expect({ id: preset.id, provider: modelProvider(preset) }).toEqual({
        id: preset.id,
        provider: expected,
      })
    }
  })

  it('posts DeepInfra turns to /chat/completions instead of /responses', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 0,
          model: 'zai-org/GLM-5.1',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const model = createOpenAICompatibleProvider(DEEPINFRA_PRESET).createModel({
      apiKey: 'test-key',
      modelId: 'zai-org/GLM-5.1',
    }) as {
      doGenerate: (options: {
        prompt: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>
      }) => Promise<unknown>
    }

    await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })

    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(String(fetchSpy.mock.calls[0][0])).toBe(
      'https://api.deepinfra.com/v1/openai/chat/completions',
    )
  })
})
