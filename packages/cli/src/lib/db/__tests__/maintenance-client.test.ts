import { AsyncLocalStorage } from 'node:async_hooks'
import { createCliMaintenanceClient } from '../maintenance-client'
import { configureDatabasePool, isDatabaseRuntimeEnabled, runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'

const query = jest.fn(async () => ({ rows: [] }))
const end = jest.fn(async () => undefined)
const ready = jest.fn(async () => undefined)
const dispose = jest.fn()
const connectionScope = new AsyncLocalStorage<symbol>()
const sessionQuery = jest.fn(async (_sql: string) => ({ rows: [{ owner: connectionScope.getStore() }] }))
const release = jest.fn()
const connect = jest.fn(async () => ({ query: sessionQuery, release, on: jest.fn() }))
jest.mock('pg', () => ({
  Pool: jest.fn(() => ({ connect, query, end })),
  Client: jest.fn(() => ({ legacy: true })),
}))
jest.mock('@open-mercato/shared/lib/db/ssl', () => ({ getSslConfig: () => undefined }))
jest.mock('@open-mercato/shared/lib/db/runtime', () => ({
  isDatabaseRuntimeEnabled: jest.fn(() => true),
  resolveDatabaseConnectionUrl: jest.fn(() => 'private-maintenance-connection'),
  configureDatabasePool: jest.fn(() => ({ ready, dispose })),
  runWithFreshDatabaseExecutionContext: jest.fn((_context, callback) => callback()),
}))
beforeEach(() => { jest.clearAllMocks(); jest.mocked(isDatabaseRuntimeEnabled).mockReturnValue(true); ready.mockResolvedValue(undefined) })
it('routes readiness and SQL through explicit maintenance scopes and drains registration', async () => {
  const client = await createCliMaintenanceClient('private-runtime-connection')
  await client.connect()
  await client.query('SELECT 1')
  await client.end()
  expect(configureDatabasePool).toHaveBeenCalledWith(expect.any(Object), { id: 'cli.maintenance', purpose: 'maintenance', tables: [] })
  expect(runWithFreshDatabaseExecutionContext).toHaveBeenCalledTimes(2)
  expect(runWithFreshDatabaseExecutionContext).toHaveBeenLastCalledWith({ kind: 'maintenance', tenantId: null, source: 'cli', operation: 'database-maintenance' }, expect.any(Function))
  expect(query).toHaveBeenCalledWith('SELECT 1')
  expect(end).toHaveBeenCalledTimes(1)
  expect(dispose).toHaveBeenCalledTimes(1)
})
it('rejects SQL when physical role verification fails', async () => {
  ready.mockRejectedValueOnce(new Error('wrong role'))
  const client = await createCliMaintenanceClient('private-runtime-connection')
  await expect(client.query('SELECT 1')).rejects.toThrow('wrong role')
  expect(query).not.toHaveBeenCalled()
  await client.end()
})

it('retains the same maintenance invocation and physical client across initialization queries', async () => {
  const owner = Symbol('maintenance invocation')
  jest.mocked(runWithFreshDatabaseExecutionContext).mockImplementationOnce((_context, callback) => connectionScope.run(owner, callback))
  const client = await createCliMaintenanceClient('private-runtime-connection', { pinned: true })
  await client.connect()
  try {
    expect(await client.query('SELECT pg_try_advisory_lock(1)')).toEqual({ rows: [{ owner }] })
    expect(await client.query('SELECT 1')).toEqual({ rows: [{ owner }] })
    expect(connect).toHaveBeenCalledTimes(1)
    expect(query).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()
  } finally {
    await client.end()
  }
  expect(release).toHaveBeenCalledWith(true)
  expect(end).toHaveBeenCalledTimes(1)
  expect(dispose).toHaveBeenCalledTimes(1)
})
it('preserves the legacy client and closes pools after registration rejection', async () => {
  jest.mocked(isDatabaseRuntimeEnabled).mockReturnValue(false)
  expect(await createCliMaintenanceClient(undefined)).toEqual({ legacy: true })
  jest.mocked(isDatabaseRuntimeEnabled).mockReturnValue(true)
  jest.mocked(configureDatabasePool).mockImplementationOnce(() => { throw new Error('registration rejected') })
  await expect(createCliMaintenanceClient('private-runtime-connection')).rejects.toThrow('registration rejected')
  expect(end).toHaveBeenCalledTimes(1)
})
