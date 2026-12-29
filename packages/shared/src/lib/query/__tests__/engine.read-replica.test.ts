import type { EntityManager } from '@mikro-orm/postgresql'
import { BasicQueryEngine } from '../engine'
import { queryExportContinuation } from '../export-continuation'
import { registerReadReplicaRouter, resolveReadRoute, tagReplicaFailure, withReadReplica } from '../../db/read-routing'

type EngineInternals = { getDb(): unknown; executeQuery(...args: unknown[]): Promise<unknown> }

function createEngine() {
  const getKysely = jest.fn((options?: { type?: string }) => ({ handle: options?.type ?? 'write' }))
  const engine = new BasicQueryEngine({ getKysely } as unknown as EntityManager)
  return { engine, internals: engine as unknown as EngineInternals, getKysely }
}

afterEach(() => {
  registerReadReplicaRouter(undefined)
  jest.restoreAllMocks()
})

describe('BasicQueryEngine read-replica routing', () => {
  test('outside an eligible scope the Kysely handle is requested exactly as before', async () => {
    const { internals, getKysely } = createEngine()
    expect(internals.getDb()).toEqual({ handle: 'write' })
    expect(getKysely).toHaveBeenCalledWith()
    registerReadReplicaRouter({ allowsSource: () => false, replicaAvailability: () => 'available' })
    await withReadReplica(async () => {
      expect(internals.getDb()).toEqual({ handle: 'write' })
    }, { source: 'worker' })
  })

  test('inside an eligible scope the engine asks for a read handle', async () => {
    const { internals, getKysely } = createEngine()
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    await withReadReplica(async () => {
      expect(internals.getDb()).toEqual({ handle: 'read' })
    }, { source: 'api' })
    expect(getKysely).toHaveBeenCalledWith({ type: 'read' })
  })

  test('a replica connection failure re-runs the query once on the primary', async () => {
    const { engine, internals } = createEngine()
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    const failure = Object.assign(new Error('Connection terminated unexpectedly'), {})
    tagReplicaFailure(failure, 'replica:0')
    const routes: string[] = []
    jest.spyOn(internals, 'executeQuery').mockImplementation(async () => {
      routes.push(resolveReadRoute().target)
      if (routes.length === 1) throw failure
      return { items: [], total: 0, page: 1, pageSize: 20 }
    })
    await withReadReplica(async () => {
      await expect(engine.query('example:todo', { tenantId: 't' })).resolves.toEqual({ items: [], total: 0, page: 1, pageSize: 20 })
    }, { source: 'api' })
    expect(routes).toEqual(['replica', 'primary'])
  })

  test('a buffered export continuation page also re-runs on the primary after a replica failure', async () => {
    const { engine, internals } = createEngine()
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    const failure = new Error('Connection terminated unexpectedly')
    tagReplicaFailure(failure, 'replica:0')
    const routes: string[] = []
    jest.spyOn(internals, 'executeQuery').mockImplementation(async () => {
      routes.push(resolveReadRoute().target)
      if (routes.length === 1) throw failure
      return { items: [] }
    })
    await withReadReplica(async () => {
      await expect(queryExportContinuation(engine, 'example:todo', { tenantId: 't', page: { page: 2, pageSize: 20 } })).resolves.toEqual({ items: [] })
    }, { source: 'api' })
    expect(routes).toEqual(['replica', 'primary'])
  })

  test('a query error that is not a replica failure is not retried', async () => {
    const { engine, internals } = createEngine()
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    const executeQuery = jest.spyOn(internals, 'executeQuery').mockRejectedValue(new Error('QueryEngine: tenantId is now required'))
    await withReadReplica(async () => {
      await expect(engine.query('example:todo', {})).rejects.toThrow('tenantId')
    }, { source: 'api' })
    expect(executeQuery).toHaveBeenCalledTimes(1)
  })
})
