import {
  ANTHROPIC_REASONING_BUDGET_TOKENS,
  GOOGLE_GEMINI25_PRO_MIN_THINKING_BUDGET,
  GOOGLE_GEMINI25_REASONING_BUDGET_TOKENS,
  aiAgentCallSettingsSchema,
  aiAgentHttpCallSettingsSchema,
  mergeCallSettings,
  mergeProviderOptions,
  resolveReasoningEffortProviderOptions,
  toSdkCallSettings,
  type AiAgentCallSettings,
} from '../agent-call-contract'

describe('mergeCallSettings', () => {
  it('returns an empty object when both inputs are absent', () => {
    expect(mergeCallSettings(undefined, undefined)).toEqual({})
  })

  it('lets call settings win key by key over model settings', () => {
    const modelSettings: AiAgentCallSettings = { temperature: 0.2, topP: 0.9, maxOutputTokens: 512 }
    const callSettings: AiAgentCallSettings = { temperature: 0.7, seed: 42 }
    expect(mergeCallSettings(modelSettings, callSettings)).toEqual({
      temperature: 0.7,
      topP: 0.9,
      maxOutputTokens: 512,
      seed: 42,
    })
  })

  it('drops undefined keys and keeps the lower-priority value for them', () => {
    const merged = mergeCallSettings(
      { temperature: 0.3, topK: undefined },
      { temperature: undefined, frequencyPenalty: 0.5 },
    )
    expect(merged).toEqual({ temperature: 0.3, frequencyPenalty: 0.5 })
    expect(Object.keys(merged)).not.toContain('topK')
  })

  it('returns a new object without mutating inputs', () => {
    const modelSettings: AiAgentCallSettings = { temperature: 0.1 }
    const callSettings: AiAgentCallSettings = { topP: 0.5 }
    const merged = mergeCallSettings(modelSettings, callSettings)
    expect(merged).not.toBe(modelSettings)
    expect(merged).not.toBe(callSettings)
    expect(mergeCallSettings(modelSettings, undefined)).not.toBe(modelSettings)
    expect(modelSettings).toEqual({ temperature: 0.1 })
    expect(callSettings).toEqual({ topP: 0.5 })
  })

  it('replaces providerOptions as a whole value', () => {
    const merged = mergeCallSettings(
      { providerOptions: { openai: { reasoningEffort: 'low' } } },
      { providerOptions: { anthropic: { thinking: { type: 'enabled' } } } },
    )
    expect(merged.providerOptions).toEqual({ anthropic: { thinking: { type: 'enabled' } } })
  })
})

describe('aiAgentCallSettingsSchema', () => {
  it('accepts a full valid settings object', () => {
    const settings = {
      temperature: 0.4,
      topP: 0.95,
      topK: 40,
      maxOutputTokens: 1024,
      seed: 7,
      stopSequences: ['END'],
      presencePenalty: 0.1,
      frequencyPenalty: -0.1,
      reasoningEffort: 'medium' as const,
      providerOptions: { openai: { user: 'abc' } },
    }
    expect(aiAgentCallSettingsSchema.parse(settings)).toEqual(settings)
  })

  it('accepts an empty object', () => {
    expect(aiAgentCallSettingsSchema.safeParse({}).success).toBe(true)
  })

  it('rejects unknown keys', () => {
    expect(aiAgentCallSettingsSchema.safeParse({ temperature: 0.2, maxTokens: 100 }).success).toBe(false)
  })

  it.each([
    [{ temperature: -1 }],
    [{ topP: 1.5 }],
    [{ topK: 0 }],
    [{ topK: 2.5 }],
    [{ maxOutputTokens: 0 }],
    [{ seed: 1.5 }],
    [{ temperature: 'hot' }],
    [{ stopSequences: [''] }],
    [{ reasoningEffort: 'ultra' }],
    [{ reasoningEffort: '' }],
    [{ providerOptions: 'openai' }],
  ])('rejects invalid value %j', (value) => {
    expect(aiAgentCallSettingsSchema.safeParse(value).success).toBe(false)
  })
})

describe('mergeProviderOptions', () => {
  it('returns the base reference untouched when there is no override', () => {
    const baseOptions = { openai: { safety_identifier: 'user-hash' } }
    expect(mergeProviderOptions(baseOptions, undefined)).toBe(baseOptions)
    expect(mergeProviderOptions(undefined, undefined)).toBeUndefined()
  })

  it('merges shallowly per provider key', () => {
    expect(
      mergeProviderOptions(
        { openai: { safety_identifier: 'user-hash', store: false } },
        { openai: { store: true, reasoningEffort: 'low' }, anthropic: { thinking: { type: 'enabled' } } },
      ),
    ).toEqual({
      openai: { safety_identifier: 'user-hash', store: true, reasoningEffort: 'low' },
      anthropic: { thinking: { type: 'enabled' } },
    })
  })
})

describe('toSdkCallSettings', () => {
  it('returns an empty object when nothing is declared', () => {
    expect(toSdkCallSettings({})).toEqual({})
  })

  it('keeps base provider options and merges declared ones over them', () => {
    expect(
      toSdkCallSettings(
        { temperature: 0.4, providerOptions: { openai: { store: true } } },
        { openai: { safety_identifier: 'user-hash' } },
      ),
    ).toEqual({ temperature: 0.4, providerOptions: { openai: { safety_identifier: 'user-hash', store: true } } })
  })
})

describe('call settings key whitelist', () => {
  const strayDefinitionSettings = {
    temperature: 0.3,
    system: 'injected system prompt',
    prepareStep: () => ({ tools: {} }),
    tools: { injected: {} },
  } as unknown as AiAgentCallSettings

  it('mergeCallSettings keeps only contract keys', () => {
    const merged = mergeCallSettings(strayDefinitionSettings, { seed: 3 })
    expect(merged).toEqual({ temperature: 0.3, seed: 3 })
    expect(Object.keys(merged)).not.toContain('system')
    expect(Object.keys(merged)).not.toContain('prepareStep')
    expect(Object.keys(merged)).not.toContain('tools')
  })

  it('toSdkCallSettings never forwards stray keys', () => {
    const sdkSettings = toSdkCallSettings(strayDefinitionSettings) as Record<string, unknown>
    expect(sdkSettings).toEqual({ temperature: 0.3 })
  })
})

describe('aiAgentHttpCallSettingsSchema', () => {
  it('accepts capped settings', () => {
    const settings = {
      temperature: 2,
      topP: 1,
      topK: 1000,
      maxOutputTokens: 32768,
      seed: 7,
      stopSequences: ['A', 'B', 'C', 'D'],
      presencePenalty: -2,
      frequencyPenalty: 2,
      reasoningEffort: 'high' as const,
    }
    expect(aiAgentHttpCallSettingsSchema.parse(settings)).toEqual(settings)
  })

  it.each(['none', 'low', 'medium', 'high'] as const)('accepts reasoningEffort=%s over HTTP', (reasoningEffort) => {
    expect(aiAgentHttpCallSettingsSchema.parse({ reasoningEffort })).toEqual({ reasoningEffort })
  })

  it.each([
    [{ providerOptions: { openai: { user: 'abc' } } }],
    [{ providerOptions: { openai: { reasoningEffort: 'high' } } }],
    [{ reasoningEffort: 'minimal' }],
    [{ reasoningEffort: 'xhigh' }],
    [{ reasoningEffort: 'max' }],
    [{ temperature: 2.5 }],
    [{ topK: 1001 }],
    [{ maxOutputTokens: 32769 }],
    [{ maxOutputTokens: 0 }],
    [{ stopSequences: ['A', 'B', 'C', 'D', 'E'] }],
    [{ stopSequences: ['x'.repeat(65)] }],
    [{ presencePenalty: 3 }],
    [{ frequencyPenalty: -2.5 }],
    [{ seed: 1.5 }],
  ])('rejects %j', (value) => {
    expect(aiAgentHttpCallSettingsSchema.safeParse(value).success).toBe(false)
  })
})

describe('resolveReasoningEffortProviderOptions and toSdkCallSettings translation', () => {
  it.each(['none', 'low', 'medium', 'high'] as const)('maps OpenAI reasoningEffort=%s', (effort) => {
    expect(resolveReasoningEffortProviderOptions(effort, { providerId: 'openai', modelId: 'gpt-5-mini' })).toEqual({
      openai: { reasoningEffort: effort === 'none' ? 'minimal' : effort },
    })
  })

  it.each(['openai', 'azure'])('clamps none only for original GPT-5 models on %s', (providerId) => {
    for (const modelId of ['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-2025-08-07', 'gpt-5-mini-2025-08-07', 'gpt-5-nano-2025-08-07']) {
      expect(resolveReasoningEffortProviderOptions('none', { providerId, modelId })).toEqual({
        openai: { reasoningEffort: 'minimal' },
      })
    }
    for (const modelId of ['gpt-5.1', 'gpt-5.2', 'custom-deployment']) {
      expect(resolveReasoningEffortProviderOptions('none', { providerId, modelId })).toEqual({
        openai: { reasoningEffort: 'none' },
      })
    }
    expect(
      toSdkCallSettings(
        { reasoningEffort: 'none', providerOptions: { openai: { reasoningEffort: 'high' } } },
        undefined,
        { providerId, modelId: 'gpt-5-mini' },
      ),
    ).toEqual({ providerOptions: { openai: { reasoningEffort: 'high' } } })
  })

  it('maps Azure OpenAI reasoningEffort and preserves explicit azure providerOptions', () => {
    expect(
      toSdkCallSettings(
        { reasoningEffort: 'medium' },
        undefined,
        { providerId: 'azure', modelId: 'gpt-5' },
      ),
    ).toEqual({
      providerOptions: { openai: { reasoningEffort: 'medium' } },
    })

    expect(
      toSdkCallSettings(
        { reasoningEffort: 'high', providerOptions: { azure: { reasoningEffort: 'low' } } },
        undefined,
        { providerId: 'azure', modelId: 'gpt-5' },
      ),
    ).toEqual({
      providerOptions: { azure: { reasoningEffort: 'low' } },
    })
  })

  it('maps Anthropic none to thinking disabled across models', () => {
    expect(
      resolveReasoningEffortProviderOptions('none', { providerId: 'anthropic', modelId: 'claude-haiku-4-5-20251001' }),
    ).toEqual({ anthropic: { thinking: { type: 'disabled' } } })
    expect(
      resolveReasoningEffortProviderOptions('none', { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' }),
    ).toEqual({ anthropic: { thinking: { type: 'disabled' } } })
  })

  it.each(['low', 'medium', 'high'] as const)(
    'maps Anthropic budget-based models for reasoningEffort=%s and preserves maxOutputTokens (SDK adds budgetTokens)',
    (effort) => {
      const budget = ANTHROPIC_REASONING_BUDGET_TOKENS[effort]
      expect(
        toSdkCallSettings(
          { reasoningEffort: effort },
          undefined,
          { providerId: 'anthropic', modelId: 'claude-haiku-4-5-20251001' },
        ),
      ).toEqual({
        providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: budget } } },
      })

      // Preserves caller maxOutputTokens unchanged because @ai-sdk/anthropic adds budgetTokens itself.
      expect(
        toSdkCallSettings(
          { reasoningEffort: effort, maxOutputTokens: 512 },
          undefined,
          { providerId: 'anthropic', modelId: 'claude-haiku-4-5-20251001' },
        ),
      ).toEqual({
        maxOutputTokens: 512,
        providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: budget } } },
      })

      const highCap = budget + 2000
      expect(
        toSdkCallSettings(
          { reasoningEffort: effort, maxOutputTokens: highCap },
          undefined,
          { providerId: 'anthropic', modelId: 'claude-haiku-4-5-20251001' },
        ),
      ).toEqual({
        maxOutputTokens: highCap,
        providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: budget } } },
      })
    },
  )

  it.each(['low', 'medium', 'high'] as const)(
    'maps Anthropic adaptive models (Claude 4.6+) for reasoningEffort=%s',
    (effort) => {
      expect(
        toSdkCallSettings(
          { reasoningEffort: effort, maxOutputTokens: 512 },
          undefined,
          { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
        ),
      ).toEqual({
        maxOutputTokens: 512,
        providerOptions: { anthropic: { thinking: { type: 'adaptive' }, effort } },
      })
    },
  )

  it('constrains Google Gemini thinkingConfig to each model family capability including least-supported tiers', () => {
    // Gemini 3+ Flash / Flash-Lite support minimal, low, medium, high
    expect(
      resolveReasoningEffortProviderOptions('none', { providerId: 'google', modelId: 'gemini-3-flash-preview' }),
    ).toEqual({ google: { thinkingConfig: { thinkingLevel: 'minimal' } } })
    expect(
      resolveReasoningEffortProviderOptions('medium', { providerId: 'google', modelId: 'gemini-3.1-flash-lite-preview' }),
    ).toEqual({ google: { thinkingConfig: { thinkingLevel: 'medium' } } })

    // Repo-listed gemini-3.1-pro-preview supports low, medium, high (no minimal): `none` clamps up to `low`
    expect(
      resolveReasoningEffortProviderOptions('none', { providerId: 'google', modelId: 'gemini-3.1-pro-preview' }),
    ).toEqual({ google: { thinkingConfig: { thinkingLevel: 'low' } } })
    expect(
      resolveReasoningEffortProviderOptions('none', { providerId: 'google', modelId: 'models/gemini-3.1-pro-preview' }),
    ).toEqual({ google: { thinkingConfig: { thinkingLevel: 'low' } } })
    for (const effort of ['low', 'medium', 'high'] as const) {
      expect(
        resolveReasoningEffortProviderOptions(effort, { providerId: 'google', modelId: 'gemini-3.1-pro-preview' }),
      ).toEqual({ google: { thinkingConfig: { thinkingLevel: effort } } })
    }

    // Gemini 3.0 Pro supports low and high only: `none` -> `low`, `medium` -> `high`
    expect(
      resolveReasoningEffortProviderOptions('none', { providerId: 'google', modelId: 'gemini-3-pro-preview' }),
    ).toEqual({ google: { thinkingConfig: { thinkingLevel: 'low' } } })
    expect(
      resolveReasoningEffortProviderOptions('low', { providerId: 'google', modelId: 'gemini-3-pro-preview' }),
    ).toEqual({ google: { thinkingConfig: { thinkingLevel: 'low' } } })
    expect(
      resolveReasoningEffortProviderOptions('medium', { providerId: 'google', modelId: 'gemini-3-pro-preview' }),
    ).toEqual({ google: { thinkingConfig: { thinkingLevel: 'high' } } })
    expect(
      resolveReasoningEffortProviderOptions('high', { providerId: 'google', modelId: 'gemini-3-pro-preview' }),
    ).toEqual({ google: { thinkingConfig: { thinkingLevel: 'high' } } })

    // Gemini 2.5 Pro requires a nonzero budget (>= 128): `none` clamps up to 128
    expect(
      resolveReasoningEffortProviderOptions('none', { providerId: 'google', modelId: 'gemini-2.5-pro' }),
    ).toEqual({ google: { thinkingConfig: { thinkingBudget: GOOGLE_GEMINI25_PRO_MIN_THINKING_BUDGET } } })
    expect(
      resolveReasoningEffortProviderOptions('none', { providerId: 'google', modelId: 'models/gemini-2.5-pro-preview-05-06' }),
    ).toEqual({ google: { thinkingConfig: { thinkingBudget: GOOGLE_GEMINI25_PRO_MIN_THINKING_BUDGET } } })
    for (const effort of ['low', 'medium', 'high'] as const) {
      expect(
        resolveReasoningEffortProviderOptions(effort, { providerId: 'google', modelId: 'gemini-2.5-pro' }),
      ).toEqual({
        google: { thinkingConfig: { thinkingBudget: GOOGLE_GEMINI25_REASONING_BUDGET_TOKENS[effort] } },
      })
    }

    // Gemini 2.5 Flash / Flash-Lite support disabling thinking with budget 0
    for (const modelId of ['gemini-2.5-flash', 'gemini-2.5-flash-lite']) {
      for (const effort of ['none', 'low', 'medium', 'high'] as const) {
        expect(
          resolveReasoningEffortProviderOptions(effort, { providerId: 'google', modelId }),
        ).toEqual({
          google: { thinkingConfig: { thinkingBudget: GOOGLE_GEMINI25_REASONING_BUDGET_TOKENS[effort] } },
        })
      }
    }

    // Pre-2.5 non-thinking Gemini models gracefully no-op
    for (const modelId of ['gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash']) {
      expect(
        resolveReasoningEffortProviderOptions('medium', { providerId: 'google', modelId }),
      ).toBeUndefined()
    }
  })

  it('ignores unknown and local providers gracefully and strips top-level reasoningEffort', () => {
    for (const providerId of ['ollama', 'groq', 'lm-studio', 'openrouter', 'custom-unknown', undefined]) {
      const result = toSdkCallSettings(
        { temperature: 0.2, reasoningEffort: 'high' },
        undefined,
        providerId ? { providerId, modelId: 'llama3.3' } : undefined,
      )
      expect(result).toEqual({ temperature: 0.2 })
      expect('reasoningEffort' in result).toBe(false)
      expect('providerOptions' in result).toBe(false)
    }
  })

  it('lets explicit caller providerOptions win over derived reasoningEffort while preserving base options', () => {
    expect(
      toSdkCallSettings(
        {
          reasoningEffort: 'low',
          providerOptions: { openai: { reasoningEffort: 'xhigh', store: false } },
        },
        { openai: { safetyIdentifier: 'user-hash' } },
        { providerId: 'openai', modelId: 'gpt-5-mini' },
      ),
    ).toEqual({
      providerOptions: {
        openai: { safetyIdentifier: 'user-hash', reasoningEffort: 'xhigh', store: false },
      },
    })

    // Explicit Anthropic thinking (disabled or budget-based) suppresses derived effort on adaptive models
    expect(
      toSdkCallSettings(
        {
          reasoningEffort: 'high',
          providerOptions: { anthropic: { thinking: { type: 'disabled' } } },
        },
        { anthropic: { metadata: { userId: 'u-1' } } },
        { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
      ),
    ).toEqual({
      providerOptions: {
        anthropic: { metadata: { userId: 'u-1' }, thinking: { type: 'disabled' } },
      },
    })
    expect(
      toSdkCallSettings(
        {
          reasoningEffort: 'high',
          providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 8192 } } },
        },
        undefined,
        { providerId: 'anthropic', modelId: 'claude-sonnet-4-6' },
      ),
    ).toEqual({
      providerOptions: {
        anthropic: { thinking: { type: 'enabled', budgetTokens: 8192 } },
      },
    })

    // Explicit Anthropic thinking overrides derived thinking while preserving maxOutputTokens
    expect(
      toSdkCallSettings(
        {
          reasoningEffort: 'high',
          maxOutputTokens: 2048,
          providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 1024 } } },
        },
        undefined,
        { providerId: 'anthropic', modelId: 'claude-haiku-4-5-20251001' },
      ),
    ).toEqual({
      maxOutputTokens: 2048,
      providerOptions: {
        anthropic: { thinking: { type: 'enabled', budgetTokens: 1024 } },
      },
    })

    // Explicit Google thinkingConfig replaces derived thinkingConfig while keeping sibling keys
    expect(
      toSdkCallSettings(
        {
          reasoningEffort: 'high',
          providerOptions: { google: { thinkingConfig: { thinkingBudget: 5000 } } },
        },
        undefined,
        { providerId: 'google', modelId: 'gemini-3-flash-preview' },
      ),
    ).toEqual({
      providerOptions: {
        google: { thinkingConfig: { thinkingBudget: 5000 } },
      },
    })
  })
})
