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
import { GET, PUT, metadata, openApi } from '../api/otel-export/settings/route'
import {
  POST as postTestSpan,
  metadata as testMetadata,
  openApi as testOpenApi,
} from '../api/otel-export/test/route'
import {
  UPDATE_OTEL_EXPORT_SETTINGS_COMMAND_ID,
  updateOtelExportSettingsCommand,
} from '../commands/otelExport'
import { OTEL_EXPORT_CONFIG_MODULE, OTEL_EXPORT_CONFIG_NAME } from '../lib/trace/otel/exportSettings'
import { otelExportSettingsSchema } from '../data/validators'
import type { PostOtlpTracesInput } from '../lib/trace/otel/otlpHttpClient'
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

type MockLedgerRow = {
  scope: { tenantId: string; organizationId: string }
  agentRunId: string | null
  destinationId: string | null
  outcome: 'success' | 'error'
  errorCode?: string
  at: string
}

const mockLedger: MockLedgerRow[] = []

function mockHealthOf(scope: { tenantId: string; organizationId: string }) {
  const own = mockLedger.filter(
    (row) => row.scope.tenantId === scope.tenantId && row.scope.organizationId === scope.organizationId,
  )
  const lastSuccess = own.filter((row) => row.outcome === 'success').at(-1)
  const lastError = own.filter((row) => row.outcome === 'error').at(-1)
  return {
    lastSuccessAt: lastSuccess?.at ?? null,
    lastErrorAt: lastError?.at ?? null,
    lastErrorCode: lastError?.errorCode ?? null,
  }
}

jest.mock('../lib/trace/otel/exportHealth', () => {
  const actual = jest.requireActual('../lib/trace/otel/exportHealth')
  return {
    ...actual,
    recordOtelExportOutcome: jest.fn(async (_container: unknown, record: Omit<MockLedgerRow, 'at'> & { at?: Date }) => {
      mockLedger.push({ ...record, at: (record.at ?? new Date()).toISOString() })
    }),
    readOtelExportHealth: jest.fn(async (_container: unknown, scope: { tenantId: string; organizationId: string }) =>
      mockHealthOf(scope),
    ),
  }
})

jest.mock('../lib/trace/otel/otlpHttpClient', () => {
  const actual = jest.requireActual('../lib/trace/otel/otlpHttpClient')
  return { ...actual, postOtlpTraces: jest.fn() }
})

const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
  getAuthFromRequest: jest.Mock
}
const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
  createRequestContainer: jest.Mock
}
const { postOtlpTraces } = jest.requireMock('../lib/trace/otel/otlpHttpClient') as {
  postOtlpTraces: jest.Mock
}

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '99999999-9999-4999-8999-999999999999'
const ORG = '22222222-2222-4222-8222-222222222222'
const ORG_B = '66666666-6666-4666-8666-666666666666'
const USER = '33333333-3333-4333-8333-333333333333'
const MANAGE = 'agent_orchestrator.agents.manage'
const VIEW_CONTENT = 'agent_orchestrator.trace.view_content'
const ENDPOINT = 'https://collector.example.test/v1/traces'
const HEADER_SECRET = 'otlp-header-secret-value'
const TRACE_TEMPLATE = 'https://tracing.example.test/trace/{traceId}'

const OTEL_ENV_KEYS = [
  'OM_AGENT_OTEL_EXPORT',
  'OM_AGENT_OTEL_EXPORT_ENDPOINT',
  'OM_AGENT_OTEL_EXPORT_HEADERS',
  'OM_AGENT_OTEL_EXPORT_PROTOCOL',
  'OM_AGENT_OTEL_EXPORT_CONTENT',
  'OM_AGENT_OTEL_TRACE_URL_TEMPLATE',
  'OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS',
  'OM_AGENT_OTEL_EXPORT_PRIVATE_HOSTS',
  'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_EXPORTER_OTLP_HEADERS',
]

type StoredRow = { value: unknown; updatedAt: string }

type TableRow = {
  moduleId: string
  name: string
  tenantId: string | null
  organizationId: string | null
  valueJson: unknown
  createdAt: Date
  updatedAt: Date
}

const yieldToOtherRequests = () => new Promise<void>((resolve) => setImmediate(resolve))

function rowKey(name: string, tenantId: string | null | undefined) {
  return `${name}:${tenantId ?? ''}`
}

function makeConfigStore(initial?: unknown) {
  const rows = new Map<string, StoredRow>()
  const advisoryLocks = new Map<string, Promise<void>>()
  const lockModes: Array<unknown> = []
  let clock = Date.UTC(2026, 9, 27, 10, 0, 0)
  const nextDate = () => {
    clock += 1000
    return new Date(clock)
  }
  if (initial !== undefined) {
    rows.set(rowKey(OTEL_EXPORT_CONFIG_NAME, TENANT), { value: initial, updatedAt: nextDate().toISOString() })
  }
  const cached = new Map<string, StoredRow>()
  let flushCount = 0

  const getRecord = jest.fn(async (_module: string, name: string, scope?: { tenantId?: string | null }) => {
    const row = cached.get(rowKey(name, scope?.tenantId)) ?? rows.get(rowKey(name, scope?.tenantId))
    return row ? { value: row.value, source: 'tenant', updatedAt: row.updatedAt } : null
  })
  const invalidate = jest.fn(async (_module: string, name?: string, scope?: { tenantId?: string | null }) => {
    if (name) cached.delete(rowKey(name, scope?.tenantId))
  })
  const cacheDelete = jest.fn(async (key: string) => {
    const parts = key.split(':')
    const name = parts[3]
    const tenantId = parts[4]
    if (name && tenantId) cached.delete(rowKey(name, tenantId))
  })
  const setValue = jest.fn(
    async (_module: string, name: string, value: unknown, scope?: { tenantId?: string | null }) => {
      const row = { value: value ?? null, updatedAt: nextDate().toISOString() }
      rows.set(rowKey(name, scope?.tenantId), row)
      return { value: row.value, source: 'tenant', updatedAt: row.updatedAt }
    },
  )

  const readEntity = (where: Partial<TableRow>): TableRow | null => {
    const key = rowKey(where.name ?? '', where.tenantId)
    const stored = rows.get(key)
    if (!stored) return null
    const stamp = new Date(stored.updatedAt)
    return {
      moduleId: where.moduleId ?? OTEL_EXPORT_CONFIG_MODULE,
      name: where.name ?? OTEL_EXPORT_CONFIG_NAME,
      tenantId: where.tenantId ?? null,
      organizationId: null,
      valueJson: stored.value,
      createdAt: stamp,
      updatedAt: stamp,
    }
  }

  const makeEmHandle = () => {
    const findOne = async (_entity: unknown, where: Partial<TableRow>, options?: { lockMode?: unknown }) => {
      if (options?.lockMode !== undefined) lockModes.push(options.lockMode)
      await yieldToOtherRequests()
      return readEntity(where)
    }
    const transactional = async <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      const releases: Array<() => void> = []
      const tracked = new Map<TableRow, { key: string; existed: boolean }>()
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
        findOne: async (_entity: unknown, where: Partial<TableRow>, options?: { lockMode?: unknown }) => {
          if (options?.lockMode !== undefined) lockModes.push(options.lockMode)
          await yieldToOtherRequests()
          const entity = readEntity(where)
          if (!entity) return null
          tracked.set(entity, { key: rowKey(entity.name, entity.tenantId), existed: true })
          return entity
        },
        create: (_entity: unknown, data: TableRow) => ({ ...data }),
        persist: (entity: TableRow) => {
          tracked.set(entity, { key: rowKey(entity.name, entity.tenantId), existed: false })
        },
        flush: async () => {
          await yieldToOtherRequests()
          for (const [entity, meta] of tracked) {
            flushCount += 1
            const existing = rows.get(meta.key)
            if (!meta.existed && existing) {
              throw Object.assign(new Error('duplicate key value violates unique constraint "module_configs_scoped_unique"'), {
                code: '23505',
                constraint: 'module_configs_scoped_unique',
              })
            }
            const next = nextDate()
            const persistedAt = existing
              ? new Date(Math.max(next.getTime(), Date.parse(existing.updatedAt) + 1))
              : next
            entity.updatedAt = persistedAt
            rows.set(meta.key, { value: entity.valueJson ?? null, updatedAt: persistedAt.toISOString() })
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

  const settingsRow = () => rows.get(rowKey(OTEL_EXPORT_CONFIG_NAME, TENANT))
  return {
    rows,
    cached,
    lockModes,
    get flushCount() {
      return flushCount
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
    settingsRow,
  }
}

function makeContainer(options: {
  store?: ReturnType<typeof makeConfigStore>
  features?: string[]
  isSuperAdmin?: boolean
  grantedOrganizationIds?: string[]
  execute?: jest.Mock
  consume?: jest.Mock
  integration?: { credentials: Record<string, unknown> | null; enabled: boolean }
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
  const consume =
    options.consume ?? jest.fn(async () => ({ allowed: true, remainingPoints: 0, msBeforeNext: 10_000 }))
  const integrationCredentials = jest.fn(async (_id: string, _scope: unknown) => options.integration?.credentials ?? null)
  const realModuleConfigService = createModuleConfigService({
    resolve: (token: string) => {
      if (token === 'em') return store.em
      if (token === 'cache') return store.cache
      throw new Error(`Unexpected DI token in config service: ${token}`)
    },
  } as unknown as AppContainer)
  const container = {
    hasRegistration: (token: string) => token === 'rateLimiterService',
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
      if (token === 'rateLimiterService') return { consume, trustProxyDepth: 0 }
      if (token === 'integrationCredentialsService' && options.integration) {
        return { resolve: integrationCredentials }
      }
      if (token === 'integrationStateService' && options.integration) {
        return { isEnabled: async () => options.integration?.enabled ?? false }
      }
      throw new Error(`Unexpected DI token in test: ${token}`)
    },
  }
  return { container, store, loadAcl, execute, consume, integrationCredentials }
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
  return new Request('http://localhost/api/agent_orchestrator/otel-export/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function testRequest() {
  return new Request('http://localhost/api/agent_orchestrator/otel-export/test', { method: 'POST' })
}

function enableDeployment(extra: Record<string, string> = {}) {
  process.env.OM_AGENT_OTEL_EXPORT = 'on'
  process.env.OM_AGENT_OTEL_EXPORT_ENDPOINT = ENDPOINT
  process.env.OM_AGENT_OTEL_EXPORT_HEADERS = `authorization=Bearer%20${HEADER_SECRET}`
  process.env.OM_AGENT_OTEL_TRACE_URL_TEMPLATE = TRACE_TEMPLATE
  Object.assign(process.env, extra)
}

async function runUpdate(
  container: ReturnType<typeof makeContainer>['container'],
  settingsInput: Record<string, unknown>,
  ctxOverrides: Partial<CommandRuntimeContext> = {},
) {
  const input = { tenantId: TENANT, settings: otelExportSettingsSchema.parse(settingsInput) }
  const ctx = commandCtx(container, ctxOverrides)
  const prepared = await updateOtelExportSettingsCommand.prepare!(input, ctx)
  const result = await updateOtelExportSettingsCommand.execute(input, ctx)
  const log = await updateOtelExportSettingsCommand.buildLog!({
    input,
    result,
    ctx,
    snapshots: { before: prepared?.before },
  })
  const logEntry: CommandUndoLogEntry = {
    commandId: UPDATE_OTEL_EXPORT_SETTINGS_COMMAND_ID,
    commandPayload: log?.payload ?? null,
    snapshotBefore: log?.snapshotBefore ?? null,
    snapshotAfter: log?.snapshotAfter ?? null,
    tenantId: TENANT,
  }
  return { input, ctx, result, log, logEntry }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockLedger.length = 0
  for (const key of OTEL_ENV_KEYS) delete process.env[key]
})

afterAll(() => {
  for (const key of OTEL_ENV_KEYS) delete process.env[key]
})

describe('GET /otel-export/settings', () => {
  test('returns the default settings with a redacted deployment view', async () => {
    const { container } = makeContainer({})
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await GET(new Request('http://localhost/x'))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({
      settings: otelExportSettingsSchema.parse({}),
      source: 'default',
      updatedAt: null,
      deployment: {
        enabled: false,
        switchOn: false,
        endpointConfigured: false,
        protocol: 'http/json',
        protocolSupported: true,
        contentAllowed: false,
        tenantEndpointsAllowed: false,
        traceLinkConfigured: false,
      },
      health: { lastSuccessAt: null, lastErrorAt: null, lastErrorCode: null },
      integration: { configured: false, enabled: false },
      canWrite: true,
      canWriteContent: true,
    })
  })

  test('reports canWrite false to an admin limited to some organizations of the tenant', async () => {
    const { container } = makeContainer({ features: [MANAGE], grantedOrganizationIds: [ORG] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await GET(new Request('http://localhost/x'))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.canWrite).toBe(false)
    expect(body.canWriteContent).toBe(false)
  })

  test('never returns the endpoint, headers or trace link template', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_CONTENT: 'allow' })
    const store = makeConfigStore({ enabled: true, agentAllowlist: ['agent.one'] })
    mockLedger.push(
      {
        scope: { tenantId: TENANT, organizationId: ORG },
        agentRunId: null,
        destinationId: 'deployment',
        outcome: 'success',
        at: '2026-10-27T09:00:00.000Z',
      },
      {
        scope: { tenantId: TENANT, organizationId: '44444444-4444-4444-8444-444444444444' },
        agentRunId: null,
        destinationId: 'deployment',
        outcome: 'success',
        at: '2026-10-27T09:30:00.000Z',
      },
    )
    const { container } = makeContainer({ store })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await GET(new Request('http://localhost/x'))
    const text = await response.text()
    const body = JSON.parse(text)

    expect(body.source).toBe('tenant')
    expect(body.settings).toMatchObject({ enabled: true, agentAllowlist: ['agent.one'] })
    expect(body.updatedAt).toBe(store.settingsRow()?.updatedAt)
    expect(body.deployment).toEqual({
      enabled: true,
      switchOn: true,
      endpointConfigured: true,
      protocol: 'http/json',
      protocolSupported: true,
      contentAllowed: true,
      tenantEndpointsAllowed: false,
      traceLinkConfigured: true,
    })
    expect(body.health.lastSuccessAt).toBe('2026-10-27T09:00:00.000Z')
    expect(text).not.toContain('collector.example.test')
    expect(text).not.toContain(HEADER_SECRET)
    expect(text).not.toContain('tracing.example.test')
    expect(text).not.toContain('{traceId}')
  })

  test('rejects an anonymous caller', async () => {
    getAuthFromRequest.mockResolvedValue(null)
    expect((await GET(new Request('http://localhost/x'))).status).toBe(401)
  })

  const INTEGRATION_ENDPOINT = 'https://tenant-collector.example.test/v1/traces'
  const INTEGRATION_SECRET = 'tenant-integration-secret-value'
  const INTEGRATION_CREDENTIALS = {
    endpoint: INTEGRATION_ENDPOINT,
    headers: `x-api-key=${INTEGRATION_SECRET}`,
    protocol: 'http/json',
  }

  test.each([
    ['configured and enabled', INTEGRATION_CREDENTIALS, true, { configured: true, enabled: true }],
    ['configured but disabled', INTEGRATION_CREDENTIALS, false, { configured: true, enabled: false }],
    ['missing credentials', null, true, { configured: false, enabled: true }],
    ['invalid credentials', { endpoint: 'not a url' }, true, { configured: false, enabled: true }],
  ])('reports the integration as %s without its endpoint or headers', async (_label, credentials, enabled, expected) => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS: 'allow' })
    const { container, integrationCredentials } = makeContainer({ integration: { credentials, enabled } })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await GET(new Request('http://localhost/x'))
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(JSON.parse(text).integration).toEqual(expected)
    expect(integrationCredentials).toHaveBeenCalledWith('agent_orchestrator_otel_export', {
      tenantId: TENANT,
      organizationId: ORG,
    })
    expect(text).not.toContain('tenant-collector.example.test')
    expect(text).not.toContain(INTEGRATION_SECRET)
    expect(text).not.toContain('x-api-key')
  })

  test('reports no integration for a caller without an organization', async () => {
    const { container, integrationCredentials } = makeContainer({
      integration: { credentials: INTEGRATION_CREDENTIALS, enabled: true },
    })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf({ orgId: null }))

    const body = await (await GET(new Request('http://localhost/x'))).json()

    expect(body.integration).toEqual({ configured: false, enabled: false })
    expect(integrationCredentials).not.toHaveBeenCalled()
  })

  test('documents the integration status in the response schema', () => {
    const schema = openApi.methods.GET?.responses?.[0]?.schema as { shape?: Record<string, unknown> } | undefined
    expect(schema?.shape && 'integration' in schema.shape).toBe(true)
  })
})

describe('PUT /otel-export/settings', () => {
  test('declares its features in metadata and documents the routes', () => {
    expect(metadata.GET.requireFeatures).toEqual(['agent_orchestrator.trace.view'])
    expect(metadata.PUT.requireFeatures).toEqual([MANAGE])
    expect(testMetadata.POST.requireFeatures).toEqual([MANAGE])
    expect(openApi.methods?.GET).toBeDefined()
    expect(openApi.methods?.PUT).toBeDefined()
    expect(testOpenApi.methods?.POST).toBeDefined()
  })

  test('403 without agents.manage', async () => {
    const { container, execute } = makeContainer({ features: ['agent_orchestrator.trace.view'] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    expect((await PUT(putRequest({ enabled: true }))).status).toBe(403)
    expect(execute).not.toHaveBeenCalled()
  })

  test('403 for an admin holding agents.manage in only some organizations of the tenant', async () => {
    const { container, execute } = makeContainer({ features: [MANAGE, VIEW_CONTENT], grantedOrganizationIds: [ORG] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    expect((await PUT(putRequest({ enabled: true }))).status).toBe(403)
    expect(execute).not.toHaveBeenCalled()
  })

  test('saves for an admin holding agents.manage in every organization, or a super admin', async () => {
    for (const grant of [
      { features: [MANAGE], grantedOrganizationIds: [ORG, ORG_B] },
      { features: [], isSuperAdmin: true },
    ]) {
      const execute = jest.fn(async () => ({
        result: { settings: otelExportSettingsSchema.parse({ enabled: true }), source: 'tenant', updatedAt: null },
        logEntry: null,
      }))
      const { container } = makeContainer({ ...grant, execute })
      createRequestContainer.mockResolvedValue(container)
      getAuthFromRequest.mockResolvedValue(authOf())

      expect((await PUT(putRequest({ enabled: true }))).status).toBe(200)
      expect(execute).toHaveBeenCalledTimes(1)
    }
  })

  test('the command refuses an admin limited to some organizations of the tenant', async () => {
    const store = makeConfigStore()
    const { container } = makeContainer({ store, features: [MANAGE], grantedOrganizationIds: [ORG] })

    await expect(runUpdate(container, { enabled: true })).rejects.toMatchObject({ status: 403 })
    expect(store.rows.get(TENANT)).toBeUndefined()
  })

  test('403 for content export without trace.view_content', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_CONTENT: 'allow' })
    const { container, execute } = makeContainer({ features: [MANAGE] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    expect((await PUT(putRequest({ enabled: true, content: 'full' }))).status).toBe(403)
    expect(execute).not.toHaveBeenCalled()
  })

  test('400 on an invalid body or without a tenant', async () => {
    const { container, execute } = makeContainer({ features: [MANAGE] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    expect((await PUT(putRequest({ enabled: 'yes' }))).status).toBe(400)
    expect((await PUT(putRequest({ content: 'partial' }))).status).toBe(400)
    expect((await PUT(putRequest('{not json'))).status).toBe(400)
    getAuthFromRequest.mockResolvedValue(authOf({ tenantId: null }))
    expect((await PUT(putRequest({ enabled: true }))).status).toBe(400)
    expect(execute).not.toHaveBeenCalled()
  })

  test.each([['deny'], [undefined]])(
    '422 for content export when the deployment content mode is %s',
    async (mode) => {
      enableDeployment(mode ? { OM_AGENT_OTEL_EXPORT_CONTENT: mode } : {})
      const { container, execute } = makeContainer({ features: [MANAGE, VIEW_CONTENT] })
      createRequestContainer.mockResolvedValue(container)
      getAuthFromRequest.mockResolvedValue(authOf())

      const response = await PUT(putRequest({ enabled: true, content: 'full' }))

      expect(response.status).toBe(422)
      expect(await response.json()).toEqual({ error: 'content_export_not_allowed' })
      expect(execute).not.toHaveBeenCalled()
    },
  )

  test('saves content export when the deployment allows it and the actor holds trace.view_content', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_CONTENT: 'allow' })
    const execute = jest.fn(async () => ({
      result: {
        settings: otelExportSettingsSchema.parse({ enabled: true, content: 'full' }),
        source: 'tenant',
        updatedAt: '2026-10-27T10:00:00.000Z',
      },
      logEntry: null,
    }))
    const { container } = makeContainer({ features: [MANAGE, VIEW_CONTENT], execute })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await PUT(putRequest({ enabled: true, content: 'full' }))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      settings: { enabled: true, content: 'full' },
      deployment: { contentAllowed: true },
    })
    expect(execute).toHaveBeenCalledWith(
      UPDATE_OTEL_EXPORT_SETTINGS_COMMAND_ID,
      expect.objectContaining({
        input: { tenantId: TENANT, settings: expect.objectContaining({ content: 'full' }) },
      }),
    )
  })

  test('422 tenant_endpoints_not_allowed for an integration destination while tenant endpoints are denied', async () => {
    enableDeployment()
    const execute = jest.fn()
    const { container } = makeContainer({ features: [MANAGE], execute })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await PUT(putRequest({ enabled: true, destination: 'integration' }))

    expect(response.status).toBe(422)
    expect(await response.json()).toEqual({ error: 'tenant_endpoints_not_allowed' })
    expect(execute).not.toHaveBeenCalled()
  })

  test('400 for an unknown destination', async () => {
    enableDeployment()
    const { container } = makeContainer({ features: [MANAGE] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    expect((await PUT(putRequest({ enabled: true, destination: 'https://evil.test' }))).status).toBe(400)
  })

  test('saves an integration destination when the deployment allows tenant endpoints', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS: 'allow' })
    const execute = jest.fn(async () => ({
      result: {
        settings: otelExportSettingsSchema.parse({ enabled: true, destination: 'integration' }),
        source: 'tenant',
        updatedAt: '2026-10-27T10:00:00.000Z',
      },
      logEntry: null,
    }))
    const { container } = makeContainer({ features: [MANAGE], execute })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await PUT(putRequest({ enabled: true, destination: 'integration' }))

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      settings: { destination: 'integration' },
      deployment: { tenantEndpointsAllowed: true },
    })
    expect(execute).toHaveBeenCalledWith(
      UPDATE_OTEL_EXPORT_SETTINGS_COMMAND_ID,
      expect.objectContaining({
        input: { tenantId: TENANT, settings: expect.objectContaining({ destination: 'integration' }) },
      }),
    )
  })

  test('saves through the update command', async () => {
    const execute = jest.fn(async () => ({
      result: {
        settings: otelExportSettingsSchema.parse({ enabled: true }),
        source: 'tenant',
        updatedAt: '2026-10-27T10:00:00.000Z',
      },
      logEntry: null,
    }))
    const { container } = makeContainer({ features: ['agent_orchestrator.*'], execute })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await PUT(putRequest({ enabled: true }))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(execute).toHaveBeenCalledWith(
      UPDATE_OTEL_EXPORT_SETTINGS_COMMAND_ID,
      expect.objectContaining({
        input: { tenantId: TENANT, settings: otelExportSettingsSchema.parse({ enabled: true }) },
      }),
    )
    expect(body).toMatchObject({
      settings: { enabled: true },
      source: 'tenant',
      updatedAt: '2026-10-27T10:00:00.000Z',
      deployment: { enabled: false, endpointConfigured: false },
      health: { lastSuccessAt: null },
    })
  })

  test('maps a stale lock version to 409', async () => {
    const store = makeConfigStore({ enabled: false })
    const execute = jest.fn(async (_id: string, options: { input: unknown; ctx: CommandRuntimeContext }) => ({
      result: await updateOtelExportSettingsCommand.execute(
        options.input as Parameters<typeof updateOtelExportSettingsCommand.execute>[0],
        options.ctx,
      ),
      logEntry: null,
    }))
    const wired = makeContainer({ store, features: [MANAGE], execute })
    createRequestContainer.mockResolvedValue(wired.container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await PUT(
      putRequest({ enabled: true }, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' }),
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({
      code: 'optimistic_lock_conflict',
      expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
    })
    expect(store.flushCount).toBe(0)
  })
})

describe('agent_orchestrator.otelExportSettings.update', () => {
  test('writes the tenant row atomically with a row lock, invalidates cache, and logs before/after', async () => {
    const store = makeConfigStore({ enabled: false })
    const { container } = makeContainer({ store })

    const { result, log } = await runUpdate(container, { enabled: true })

    expect(store.settingsRow()?.value).toEqual(expect.objectContaining({ enabled: true }))
    expect(store.lockModes).toContain(LockMode.PESSIMISTIC_WRITE)
    expect(store.cacheDelete).toHaveBeenCalledWith(
      `module-config:v3:${OTEL_EXPORT_CONFIG_MODULE}:${OTEL_EXPORT_CONFIG_NAME}:${TENANT}`,
    )
    expect(result).toMatchObject({ source: 'tenant', updatedAt: store.settingsRow()?.updatedAt })
    expect(log).toMatchObject({
      actionLabel: 'Update OTel export settings',
      resourceKind: 'agent_orchestrator.otel_export_settings',
      resourceId: TENANT,
      tenantId: TENANT,
      snapshotBefore: { enabled: false },
      snapshotAfter: expect.objectContaining({ enabled: true }),
      payload: {
        undo: expect.objectContaining({
          afterUpdatedAt: result.updatedAt,
        }),
      },
    })
  })

  test('undo restores the previous value', async () => {
    const store = makeConfigStore({ enabled: true, exportUserIds: true })
    const { container } = makeContainer({ store })
    const { ctx, input, logEntry } = await runUpdate(container, { enabled: false })

    await updateOtelExportSettingsCommand.undo!({ input, ctx, logEntry })

    expect(store.settingsRow()?.value).toEqual({ enabled: true, exportUserIds: true })
  })

  test('undo of the first save clears the tenant row', async () => {
    const store = makeConfigStore()
    const { container } = makeContainer({ store })
    const { ctx, input, logEntry } = await runUpdate(container, { enabled: true })

    await updateOtelExportSettingsCommand.undo!({ input, ctx, logEntry })

    expect(store.settingsRow()?.value).toBeNull()
  })

  test('a stale lock version is rejected with the 409 conflict body', async () => {
    const store = makeConfigStore({ enabled: false })
    const { container } = makeContainer({ store })
    const request = putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: '2020-01-01T00:00:00.000Z' })

    const failure = await runUpdate(container, { enabled: true }, { request }).catch((error: unknown) => error)

    expect(isCrudHttpError(failure)).toBe(true)
    expect(failure).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(store.flushCount).toBe(0)
  })

  test('a stale cached version does not pass the lock and the undo snapshot is the stored row', async () => {
    const store = makeConfigStore({ enabled: true })
    const staleStamp = '2026-10-27T09:00:00.000Z'
    const settingsKey = rowKey(OTEL_EXPORT_CONFIG_NAME, TENANT)
    store.cached.set(settingsKey, { value: { enabled: false }, updatedAt: staleStamp })
    const { container } = makeContainer({ store })
    const request = putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: staleStamp })

    const failure = await runUpdate(container, { enabled: false }, { request }).catch((error: unknown) => error)

    expect(failure).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(store.flushCount).toBe(0)

    store.cached.set(settingsKey, { value: { enabled: false }, updatedAt: staleStamp })
    const { log } = await runUpdate(container, { enabled: false })
    expect(log?.snapshotBefore).toEqual({ enabled: true })
    expect(store.cacheDelete).toHaveBeenCalledWith(
      `module-config:v3:${OTEL_EXPORT_CONFIG_MODULE}:${OTEL_EXPORT_CONFIG_NAME}:${TENANT}`,
    )
    expect(store.cached.has(settingsKey)).toBe(false)
  })

  test('exactly one of two concurrent saves with the same version succeeds', async () => {
    const store = makeConfigStore({ enabled: false })
    const { container } = makeContainer({ store })
    const version = store.settingsRow()!.updatedAt

    const outcomes = await Promise.allSettled([
      runUpdate(container, { enabled: true }, { request: putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: version }) }),
      runUpdate(
        container,
        { enabled: true, exportUserIds: true },
        { request: putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: version }) },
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
        expectedUpdatedAt: version,
        currentUpdatedAt: fulfilled[0].value.result.updatedAt,
      },
    })
    expect(store.settingsRow()?.value).toEqual(fulfilled[0].value.result.settings)
  })

  test('exactly one of two concurrent first saves with the not-yet-saved version succeeds', async () => {
    const store = makeConfigStore()
    const { container } = makeContainer({ store })

    const outcomes = await Promise.allSettled([
      runUpdate(
        container,
        { enabled: true },
        { request: putRequest({}, { [OPTIMISTIC_LOCK_HEADER_NAME]: OPTIMISTIC_LOCK_NOT_YET_SAVED_VERSION }) },
      ),
      runUpdate(
        container,
        { enabled: true, exportUserIds: true },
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
  })

  test('undo refuses with 409 when a later save overwrote the row', async () => {
    const store = makeConfigStore({ enabled: false })
    const { container } = makeContainer({ store })
    const first = await runUpdate(container, { enabled: true })
    const second = await runUpdate(container, { enabled: true, exportUserIds: true })

    const failure = await updateOtelExportSettingsCommand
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
    expect(store.settingsRow()?.value).toEqual(expect.objectContaining({ enabled: true, exportUserIds: true }))
  })

  test('undo of a legacy log entry without afterUpdatedAt checks the stored value', async () => {
    const store = makeConfigStore({ enabled: false })
    const { container } = makeContainer({ store })
    const first = await runUpdate(container, { enabled: true })
    const legacyEntry: CommandUndoLogEntry = {
      ...first.logEntry,
      commandPayload: {
        undo: {
          tenantId: TENANT,
          before: { enabled: false },
          after: first.result.settings,
        },
      },
    }

    await runUpdate(container, { enabled: true, exportUserIds: true })
    const conflict = await updateOtelExportSettingsCommand
      .undo!({ input: first.input, ctx: first.ctx, logEntry: legacyEntry })
      .catch((error: unknown) => error)
    expect(conflict).toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
    expect(store.settingsRow()?.value).toEqual(expect.objectContaining({ exportUserIds: true }))
  })

  test('the command refuses content export while the deployment denies it', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_CONTENT: 'deny' })
    const store = makeConfigStore()
    const { container } = makeContainer({ store, features: [MANAGE, VIEW_CONTENT] })

    await expect(
      updateOtelExportSettingsCommand.execute(
        { tenantId: TENANT, settings: otelExportSettingsSchema.parse({ content: 'full' }) },
        commandCtx(container),
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'content_export_not_allowed' } })
    expect(store.flushCount).toBe(0)
  })

  test('the command refuses content export without trace.view_content even when called directly', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_CONTENT: 'allow' })
    const store = makeConfigStore()
    const { container } = makeContainer({ store, features: [MANAGE] })

    await expect(
      updateOtelExportSettingsCommand.execute(
        { tenantId: TENANT, settings: otelExportSettingsSchema.parse({ content: 'full' }) },
        commandCtx(container),
      ),
    ).rejects.toMatchObject({ status: 403 })
    expect(store.flushCount).toBe(0)
  })

  test('the command saves content export with all write locks and undo restores the prior value', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_CONTENT: 'allow' })
    const store = makeConfigStore({ enabled: true, content: 'none' })
    const { container } = makeContainer({ store, features: [MANAGE, VIEW_CONTENT] })

    const { input, ctx, result, logEntry } = await runUpdate(container, { enabled: true, content: 'full' })

    expect(result.settings.content).toBe('full')
    expect(store.settingsRow()?.value).toMatchObject({ content: 'full' })
    await updateOtelExportSettingsCommand.undo!({ input, ctx, logEntry })
    expect(store.settingsRow()?.value).toEqual({ enabled: true, content: 'none' })
  })

  test('replaying a restore of content export requires trace.view_content', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_CONTENT: 'allow' })
    const store = makeConfigStore({ enabled: true, content: 'full' })
    const granted = makeContainer({ store, features: [MANAGE, VIEW_CONTENT] })
    const { input, logEntry } = await runUpdate(granted.container, { enabled: true, content: 'none' })

    const managerOnly = makeContainer({ store, features: [MANAGE] })
    await expect(
      updateOtelExportSettingsCommand.authorizeReplay!({
        operation: 'undo',
        input,
        ctx: commandCtx(managerOnly.container),
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      updateOtelExportSettingsCommand.authorizeReplay!({
        operation: 'undo',
        input,
        ctx: commandCtx(granted.container),
        logEntry,
      }),
    ).resolves.toBeUndefined()
  })

  test('the command refuses an integration destination while tenant endpoints are denied', async () => {
    enableDeployment()
    const store = makeConfigStore()
    const { container } = makeContainer({ store, features: [MANAGE] })

    await expect(
      updateOtelExportSettingsCommand.execute(
        { tenantId: TENANT, settings: otelExportSettingsSchema.parse({ enabled: true, destination: 'integration' }) },
        commandCtx(container),
      ),
    ).rejects.toMatchObject({ status: 422, body: { error: 'tenant_endpoints_not_allowed' } })
    expect(store.flushCount).toBe(0)
  })

  test('replaying a restore of an integration destination is refused once tenant endpoints are denied', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS: 'allow' })
    const store = makeConfigStore({ enabled: true, destination: 'integration' })
    const { container } = makeContainer({ store, features: [MANAGE] })
    const { input, logEntry } = await runUpdate(container, { enabled: true, destination: 'deployment' })

    await expect(
      updateOtelExportSettingsCommand.authorizeReplay!({ operation: 'undo', input, ctx: commandCtx(container), logEntry }),
    ).resolves.toBeUndefined()

    process.env.OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS = 'deny'
    await expect(
      updateOtelExportSettingsCommand.authorizeReplay!({ operation: 'undo', input, ctx: commandCtx(container), logEntry }),
    ).rejects.toMatchObject({ status: 422, body: { error: 'tenant_endpoints_not_allowed' } })
  })

  test('stored rows without a destination parse as deployment', async () => {
    const store = makeConfigStore({ enabled: true, content: 'none' })
    const { container } = makeContainer({ store })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const body = await (await GET(new Request('http://localhost/x'))).json()

    expect(body.settings).toMatchObject({ enabled: true, destination: 'deployment' })
  })

  test('refuses to write another tenant', async () => {
    const { container } = makeContainer({})
    const ctx = commandCtx(container, { auth: authOf({ tenantId: OTHER_TENANT }) as CommandRuntimeContext['auth'] })

    await expect(
      updateOtelExportSettingsCommand.execute(
        { tenantId: TENANT, settings: otelExportSettingsSchema.parse({}) },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 403 })
  })

  test('replay requires agents.manage', async () => {
    const store = makeConfigStore()
    const denied = makeContainer({ store, features: ['agent_orchestrator.trace.view'] })
    const { input, logEntry } = await runUpdate(makeContainer({ store }).container, { enabled: true })

    await expect(
      updateOtelExportSettingsCommand.authorizeReplay!({
        operation: 'undo',
        input,
        ctx: commandCtx(denied.container),
        logEntry,
      }),
    ).rejects.toMatchObject({ status: 403 })

    const granted = makeContainer({ store, features: [MANAGE] })
    await expect(
      updateOtelExportSettingsCommand.authorizeReplay!({
        operation: 'undo',
        input,
        ctx: commandCtx(granted.container),
        logEntry,
      }),
    ).resolves.toBeUndefined()
  })
})

describe('POST /otel-export/test', () => {
  test('403 without agents.manage', async () => {
    enableDeployment()
    const { container } = makeContainer({ features: ['agent_orchestrator.trace.view'] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    expect((await postTestSpan(testRequest())).status).toBe(403)
    expect(postOtlpTraces).not.toHaveBeenCalled()
  })

  test('409 when the deployment switch is off', async () => {
    const { container, consume } = makeContainer({ features: [MANAGE] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await postTestSpan(testRequest())

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ error: 'otel_export_disabled' })
    expect(consume).not.toHaveBeenCalled()
    expect(postOtlpTraces).not.toHaveBeenCalled()
  })

  test('429 when the tenant ceiling is spent', async () => {
    enableDeployment()
    const consume = jest.fn(async () => ({ allowed: false, remainingPoints: 0, msBeforeNext: 8_000 }))
    const { container } = makeContainer({ features: [MANAGE], consume })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await postTestSpan(testRequest())

    expect(response.status).toBe(429)
    expect(consume).toHaveBeenCalledWith(
      `tenant:${TENANT}`,
      expect.objectContaining({ points: 1, duration: 10, keyPrefix: 'agent_orchestrator:otel_export_test' }),
    )
    expect(postOtlpTraces).not.toHaveBeenCalled()
  })

  test('sends one synthetic span and records success', async () => {
    enableDeployment()
    postOtlpTraces.mockResolvedValue({
      outcome: 'ok',
      httpStatus: 200,
      retryAfterMs: null,
      errorCode: null,
      latencyMs: 12,
    })
    const { container, store } = makeContainer({ features: [MANAGE] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await postTestSpan(testRequest())
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body).toEqual({ ok: true, httpStatus: 200, latencyMs: 12, errorCode: null })
    expect(postOtlpTraces).toHaveBeenCalledTimes(1)
    const call = postOtlpTraces.mock.calls[0][0] as PostOtlpTracesInput
    expect(call.endpoint).toBe(ENDPOINT)
    expect(call.headers).toEqual({ authorization: `Bearer ${HEADER_SECRET}` })
    expect(call.contentType).toBe('application/json')
    const sent = JSON.parse(call.body as string)
    const resource = sent.resourceSpans[0].resource.attributes as Array<{ key: string; value: { stringValue?: string } }>
    const attributeMap = Object.fromEntries(resource.map((entry) => [entry.key, entry.value.stringValue]))
    expect(attributeMap).toMatchObject({
      'service.name': 'open-mercato-agents',
      'om.tenant.id': TENANT,
      'om.organization.id': ORG,
    })
    const spans = sent.resourceSpans[0].scopeSpans[0].spans
    expect(spans).toHaveLength(1)
    expect(spans[0].name).toBe('om.export.test')
    expect(spans[0].traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(spans[0].spanId).toMatch(/^[0-9a-f]{16}$/)
    expect(spans[0].traceId).not.toMatch(/^0+$/)
    expect(spans[0].spanId).not.toMatch(/^0+$/)
    expect(mockHealthOf({ tenantId: TENANT, organizationId: ORG })).toMatchObject({ lastSuccessAt: expect.any(String), lastErrorCode: null })
    expect(mockLedger).toEqual([
      expect.objectContaining({
        scope: { tenantId: TENANT, organizationId: ORG },
        agentRunId: null,
        destinationId: 'deployment',
        outcome: 'success',
      }),
    ])
  })

  test('sends the synthetic span as OTLP/protobuf when the deployment protocol is http/protobuf', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_PROTOCOL: 'http/protobuf' })
    postOtlpTraces.mockResolvedValue({ outcome: 'ok', httpStatus: 200, retryAfterMs: null, errorCode: null, latencyMs: 5 })
    const { container } = makeContainer({ features: [MANAGE] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await postTestSpan(testRequest())

    expect(response.status).toBe(200)
    const call = postOtlpTraces.mock.calls[0][0] as PostOtlpTracesInput
    expect(call.contentType).toBe('application/x-protobuf')
    expect(call.body).toBeInstanceOf(Uint8Array)
    const bytes = Buffer.from(call.body as Uint8Array)
    expect(bytes.includes(Buffer.from('om.export.test'))).toBe(true)
    expect(bytes.includes(Buffer.from(TENANT))).toBe(true)
  })

  test('sends the test span to the caller organization integration endpoint, pinned', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS: 'allow', OM_AGENT_OTEL_EXPORT_PRIVATE_HOSTS: '127.0.0.1' })
    postOtlpTraces.mockResolvedValue({ outcome: 'ok', httpStatus: 200, retryAfterMs: null, errorCode: null, latencyMs: 7 })
    const store = makeConfigStore({ enabled: true, destination: 'integration' })
    const { container, integrationCredentials } = makeContainer({
      store,
      features: [MANAGE],
      integration: {
        credentials: { endpoint: 'http://127.0.0.1:4319/v1/traces', headers: 'x-tenant-key=tenant-secret' },
        enabled: true,
      },
    })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await postTestSpan(testRequest())
    const text = await response.text()

    expect(JSON.parse(text)).toEqual({ ok: true, httpStatus: 200, latencyMs: 7, errorCode: null })
    expect(integrationCredentials).toHaveBeenCalledWith('agent_orchestrator_otel_export', {
      tenantId: TENANT,
      organizationId: ORG,
    })
    const call = postOtlpTraces.mock.calls[0][0] as PostOtlpTracesInput
    expect(call.endpoint).toBe('http://127.0.0.1:4319/v1/traces')
    expect(call.pinnedAddresses).toEqual(['127.0.0.1'])
    expect(call.headers).toEqual({ 'x-tenant-key': 'tenant-secret' })
    expect(text).not.toContain('tenant-secret')
    expect(text).not.toContain('127.0.0.1')
  })

  test('reports a blocked integration endpoint as ok false without sending or echoing it', async () => {
    enableDeployment({ OM_AGENT_OTEL_EXPORT_TENANT_ENDPOINTS: 'allow' })
    const store = makeConfigStore({ enabled: true, destination: 'integration' })
    const { container } = makeContainer({
      store,
      features: [MANAGE],
      integration: { credentials: { endpoint: 'http://169.254.169.254/v1/traces' }, enabled: true },
    })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await postTestSpan(testRequest())
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(JSON.parse(text)).toEqual({ ok: false, httpStatus: null, latencyMs: 0, errorCode: 'endpoint_blocked' })
    expect(text).not.toContain('169.254')
    expect(postOtlpTraces).not.toHaveBeenCalled()
    expect(mockHealthOf({ tenantId: TENANT, organizationId: ORG })).toMatchObject({ lastErrorCode: 'endpoint_blocked' })
  })

  test('an integration destination never falls back to the deployment endpoint', async () => {
    enableDeployment()
    const store = makeConfigStore({ enabled: true, destination: 'integration' })
    const { container } = makeContainer({
      store,
      features: [MANAGE],
      integration: { credentials: { endpoint: 'http://127.0.0.1:4319/v1/traces' }, enabled: true },
    })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const body = await (await postTestSpan(testRequest())).json()

    expect(body).toEqual({ ok: false, httpStatus: null, latencyMs: 0, errorCode: 'tenant_endpoints_denied' })
    expect(postOtlpTraces).not.toHaveBeenCalled()
  })

  test('reports a backend rejection as ok false and records the error', async () => {
    enableDeployment()
    postOtlpTraces.mockResolvedValue({
      outcome: 'drop',
      httpStatus: 401,
      retryAfterMs: null,
      errorCode: 'http_401',
      latencyMs: 30,
    })
    const { container, store } = makeContainer({ features: [MANAGE] })
    createRequestContainer.mockResolvedValue(container)
    getAuthFromRequest.mockResolvedValue(authOf())

    const response = await postTestSpan(testRequest())
    const text = await response.text()

    expect(response.status).toBe(200)
    expect(JSON.parse(text)).toEqual({ ok: false, httpStatus: 401, latencyMs: 30, errorCode: 'http_401' })
    expect(text).not.toContain(HEADER_SECRET)
    expect(text).not.toContain('collector.example.test')
    expect(mockHealthOf({ tenantId: TENANT, organizationId: ORG })).toMatchObject({ lastErrorAt: expect.any(String), lastErrorCode: 'http_401' })
  })
})
