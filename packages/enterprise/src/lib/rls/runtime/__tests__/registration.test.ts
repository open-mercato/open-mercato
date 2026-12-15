import { EventEmitter } from 'node:events'

const keys = [
  '@open-mercato/shared.databaseRuntime.v1',
  '@open-mercato/enterprise.tenantBoundaryRegistration.v1',
  '@open-mercato/enterprise.tenantBoundaryScope.v1',
  '@open-mercato/enterprise.tenantBoundaryPools.v1',
]
const globals = globalThis as Record<symbol, unknown>
const previousEnvironment = process.env

beforeEach(() => {
  jest.resetModules()
  for (const key of keys) delete globals[Symbol.for(key)]
  process.env = { ...previousEnvironment }
  delete process.env.OM_TENANT_RLS
  delete process.env.OM_TENANT_RLS_POOL_MODE
})

afterEach(() => {
  process.env = previousEnvironment
  for (const key of keys) delete globals[Symbol.for(key)]
})

it('is synchronous and inert when activation is absent or off', async () => {
  const { registerTenantBoundaryRuntime } = await import('../registration')
  const runtime = await import('@open-mercato/shared/lib/db/runtime')
  const callback = jest.fn(() => 42)
  expect(registerTenantBoundaryRuntime()).toBeUndefined()
  expect(runtime.runWithDatabaseExecutionContext({ kind: 'tenant', tenantId: 'legacy-value', source: 'api' }, callback)).toBe(42)
  expect(callback).toHaveBeenCalledTimes(1)
  expect(runtime.beginDatabaseInitialization()).toBe(false)
})

it('registers before initialization without touching a database and shares state across module instances', async () => {
  process.env.OM_TENANT_RLS = 'on'
  process.env.OM_TENANT_RLS_POOL_MODE = 'direct'
  const { registerTenantBoundaryRuntime } = await import('../registration')
  registerTenantBoundaryRuntime()
  const runtime = await import('@open-mercato/shared/lib/db/runtime')
  expect(runtime.beginDatabaseInitialization()).toBe(true)
  expect(() => registerTenantBoundaryRuntime()).not.toThrow()
  jest.resetModules()
  const duplicate = await import('../registration')
  expect(() => duplicate.registerTenantBoundaryRuntime()).not.toThrow()
  expect(() => runtime.runWithDatabaseExecutionContext({ kind: 'tenant', tenantId: 'invalid', source: 'api' }, () => 42)).toThrow('UUID')
})

it('rejects configuration replacement and disabling an already configured process', async () => {
  process.env.OM_TENANT_RLS = 'on'
  process.env.OM_TENANT_RLS_POOL_MODE = 'direct'
  const { registerTenantBoundaryRuntime } = await import('../registration')
  registerTenantBoundaryRuntime()
  process.env.OM_TENANT_RLS = 'off'
  expect(() => registerTenantBoundaryRuntime()).toThrow('restart')
})

it('rejects activation after an unguarded ORM initialization', async () => {
  const runtime = await import('@open-mercato/shared/lib/db/runtime')
  expect(runtime.beginDatabaseInitialization()).toBe(false)
  process.env.OM_TENANT_RLS = 'on'
  process.env.OM_TENANT_RLS_POOL_MODE = 'session'
  const { registerTenantBoundaryRuntime } = await import('../registration')
  expect(() => registerTenantBoundaryRuntime()).toThrow('before connection pools')
})

it('fails closed on unintegrated pool purposes and undeclared primary metadata', async () => {
  const { createTenantBoundaryAdapter } = await import('../registration')
  const adapter = createTenantBoundaryAdapter({ enabled: true, poolMode: 'direct', schema: 'public' }, {}, 'fixture')
  const connect = jest.fn()
  const pool = Object.assign(new EventEmitter(), { connect, ended: false })
  expect(() => adapter.configurePool(pool, { id: 'transport', purpose: 'transport', tables: [] })).toThrow('explicit execution')
  const lifecycle = adapter.configurePool(pool, { id: 'primary', purpose: 'runtime', tables: 'primary' })
  await expect(lifecycle.ready()).rejects.toThrow('active ORM metadata')
  expect(connect).not.toHaveBeenCalled()
  pool.ended = true
  lifecycle.dispose()
})

it('verifies read-replica runtime pools exactly like the primary pool', async () => {
  const { createTenantBoundaryAdapter } = await import('../registration')
  const adapter = createTenantBoundaryAdapter({ enabled: true, poolMode: 'direct', schema: 'public' }, {}, 'fixture')
  const connect = jest.fn()
  const pool = Object.assign(new EventEmitter(), { connect, ended: false })
  const lifecycle = adapter.configurePool(pool, { id: 'replica:0', purpose: 'runtime', tables: 'primary', metadata: () => undefined })
  await expect(lifecycle.ready()).rejects.toThrow('active ORM metadata')
  expect(connect).not.toHaveBeenCalled()
  pool.ended = true
  lifecycle.dispose()
})

it('runs detached work outside the active tenant boundary', async () => {
  const { createTenantBoundaryAdapter } = await import('../registration')
  const { currentTenantBoundaryScope, runWithTenantBoundary } = await import('../scope')
  const adapter = createTenantBoundaryAdapter({ enabled: true, poolMode: 'direct', schema: 'public' }, {}, 'fixture')
  const tenantId = '11111111-1111-4111-8111-111111111111'
  runWithTenantBoundary({ kind: 'tenant', tenantId, source: 'worker' }, () => {
    expect(currentTenantBoundaryScope()?.context.tenantId).toBe(tenantId)
    expect(adapter.runDetached?.(() => currentTenantBoundaryScope())).toBeUndefined()
  })
})

it('supplies read visibility only for a live explicit tenant invocation', async () => {
  const { createTenantBoundaryAdapter } = await import('../registration')
  const adapter = createTenantBoundaryAdapter({ enabled: true, poolMode: 'direct', schema: 'public' }, {}, 'fixture')
  const key = adapter.currentReadVisibilityKey!
  const tenantA = 'AABBCCDD-1234-4234-8234-AABBCCDDEEFF'
  const tenantB = '22222222-2222-4222-8222-222222222222'
  expect(key()).toBeUndefined()
  expect(adapter.run({ kind: 'tenant', tenantId: tenantA, source: 'api' }, key)).toBe(tenantA.toLowerCase())
  expect(adapter.run({ kind: 'tenant', tenantId: tenantA, source: 'event' }, key)).toBe(tenantA.toLowerCase())
  expect(adapter.run({ kind: 'tenant', tenantId: tenantB, source: 'api' }, key)).toBe(tenantB)
  expect(adapter.run({ kind: 'identity', tenantId: tenantA, source: 'identity' }, key)).toBeUndefined()
  expect(adapter.run({ kind: 'maintenance', tenantId: null, source: 'maintenance', operation: 'test' }, key)).toBeUndefined()
})

it('leaves neutral declarations to the CLI and registers the enterprise runtime through the bootstrap hook', async () => {
  const { generatorPlugins } = await import('../../../../modules/tenant_boundaries/generators')
  const runtime = generatorPlugins.find((plugin) => plugin.id === 'tenant_boundaries.bootstrap')!
  expect(runtime.conventionFile).toBe('index.ts')
  expect(runtime.buildOutput({ importSection: '', entriesLiteral: '' })).toContain('version: 1')
  expect(runtime.bootstrapRegistration?.buildCall('tenantBoundaryRegistration')).toBe('registerTenantBoundaryRuntime(tenantBoundaryRegistration)')
  expect(generatorPlugins).toHaveLength(1)
  expect(generatorPlugins.some((plugin) => plugin.conventionFile === 'database.ts')).toBe(false)
})
