/** @jest-environment node */
import { LockMode } from '@mikro-orm/core'
import { createModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import type { CommandRuntimeContext, CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import {
  OPTIMISTIC_LOCK_HEADER_NAME,
  OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { GET, PUT, metadata, openApi } from '../api/trace-capture/settings/route'
import {
  UPDATE_TRACE_CAPTURE_POLICY_COMMAND_ID,
  updateTraceCapturePolicyCommand,
} from '../commands/traceCapture'
import { TRACE_CAPTURE_CONFIG_MODULE, TRACE_CAPTURE_CONFIG_NAME } from '../lib/trace/capturePolicy'
import { traceCapturePolicySchema } from '../data/validators'
import { fakeOrganizationsConnection, fakeResolveFeatureOrganizationAccess } from './support/tenantWideRbac'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
  getAuthFromRequest: jest.Mock
}
const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
  createRequestContainer: jest.Mock
}

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORG_B = '66666666-6666-4666-8666-666666666666'
const USER = '33333333-3333-4333-8333-333333333333'
const FULL_FEATURES = ['agent_orchestrator.agents.manage', 'agent_orchestrator.trace.view_content']

type StoredRow = {
  moduleId: string
  name: string
  tenantId: string | null
  organizationId: string | null
  valueJson: unknown
  createdAt: Date
  updatedAt: Date
}

type CachedEntry = { value: unknown; updatedAt: string }

const yieldToOtherRequests = () => new Promise<void>((resolve) => setImmediate(resolve))

function makeConfigStore(initial?: unknown) {
  const table: StoredRow[] = []
  const advisoryLocks = new Map<string, Promise<void>>()
  const lockModes: Array<unknown> = []
  let clock = Date.UTC(2026, 9, 27, 10, 0, 0)
  const nextDate = () => {
    clock += 1000
    return new Date(clock)
  }
  if (initial !== undefined) {
    const stamp = nextDate()
    table.push({
      moduleId: TRACE_CAPTURE_CONFIG_MODULE,
      name: TRACE_CAPTURE_CONFIG_NAME,
      tenantId: TENANT,
      organizationId: null,
      valueJson: initial,
      createdAt: stamp,
      updatedAt: stamp,
    })
  }
  const cached = new Map<string, CachedEntry>()
  const matches = (row: StoredRow, where: Partial<StoredRow>) =>
    row.moduleId === where.moduleId && row.name === where.name && row.tenantId === (where.tenantId ?? null)

  const rowForTenant = (tenantId: string = TENANT) =>
    table.find(
      (row) =>
        row.moduleId === TRACE_CAPTURE_CONFIG_MODULE &&
        row.name === TRACE_CAPTURE_CONFIG_NAME &&
        row.tenantId === tenantId,
    )

  const rows = {
    get: (tenantId: string) => {
      const row = rowForTenant(tenantId)
      return row ? { value: row.valueJson, updatedAt: row.updatedAt.toISOString() } : undefined
    },
    delete: (tenantId: string) => {
      const idx = table.findIndex(
        (row) =>
          row.moduleId === TRACE_CAPTURE_CONFIG_MODULE &&
          row.name === TRACE_CAPTURE_CONFIG_NAME &&
          row.tenantId === tenantId,
      )
      if (idx >= 0) table.splice(idx, 1)
    },
  }

  let flushCount = 0
  let injectUniqueViolationOnce = false

  const getRecord = jest.fn(async (moduleId: string, name: string, scope?: { tenantId?: string | null }) => {
    const tenantId = scope?.tenantId ?? null
    const cachedRow = tenantId ? cached.get(tenantId) : undefined
    if (cachedRow) return { value: cachedRow.value, source: 'tenant', updatedAt: cachedRow.updatedAt }
    const row = table.find((entry) => matches(entry, { moduleId, name, tenantId }))
    return row ? { value: row.valueJson, source: tenantId ? 'tenant' : 'instance', updatedAt: row.updatedAt.toISOString() } : null
  })
  const invalidate = jest.fn(async (_module: string, _name?: string, scope?: { tenantId?: string | null }) => {
    if (scope?.tenantId) cached.delete(scope.tenantId)
  })
  const cacheDelete = jest.fn(async (key: string) => {
    const parts = key.split(':')
    const tenantId = parts[parts.length - 1]
    if (tenantId) cached.delete(tenantId)
  })
  const setValue = jest.fn()

  const makeEmHandle = () => {
    const findOne = async (_entity: unknown, where: Partial<StoredRow>, options?: { lockMode?: unknown }) => {
      if (options?.lockMode !== undefined) lockModes.push(options.lockMode)
      await yieldToOtherRequests()
      const stored = table.find((row) => matches(row, where))
      return stored ? { ...stored, updatedAt: new Date(stored.updatedAt.getTime()) } : null
    }
    const transactional = async <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      const releases: Array<() => void> = []
      const tracked = new Map<StoredRow, StoredRow | null>()
      const tx = {
        execute: async (_query: string, params: string[]) => {
          const key = params[0]
          const previous = advisoryLocks.get(key) ?? Promise.resolve()
          let release!: () => void
          const held = new Promise<void>((resolve) => {
            release = resolve
          })
          advisoryLocks.set(key, previous.then(() => held))
          releases.push(release)
          await previous
          return []
        },
        findOne: async (_entity: unknown, where: Partial<StoredRow>, options?: { lockMode?: unknown }) => {
          if (options?.lockMode !== undefined) lockModes.push(options.lockMode)
          await yieldToOtherRequests()
          const stored = table.find((row) => matches(row, where))
          if (!stored) return null
          const copy = { ...stored, updatedAt: new Date(stored.updatedAt.getTime()) }
          tracked.set(copy, stored)
          return copy
        },
        create: (_entity: unknown, data: StoredRow) => ({ ...data }),
        persist: (entity: StoredRow) => {
          tracked.set(entity, null)
        },
        flush: async () => {
          await yieldToOtherRequests()
          if (injectUniqueViolationOnce) {
            injectUniqueViolationOnce = false
            const winnerStamp = nextDate()
            table.push({
              moduleId: TRACE_CAPTURE_CONFIG_MODULE,
              name: TRACE_CAPTURE_CONFIG_NAME,
              tenantId: TENANT,
              organizationId: null,
              valueJson: { level: 'off' },
              createdAt: winnerStamp,
              updatedAt: winnerStamp,
            })
            throw Object.assign(new Error('duplicate key value violates unique constraint "module_configs_scoped_unique"'), {
              code: '23505',
              constraint: 'module_configs_scoped_unique',
            })
          }
          for (const [entity, stored] of tracked) {
            flushCount += 1
            const next = nextDate()
            const persistedAt = stored
              ? new Date(Math.max(next.getTime(), stored.updatedAt.getTime() + 1))
              : next
            entity.updatedAt = persistedAt
            if (stored) {
              Object.assign(stored, entity)
            } else {
              if (table.some((row) => matches(row, entity))) {
                throw Object.assign(new Error('duplicate key value violates unique constraint "module_configs_scoped_unique"'), {
                  code: '23505',
                  constraint: 'module_configs_scoped_unique',
                })
              }
              table.push({ ...entity })
            }
          }
        },
      }
      try {
        return await work(tx)
      } finally {
        releases.forEach((release) => release())
      }
    }
    return {
      fork: () => makeEmHandle(),
      find: async () => [{ id: ORG, parentId: null, isActive: true }],
      findOne,
      transactional,
    }
  }

  return {
    table,
    rows,
    cached,
    lockModes,
    get flushCount() {
      return flushCount
    },
    resetFlushCount: () => {
      flushCount = 0
    },
    injectUniqueViolationOnNextFlush: () => {
      injectUniqueViolationOnce = true
    },
    em: makeEmHandle(),
    cache: {
      get: async () => null,
      set: async () => {},
      delete: cacheDelete,
      deleteByTags: async () => {},
    },
    cacheDelete,
    getRecord,
    setValue,
    invalidate,
  }
}

function makeContainer(options: {
  store?: ReturnType<typeof makeConfigStore>
  features?: string[]
  isSuperAdmin?: boolean
  grantedOrganizationIds?: string[]
  execute?: jest.Mock
  commandOptimisticLockGuardService?: { enforce: jest.Mock }
}) {
  const store = options.store ?? makeConfigStore()
  const loadAcl = jest.fn(async () => ({
    isSuperAdmin: options.isSuperAdmin ?? false,
    features: options.features ?? [],
    organizations: null,
  }))
  const resolveFeatureOrganizationAccess = fakeResolveFeatureOrganizationAccess({
    features: options.features ?? ['*'],
    isSuperAdmin: options.isSuperAdmin,
    organizationIds: options.grantedOrganizationIds ?? null,
  })
  const execute = options.execute ?? jest.fn()
  const realModuleConfigService = createModuleConfigService({
    resolve: (token: string) => {
      if (token === 'em') return store.em
      if (token === 'cache') return store.cache
      throw new Error(`Unexpected DI token in config service: ${token}`)
    },
  } as unknown as AppContainer)
  const container = {
    resolve: (token: string) => {
      if (token === 'em') return { ...store.em, getConnection: () => fakeOrganizationsConnection([ORG, ORG_B]) }
      if (token === 'moduleConfigService') {
        return {
          getRecord: store.getRecord,
          setValue: store.setValue,
          invalidate: store.invalidate,
          getScopedRecordFresh: realModuleConfigService.getScopedRecordFresh,
          mutateScopedRecord: realModuleConfigService.mutateScopedRecord,
        }
      }
      if (token === 'rbacService') return { loadAcl, resolveFeatureOrganizationAccess }
      if (token === 'commandBus') return { execute }
      if (token === 'commandOptimisticLockGuardService' && options.commandOptimisticLockGuardService) {
        return options.commandOptimisticLockGuardService
      }
      throw new Error(`Unexpected DI token in test: ${token}`)
    },
  }
  return { container, store, loadAcl, execute }
}

function authOf(overrides: Record<string, unknown> = {}) {
  return { sub: USER, tenantId: TENANT, orgId: ORG, ...overrides }
}

function commandCtx(
  container: ReturnType<typeof makeContainer>['container'],
  overrides: Partial<CommandRuntimeContext> = {},
): CommandRuntimeContext {
  return {
    container: container as never,
    auth: authOf() as CommandRuntimeContext['auth'],
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
    ...overrides,
  }
}

function putRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/agent_orchestrator/trace-capture/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function runUpdate(
  container: ReturnType<typeof makeContainer>['container'],
  policyInput: Record<string, unknown>,
  ctxOverrides: Partial<CommandRuntimeContext> = {},
) {
  const input = { tenantId: TENANT, policy: traceCapturePolicySchema.parse(policyInput) }
  const ctx = commandCtx(container, ctxOverrides)
  const prepared = await updateTraceCapturePolicyCommand.prepare!(input, ctx)
  const result = await updateTraceCapturePolicyCommand.execute(input, ctx)
  const log = await updateTraceCapturePolicyCommand.buildLog!({
    input,
    result,
    ctx,
    snapshots: { before: prepared?.before },
  })
  const logEntry: CommandUndoLogEntry = {
    commandId: UPDATE_TRACE_CAPTURE_POLICY_COMMAND_ID,
    commandPayload: log?.payload ?? null,
    snapshotBefore: log?.snapshotBefore ?? null,
    snapshotAfter: log?.snapshotAfter ?? null,
    tenantId: TENANT,
  }
  return { input, ctx, result, log, logEntry }
}

beforeEach(() => {
  jest.clearAllMocks()
  delete process.env.OM_AGENT_TRACE_CONTENT_DEFAULT
  delete process.env.OM_AGENT_TRACE_CONTENT_MAX
})

describe('GET /trace-capture/settings', () => {
  test('returns the inherited policy with the deployment levels', async () => {
    const { container } = makeContainer({})
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())
    process.env.OM_AGENT_TRACE_CONTENT_MAX = 'metadata'

    const response = await GET(new Request('http://localhost/x'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({
      policy: traceCapturePolicySchema.parse({}),
      source: 'default',
      deploymentDefault: 'metadata',
      deploymentCeiling: 'metadata',
      updatedAt: null,
      canWrite: true,
    })
  })

  test('reports canWrite false to an admin limited to some organizations of the tenant', async () => {
    const { container } = makeContainer({ features: FULL_FEATURES, grantedOrganizationIds: [ORG] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await GET(new Request('http://localhost/x'))

    expect(response.status).toBe(200)
    expect((await response.json()).canWrite).toBe(false)
  })

  test('returns the tenant row and its version', async () => {
    const store = makeConfigStore({ level: 'off' })
    const { container } = makeContainer({ store })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const body = await (await GET(new Request('http://localhost/x'))).json()

    expect(body.source).toBe('tenant')
    expect(body.policy.level).toBe('off')
    expect(body.updatedAt).toBe(store.rows.get(TENANT)?.updatedAt)
    expect(store.getRecord).toHaveBeenCalledWith(TRACE_CAPTURE_CONFIG_MODULE, TRACE_CAPTURE_CONFIG_NAME, {
      tenantId: TENANT,
    })
  })

  test('rejects an anonymous caller', async () => {
    getAuthFromRequest.mockResolvedValue(null)
    expect((await GET(new Request('http://localhost/x'))).status).toBe(401)
  })
})

describe('PUT /trace-capture/settings', () => {
  test('declares both write features in metadata and documents the route', () => {
    expect(metadata.GET.requireFeatures).toEqual(['agent_orchestrator.trace.view'])
    expect(metadata.PUT.requireFeatures).toEqual(FULL_FEATURES)
    expect(openApi.methods?.GET).toBeDefined()
    expect(openApi.methods?.PUT).toBeDefined()
  })

  test('403 without trace.view_content, before reading the body', async () => {
    const { container, execute } = makeContainer({ features: ['agent_orchestrator.agents.manage'] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await PUT(putRequest({ level: 'full' }))

    expect(response.status).toBe(403)
    expect(execute).not.toHaveBeenCalled()
  })

  test('403 without agents.manage', async () => {
    const { container } = makeContainer({ features: ['agent_orchestrator.trace.view_content'] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    expect((await PUT(putRequest({ level: 'full' }))).status).toBe(403)
  })

  test('403 for an admin holding the write features in only some organizations of the tenant', async () => {
    const { container, execute } = makeContainer({ features: FULL_FEATURES, grantedOrganizationIds: [ORG] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    expect((await PUT(putRequest({ level: 'full' }))).status).toBe(403)
    expect(execute).not.toHaveBeenCalled()
  })

  test('saves for an admin holding the write features in every organization, or a super admin', async () => {
    for (const grant of [
      { features: FULL_FEATURES, grantedOrganizationIds: [ORG, ORG_B] },
      { features: [], isSuperAdmin: true },
    ]) {
      const execute = jest.fn(async () => ({
        result: { policy: traceCapturePolicySchema.parse({ level: 'off' }), source: 'tenant', updatedAt: null },
        logEntry: null,
      }))
      const { container } = makeContainer({ ...grant, execute })
      createRequestContainer.mockResolvedValue(container)
      getAuthFromRequest.mockResolvedValue(authOf())

      expect((await PUT(putRequest({ level: 'off' }))).status).toBe(200)
      expect(execute).toHaveBeenCalledTimes(1)
    }
  })

  test('the command refuses an admin limited to some organizations of the tenant', async () => {
    const store = makeConfigStore()
    const { container } = makeContainer({ store, features: FULL_FEATURES, grantedOrganizationIds: [ORG] })

    await expect(runUpdate(container, { level: 'full' })).rejects.toMatchObject({ status: 403 })
    expect(store.rows.get(TENANT)).toBeUndefined()
  })

  test('400 on an invalid body', async () => {
    const { container, execute } = makeContainer({ features: FULL_FEATURES })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const invalid = await PUT(putRequest({ level: 'everything' }))
    const malformed = await PUT(putRequest('{not json'))

    expect(invalid.status).toBe(400)
    expect(malformed.status).toBe(400)
    expect(execute).not.toHaveBeenCalled()
  })

  test('400 without a tenant scope', async () => {
    getAuthFromRequest.mockResolvedValue(authOf({ tenantId: null }))
    expect((await PUT(putRequest({ level: 'off' }))).status).toBe(400)
  })

  test('saves through the update command', async () => {
    const execute = jest.fn(async () => ({
      result: {
        policy: traceCapturePolicySchema.parse({ level: 'off' }),
        source: 'tenant',
        updatedAt: '2026-10-27T10:00:00.000Z',
      },
      logEntry: null,
    }))
    const { container } = makeContainer({ features: ['agent_orchestrator.*'], execute })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await PUT(putRequest({ level: 'off' }))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(execute).toHaveBeenCalledWith(
      UPDATE_TRACE_CAPTURE_POLICY_COMMAND_ID,
      expect.objectContaining({
        input: { tenantId: TENANT, policy: traceCapturePolicySchema.parse({ level: 'off' }) },
      }),
    )
    expect(body).toMatchObject({
      source: 'tenant',
      updatedAt: '2026-10-27T10:00:00.000Z',
      deploymentDefault: 'metadata',
      deploymentCeiling: 'full',
    })
  })

  test('maps a command conflict to its status and body', async () => {
    const store = makeConfigStore({ level: 'metadata' })
    const execute = jest.fn(async (_id: string, options: { input: unknown; ctx: CommandRuntimeContext }) => ({
      result: await updateTraceCapturePolicyCommand.execute(
        options.input as Parameters<typeof updateTraceCapturePolicyCommand.execute>[0],
        options.ctx,
      ),
      logEntry: null,
    }))
    const wired = makeContainer({ store, features: FULL_FEATURES, execute })
    createRequestContainer.mockResolvedValue(wired.container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await PUT(
      putRequest({ level: 'full' }, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' }),
    )
    const body = await response.json()

    expect(response.status).toBe(409)
    expect(body).toMatchObject({ code: 'optimistic_lock_conflict', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' })
    expect(store.flushCount).toBe(0)
  })
})

describe('agent_orchestrator.traceCapturePolicy.update', () => {
  test('writes the tenant row atomically with a row lock, invalidates cache, and logs before/after', async () => {
    const store = makeConfigStore({ level: 'metadata' })
    const { container } = makeContainer({ store })

    const { result, log } = await runUpdate(container, { level: 'full' })

    expect(store.rows.get(TENANT)?.value).toEqual(expect.objectContaining({ level: 'full' }))
    expect(store.lockModes).toContain(LockMode.PESSIMISTIC_WRITE)
    expect(store.cacheDelete).toHaveBeenCalledWith(
      `module-config:v3:${TRACE_CAPTURE_CONFIG_MODULE}:${TRACE_CAPTURE_CONFIG_NAME}:${TENANT}`,
    )
    expect(result).toMatchObject({ source: 'tenant', updatedAt: store.rows.get(TENANT)?.updatedAt })
    expect(log).toMatchObject({
      resourceKind: 'agent_orchestrator.trace_capture_policy',
      resourceId: TENANT,
      tenantId: TENANT,
      snapshotBefore: { level: 'metadata' },
      snapshotAfter: expect.objectContaining({ level: 'full' }),
      payload: {
        undo: expect.objectContaining({
          afterUpdatedAt: result.updatedAt,
        }),
      },
    })
  })

  test('undo restores the previous value', async () => {
    const store = makeConfigStore({ level: 'metadata', retentionDays: 7 })
    const { container } = makeContainer({ store })
    const { ctx, input, logEntry } = await runUpdate(container, { level: 'full' })

    await updateTraceCapturePolicyCommand.undo!({ input, ctx, logEntry })

    expect(store.rows.get(TENANT)?.value).toEqual({ level: 'metadata', retentionDays: 7 })
  })

  test('undo of the first save clears the tenant row', async () => {
    const store = makeConfigStore()
    const { container } = makeContainer({ store })
    const { ctx, input, logEntry } = await runUpdate(container, { level: 'full' })

    await updateTraceCapturePolicyCommand.undo!({ input, ctx, logEntry })

    expect(store.rows.get(TENANT)?.value).toBeNull()
  })

  test('a stale lock version is rejected with the 409 conflict body', async () => {
    const store = makeConfigStore({ level: 'metadata' })
    const { container } = makeContainer({ store })
    const request = putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' })

    const failure = await runUpdate(container, { level: 'full' }, { request }).catch((error: unknown) => error)

    expect(isCrudHttpError(failure)).toBe(true)
    expect(failure).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(store.flushCount).toBe(0)
  })

  test('a stale cached version does not pass the lock and the undo snapshot is the stored row', async () => {
    const store = makeConfigStore({ level: 'full' })
    const staleStamp = '2026-10-27T09:00:00.000Z'
    store.cached.set(TENANT, { value: { level: 'metadata' }, updatedAt: staleStamp })
    const { container } = makeContainer({ store })
    const request = putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: staleStamp })

    const failure = await runUpdate(container, { level: 'off' }, { request }).catch((error: unknown) => error)

    expect(failure).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(store.flushCount).toBe(0)

    store.cached.set(TENANT, { value: { level: 'metadata' }, updatedAt: staleStamp })
    const { log } = await runUpdate(container, { level: 'off' })
    expect(log?.snapshotBefore).toEqual({ level: 'full' })
    expect(store.cacheDelete).toHaveBeenCalledWith(
      `module-config:v3:${TRACE_CAPTURE_CONFIG_MODULE}:${TRACE_CAPTURE_CONFIG_NAME}:${TENANT}`,
    )
    expect(store.cached.has(TENANT)).toBe(false)
  })

  test('exactly one of two concurrent saves with the same version succeeds', async () => {
    const store = makeConfigStore({ level: 'metadata' })
    const { container } = makeContainer({ store })
    const version = store.rows.get(TENANT)!.updatedAt

    const outcomes = await Promise.allSettled([
      runUpdate(container, { level: 'full' }, { request: putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: version }) }),
      runUpdate(container, { level: 'off' }, { request: putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: version }) }),
    ])

    const fulfilled = outcomes.filter((o): o is PromiseFulfilledResult<Awaited<ReturnType<typeof runUpdate>>> => o.status === 'fulfilled')
    const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(isCrudHttpError(rejected[0].reason)).toBe(true)
    expect(rejected[0].reason).toMatchObject({
      status: 409,
      body: {
        code: 'optimistic_lock_conflict',
        expectedUpdatedAt: version,
        currentUpdatedAt: fulfilled[0].value.result.updatedAt,
      },
    })
    expect(store.rows.get(TENANT)?.value).toEqual(fulfilled[0].value.result.policy)
  })

  test('exactly one of two concurrent first saves with the not-yet-saved version succeeds', async () => {
    const store = makeConfigStore()
    const { container } = makeContainer({ store })

    const outcomes = await Promise.allSettled([
      runUpdate(
        container,
        { level: 'full' },
        { request: putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }) },
      ),
      runUpdate(
        container,
        { level: 'off' },
        { request: putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }) },
      ),
    ])

    const fulfilled = outcomes.filter((o): o is PromiseFulfilledResult<Awaited<ReturnType<typeof runUpdate>>> => o.status === 'fulfilled')
    const rejected = outcomes.filter((o): o is PromiseRejectedResult => o.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toMatchObject({
      status: 409,
      body: {
        code: 'optimistic_lock_conflict',
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        currentUpdatedAt: fulfilled[0].value.result.updatedAt,
      },
    })
    expect(store.table).toHaveLength(1)
  })

  test('maps an external unique violation on first save to 409 when locked, and retries when header-less', async () => {
    const lockedStore = makeConfigStore()
    lockedStore.injectUniqueViolationOnNextFlush()
    const locked = makeContainer({ store: lockedStore })

    const conflict = await runUpdate(
      locked.container,
      { level: 'full' },
      { request: putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }) },
    ).catch((error: unknown) => error)

    expect(isCrudHttpError(conflict)).toBe(true)
    expect(conflict).toMatchObject({
      status: 409,
      body: {
        code: 'optimistic_lock_conflict',
        expectedUpdatedAt: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION,
        currentUpdatedAt: lockedStore.rows.get(TENANT)?.updatedAt,
      },
    })

    const headerlessStore = makeConfigStore()
    headerlessStore.injectUniqueViolationOnNextFlush()
    const headerless = makeContainer({ store: headerlessStore })
    const { result } = await runUpdate(headerless.container, { level: 'full' })
    expect(result.policy.level).toBe('full')
    expect(headerlessStore.rows.get(TENANT)?.value).toEqual(expect.objectContaining({ level: 'full' }))
  })

  test('undo refuses with 409 when a later save overwrote the row', async () => {
    const store = makeConfigStore({ level: 'metadata' })
    const { container } = makeContainer({ store })
    const first = await runUpdate(container, { level: 'full' })
    const second = await runUpdate(container, { level: 'off' })

    const failure = await updateTraceCapturePolicyCommand
      .undo!({ input: first.input, ctx: first.ctx, logEntry: first.logEntry })
      .catch((error: unknown) => error)

    expect(isCrudHttpError(failure)).toBe(true)
    expect(failure).toMatchObject({
      status: 409,
      body: {
        code: 'optimistic_lock_conflict',
        expectedUpdatedAt: first.result.updatedAt,
        currentUpdatedAt: second.result.updatedAt,
      },
    })
    expect(store.rows.get(TENANT)?.value).toEqual(expect.objectContaining({ level: 'off' }))
  })

  test('undo refuses with 409 on ABA edits when the version moved on', async () => {
    const store = makeConfigStore({ level: 'metadata' })
    const { container } = makeContainer({ store })
    const first = await runUpdate(container, { level: 'full' })
    await runUpdate(container, { level: 'off' })
    const third = await runUpdate(container, { level: 'full' })

    const failure = await updateTraceCapturePolicyCommand
      .undo!({ input: first.input, ctx: first.ctx, logEntry: first.logEntry })
      .catch((error: unknown) => error)

    expect(isCrudHttpError(failure)).toBe(true)
    expect(failure).toMatchObject({
      status: 409,
      body: {
        code: 'optimistic_lock_conflict',
        expectedUpdatedAt: first.result.updatedAt,
        currentUpdatedAt: third.result.updatedAt,
      },
    })
  })

  test('undo of a legacy log entry without afterUpdatedAt checks the stored value', async () => {
    const store = makeConfigStore({ level: 'metadata' })
    const { container } = makeContainer({ store })
    const first = await runUpdate(container, { level: 'full' })
    const legacyEntry: CommandUndoLogEntry = {
      ...first.logEntry,
      commandPayload: {
        undo: {
          tenantId: TENANT,
          before: { level: 'metadata' },
          after: first.result.policy,
        },
      },
    }

    await runUpdate(container, { level: 'off' })
    const conflict = await updateTraceCapturePolicyCommand
      .undo!({ input: first.input, ctx: first.ctx, logEntry: legacyEntry })
      .catch((error: unknown) => error)
    expect(conflict).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(store.rows.get(TENANT)?.value).toEqual(expect.objectContaining({ level: 'off' }))

    const freshStore = makeConfigStore({ level: 'metadata' })
    const fresh = makeContainer({ store: freshStore })
    const saved = await runUpdate(fresh.container, { level: 'full' })
    const matchingLegacy: CommandUndoLogEntry = {
      ...saved.logEntry,
      commandPayload: {
        undo: {
          tenantId: TENANT,
          before: { level: 'metadata' },
          after: saved.result.policy,
        },
      },
    }
    await updateTraceCapturePolicyCommand.undo!({ input: saved.input, ctx: saved.ctx, logEntry: matchingLegacy })
    expect(freshStore.rows.get(TENANT)?.value).toEqual({ level: 'metadata' })
  })

  test('undo refuses with 409 when the row was deleted or already undone', async () => {
    const store = makeConfigStore({ level: 'metadata' })
    const { container } = makeContainer({ store })
    const first = await runUpdate(container, { level: 'full' })

    await updateTraceCapturePolicyCommand.undo!({ input: first.input, ctx: first.ctx, logEntry: first.logEntry })
    const secondUndo = await updateTraceCapturePolicyCommand
      .undo!({ input: first.input, ctx: first.ctx, logEntry: first.logEntry })
      .catch((error: unknown) => error)
    expect(secondUndo).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })

    const saved = await runUpdate(container, { level: 'off' })
    store.rows.delete(TENANT)
    const deletedUndo = await updateTraceCapturePolicyCommand
      .undo!({ input: saved.input, ctx: saved.ctx, logEntry: saved.logEntry })
      .catch((error: unknown) => error)
    expect(deletedUndo).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
  })

  test('undo refuses with 409 when afterUpdatedAt is malformed', async () => {
    const store = makeConfigStore({ level: 'metadata' })
    const { container } = makeContainer({ store })
    const first = await runUpdate(container, { level: 'full' })
    const corruptedEntry: CommandUndoLogEntry = {
      ...first.logEntry,
      commandPayload: {
        undo: {
          tenantId: TENANT,
          before: { level: 'metadata' },
          after: first.result.policy,
          afterUpdatedAt: 'not-a-timestamp',
        },
      },
    }

    const failure = await updateTraceCapturePolicyCommand
      .undo!({ input: first.input, ctx: first.ctx, logEntry: corruptedEntry })
      .catch((error: unknown) => error)

    expect(isCrudHttpError(failure)).toBe(true)
    expect(failure).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(store.rows.get(TENANT)?.value).toEqual(expect.objectContaining({ level: 'full' }))
  })

  test('awaits the DI commandOptimisticLockGuardService inside the locked transaction', async () => {
    const store = makeConfigStore({ level: 'metadata' })
    const enforce = jest.fn(async () => {})
    const { container } = makeContainer({ store, commandOptimisticLockGuardService: { enforce } })
    const current = store.rows.get(TENANT)!.updatedAt

    await runUpdate(
      container,
      { level: 'off' },
      { request: putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: current }) },
    )

    expect(enforce).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceKind: 'agent_orchestrator.trace_capture_policy',
        resourceId: TENANT,
      }),
    )
  })

  test('a matching lock version saves', async () => {
    const store = makeConfigStore({ level: 'metadata' })
    const { container } = makeContainer({ store })
    const current = store.rows.get(TENANT)?.updatedAt ?? ''
    const request = putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: current })

    await runUpdate(container, { level: 'off' }, { request })

    expect(store.rows.get(TENANT)?.value).toEqual(expect.objectContaining({ level: 'off' }))
  })

  test('refuses to write another tenant', async () => {
    const { container } = makeContainer({})
    const ctx = commandCtx(container, { auth: authOf({ tenantId: OTHER_TENANT }) as CommandRuntimeContext['auth'] })

    await expect(
      updateTraceCapturePolicyCommand.execute(
        { tenantId: TENANT, policy: traceCapturePolicySchema.parse({}) },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 403 })
  })

  test('replay requires both write features', async () => {
    const store = makeConfigStore()
    const denied = makeContainer({ store, features: ['agent_orchestrator.agents.manage'] })
    const { input, logEntry } = await runUpdate(makeContainer({ store }).container, { level: 'full' })

    await expect(
      updateTraceCapturePolicyCommand.authorizeReplay!({
        operation: 'undo',
        input,
        ctx: commandCtx(denied.container),
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    const granted = makeContainer({ store, features: FULL_FEATURES })
    await expect(
      updateTraceCapturePolicyCommand.authorizeReplay!({
        operation: 'undo',
        input,
        ctx: commandCtx(granted.container),
        logEntry,
      }),
    ).resolves.toBeUndefined()
  })
})
