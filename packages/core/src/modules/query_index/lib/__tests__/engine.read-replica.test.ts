import type { EntityManager } from '@mikro-orm/postgresql'
import { BasicQueryEngine } from '@open-mercato/shared/lib/query/engine'
import { registerReadReplicaRouter, resolveReadRoute, tagReplicaFailure, withReadReplica } from '@open-mercato/shared/lib/db/read-routing'
import { HybridQueryEngine } from '../engine'

type EngineInternals = { getDb(): unknown; executeQuery(...args: unknown[]): Promise<unknown> }

function createEngine() {
  const getKysely = jest.fn((options?: { type?: string }) => ({ handle: options?.type ?? 'write' }))
  const em = { getKysely } as unknown as EntityManager
  const engine = new HybridQueryEngine(em, new BasicQueryEngine(em))
  return { engine, internals: engine as unknown as EngineInternals, getKysely }
}

afterEach(() => {
  registerReadReplicaRouter(undefined)
  jest.restoreAllMocks()
})

describe('HybridQueryEngine read-replica routing', () => {
  test('asks for a read handle only inside an eligible scope', async () => {
    const { internals, getKysely } = createEngine()
    expect(internals.getDb()).toEqual({ handle: 'write' })
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    await withReadReplica(async () => {
      expect(internals.getDb()).toEqual({ handle: 'read' })
    }, { source: 'api' })
    expect(getKysely).toHaveBeenNthCalledWith(1)
    expect(getKysely).toHaveBeenNthCalledWith(2, { type: 'read' })
  })

  test('a replica connection failure re-runs the query once on the primary', async () => {
    const { engine, internals } = createEngine()
    registerReadReplicaRouter({ allowsSource: () => true, replicaAvailability: () => 'available' })
    const failure = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
    tagReplicaFailure(failure, 'replica:1')
    const routes: string[] = []
    jest.spyOn(internals, 'executeQuery').mockImplementation(async () => {
      routes.push(resolveReadRoute().target)
      if (routes.length === 1) throw failure
      return { items: [], total: 0, page: 1, pageSize: 20 }
    })
    await withReadReplica(async () => {
      await engine.query('example:todo', { tenantId: 't' })
    }, { source: 'api' })
    expect(routes).toEqual(['replica', 'primary'])
  })
})
