import { isTrackedItem, trackedModelIds, type TrackedModelSets } from '../lib/pricing/watchedModels'

jest.mock('../lib/sdk/defineAgent', () => ({ listAgentEntries: () => [] }))

const sets: TrackedModelSets = {
  watchedKeys: new Set(['anthropic/claude-opus-5-5']),
  agentKeys: new Set(['openai/gpt-6.1-sol']),
  agentModels: new Set(['gpt-6-luna']),
  overrideKeys: new Set(['deepseek/deepseek-v4-pro']),
}

const item = (key: string, extra: Partial<{ source: string; available: boolean; usage: unknown }> = {}) => ({
  key,
  model: key.slice(key.indexOf('/') + 1),
  source: 'litellm',
  available: false,
  usage: null,
  ...extra,
})

describe('tracked price catalog models', () => {
  it('collects model ids from every tracked source', () => {
    expect(trackedModelIds(sets, ['used-model']).sort()).toEqual(
      ['claude-opus-5-5', 'deepseek-v4-pro', 'gpt-6-luna', 'gpt-6.1-sol', 'used-model'].sort(),
    )
  })

  it('keeps a model id that contains a slash', () => {
    expect(trackedModelIds({ ...sets, watchedKeys: new Set(['openrouter/meta/llama-5']) }, [])).toContain('meta/llama-5')
  })

  it('tracks watched, agent, used and overridden rows only', () => {
    expect(isTrackedItem(item('anthropic/claude-opus-5-5'), sets)).toBe(true)
    expect(isTrackedItem(item('amazon-bedrock/claude-opus-5-5'), sets)).toBe(false)
    expect(isTrackedItem(item('openai/gpt-6.1-sol'), sets)).toBe(true)
    expect(isTrackedItem(item('azure/whatever', { usage: { runs: 1 } }), sets)).toBe(true)
    expect(isTrackedItem(item('x/custom', { source: 'override' }), sets)).toBe(true)
  })

  it('tracks a provider-less agent model only where a connected provider serves it', () => {
    expect(isTrackedItem(item('openai/gpt-6-luna', { available: true }), sets)).toBe(true)
    expect(isTrackedItem(item('azure/gpt-6-luna'), sets)).toBe(false)
  })
})
