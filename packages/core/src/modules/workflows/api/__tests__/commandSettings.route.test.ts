/**
 * Tenant UPDATE_ENTITY command enablement route.
 *
 * Four properties are asserted through the real handlers:
 *
 * 1. A tenant that has never saved reads `configured: false` and the
 *    grandfathered answers — today's reachable set, unchanged.
 * 2. `tenantId` comes from the authenticated context, never from the body, and
 *    the read/write are scoped to it.
 * 3. A command id outside the code-declared catalogue is REFUSED, not stored.
 *    This is the whole safety model: an admin who could type an arbitrary id
 *    would reach commands with no declared permission to check.
 * 4. A save never silently unticks a stored command whose declaring module is
 *    absent from this process.
 */

import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals'
import { GET as getCommandSettings, PUT as putCommandSettings } from '../command-settings/route'
import {
  clearWorkflowSafeCommandsForTests,
  registerWorkflowSafeCommands,
} from '../../lib/workflow-safe-commands'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

const { createRequestContainer } = jest.requireMock('@open-mercato/shared/lib/di/container') as {
  createRequestContainer: jest.Mock
}
const { getAuthFromRequest } = jest.requireMock('@open-mercato/shared/lib/auth/server') as {
  getAuthFromRequest: jest.Mock
}

const TENANT_ID = '11111111-2222-4333-8444-aaaaaaaaaaaa'
const OTHER_TENANT_ID = '11111111-2222-4333-8444-eeeeeeeeeeee'

let stored: Record<string, unknown>
let moduleConfigService: { getValue: jest.Mock; setValue: jest.Mock }

function useContainer(unrestricted = true): void {
  createRequestContainer.mockResolvedValue({
    resolve: (token: string) => {
      if (token === 'moduleConfigService') return moduleConfigService
      if (token === 'rbacService') {
        return { resolveFeatureOrganizationAccess: async () => ({ unrestricted, filterOrganizationIds: () => [] }) }
      }
      throw new Error(`[internal] unexpected DI token ${token}`)
    },
  })
}

function getRequest(): Request {
  return new Request('http://localhost/api/workflows/command-settings')
}

function putRequest(body: unknown): Request {
  return new Request('http://localhost/api/workflows/command-settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function registerCatalogue(): void {
  registerWorkflowSafeCommands([
    {
      commandId: 'sales.orders.update',
      requiredFeatures: ['sales.orders.manage'],
      labelKey: 'sales.workflows.commands.orders.update',
      defaultEnabled: true,
    },
    {
      commandId: 'customers.deals.update',
      requiredFeatures: ['customers.deals.manage'],
      labelKey: 'customers.workflows.commands.deals.update',
    },
  ])
}

beforeEach(() => {
  clearWorkflowSafeCommandsForTests()
  stored = {}
  moduleConfigService = {
    getValue: jest.fn(async (_moduleId: string, _name: string, options?: any) => {
      const tenantId = options?.scope?.tenantId ?? null
      return stored[String(tenantId)]
    }),
    setValue: jest.fn(async (_moduleId: string, _name: string, value: unknown, scope?: any) => {
      stored[String(scope?.tenantId ?? null)] = value
      return null
    }),
  }
  useContainer()
  getAuthFromRequest.mockResolvedValue({ tenantId: TENANT_ID, sub: 'user-1' })
})

afterEach(() => {
  clearWorkflowSafeCommandsForTests()
  jest.clearAllMocks()
})

describe('GET /api/workflows/command-settings', () => {
  test('a limited manager can read the catalogue but cannot change tenant settings', async () => {
    useContainer(false)
    const response = await getCommandSettings(getRequest())
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ canManage: false, items: expect.any(Array) })
    const write = await putCommandSettings(putRequest({ enabledCommandIds: [] }))
    expect(write.status).toBe(403)
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('pairs the fresh tenant value and version without consulting the stale cache', async () => {
    registerCatalogue()
    const updatedAt = '2026-07-29T14:00:00.000Z'
    const getScopedRecordFresh = jest.fn(async () => ({ value: ['customers.deals.update'], updatedAt }))
    Object.assign(moduleConfigService, { getScopedRecordFresh })
    stored[TENANT_ID] = ['sales.orders.update']
    const body = await (await getCommandSettings(getRequest())).json()
    expect(body.canManage).toBe(true)
    expect(body.updatedAt).toBe(updatedAt)
    expect(body.items).toMatchObject([
      { commandId: 'sales.orders.update', enabled: false },
      { commandId: 'customers.deals.update', enabled: true },
    ])
    expect(getScopedRecordFresh).toHaveBeenCalledTimes(1)
    expect(getScopedRecordFresh).toHaveBeenCalledWith('workflows', 'update_entity_enabled_commands', { tenantId: TENANT_ID })
    expect(moduleConfigService.getValue).not.toHaveBeenCalled()
  })

  test('uses the inherited value until a tenant override exists and rejects a stale first save', async () => {
    registerCatalogue()
    const getScopedRecordFresh = jest.fn(async (_moduleId: string, _key: string, scope?: { tenantId: string }) =>
      scope ? null : { value: ['customers.deals.update'], updatedAt: '2026-07-29T14:00:00.000Z' })
    const apply = jest.fn()
    const current = { value: ['sales.orders.update'], updatedAt: '2026-07-29T14:05:00.000Z' }
    Object.assign(moduleConfigService, {
      getScopedRecordFresh,
      mutateScopedRecord: async (_module: string, _key: string, _scope: unknown, mutate: (row: typeof current) => Promise<unknown>) =>
        apply(await mutate(current)),
    })
    const body = await (await getCommandSettings(getRequest())).json()
    expect(body.updatedAt).toBe('1970-01-01T00:00:00.000Z')
    expect(body.items[1]).toMatchObject({ commandId: 'customers.deals.update', enabled: true })
    expect(moduleConfigService.getValue).not.toHaveBeenCalled()
    const request = putRequest({ enabledCommandIds: [] })
    request.headers.set('x-om-ext-optimistic-lock-expected-updated-at', body.updatedAt)
    const result = await putCommandSettings(request)
    expect(result.status).toBe(409)
    await expect(result.json()).resolves.toMatchObject({
      code: 'optimistic_lock_conflict', expectedUpdatedAt: body.updatedAt, currentUpdatedAt: current.updatedAt,
    })
    expect(apply).not.toHaveBeenCalled()
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('a tenant that never saved reads the grandfathered set and configured:false', async () => {
    registerCatalogue()

    const body = await (await getCommandSettings(getRequest())).json()

    expect(body.configured).toBe(false)
    expect(body.items).toEqual([
      expect.objectContaining({ commandId: 'sales.orders.update', enabled: true, defaultEnabled: true }),
      expect.objectContaining({ commandId: 'customers.deals.update', enabled: false, defaultEnabled: false }),
    ])
  })

  test('reads the tenant from the authenticated context', async () => {
    registerCatalogue()

    await getCommandSettings(getRequest())

    expect(moduleConfigService.getValue).toHaveBeenCalledWith(
      'workflows',
      'update_entity_enabled_commands',
      expect.objectContaining({ scope: { tenantId: TENANT_ID } }),
    )
  })

  test('returns 401 without a tenant', async () => {
    getAuthFromRequest.mockResolvedValue(null)
    expect((await getCommandSettings(getRequest())).status).toBe(401)
  })
})

describe('PUT /api/workflows/command-settings', () => {
  test('preserves inherited commands from an unloaded module on the first atomic tenant save', async () => {
    registerCatalogue()
    const getScopedRecordFresh = jest.fn(async () => ({
      value: ['sales.orders.update', 'wms.stock.update'], updatedAt: '2026-07-29T14:00:00.000Z',
    }))
    const write = jest.fn()
    Object.assign(moduleConfigService, {
      getScopedRecordFresh,
      mutateScopedRecord: async (_module: string, _key: string, _scope: unknown, mutate: (row: null) => Promise<{ value: string[] }>) => {
        const decision = await mutate(null)
        write(decision)
        return { after: { value: decision.value, updatedAt: '2026-07-29T14:05:00.000Z' } }
      },
    })
    const request = putRequest({ enabledCommandIds: ['customers.deals.update'] })
    request.headers.set('x-om-ext-optimistic-lock-expected-updated-at', '1970-01-01T00:00:00.000Z')
    const result = await putCommandSettings(request)
    expect(result.status).toBe(200)
    expect(getScopedRecordFresh).toHaveBeenCalledWith('workflows', 'update_entity_enabled_commands')
    expect(write).toHaveBeenCalledWith({ action: 'write', value: ['customers.deals.update', 'wms.stock.update'] })
    expect(moduleConfigService.getValue).not.toHaveBeenCalled()
  })

  test('round-trips two tenant saves and rejects a stale version with the original getRecord service', async () => {
    registerCatalogue()
    let record: { source: string; tenantId: string | null; value: unknown; updatedAt: string } = {
      source: 'instance', tenantId: null, value: ['sales.orders.update'], updatedAt: '2026-07-29T13:00:00.000Z',
    }
    const getRecord = jest.fn(async () => record)
    Object.assign(moduleConfigService, { getRecord })
    const versions = ['2026-07-29T14:00:00.000Z', '2026-07-29T14:05:00.000Z']
    let writes = 0
    moduleConfigService.setValue.mockImplementation(async (_module, _key, value) => {
      record = { source: 'tenant', tenantId: TENANT_ID, value, updatedAt: versions[writes++] }
      return record
    })
    const initial = await (await getCommandSettings(getRequest())).json()
    expect(initial.updatedAt).toBe('1970-01-01T00:00:00.000Z')
    let token = initial.updatedAt
    for (const version of versions) {
      const request = putRequest({ enabledCommandIds: ['customers.deals.update'] })
      request.headers.set('x-om-ext-optimistic-lock-expected-updated-at', token)
      const result = await putCommandSettings(request)
      expect(result.status).toBe(200)
      token = (await result.json()).updatedAt
      expect(token).toBe(version)
      expect((await (await getCommandSettings(getRequest())).json()).updatedAt).toBe(version)
    }
    const stale = putRequest({ enabledCommandIds: [] })
    stale.headers.set('x-om-ext-optimistic-lock-expected-updated-at', versions[0])
    expect((await putCommandSettings(stale)).status).toBe(409)
    expect(getRecord).toHaveBeenCalledWith('workflows', 'update_entity_enabled_commands', { tenantId: TENANT_ID })
    expect(moduleConfigService.getValue).not.toHaveBeenCalled()
    expect(moduleConfigService.setValue).toHaveBeenCalledTimes(2)
  })

  test('does not advertise an unreadable timestamp from a getValue/setValue-only override', async () => {
    registerCatalogue()
    moduleConfigService.setValue.mockImplementation(async (_module, _key, value) => {
      stored[TENANT_ID] = value
      return { value, source: 'tenant', tenantId: TENANT_ID, updatedAt: '2026-07-29T14:00:00.000Z' }
    })
    let token = (await (await getCommandSettings(getRequest())).json()).updatedAt
    for (const enabledCommandIds of [['sales.orders.update'], ['customers.deals.update']]) {
      const request = putRequest({ enabledCommandIds })
      request.headers.set('x-om-ext-optimistic-lock-expected-updated-at', token ?? '1970-01-01T00:00:00.000Z')
      const result = await putCommandSettings(request)
      expect(result.status).toBe(200)
      token = (await result.json()).updatedAt
      expect(token).toBeUndefined()
      expect(stored[TENANT_ID]).toEqual(enabledCommandIds)
    }
    expect(moduleConfigService.setValue).toHaveBeenCalledTimes(2)
  })

  test('ignores a mismatched tenant record and refuses to use it for an update', async () => {
    registerCatalogue()
    Object.assign(moduleConfigService, { getRecord: async () => ({
      source: 'tenant', tenantId: OTHER_TENANT_ID, value: ['customers.deals.update'], updatedAt: '2026-07-29T14:00:00.000Z',
    }) })
    const result = await (await getCommandSettings(getRequest())).json()
    expect(result.updatedAt).toBeUndefined()
    expect(result.configured).toBe(false)
    expect((await putCommandSettings(putRequest({ enabledCommandIds: [] }))).status).toBe(503)
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('sends the version committed by the atomic write and preserves unavailable commands', async () => {
    registerCatalogue()
    const before = { value: ['wms.stock.update'], updatedAt: '2026-07-29T14:00:00.000Z' }
    const updatedAt = '2026-07-29T14:05:00.000Z'
    const write = jest.fn()
    Object.assign(moduleConfigService, {
      mutateScopedRecord: async (_module: string, _key: string, _scope: unknown, mutate: (row: typeof before) => Promise<{ value: string[] }>) => {
        const decision = await mutate(before)
        write(decision)
        return { after: { value: decision.value, updatedAt } }
      },
    })
    const request = putRequest({ enabledCommandIds: ['customers.deals.update'] })
    request.headers.set('x-om-ext-optimistic-lock-expected-updated-at', before.updatedAt)
    const result = await putCommandSettings(request)
    expect(result.status).toBe(200)
    await expect(result.json()).resolves.toMatchObject({ ok: true, updatedAt })
    expect(write).toHaveBeenCalledWith({ action: 'write', value: ['customers.deals.update', 'wms.stock.update'] })
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('ticking a candidate persists it against the authenticated tenant only', async () => {
    registerCatalogue()

    const response = await putCommandSettings(putRequest({ enabledCommandIds: ['customers.deals.update'] }))
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.ok).toBe(true)
    expect(moduleConfigService.setValue).toHaveBeenCalledWith(
      'workflows',
      'update_entity_enabled_commands',
      ['customers.deals.update'],
      { tenantId: TENANT_ID },
    )
    expect(stored[OTHER_TENANT_ID]).toBeUndefined()
  })

  test('another tenant reading afterwards is unaffected', async () => {
    registerCatalogue()
    await putCommandSettings(putRequest({ enabledCommandIds: ['customers.deals.update'] }))

    getAuthFromRequest.mockResolvedValue({ tenantId: OTHER_TENANT_ID, sub: 'user-2' })
    const body = await (await getCommandSettings(getRequest())).json()

    expect(body.configured).toBe(false)
    expect(body.items).toEqual([
      expect.objectContaining({ commandId: 'sales.orders.update', enabled: true }),
      expect.objectContaining({ commandId: 'customers.deals.update', enabled: false }),
    ])
  })

  test('an id outside the catalogue is refused and nothing is written', async () => {
    registerCatalogue()

    const response = await putCommandSettings(putRequest({ enabledCommandIds: ['auth.users.delete'] }))
    const body = await response.json()

    expect(response.status).toBe(400)
    expect(body.code).toBe('WORKFLOW_COMMAND_NOT_IN_CATALOGUE')
    expect(body.commandIds).toEqual(['auth.users.delete'])
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })

  test('a save keeps a stored id whose declaring module is absent from this process', async () => {
    registerCatalogue()
    stored[TENANT_ID] = ['wms.stock.update']

    await putCommandSettings(putRequest({ enabledCommandIds: ['customers.deals.update'] }))

    expect(moduleConfigService.setValue).toHaveBeenCalledWith(
      'workflows',
      'update_entity_enabled_commands',
      ['customers.deals.update', 'wms.stock.update'],
      { tenantId: TENANT_ID },
    )
  })

  test('an empty submission is a real answer and turns the grandfathered command off', async () => {
    registerCatalogue()

    const body = await (await putCommandSettings(putRequest({ enabledCommandIds: [] }))).json()

    expect(stored[TENANT_ID]).toEqual([])
    expect(body.items).toEqual([
      expect.objectContaining({ commandId: 'sales.orders.update', enabled: false }),
      expect.objectContaining({ commandId: 'customers.deals.update', enabled: false }),
    ])
  })

  test('rejects a malformed body', async () => {
    registerCatalogue()
    expect((await putCommandSettings(putRequest({ enabledCommandIds: 'all' }))).status).toBe(400)
  })

  test('returns 401 without a tenant', async () => {
    getAuthFromRequest.mockResolvedValue(null)
    expect((await putCommandSettings(putRequest({ enabledCommandIds: [] }))).status).toBe(401)
  })
})
