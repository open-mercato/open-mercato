import {
  loadDictionary,
  registerModules,
  registerAppDictionaryLoader,
  invalidateDictionaryCache,
} from '../server'
import type { Locale } from '../config'

describe('i18n dictionary memoization', () => {
  beforeEach(() => {
    registerModules([] as any)
    registerAppDictionaryLoader(async () => ({}))
    invalidateDictionaryCache()
  })

  it('shares concurrent builds by locale and includes modules registered during loading', async () => {
    const loader = jest.fn(async (locale: Locale) => {
      await Promise.resolve()
      registerModules([{ id: 'demo', translations: { [locale]: { title: locale, source: 'module' } } }])
      return { source: 'app' }
    })
    registerAppDictionaryLoader(loader)

    const locales: Locale[] = ['en', 'pl', 'en', 'pl']
    const results = await Promise.all(locales.map(loadDictionary))

    expect(loader).toHaveBeenCalledTimes(2)
    expect(results[0]).toEqual({ title: 'en', source: 'app' })
    expect(results[1]).toEqual({ title: 'pl', source: 'app' })
    expect(results[2]).toBe(results[0])
    expect(results[3]).toBe(results[1])
    expect(await loadDictionary('en')).toBe(results[0])
    expect(await loadDictionary('pl')).toBe(results[1])
  })

  it('does not let an obsolete build replace a newer cached dictionary', async () => {
    const original = Promise.withResolvers<{ greeting: string }>()
    registerAppDictionaryLoader(() => original.promise)
    const pending = loadDictionary('en')
    registerAppDictionaryLoader(async () => ({ greeting: 'new' }))
    const fresh = await loadDictionary('en')
    original.resolve({ greeting: 'old' })

    await expect(pending).resolves.toEqual({ greeting: 'old' })
    expect(fresh).toEqual({ greeting: 'new' })
    expect(await loadDictionary('en')).toBe(fresh)
  })

  it('keeps the replacement load pending when an invalidated caller finishes first', async () => {
    const original = Promise.withResolvers<{ greeting: string }>()
    const replacement = Promise.withResolvers<{ greeting: string }>()
    const loader = jest.fn().mockReturnValueOnce(original.promise).mockReturnValue(replacement.promise)
    registerAppDictionaryLoader(loader)

    const first = loadDictionary('en')
    invalidateDictionaryCache()
    const second = loadDictionary('en')
    original.resolve({ greeting: 'old' })
    await first
    const third = loadDictionary('en')
    replacement.resolve({ greeting: 'new' })

    expect(await third).toBe(await second)
    expect(await third).toEqual({ greeting: 'new' })
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('shares a failed merge and retries on the next call', async () => {
    const loader = jest.fn(async () => ({ greeting: 'ready' }))
    loader.mockResolvedValueOnce({
      get greeting(): string { throw new Error('invalid dictionary') },
    })
    registerAppDictionaryLoader(loader)
    const results = await Promise.allSettled([loadDictionary('en'), loadDictionary('en')])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    await expect(loadDictionary('en')).resolves.toEqual({ greeting: 'ready' })
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('builds the flattened dictionary once per locale and reuses it', async () => {
    const loader = jest.fn(async (_locale: Locale) => ({ greeting: 'hello' }))
    registerAppDictionaryLoader(loader)
    registerModules([{ translations: { en: { module: { title: 'Module' } } } }] as any)

    const first = await loadDictionary('en')
    const second = await loadDictionary('en')

    expect(first).toBe(second)
    expect(loader).toHaveBeenCalledTimes(1)
    expect(first).toEqual({ greeting: 'hello', 'module.title': 'Module' })
  })

  it('caches each locale independently', async () => {
    const loader = jest.fn(async (locale: Locale) => ({ greeting: locale }))
    registerAppDictionaryLoader(loader)
    registerModules([] as any)

    const en = await loadDictionary('en')
    const pl = await loadDictionary('pl')
    await loadDictionary('en')

    expect(en).not.toBe(pl)
    expect(en).toEqual({ greeting: 'en' })
    expect(pl).toEqual({ greeting: 'pl' })
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('keeps other locale dictionaries cached after locale-scoped module registration', async () => {
    const loader = jest.fn(async (locale: Locale) => ({ greeting: locale }))
    registerAppDictionaryLoader(loader)
    registerModules([
      { id: 'demo', translations: { en: { module: 'English' }, pl: { module: 'Polski' } } },
    ] as any)

    const englishBefore = await loadDictionary('en')
    const polishBefore = await loadDictionary('pl')

    registerModules([
      { id: 'demo', translations: { pl: { module: 'Polski 2' } } },
    ] as any)

    const englishAfter = await loadDictionary('en')
    const polishAfter = await loadDictionary('pl')

    expect(englishAfter).toBe(englishBefore)
    expect(polishAfter).not.toBe(polishBefore)
    expect(polishAfter.module).toBe('Polski 2')
    expect(loader).toHaveBeenCalledTimes(3)
  })

  it('rebuilds after modules are re-registered', async () => {
    registerAppDictionaryLoader(async () => ({}))
    registerModules([{ translations: { en: { a: 'one' } } }] as any)
    const before = await loadDictionary('en')
    expect(before).toEqual({ a: 'one' })

    registerModules([{ translations: { en: { b: 'two' } } }] as any)
    const after = await loadDictionary('en')

    expect(after).not.toBe(before)
    expect(after).toEqual({ b: 'two' })
  })

  it('rebuilds after the app dictionary loader is re-registered', async () => {
    registerModules([] as any)
    registerAppDictionaryLoader(async () => ({ greeting: 'old' }))
    const before = await loadDictionary('en')
    expect(before).toEqual({ greeting: 'old' })

    registerAppDictionaryLoader(async () => ({ greeting: 'new' }))
    const after = await loadDictionary('en')

    expect(after).not.toBe(before)
    expect(after).toEqual({ greeting: 'new' })
  })

  it('rebuilds after explicit cache invalidation', async () => {
    const loader = jest.fn(async () => ({ greeting: 'hello' }))
    registerAppDictionaryLoader(loader)
    registerModules([] as any)

    await loadDictionary('en')
    expect(loader).toHaveBeenCalledTimes(1)

    invalidateDictionaryCache()
    await loadDictionary('en')
    expect(loader).toHaveBeenCalledTimes(2)
  })
})
