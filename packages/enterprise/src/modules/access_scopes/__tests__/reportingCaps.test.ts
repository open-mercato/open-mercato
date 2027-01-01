/** @jest-environment node */

import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

const administration = { invalidateGrantCaches: jest.fn(async () => undefined) }
jest.mock('../services/grantAdministration', () => administration)

const routeState: { container: unknown; auth: unknown; guard: Record<string, unknown> } = { container: null, auth: null, guard: {} }

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: async () => routeState.auth }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: async () => routeState.container }))
jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: async () => routeState.guard,
}))

import { updateReportingCapsCommand } from '../commands/reportingCaps'
import { GET, PUT } from '../api/reporting-caps/route'
import { accessScopeReportingCapsUpdateSchema } from '../data/validators'
import { validateReportingCapsDraft } from '../lib/reportingCaps'

const TENANT = '10000000-0000-4000-8000-000000000001'
const STORED_AT = '2026-12-10T00:00:00.000Z'

type ConfigRecord = { value: unknown; tenantId: string | null; updatedAt: string }

function createStore(initial: Record<string, ConfigRecord> = {}) {
  const records = new Map(Object.entries(initial))
  return {
    records,
    getRecord: jest.fn(async (_moduleId: string, name: string) => records.get(name) ?? null),
    setValue: jest.fn(async (_moduleId: string, name: string, value: unknown, scope?: { tenantId?: string | null }) => {
      const record = { value, tenantId: scope?.tenantId ?? null, updatedAt: '2026-12-11T12:00:00.000Z' }
      records.set(name, record)
      return record
    }),
  }
}

function createContext(store: ReturnType<typeof createStore>, options: { tenantWide?: boolean } = {}) {
  const cache = { deleteByTags: jest.fn(async () => 1) }
  const rbacService = {
    resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: options.tenantWide !== false, filterOrganizationIds: () => [] })),
  }
  const container = {
    resolve: (name: string) => {
      if (name === 'moduleConfigService') return store
      if (name === 'cache') return cache
      if (name === 'rbacService') return rbacService
      if (name === 'commandBus') {
        return {
          execute: async (_id: string, options: { input: unknown; ctx: CommandRuntimeContext }) => ({
            result: await updateReportingCapsCommand.execute(options.input as never, options.ctx),
          }),
        }
      }
      return undefined
    },
  }
  const ctx = {
    container,
    auth: { sub: 'admin', tenantId: TENANT, orgId: null },
    organizationScope: null,
    selectedOrganizationId: null,
    organizationIds: null,
  } as unknown as CommandRuntimeContext
  return { ctx, cache, container }
}

async function rejection(promise: Promise<unknown>): Promise<CrudHttpError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof CrudHttpError) return error
    throw error
  }
  throw new Error('[internal] expected a CrudHttpError')
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('reporting caps validation', () => {
  it('accepts whole numbers within the limits and rejects the rest', () => {
    expect(validateReportingCapsDraft({ depthCap: '3', reachCap: '250' })).toEqual({ ok: true, value: { depthCap: 3, reachCap: 250 } })
    expect(validateReportingCapsDraft({ depthCap: '0', reachCap: '250' })).toEqual({ ok: false, errors: { depthCap: 'depth_invalid' } })
    expect(validateReportingCapsDraft({ depthCap: '51', reachCap: '2.5' })).toEqual({
      ok: false,
      errors: { depthCap: 'depth_invalid', reachCap: 'reach_invalid' },
    })
    expect(validateReportingCapsDraft({ depthCap: ' ', reachCap: '100001' }).ok).toBe(false)
    expect(accessScopeReportingCapsUpdateSchema.safeParse({ depthCap: 5, reachCap: 500 }).success).toBe(true)
    expect(accessScopeReportingCapsUpdateSchema.safeParse({ depthCap: 0, reachCap: 500 }).success).toBe(false)
    expect(accessScopeReportingCapsUpdateSchema.safeParse({ depthCap: 5, reachCap: 100_001 }).success).toBe(false)
    expect(accessScopeReportingCapsUpdateSchema.safeParse({ depthCap: 2.5, reachCap: 10 }).success).toBe(false)
  })
})

describe('reporting caps command', () => {
  it('writes both caps tenant-scoped and invalidates the tenant reach and decision caches', async () => {
    const store = createStore()
    const { ctx, cache } = createContext(store)
    const result = await updateReportingCapsCommand.execute({ depthCap: 3, reachCap: 40 }, ctx)
    expect(store.setValue).toHaveBeenCalledWith('access_scopes', 'reporting_depth_cap', 3, { tenantId: TENANT })
    expect(store.setValue).toHaveBeenCalledWith('access_scopes', 'reporting_reach_cap', 40, { tenantId: TENANT })
    expect(cache.deleteByTags).toHaveBeenCalledWith([`access_scopes:tenant:${TENANT}`])
    expect(administration.invalidateGrantCaches).toHaveBeenCalledWith(ctx.container, { tenantId: TENANT, userId: null })
    expect(result).toMatchObject({ depthCap: 3, reachCap: 40, depthCapStored: 3, reachCapStored: 40 })
  })

  it('answers 409 to a stale update without writing or invalidating', async () => {
    const store = createStore({
      reporting_depth_cap: { value: 4, tenantId: TENANT, updatedAt: STORED_AT },
      reporting_reach_cap: { value: 300, tenantId: TENANT, updatedAt: STORED_AT },
    })
    const { ctx, cache } = createContext(store)
    const error = await rejection(updateReportingCapsCommand.execute({ depthCap: 3, reachCap: 40, updatedAt: '2026-12-01T00:00:00.000Z' }, ctx))
    expect(error.status).toBe(409)
    expect(store.setValue).not.toHaveBeenCalled()
    expect(cache.deleteByTags).not.toHaveBeenCalled()
    await updateReportingCapsCommand.execute({ depthCap: 3, reachCap: 40, updatedAt: STORED_AT }, ctx)
    expect(store.setValue).toHaveBeenCalledTimes(2)
  })

  it('undo restores the previous stored values and invalidates again', async () => {
    const store = createStore({ reporting_depth_cap: { value: 4, tenantId: TENANT, updatedAt: STORED_AT } })
    const { ctx, cache } = createContext(store)
    const before = await updateReportingCapsCommand.prepare!({ depthCap: 2, reachCap: 20 }, ctx)
    const result = await updateReportingCapsCommand.execute({ depthCap: 2, reachCap: 20, updatedAt: STORED_AT }, ctx)
    const log = await updateReportingCapsCommand.buildLog!({ input: { depthCap: 2, reachCap: 20 }, result, ctx, snapshots: { before: before?.before, after: result } })
    expect(log?.resourceKind).toBe('access_scopes.reporting_caps')
    cache.deleteByTags.mockClear()
    await updateReportingCapsCommand.undo!({ ctx, logEntry: { commandPayload: log?.payload } as never, input: {} as never } as never)
    expect(store.records.get('reporting_depth_cap')?.value).toBe(4)
    expect(store.records.get('reporting_reach_cap')?.value).toBeNull()
    expect(cache.deleteByTags).toHaveBeenCalledWith([`access_scopes:tenant:${TENANT}`])
  })
})

describe('reporting caps route', () => {
  it('GET returns the defaults when nothing is stored', async () => {
    const store = createStore()
    routeState.container = createContext(store).container
    routeState.auth = { sub: 'admin', tenantId: TENANT, orgId: null }
    const response = await GET(new Request('http://localhost/api/access_scopes/reporting-caps'))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      depthCap: 5,
      reachCap: 500,
      configured: false,
      updatedAt: null,
      defaults: { depthCap: 5, reachCap: 500 },
      limits: { depthCap: 50, reachCap: 100_000 },
    })
  })

  it('PUT rejects invalid caps with 400 and saves valid caps through the command', async () => {
    const store = createStore()
    const context = createContext(store)
    routeState.container = context.container
    routeState.auth = { sub: 'admin', tenantId: TENANT, orgId: null }
    const runAfterSuccess = jest.fn(async () => undefined)
    routeState.guard = { ok: true, modifiedPayload: null, runAfterSuccess }
    const invalid = await PUT(new Request('http://localhost/api/access_scopes/reporting-caps', {
      method: 'PUT',
      body: JSON.stringify({ depthCap: 0, reachCap: 500 }),
    }))
    expect(invalid.status).toBe(400)
    expect(store.setValue).not.toHaveBeenCalled()
    const valid = await PUT(new Request('http://localhost/api/access_scopes/reporting-caps', {
      method: 'PUT',
      body: JSON.stringify({ depthCap: 4, reachCap: 120 }),
    }))
    expect(valid.status).toBe(200)
    await expect(valid.json()).resolves.toMatchObject({ ok: true, depthCap: 4, reachCap: 120, configured: true })
    expect(context.cache.deleteByTags).toHaveBeenCalledWith([`access_scopes:tenant:${TENANT}`])
    expect(runAfterSuccess).toHaveBeenCalledWith(TENANT)
  })
})
