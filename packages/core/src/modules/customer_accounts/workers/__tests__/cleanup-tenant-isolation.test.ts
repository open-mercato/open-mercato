import { AsyncLocalStorage } from 'node:async_hooks'
import type { QueuedJob, JobContext } from '@open-mercato/queue'
import { registerDatabaseRuntimeAdapter, type DatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { registerDatabaseModuleDeclarations } from '@open-mercato/shared/lib/db/declarations'
import sessions from '../cleanupExpiredSessions'
import tokens from '../cleanupExpiredTokens'

type Scope = { context: DatabaseExecutionContext; active: boolean }
const storage = new AsyncLocalStorage<Scope>()
const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'
const validateBinding = jest.fn()
const reportError = jest.fn()
const tenantExecute = jest.fn()
const containers: Array<{ scope: Scope; dispose: jest.Mock }> = []

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  getTelemetryRuntime: () => ({ reportError }),
  reportTelemetryError: (error: unknown, context?: unknown) => {
    reportError(error, context)
  },
  recordTelemetryMetric: () => {},
  withTelemetrySpan: (_name: string, fn: (span: { setAttributes: () => void }) => unknown) =>
    fn({ setAttributes: () => {} }),
}))

function createMockTenantEm() {
  const em = {
    fork: () => em,
    transactional: async <T>(cb: (txEm: typeof em) => Promise<T>): Promise<T> => cb(em),
    getConnection: () => ({ execute: tenantExecute }),
  }
  return em
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => {
    const scope = storage.getStore()!
    expect(scope.context.kind).toBe('tenant')
    expect(scope.active).toBe(true)
    const container = {
      scope,
      resolve: () => createMockTenantEm(),
      dispose: jest.fn(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(storage.getStore()).toBe(scope)
        expect(scope.active).toBe(true)
      }),
    }
    containers.push(container)
    return container
  },
}))

beforeAll(() => {
  const run = <Result,>(context: DatabaseExecutionContext, callback: () => Result): Result => {
    const scope = { context, active: true }
    return storage.run(scope, () => {
      const result = callback()
      void Promise.resolve(result).then(() => { scope.active = false }, () => { scope.active = false })
      return result
    })
  }
  registerDatabaseRuntimeAdapter({
    id: 'customer-cleanup-isolation', version: '1', configurationKey: 'test',
    configurePool: () => ({ ready: async () => {}, dispose: () => {} }),
    run, runFresh: run,
  })
  registerDatabaseModuleDeclarations([{ moduleId: 'customer_accounts', declarations: { bindingValidators: [async (identity) => {
    expect(storage.getStore()?.context.kind).toBe('identity')
    expect(storage.getStore()?.active).toBe(true)
    return validateBinding(identity.context.tenantId)
  }] } }])
})

beforeEach(() => {
  jest.clearAllMocks()
  containers.length = 0
  tenantExecute.mockImplementation(async (_sql: string, params: unknown[]) => {
    const tenantParam = params.find((value) => value === tenantA || value === tenantB)
    expect(storage.getStore()?.context).toMatchObject({ kind: 'tenant', tenantId: tenantParam })
    expect(storage.getStore()?.active).toBe(true)
    return { affectedRows: 1 }
  })
})

describe.each([['sessions', sessions, 1], ['tokens', tokens, 4]] as const)('%s cleanup', (name, handle, statementCount) => {
  it.each(['inactive', 'binding-failure', 'execution-failure'])('continues active B after A %s without granting invalid authority', async (outcome) => {
    validateBinding.mockImplementation(async (tenantId: string) => {
      if (tenantId === tenantB) return true
      if (outcome === 'binding-failure') throw new Error('private binding details')
      return outcome === 'execution-failure'
    })
    if (outcome === 'execution-failure') {
      tenantExecute.mockRejectedValueOnce(new Error('private database details'))
    }
    const maintenanceExecute = jest.fn(async (sql: string) => {
      if (sql.trim().toLowerCase().startsWith('select')) {
        return [{ tenant_id: tenantA }, { tenant_id: tenantB }]
      }
      throw new Error('maintenance EM must not run tenant deletes/updates')
    })
    const ctx = {
      resolve: () => ({
        getConnection: () => ({ execute: maintenanceExecute }),
      }),
    } as unknown as JobContext & { resolve: <T = unknown>(name: string) => T }

    await handle({ payload: {} } as QueuedJob, ctx)

    expect(validateBinding.mock.calls.map(([tenantId]) => tenantId)).toEqual([tenantA, tenantB])
    expect(maintenanceExecute).toHaveBeenCalledTimes(1)

    const activeTenantCalls = tenantExecute.mock.calls.filter(([, params]) =>
      Array.isArray(params) && params.includes(tenantB),
    )
    expect(activeTenantCalls).toHaveLength(statementCount)

    const joinedCalls = activeTenantCalls.filter(([sql]) =>
      typeof sql === 'string' && sql.includes('inner join "customer_users"'),
    )
    expect(joinedCalls).toHaveLength(name === 'sessions' ? 1 : 2)

    if (name === 'tokens') {
      const pendingSignupCall = activeTenantCalls.find(([sql]) =>
        typeof sql === 'string' && sql.includes('update "customer_users"'),
      )
      expect(pendingSignupCall).toBeDefined()
      expect(pendingSignupCall?.[0]).toContain('"email_verified_at" is null')
      expect(pendingSignupCall?.[0]).toContain('"sessions_revoked_at" is null')
    }

    expect(containers.map(({ scope }) => scope.context.tenantId)).toEqual(
      outcome === 'execution-failure' ? [tenantA, tenantB] : [tenantB],
    )
    for (const container of containers) {
      expect(container.dispose).toHaveBeenCalledTimes(1)
      expect(container.scope.active).toBe(false)
    }

    const tenantFailedReports = reportError.mock.calls.filter(
      ([, meta]) => meta?.code === `customer_accounts.${name}_cleanup_tenant_failed`,
    )
    expect(tenantFailedReports).toHaveLength(1)
    expect(tenantFailedReports[0][1]).toEqual({
      module: 'customer_accounts',
      code: `customer_accounts.${name}_cleanup_tenant_failed`,
    })
    for (const [reportedErr] of reportError.mock.calls) {
      expect(String((reportedErr as Error)?.message ?? reportedErr)).not.toMatch(/private/)
    }
  })
})
