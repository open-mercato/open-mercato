// bootstrap.ts pulls in sibling packages that have no jest module mapping in
// this workspace; getCachedCacheService only needs the real @open-mercato/cache,
// so stub the rest to keep the unit test focused and resolvable.
jest.mock('@open-mercato/events/index', () => ({ createEventBus: jest.fn() }), { virtual: true })
jest.mock('@open-mercato/search', () => ({
  registerSearchModule: jest.fn(),
  createSearchDeleteSubscriber: jest.fn(),
  searchDeleteMetadata: {},
}), { virtual: true })

jest.mock('@open-mercato/search/di', () => ({ registerScopedSearchModule: jest.fn() }), { virtual: true })

import { getCachedCacheService, getCachedRateLimiterService } from '../bootstrap'
import {
  enableDeferredShutdown,
  resetDeferredShutdownForTests,
  runDeferredShutdownHooks,
} from '@open-mercato/shared/lib/runtime/deferred-shutdown'

const CACHE_GLOBAL_KEY = '__openMercatoCacheService__'
const CACHE_SHUTDOWN_KEY = '__openMercatoCacheShutdown__'
const RL_GLOBAL_KEY = '__openMercatoRateLimiterService__'
const RL_SHUTDOWN_KEY = '__openMercatoRateLimiterShutdown__'

describe('getCachedCacheService', () => {
  const originalSingletonEnv = process.env.OM_CACHE_SINGLETON
  const originalStrategy = process.env.CACHE_STRATEGY

  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)[CACHE_GLOBAL_KEY]
    delete (globalThis as Record<string, unknown>)[CACHE_SHUTDOWN_KEY]
    delete (globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]
    delete (globalThis as Record<string, unknown>)[RL_SHUTDOWN_KEY]
    resetDeferredShutdownForTests()
    delete process.env.OM_CACHE_SINGLETON
    process.env.CACHE_STRATEGY = 'memory'
  })

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[CACHE_GLOBAL_KEY]
    delete (globalThis as Record<string, unknown>)[CACHE_SHUTDOWN_KEY]
    delete (globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]
    delete (globalThis as Record<string, unknown>)[RL_SHUTDOWN_KEY]
    resetDeferredShutdownForTests()
    if (originalSingletonEnv === undefined) delete process.env.OM_CACHE_SINGLETON
    else process.env.OM_CACHE_SINGLETON = originalSingletonEnv
    if (originalStrategy === undefined) delete process.env.CACHE_STRATEGY
    else process.env.CACHE_STRATEGY = originalStrategy
  })

  it('returns the same instance across calls so caches survive request containers', () => {
    const first = getCachedCacheService()
    const second = getCachedCacheService()
    expect(first).not.toBeNull()
    expect(second).toBe(first)
  })

  it('returns a working cache strategy', async () => {
    const cache = getCachedCacheService()
    expect(cache).not.toBeNull()
    await cache!.set('singleton-key', 'singleton-value')
    expect(await cache!.get('singleton-key')).toBe('singleton-value')
  })

  it('returns null when disabled via the OM_CACHE_SINGLETON escape hatch', () => {
    process.env.OM_CACHE_SINGLETON = 'off'
    expect(getCachedCacheService()).toBeNull()
  })

  it('treats an unset OM_CACHE_SINGLETON as enabled', () => {
    expect(getCachedCacheService()).not.toBeNull()
  })

  it('defers closing cache and rate limiter when deferred shutdown is active (#12336)', async () => {
    const initialSigterm = process.listenerCount('SIGTERM')
    enableDeferredShutdown()

    const cache = getCachedCacheService()
    const rateLimiter = getCachedRateLimiterService()
    expect(cache).not.toBeNull()
    expect(rateLimiter).not.toBeNull()

    const cacheCloseSpy = jest.fn(async () => {})
    cache!.close = cacheCloseSpy
    const rlDestroySpy = jest.spyOn(rateLimiter!, 'destroy')

    // No immediate SIGTERM listeners added while deferred mode is active.
    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm)
    expect(cacheCloseSpy).not.toHaveBeenCalled()
    expect(rlDestroySpy).not.toHaveBeenCalled()

    await runDeferredShutdownHooks()

    expect(cacheCloseSpy).toHaveBeenCalledTimes(1)
    expect(rlDestroySpy).toHaveBeenCalledTimes(1)
    expect((globalThis as Record<string, unknown>)[CACHE_GLOBAL_KEY]).toBeUndefined()
    expect((globalThis as Record<string, unknown>)[CACHE_SHUTDOWN_KEY]).toBeUndefined()
    expect((globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]).toBeUndefined()
    expect((globalThis as Record<string, unknown>)[RL_SHUTDOWN_KEY]).toBeUndefined()
  })

  it('closes cache and rate limiter immediately on SIGTERM in non-worker mode', async () => {
    const initialSigterm = process.listenerCount('SIGTERM')
    const cache = getCachedCacheService()
    const rateLimiter = getCachedRateLimiterService()
    expect(cache).not.toBeNull()
    expect(rateLimiter).not.toBeNull()

    const cacheCloseSpy = jest.fn(async () => {})
    cache!.close = cacheCloseSpy
    const rlDestroySpy = jest.spyOn(rateLimiter!, 'destroy')

    expect(process.listenerCount('SIGTERM')).toBe(initialSigterm + 1)
    const listener = process.listeners('SIGTERM')[initialSigterm] as (() => void) | undefined
    if (listener) process.off('SIGTERM', listener)
    listener?.()
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(cacheCloseSpy).toHaveBeenCalledTimes(1)
    expect(rlDestroySpy).toHaveBeenCalledTimes(1)
    expect((globalThis as Record<string, unknown>)[CACHE_GLOBAL_KEY]).toBeUndefined()
    expect((globalThis as Record<string, unknown>)[RL_GLOBAL_KEY]).toBeUndefined()
  })
})
