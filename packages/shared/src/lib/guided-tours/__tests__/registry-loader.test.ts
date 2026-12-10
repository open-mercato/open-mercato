import {
  hasGuidedTourRegistryLoader,
  loadGuidedTourRegistries,
  registerGuidedTourRegistryLoader,
  resetGuidedTourRegistryLoaderForTests,
  type GuidedTourRegistries,
} from '../registry-loader'

const registries: GuidedTourRegistries = {
  tourAnchorEntries: [
    {
      moduleId: 'planner',
      anchors: [{ id: 'planner.rulesets.create-button', description: 'Create', routes: ['/backend/planner'] }],
    },
  ],
  guidedTourEntries: [],
}

describe('guided tour registry loader', () => {
  afterEach(() => resetGuidedTourRegistryLoaderForTests())

  it('returns empty registries when no loader is registered', async () => {
    expect(hasGuidedTourRegistryLoader()).toBe(false)
    await expect(loadGuidedTourRegistries()).resolves.toEqual({ tourAnchorEntries: [], guidedTourEntries: [] })
  })

  it('invokes the loader lazily and memoises the result', async () => {
    const loader = jest.fn(async () => registries)
    registerGuidedTourRegistryLoader(loader)
    expect(loader).not.toHaveBeenCalled()
    const first = await loadGuidedTourRegistries()
    const second = await loadGuidedTourRegistries()
    expect(first).toEqual(registries)
    expect(second).toBe(first)
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('retries after a failed load', async () => {
    const loader = jest
      .fn<Promise<GuidedTourRegistries>, []>()
      .mockRejectedValueOnce(new Error('chunk failed'))
      .mockResolvedValueOnce(registries)
    registerGuidedTourRegistryLoader(loader)
    await expect(loadGuidedTourRegistries()).rejects.toThrow('chunk failed')
    await expect(loadGuidedTourRegistries()).resolves.toEqual(registries)
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('drops the memoised result when a different loader is registered', async () => {
    registerGuidedTourRegistryLoader(async () => registries)
    await loadGuidedTourRegistries()
    const replacement = jest.fn(async () => ({ tourAnchorEntries: [], guidedTourEntries: [] }))
    registerGuidedTourRegistryLoader(replacement)
    await expect(loadGuidedTourRegistries()).resolves.toEqual({ tourAnchorEntries: [], guidedTourEntries: [] })
    expect(replacement).toHaveBeenCalledTimes(1)
  })
})
