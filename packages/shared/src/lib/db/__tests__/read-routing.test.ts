import {
  hasRoutedReadsInScope,
  isReadReplicaEligible,
  markPrimarySticky,
  noteRoutedRead,
  registerReadReplicaRouter,
  resolveReadRoute,
  runOnPrimary,
  runOutsideReadRouting,
  runReadWithFallback,
  tagReplicaFailure,
  withReadReplica,
  type ReadReplicaRouter,
} from '../read-routing'
import { registerDatabaseRuntimeAdapter } from '../runtime'

type RouterState = { sources: Set<string>; healthy: boolean }

function installRouter(initial: Partial<RouterState> = {}): RouterState {
  const routerState: RouterState = { sources: new Set(['api', 'page']), healthy: true, ...initial }
  const router: ReadReplicaRouter = {
    allowsSource: (source) => routerState.sources.has(source),
    replicaAvailability: () => (routerState.healthy ? 'available' : 'unavailable'),
  }
  registerReadReplicaRouter(router)
  return routerState
}

function replicaError(code: string, message = 'replica failure'): Error {
  const error = Object.assign(new Error(message), { code })
  tagReplicaFailure(error, 'replica:0')
  return error
}

afterEach(() => {
  registerReadReplicaRouter(undefined)
})

describe('read routing rules', () => {
  test('outside withReadReplica a read is ineligible', () => {
    installRouter()
    expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'ineligible' })
    expect(isReadReplicaEligible()).toBe(false)
  })

  test('without a registered router (replicas not configured) a read is ineligible', async () => {
    await withReadReplica(async () => {
      expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'ineligible' })
    }, { source: 'api' })
  })

  test('an eligible scope with an allowed source routes to a replica', async () => {
    installRouter()
    await withReadReplica(async () => {
      expect(resolveReadRoute()).toEqual({ target: 'replica', reason: 'routed' })
      expect(isReadReplicaEligible()).toBe(true)
    }, { source: 'api' })
  })

  test('a source outside DATABASE_READ_SOURCES, or no source at all, stays on the primary', async () => {
    installRouter()
    await withReadReplica(async () => {
      expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'source' })
    }, { source: 'worker' })
    await withReadReplica(async () => {
      expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'source' })
    })
  })

  test('with no healthy replica a read stays on the primary', async () => {
    installRouter({ healthy: false })
    await withReadReplica(async () => {
      expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'unhealthy' })
    }, { source: 'api' })
  })

  test('markPrimarySticky pins the rest of the scope, including concurrent branches', async () => {
    installRouter()
    await withReadReplica(async () => {
      const branch = Promise.resolve().then(() => resolveReadRoute())
      markPrimarySticky()
      expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'sticky' })
      expect(await branch).toEqual({ target: 'primary', reason: 'sticky' })
    }, { source: 'api' })
  })

  test('stickiness does not leak into a later scope', async () => {
    installRouter()
    await withReadReplica(async () => { markPrimarySticky() }, { source: 'api' })
    await withReadReplica(async () => {
      expect(resolveReadRoute().target).toBe('replica')
    }, { source: 'api' })
  })

  test('nested withReadReplica reuses the outer scope', async () => {
    installRouter()
    await withReadReplica(async () => {
      await withReadReplica(async () => { markPrimarySticky() }, { source: 'page' })
      expect(resolveReadRoute().reason).toBe('sticky')
    }, { source: 'api' })
  })

  test('the execution context source wins over the hint', async () => {
    installRouter({ sources: new Set(['worker']) })
    const contextKey = Symbol.for('@open-mercato/shared.databaseRuntime.v1')
    const globals = globalThis as Record<symbol, unknown>
    const saved = globals[contextKey]
    globals[contextKey] = undefined
    try {
      registerDatabaseRuntimeAdapter({
        id: 'test', version: '1', configurationKey: 'k',
        configurePool: () => ({ ready: async () => undefined, dispose: () => undefined }),
        run: (_context, callback) => callback(),
        currentContext: () => ({ kind: 'tenant', tenantId: 't', source: 'worker' }),
      })
      await withReadReplica(async () => {
        expect(resolveReadRoute().target).toBe('replica')
      }, { source: 'api' })
    } finally {
      globals[contextKey] = saved
    }
  })

  test('runOnPrimary forces the primary only for its own branch', async () => {
    installRouter()
    await withReadReplica(async () => {
      await runOnPrimary(async () => {
        expect(resolveReadRoute()).toEqual({ target: 'primary', reason: 'sticky' })
      })
      expect(resolveReadRoute().target).toBe('replica')
    }, { source: 'api' })
  })

  test('runOutsideReadRouting leaves the scope entirely', async () => {
    installRouter()
    await withReadReplica(async () => {
      expect(runOutsideReadRouting(() => resolveReadRoute())).toEqual({ target: 'primary', reason: 'ineligible' })
      expect(resolveReadRoute().target).toBe('replica')
    }, { source: 'api' })
  })

  test('hasRoutedReadsInScope tracks reads served by a replica', async () => {
    installRouter()
    await withReadReplica(async () => {
      expect(hasRoutedReadsInScope()).toBe(false)
      noteRoutedRead()
      expect(hasRoutedReadsInScope()).toBe(true)
    }, { source: 'api' })
    expect(hasRoutedReadsInScope()).toBe(false)
  })
})

describe('runReadWithFallback', () => {
  test('runs once when the read succeeds', async () => {
    installRouter()
    const read = jest.fn(async () => 'rows')
    await withReadReplica(async () => {
      expect(await runReadWithFallback(read)).toBe('rows')
    }, { source: 'api' })
    expect(read).toHaveBeenCalledTimes(1)
  })

  test('retries once on the primary after a connection-class replica failure', async () => {
    installRouter()
    const routes: string[] = []
    const read = jest.fn(async () => {
      routes.push(resolveReadRoute().target)
      if (routes.length === 1) throw replicaError('ECONNREFUSED')
      return 'rows'
    })
    await withReadReplica(async () => {
      expect(await runReadWithFallback(read)).toBe('rows')
      expect(resolveReadRoute().target).toBe('replica')
    }, { source: 'api' })
    expect(routes).toEqual(['replica', 'primary'])
  })

  test('a read-only rejection retries on the primary and pins the scope', async () => {
    installRouter()
    let calls = 0
    await withReadReplica(async () => {
      await runReadWithFallback(async () => {
        calls += 1
        if (calls === 1) throw replicaError('25006', 'cannot execute INSERT in a read-only transaction')
        return null
      })
      expect(resolveReadRoute().reason).toBe('sticky')
    }, { source: 'api' })
    expect(calls).toBe(2)
  })

  test('a recovery conflict retries on the primary', async () => {
    installRouter()
    let calls = 0
    await withReadReplica(async () => {
      await runReadWithFallback(async () => {
        calls += 1
        if (calls === 1) throw replicaError('40001', 'canceling statement due to conflict with recovery')
        return null
      })
    }, { source: 'api' })
    expect(calls).toBe(2)
  })

  test('SQL errors and untagged errors are not retried', async () => {
    installRouter()
    await withReadReplica(async () => {
      await expect(runReadWithFallback(async () => { throw replicaError('42P01', 'relation does not exist') }))
        .rejects.toThrow('relation does not exist')
      await expect(runReadWithFallback(async () => { throw Object.assign(new Error('primary down'), { code: 'ECONNREFUSED' }) }))
        .rejects.toThrow('primary down')
    }, { source: 'api' })
  })

  test('an ineligible read is not retried', async () => {
    installRouter()
    const read = jest.fn(async () => { throw replicaError('ECONNREFUSED') })
    await expect(runReadWithFallback(read)).rejects.toThrow('replica failure')
    expect(read).toHaveBeenCalledTimes(1)
  })

  test('a wrapped driver error is still recognized', async () => {
    installRouter()
    const cause = replicaError('57P01', 'terminating connection due to administrator command')
    const wrapped = Object.assign(new Error('DriverException'), { previous: cause })
    let calls = 0
    await withReadReplica(async () => {
      await runReadWithFallback(async () => {
        calls += 1
        if (calls === 1) throw wrapped
        return null
      })
    }, { source: 'api' })
    expect(calls).toBe(2)
  })
})
