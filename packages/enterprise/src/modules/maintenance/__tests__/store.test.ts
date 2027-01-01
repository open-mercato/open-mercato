import fs from 'node:fs'
import path from 'node:path'
import { createFileMaintenanceStore } from '../lib/store/file'
import { createRedisMaintenanceStore, parseRedisDurability } from '../lib/store/redis'
import { extractRedisConstructor, waitForRedisReady } from '../lib/store'
import { createInitialState } from '../lib/state'
import { mutateState, MaintenanceStateConflictError, MaintenanceStateUnsupportedError } from '../lib/transitions'
import { makeConfig, makeTempDir } from './helpers'

describe('file maintenance store', () => {
  it('reports a missing document, then writes with compare-and-set', async () => {
    const store = createFileMaintenanceStore(makeTempDir())
    expect((await store.readState()).kind).toBe('missing')
    const next = { ...createInitialState(), active: true, revision: 1 }
    expect(await store.compareAndSet(0, next)).toBe(true)
    expect(await store.compareAndSet(0, next)).toBe(false)
    const read = await store.readState()
    expect(read.kind === 'ok' && read.state.active).toBe(true)
  })

  it('serializes concurrent mutations so every increment lands', async () => {
    const store = createFileMaintenanceStore(makeTempDir())
    await Promise.all(Array.from({ length: 8 }, () =>
      mutateState(store, (current) => ({ next: { ...current, epoch: current.epoch + 1 }, result: undefined }), 20),
    ))
    const read = await store.readState()
    expect(read.kind === 'ok' && read.state.epoch).toBe(8)
    expect(read.kind === 'ok' && read.state.revision).toBe(8)
  })

  it('reports a lost race after one retry', async () => {
    const store = createFileMaintenanceStore(makeTempDir())
    const racing = { ...store, compareAndSet: async () => false }
    await expect(mutateState(racing, (current) => ({ next: current, result: 1 }))).rejects.toBeInstanceOf(MaintenanceStateConflictError)
  })

  it('treats a corrupted file and an unknown major version as unsupported', async () => {
    const dir = makeTempDir()
    const store = createFileMaintenanceStore(dir)
    fs.writeFileSync(path.join(dir, 'state.json'), '{not json')
    expect((await store.readState()).kind).toBe('unsupported')
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ version: 2, active: false, revision: 1, epoch: 1 }))
    expect((await store.readState()).kind).toBe('unsupported')
    await expect(mutateState(store, (current) => ({ next: current, result: 1 }))).rejects.toBeInstanceOf(MaintenanceStateUnsupportedError)
  })

  it('prunes abandoned heartbeat files and keeps the latest heartbeat of a returning writer', async () => {
    const dir = makeTempDir()
    const store = createFileMaintenanceStore(dir)
    const old = new Date(Date.now() - 7 * 86400_000).toISOString()
    const record = {
      processId: 'live', kind: 'worker' as const, host: 'h', pid: 1, startedAt: old,
      ackedGateRevision: 2, loadedGeneration: null, inflight: 1, heartbeatAt: old,
    }
    for (let index = 0; index < 12; index++) {
      await store.writeProcess({ ...record, processId: `old-${index}` }, 1000)
    }
    fs.writeFileSync(path.join(dir, 'processes', 'legacy.json'), JSON.stringify({ ...record, processId: 'legacy' }))
    await store.writeProcess(record, 1000)
    const current = { ...record, heartbeatAt: new Date().toISOString() }
    await store.writeProcess(current, 60_000)
    expect(await store.listProcesses()).toEqual([current])
    expect(fs.readdirSync(path.join(dir, 'processes'))).toEqual(['live.json'])
  })

  it('stores and lists process records', async () => {
    const store = createFileMaintenanceStore(makeTempDir())
    await store.writeProcess({
      processId: 'host:1:abc', kind: 'web', host: 'host', pid: 1, startedAt: 'x', ackedGateRevision: 2,
      loadedGeneration: null, inflight: 0, heartbeatAt: new Date().toISOString(),
    }, 1000)
    const records = await store.listProcesses()
    expect(records.map((record) => record.processId)).toEqual(['host:1:abc'])
    await store.removeProcess('host:1:abc')
    expect(await store.listProcesses()).toEqual([])
  })
})

function createWatchingRedisFake() {
  let value: string | null = null
  let watchedSnapshot: string | null | undefined
  const client = {
    get: async () => value,
    set: async () => 'OK',
    del: async () => 1,
    watch: async () => {
      watchedSnapshot = value
      return 'OK'
    },
    unwatch: async () => {
      watchedSnapshot = undefined
      return 'OK'
    },
    multi: () => {
      const writes: string[] = []
      const chain = {
        set: (_key: string, next: string) => {
          writes.push(next)
          return chain
        },
        exec: async () => {
          await new Promise((resolve) => setImmediate(resolve))
          const conflicted = watchedSnapshot !== undefined && watchedSnapshot !== value
          watchedSnapshot = undefined
          if (conflicted) return null
          for (const next of writes) value = next
          return writes.map(() => [null, 'OK'] as [Error | null, unknown])
        },
      }
      return chain
    },
    scan: async () => ['0', []] as [string, string[]],
    mget: async () => [],
    time: async () => ['0', '0'] as [string, string],
    info: async () => '',
    config: async () => null,
    quit: async () => 'OK',
  }
  return client
}

describe('redis maintenance store', () => {
  it('serializes overlapping compare-and-set calls on one connection so no update is lost', async () => {
    const store = createRedisMaintenanceStore(createWatchingRedisFake())
    const base = createInitialState()
    const results = await Promise.all([
      store.compareAndSet(0, { ...base, revision: 1, epoch: 1 }),
      store.compareAndSet(0, { ...base, revision: 1, epoch: 2 }),
    ])
    expect(results.sort()).toEqual([false, true])
    const read = await store.readState()
    expect(read.kind === 'ok' && read.state.revision).toBe(1)
  })

  it('waits for the connection to become ready before resolving', async () => {
    const listeners = new Map<string, (error?: Error) => void>()
    const client = {
      ...createWatchingRedisFake(),
      status: 'connecting',
      once: (event: string, listener: (error?: Error) => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
      disconnect: jest.fn(),
    }
    let settled = false
    const waiting = waitForRedisReady(client, 1000).then(() => {
      settled = true
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    listeners.get('ready')?.()
    await waiting
    expect(settled).toBe(true)
    expect(listeners.size).toBe(0)
  })

  it('rejects and disconnects when the connection fails before it is ready', async () => {
    const listeners = new Map<string, (error?: Error) => void>()
    const disconnect = jest.fn()
    const client = {
      ...createWatchingRedisFake(),
      status: 'connecting',
      once: (event: string, listener: (error?: Error) => void) => listeners.set(event, listener),
      off: (event: string) => listeners.delete(event),
      disconnect,
    }
    const waiting = waitForRedisReady(client, 1000)
    listeners.get('error')?.(new Error('ECONNREFUSED'))
    await expect(waiting).rejects.toThrow('ECONNREFUSED')
    expect(disconnect).toHaveBeenCalledTimes(1)
  })
})

describe('redis maintenance store REDIS_KEY_PREFIX', () => {
  const previousPrefix = process.env.REDIS_KEY_PREFIX

  afterEach(() => {
    if (previousPrefix === undefined) delete process.env.REDIS_KEY_PREFIX
    else process.env.REDIS_KEY_PREFIX = previousPrefix
  })

  async function recordKeys(): Promise<string[]> {
    const keys: string[] = []
    const fake = createWatchingRedisFake()
    const client = {
      ...fake,
      get: async (key: string) => { keys.push(`get ${key}`); return null },
      set: async (key: string) => { keys.push(`set ${key}`); return 'OK' },
      del: async (key: string) => { keys.push(`del ${key}`); return 1 },
      scan: async (_cursor: string, _match: 'MATCH', pattern: string) => {
        keys.push(`scan ${pattern}`)
        return ['0', []] as [string, string[]]
      },
    }
    const store = createRedisMaintenanceStore(client)
    await store.readState()
    await store.removeProcess('host:1:abc')
    await store.listProcesses()
    return keys
  }

  it('keeps the om:maintenance keys unchanged when the prefix is unset', async () => {
    delete process.env.REDIS_KEY_PREFIX
    expect(await recordKeys()).toEqual([
      'get om:maintenance:state',
      'del om:maintenance:proc:host:1:abc',
      'scan om:maintenance:proc:*',
    ])
  })

  it('nests state, process keys and the scan pattern under the prefix', async () => {
    process.env.REDIS_KEY_PREFIX = 'om-stg'
    expect(await recordKeys()).toEqual([
      'get om-stg:om:maintenance:state',
      'del om-stg:om:maintenance:proc:host:1:abc',
      'scan om-stg:om:maintenance:proc:*',
    ])
  })
})

describe('redis durability detection', () => {
  it('accepts AOF or a configured RDB save policy', () => {
    expect(parseRedisDurability('aof_enabled:1\r\n', null)).toBe(true)
    expect(parseRedisDurability('aof_enabled:0\r\n', ['save', '3600 1'])).toBe(true)
    expect(parseRedisDurability('aof_enabled:0\r\n', ['save', ''])).toBe(false)
    expect(parseRedisDurability('aof_enabled:0\r\n', null)).toBe(false)
  })
})

describe('default state directory', () => {
  it('anchors to the Next app root when the CLI runs from the monorepo root', () => {
    const { resolveDefaultStateDir } = jest.requireActual('../lib/config') as typeof import('../lib/config')
    const root = makeTempDir()
    const appDir = path.join(root, 'apps', 'web')
    fs.mkdirSync(path.join(appDir, '.mercato', 'generated'), { recursive: true })
    fs.writeFileSync(path.join(appDir, 'next.config.ts'), 'export default {}')
    expect(resolveDefaultStateDir(root)).toBe(path.join(appDir, '.mercato', 'maintenance'))
    expect(resolveDefaultStateDir(appDir)).toBe(path.join(appDir, '.mercato', 'maintenance'))
  })
})

describe('extractRedisConstructor', () => {
  class RealRedis {
    options: Record<string, unknown>
    constructor(options: Record<string, unknown>) {
      this.options = options
      Object.assign(this, createWatchingRedisFake())
    }
  }

  function createNonConstructableWrapper() {
    // Mirrors Turbopack's CJS-in-ESM interop wrapper: callable, but throws
    // "Class constructor RealRedis cannot be invoked without 'new'" under `new`.
    return function (this: unknown, ...args: unknown[]) {
      return (RealRedis as unknown as (...callArgs: unknown[]) => unknown).apply(this, args)
    }
  }

  it('prefers named Redis over default when both are functions, avoiding a non-constructable default wrapper', () => {
    const nonConstructableDefault = createNonConstructableWrapper()
    const ctor = extractRedisConstructor({
      __esModule: true,
      default: nonConstructableDefault,
      Redis: RealRedis,
    })

    expect(ctor).toBe(RealRedis)
    expect(new ctor!({ host: '127.0.0.1' })).toBeInstanceOf(RealRedis)
    expect(() => new (nonConstructableDefault as unknown as new () => unknown)()).toThrow(TypeError)
  })

  it('prefers named Redis on a callable namespace wrapper over the wrapper itself', () => {
    const wrapper = createNonConstructableWrapper() as unknown as {
      default?: unknown
      Redis?: unknown
    }
    wrapper.default = wrapper
    wrapper.Redis = RealRedis

    const ctor = extractRedisConstructor(wrapper)
    expect(ctor).toBe(RealRedis)
    expect(new ctor!({ host: '127.0.0.1' })).toBeInstanceOf(RealRedis)
  })

  it('unwraps nested default.Redis when top-level Redis is absent', () => {
    const nestedWrapper = createNonConstructableWrapper() as unknown as { Redis?: unknown }
    nestedWrapper.Redis = RealRedis

    const ctor = extractRedisConstructor({ __esModule: true, default: nestedWrapper })
    expect(ctor).toBe(RealRedis)
  })

  it('falls back to default export and bare class constructors, returning null for non-constructors', () => {
    expect(extractRedisConstructor({ __esModule: true, default: RealRedis })).toBe(RealRedis)
    expect(extractRedisConstructor(RealRedis)).toBe(RealRedis)
    expect(extractRedisConstructor(null)).toBeNull()
    expect(extractRedisConstructor(undefined)).toBeNull()
    expect(extractRedisConstructor({})).toBeNull()
    expect(extractRedisConstructor({ default: 'not-a-constructor' })).toBeNull()
  })
})

describe('createMaintenanceStore ioredis resolution', () => {
  const redisConfig = makeConfig('/tmp/unused', { storeKind: 'redis' })

  const redisEnv: NodeJS.ProcessEnv = {
    MAINTENANCE_REDIS_URL: 'redis://127.0.0.1:6379/0',
  }

  afterEach(() => {
    jest.resetModules()
    jest.dontMock('ioredis')
    jest.dontMock('node:module')
  })

  async function runCreateMaintenanceStore(setup: {
    importFactory?: () => unknown
    createRequireMock?: jest.Mock
  }) {
    const importFactory = setup.importFactory ?? jest.fn(() => {
      throw new Error('dynamic import should not have been called')
    })
    const createRequireMock = setup.createRequireMock ?? jest.fn(() => () => {
      throw new Error("Cannot find module 'ioredis'")
    })

    let store: Awaited<ReturnType<typeof import('../lib/store').createMaintenanceStore>> | undefined
    await jest.isolateModulesAsync(async () => {
      jest.doMock('ioredis', importFactory)
      jest.doMock('node:module', () => ({
        ...jest.requireActual('node:module'),
        createRequire: createRequireMock,
      }))
      const { createMaintenanceStore } = await import('../lib/store')
      store = await createMaintenanceStore(redisConfig, redisEnv)
    })

    return { store: store!, createRequireMock, importFactory }
  }

  it('resolves ioredis via cwd-anchored createRequire first without invoking dynamic import', async () => {
    const receivedOptions: Array<Record<string, unknown>> = []
    class RequiredRedis {
      constructor(options: Record<string, unknown>) {
        receivedOptions.push(options)
        Object.assign(this, createWatchingRedisFake())
      }
    }
    const requireFn = jest.fn((specifier: string) => {
      if (specifier === 'ioredis') return RequiredRedis
      throw new Error(`Unexpected require: ${specifier}`)
    })
    const createRequireMock = jest.fn(() => requireFn)
    const importFactory = jest.fn(() => {
      throw new Error('dynamic import should not have been called')
    })

    const { store } = await runCreateMaintenanceStore({
      createRequireMock,
      importFactory,
    })

    expect(createRequireMock).toHaveBeenCalledWith(`${process.cwd()}/package.json`)
    expect(requireFn).toHaveBeenCalledWith('ioredis')
    expect(importFactory).not.toHaveBeenCalled()
    expect(receivedOptions).toHaveLength(1)
    expect(receivedOptions[0]).toMatchObject({ host: '127.0.0.1', port: 6379, enableOfflineQueue: false })
    expect((await store.readState()).kind).toBe('missing')
  })

  it('falls back to dynamic import named Redis export over a non-constructable default when createRequire fails', async () => {
    const receivedOptions: Array<Record<string, unknown>> = []
    class FallbackNamedRedis {
      constructor(options: Record<string, unknown>) {
        receivedOptions.push(options)
        Object.assign(this, createWatchingRedisFake())
      }
    }
    const brokenDefault = function (this: unknown, ...args: unknown[]) {
      return (FallbackNamedRedis as unknown as (...callArgs: unknown[]) => unknown).apply(this, args)
    }

    const { store, createRequireMock } = await runCreateMaintenanceStore({
      importFactory: () => ({ __esModule: true, default: brokenDefault, Redis: FallbackNamedRedis }),
    })

    expect(createRequireMock).toHaveBeenCalledWith(`${process.cwd()}/package.json`)
    expect(receivedOptions).toHaveLength(1)
    expect(receivedOptions[0]).toMatchObject({ host: '127.0.0.1', port: 6379, enableOfflineQueue: false })
    expect((await store.readState()).kind).toBe('missing')
  })

  it('falls back to dynamic import default export when createRequire yields no constructor', async () => {
    const receivedOptions: Array<Record<string, unknown>> = []
    class FallbackDefaultRedis {
      constructor(options: Record<string, unknown>) {
        receivedOptions.push(options)
        Object.assign(this, createWatchingRedisFake())
      }
    }
    const createRequireMock = jest.fn(() => () => ({ default: null, Redis: null }))

    const { store } = await runCreateMaintenanceStore({
      createRequireMock,
      importFactory: () => ({ __esModule: true, default: FallbackDefaultRedis }),
    })

    expect(createRequireMock).toHaveBeenCalledWith(`${process.cwd()}/package.json`)
    expect(receivedOptions).toHaveLength(1)
    expect((await store.readState()).kind).toBe('missing')
  })

  it('throws the clear missing-dependency error when neither createRequire nor dynamic import resolves a constructor', async () => {
    const createRequireMock = jest.fn(() => () => {
      throw new Error("Cannot find module 'ioredis'")
    })

    await expect(runCreateMaintenanceStore({
      importFactory: () => {
        throw new Error("Cannot find module 'ioredis'")
      },
      createRequireMock,
    })).rejects.toThrow('[internal] ioredis is not installed; it is required for OM_MAINTENANCE_STORE=redis')

    const nonConstructorRequire = jest.fn(() => () => ({ default: 'not-a-constructor' }))
    await expect(runCreateMaintenanceStore({
      importFactory: () => ({ __esModule: true, default: null, Redis: null }),
      createRequireMock: nonConstructorRequire,
    })).rejects.toThrow('[internal] ioredis is not installed; it is required for OM_MAINTENANCE_STORE=redis')
  })

  it('retains a static import(\'ioredis\') literal in store/index.ts for Next.js NFT tracing', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../lib/store/index.ts'), 'utf8')
    expect(source).toMatch(/\bimport\s*\(\s*['"]ioredis['"]\s*\)/)
  })
})
