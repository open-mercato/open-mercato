/** @jest-environment node */
jest.mock('@open-mercato/cache', () => ({
  runWithCacheTenant: async (_tenantId: string | null, fn: () => Promise<unknown>) => fn(),
}), { virtual: true })

import { z } from 'zod'
import { makeCrudRoute } from '@open-mercato/shared/lib/crud/factory'
import {
  DATA_EXPORT_ACTION_LABEL_FALLBACK,
  DATA_EXPORT_COMMAND_ID,
} from '@open-mercato/shared/lib/crud/export-audit'
import {
  registerTelemetryRuntime,
  resetTelemetryRuntime,
  type TelemetryRuntime,
} from '@open-mercato/shared/lib/telemetry/runtime'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const AUTH_ORG_ID = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'

const PEOPLE_ROWS = [
  { id: 'aaaa0000-0000-4000-8000-000000000001', display_name: 'Alice Secret', primary_email: 'alice.secret@example.test' },
  { id: 'aaaa0000-0000-4000-8000-000000000002', display_name: 'Bob Private', primary_email: 'bob.private@example.test' },
]

let actionLogRegistered = true
const mockActionLogService = { log: jest.fn(async () => ({ id: 'audit-1' })) }
const mockQueryEngine = {
  query: jest.fn(async () => ({ items: PEOPLE_ROWS, total: PEOPLE_ROWS.length })),
}
const mockRepoFind = jest.fn(async () => PEOPLE_ROWS)
const mockEm = {
  getRepository: () => ({ find: mockRepoFind }),
}
let selectedScopeId: string | null = SELECTED_ORG_ID

const mockContainer = {
  hasRegistration: jest.fn((name: string) => {
    if (name === 'actionLogService') return actionLogRegistered
    return name === 'em' || name === 'queryEngine'
  }),
  resolve: jest.fn((name: string) => {
    if (name === 'em') return mockEm
    if (name === 'queryEngine') return mockQueryEngine
    if (name === 'actionLogService') {
      if (!actionLogRegistered) throw new Error('AwilixResolutionError: Could not resolve actionLogService')
      return mockActionLogService
    }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromCookies: jest.fn(async () => ({
    sub: USER_ID,
    tenantId: TENANT_ID,
    orgId: AUTH_ORG_ID,
    roles: ['admin'],
  })),
  getAuthFromRequest: jest.fn(async () => ({
    sub: USER_ID,
    tenantId: TENANT_ID,
    orgId: AUTH_ORG_ID,
    roles: ['admin'],
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(async () => ({
    selectedId: selectedScopeId,
    filterIds: selectedScopeId ? [selectedScopeId] : null,
    allowedIds: null,
    tenantId: TENANT_ID,
  })),
}))

class CustomerEntity {}

const listSchema = z.object({
  page: z.coerce.number().default(1),
  pageSize: z.coerce.number().default(50),
  search: z.string().optional(),
}).passthrough()

const queryEngineRoute = makeCrudRoute({
  orm: { entity: CustomerEntity, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
  events: { module: 'customers', entity: 'person', persistent: false },
  list: {
    schema: listSchema,
    entityId: 'customers:customer_entity',
    fields: ['id', 'display_name', 'primary_email'],
    buildFilters: (query) => {
      const filters: Record<string, unknown> = { kind: 'person' }
      if (query.search) filters.display_name = { $ilike: `%${query.search}%` }
      return filters
    },
    export: {
      enabled: true,
      formats: ['csv', 'json'],
      filename: 'people-secret-export',
    },
  },
})

const fallbackOrmRoute = makeCrudRoute({
  orm: { entity: CustomerEntity, idField: 'id', orgField: 'organizationId', tenantField: 'tenantId' },
  events: { module: 'customers', entity: 'person', persistent: false },
  list: {
    schema: listSchema,
    entityId: 'customers:customer_entity',
    buildFilters: (query) => (query.search ? { display_name: query.search } : {}),
    export: {
      enabled: true,
      formats: ['csv', 'json'],
      filename: 'fallback-people-export',
    },
  },
})

function makeTelemetryRuntime(reportError: jest.Mock): TelemetryRuntime {
  return {
    canUseGlobalTracePropagation: () => false,
    captureTraceContext: () => ({}),
    continueTrace: (_carrier, _name, fn) => fn(),
    recordHttpDuration: () => {},
    reportError,
    shutdown: async () => {},
  }
}

describe('makeCrudRoute export audit evidence (Phase 4)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    actionLogRegistered = true
    selectedScopeId = SELECTED_ORG_ID
    mockActionLogService.log.mockResolvedValue({ id: 'audit-1' })
    mockQueryEngine.query.mockResolvedValue({ items: PEOPLE_ROWS, total: PEOPLE_ROWS.length })
    mockRepoFind.mockResolvedValue(PEOPLE_ROWS)
  })

  afterEach(() => {
    resetTelemetryRuntime()
  })

  it('records one value-free data.export entry for QueryEngine full CSV export', async () => {
    const res = await queryEngineRoute.GET(
      new Request('http://localhost/api/customers/people?format=csv&exportScope=full'),
    )

    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('Alice Secret')
    expect(mockActionLogService.log).toHaveBeenCalledTimes(1)

    const entry = mockActionLogService.log.mock.calls[0][0]
    expect(entry).toEqual({
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
      actorUserId: USER_ID,
      commandId: DATA_EXPORT_COMMAND_ID,
      actionLabel: DATA_EXPORT_ACTION_LABEL_FALLBACK,
      resourceKind: 'customers:customer_entity',
      context: {
        format: 'csv',
        scope: 'full',
        rowCount: 2,
        filtered: false,
      },
    })
    const serialized = JSON.stringify(entry)
    expect(serialized).not.toContain('Alice Secret')
    expect(serialized).not.toContain('alice.secret@example.test')
    expect(serialized).not.toContain('Bob Private')
    expect(serialized).not.toContain('people-secret-export')
    expect(entry).not.toHaveProperty('resourceId')
  })

  it('records filtered=true on QueryEngine page export without leaking filter values', async () => {
    mockQueryEngine.query.mockResolvedValueOnce({ items: [PEOPLE_ROWS[0]], total: 1 })

    const res = await queryEngineRoute.GET(
      new Request('http://localhost/api/customers/people?format=json&search=alice.secret@example.test'),
    )

    expect(res.status).toBe(200)
    expect(mockActionLogService.log).toHaveBeenCalledTimes(1)
    const entry = mockActionLogService.log.mock.calls[0][0]
    expect(entry.context).toEqual({
      format: 'json',
      scope: 'page',
      rowCount: 1,
      filtered: true,
    })
    expect(JSON.stringify(entry)).not.toContain('alice.secret@example.test')
    expect(JSON.stringify(entry)).not.toContain('Alice Secret')
  })

  it('records one value-free data.export entry on the fallback ORM export path', async () => {
    selectedScopeId = null

    const res = await fallbackOrmRoute.GET(
      new Request('http://localhost/api/customers/people?format=csv&search=Alice'),
    )

    expect(res.status).toBe(200)
    expect(mockRepoFind).toHaveBeenCalledTimes(1)
    expect(mockActionLogService.log).toHaveBeenCalledTimes(1)

    const entry = mockActionLogService.log.mock.calls[0][0]
    expect(entry).toEqual({
      tenantId: TENANT_ID,
      organizationId: null,
      actorUserId: USER_ID,
      commandId: DATA_EXPORT_COMMAND_ID,
      actionLabel: DATA_EXPORT_ACTION_LABEL_FALLBACK,
      resourceKind: 'customers:customer_entity',
      context: {
        format: 'csv',
        scope: 'page',
        rowCount: 2,
        filtered: true,
      },
    })
    const serialized = JSON.stringify(entry)
    expect(serialized).not.toContain('Alice')
    expect(serialized).not.toContain('alice.secret@example.test')
    expect(serialized).not.toContain('fallback-people-export')
  })

  it('records full scope and filtered=false on the fallback ORM full export path', async () => {
    const res = await fallbackOrmRoute.GET(
      new Request('http://localhost/api/customers/people?format=json&exportScope=full&search=ignored'),
    )

    expect(res.status).toBe(200)
    expect(mockActionLogService.log).toHaveBeenCalledTimes(1)
    expect(mockActionLogService.log.mock.calls[0][0].context).toEqual({
      format: 'json',
      scope: 'full',
      rowCount: 2,
      filtered: false,
    })
  })

  it.each([
    ['QueryEngine export', () => queryEngineRoute.GET(new Request('http://localhost/api/customers/people?format=csv&exportScope=full'))],
    ['fallback ORM export', () => fallbackOrmRoute.GET(new Request('http://localhost/api/customers/people?format=csv&exportScope=full'))],
  ])('returns the export without logging or reporting errors when actionLogService is unregistered (%s)', async (_label, run) => {
    actionLogRegistered = false
    const reportError = jest.fn()
    registerTelemetryRuntime(makeTelemetryRuntime(reportError))

    const res = await run()

    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Alice Secret')
    expect(mockActionLogService.log).not.toHaveBeenCalled()
    expect(reportError).not.toHaveBeenCalled()
  })

  it.each([
    ['QueryEngine export', () => queryEngineRoute.GET(new Request('http://localhost/api/customers/people?format=csv&exportScope=full'))],
    ['fallback ORM export', () => fallbackOrmRoute.GET(new Request('http://localhost/api/customers/people?format=csv&exportScope=full'))],
  ])('preserves the export response and reports via reportError when actionLogService.log fails (%s)', async (_label, run) => {
    const reportError = jest.fn()
    registerTelemetryRuntime(makeTelemetryRuntime(reportError))
    const logError = new Error('db write failed')
    mockActionLogService.log.mockRejectedValueOnce(logError)

    const res = await run()

    expect(res.status).toBe(200)
    expect(await res.text()).toContain('Alice Secret')
    expect(reportError).toHaveBeenCalledTimes(1)
    expect(reportError).toHaveBeenCalledWith(logError, expect.objectContaining({
      module: 'shared',
      code: 'shared.data_export_audit_log_failed',
    }))
  })

  it('does not write an export entry when the list query fails before responding', async () => {
    mockQueryEngine.query.mockRejectedValueOnce(new Error('query failure'))

    const res = await queryEngineRoute.GET(
      new Request('http://localhost/api/customers/people?format=csv&exportScope=full'),
    )

    expect(res.status).toBe(500)
    expect(mockActionLogService.log).not.toHaveBeenCalled()
  })
})
