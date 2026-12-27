import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { createCacheService } from '@open-mercato/cache'
import { ModuleConfig } from '@open-mercato/core/modules/configs/data/entities'
import { register } from '@open-mercato/core/modules/configs/di'
import type { ModuleConfigService } from '@open-mercato/core/modules/configs/lib/module-config-service'
import { GET, POST } from '@open-mercato/enterprise/modules/record_locks/api/settings/route'
import { resolveRecordLocksApiContext } from '@open-mercato/enterprise/modules/record_locks/api/utils'
import { DEFAULT_RECORD_LOCK_SETTINGS } from '../../lib/config'
import { RecordLockService } from '../../lib/recordLockService'
import { setup } from '../../setup'

jest.mock('@open-mercato/enterprise/modules/record_locks/api/utils', () => ({
  resolveRecordLocksApiContext: jest.fn(),
}))

const TENANT_ID = '60000000-0000-4000-8000-000000000001'

const STORED_AT = '2026-11-20T10:00:00.000Z'
const SAVED_AT = '2026-11-20T10:05:00.000Z'
const LOCK_HEADER = 'x-om-ext-optimistic-lock-expected-updated-at'

function makeRequest(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/record_locks/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

const VALID_SETTINGS = {
  enabled: true,
  strategy: 'pessimistic',
  timeoutSeconds: 600,
  heartbeatSeconds: 30,
  enabledResources: ['sales.quote'],
  allowForceUnlock: true,
  allowIncomingOverride: true,
  notifyOnConflict: true,
}

type AssertCurrent = (currentUpdatedAt: string | null) => void

function mockService(currentUpdatedAt: string | null) {
  const persist = jest.fn()
  const saveSettingsRecord = jest.fn(async (
    input: unknown,
    _tenantId: string,
    options?: { assertCurrent?: AssertCurrent },
  ) => {
    options?.assertCurrent?.(currentUpdatedAt)
    persist(input)
    return { settings: VALID_SETTINGS, updatedAt: SAVED_AT }
  })
  jest.mocked(resolveRecordLocksApiContext).mockResolvedValue({
    auth: { sub: 'user-1', tenantId: TENANT_ID },
    container: {
      resolve: (name: string) => {
        if (name === 'rbacService') {
          return { resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }) }
        }
        throw new Error(`[internal] unexpected DI token ${name}`)
      },
    },
    recordLockService: { saveSettingsRecord, getSettingsRecord: async () => ({ settings: VALID_SETTINGS, updatedAt: currentUpdatedAt }) },
  } as unknown as Awaited<ReturnType<typeof resolveRecordLocksApiContext>>)
  return { saveSettingsRecord, persist }
}

describe('record_locks settings route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('GET returns current settings', async () => {
    const settings = {
      enabled: false,
      strategy: 'optimistic',
      timeoutSeconds: 300,
      heartbeatSeconds: 30,
      enabledResources: [],
      allowForceUnlock: true,
      allowIncomingOverride: true,
      notifyOnConflict: true,
    }

    const getSettingsRecord = jest.fn().mockResolvedValue({ settings, updatedAt: STORED_AT })
    jest.mocked(resolveRecordLocksApiContext).mockResolvedValue({
      auth: { tenantId: TENANT_ID },
      recordLockService: { getSettingsRecord },
    } as unknown as Awaited<ReturnType<typeof resolveRecordLocksApiContext>>)

    const response = await GET(new Request('http://localhost/api/record_locks/settings'))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({ settings, updatedAt: STORED_AT })
    expect(getSettingsRecord).toHaveBeenCalledWith(TENANT_ID)
  })

  test('POST returns 400 when payload is invalid', async () => {
    ;(resolveRecordLocksApiContext as jest.Mock).mockResolvedValue({
      recordLockService: { saveSettingsRecord: jest.fn() },
    })

    const response = await POST(makeRequest({ enabled: 'yes' }))
    expect(response.status).toBe(400)
  })

  test.each(['', '{"strategy":', 'null'])('rejects unreadable settings %p without resetting a versioned policy', async (body) => {
    const { saveSettingsRecord } = mockService(STORED_AT)
    const request = new Request('http://localhost/api/record_locks/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', [LOCK_HEADER]: STORED_AT },
      body,
    })
    expect((await POST(request)).status).toBe(400)
    expect(saveSettingsRecord).not.toHaveBeenCalled()
    const current = await GET(new Request(request.url))
    expect(await current.json()).toEqual({ settings: VALID_SETTINGS, updatedAt: STORED_AT })
  })

  test('POST saves and returns settings with the new version', async () => {
    const { saveSettingsRecord } = mockService(STORED_AT)

    const response = await POST(makeRequest(VALID_SETTINGS))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({ settings: VALID_SETTINGS, updatedAt: SAVED_AT })
    expect(saveSettingsRecord).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true,
      strategy: 'pessimistic',
      timeoutSeconds: 600,
      heartbeatSeconds: 30,
      enabledResources: ['sales.quote'],
      allowForceUnlock: true,
      notifyOnConflict: true,
    }), TENANT_ID, { assertCurrent: expect.any(Function) })
  })

  test('POST saves when the expected version matches the stored settings', async () => {
    const { persist } = mockService(STORED_AT)

    const response = await POST(makeRequest(VALID_SETTINGS, { [LOCK_HEADER]: STORED_AT }))
    expect(response.status).toBe(200)
    expect(persist).toHaveBeenCalledTimes(1)
  })

  test('POST refuses a stale save with 409 and keeps the stored settings', async () => {
    const staleAt = '2026-11-20T09:00:00.000Z'
    const { persist } = mockService(STORED_AT)

    const response = await POST(makeRequest(VALID_SETTINGS, { [LOCK_HEADER]: staleAt }))
    expect(response.status).toBe(409)
    const body = await response.json()
    expect(body).toEqual({
      error: 'record_modified',
      code: 'optimistic_lock_conflict',
      currentUpdatedAt: STORED_AT,
      expectedUpdatedAt: staleAt,
    })
    expect(persist).not.toHaveBeenCalled()
  })

  test('GET exposes repaired legacy settings after tenant setup and POST customizations survive a rerun', async () => {
    const row = Object.assign(new ModuleConfig(), {
      moduleId: 'record_locks',
      name: 'settings',
      tenantId: null,
      organizationId: null,
      valueJson: { timeoutSeconds: 450, enabledResources: ['', '   '] },
      updatedAt: new Date(STORED_AT),
    })
    const rows = new Map<string | null, ModuleConfig>([[null, row]])
    const findOne = jest.fn(async (_entity: typeof ModuleConfig, where: { tenantId: string | null }) =>
      rows.get(where.tenantId) ?? null,
    )
    const flush = jest.fn(async () => {})
    const em = {
      findOne,
      flush,
      getContext: () => em,
      getRepository: () => ({
        findOne: (where: Parameters<typeof findOne>[1]) => findOne(ModuleConfig, where),
      }),
      execute: jest.fn(async () => []),
      create: (_entity: typeof ModuleConfig, data: Partial<ModuleConfig>) => Object.assign(new ModuleConfig(), data),
      persist: (entity: ModuleConfig) => rows.set(entity.tenantId ?? null, entity),
      getTransactionContext: () => undefined,
      isInTransaction: () => false,
      transactional: async (run: (manager: EntityManager) => Promise<void>) => run(em as unknown as EntityManager),
    } as unknown as EntityManager
    const container = createContainer()
    container.register({
      em: asValue(em),
      cache: asValue(createCacheService({ strategy: 'memory' })),
    })
    register(container)

    const configService = container.resolve<ModuleConfigService>('moduleConfigService')
    const recordLockService = new RecordLockService({ em, moduleConfigService: configService })
    container.register({
      rbacService: asValue({
        resolveFeatureOrganizationAccess: async () => ({ unrestricted: true, filterOrganizationIds: () => [] }),
      }),
    })
    const context = {
      auth: { sub: 'user-1', tenantId: TENANT_ID },
      container,
      recordLockService,
    } as unknown as Awaited<ReturnType<typeof resolveRecordLocksApiContext>>
    jest.mocked(resolveRecordLocksApiContext).mockResolvedValue(context)
    const scope = { em, container, tenantId: TENANT_ID, organizationId: 'org-1' }
    const request = new Request('http://localhost/api/record_locks/settings')

    try {
      expect(await configService.getValue('record_locks', 'settings')).toEqual(row.valueJson)
      await setup.onTenantCreated?.(scope)
      const repaired = await GET(request)
      expect(repaired.status).toBe(200)
      expect(await repaired.json()).toEqual({
        settings: { ...DEFAULT_RECORD_LOCK_SETTINGS, timeoutSeconds: 450 },
        updatedAt: STORED_AT,
      })

      const custom = { ...DEFAULT_RECORD_LOCK_SETTINGS, enabledResources: ['customers.*'], timeoutSeconds: 600 }
      const posted = await POST(makeRequest(custom))
      expect(posted.status).toBe(200)
      const saved = await posted.json()
      expect(saved).toEqual({ settings: custom, updatedAt: expect.any(String) })
      expect(rows.get(TENANT_ID)?.valueJson).toEqual(custom)
      expect(row.valueJson).toEqual({ timeoutSeconds: 450, enabledResources: DEFAULT_RECORD_LOCK_SETTINGS.enabledResources })

      flush.mockClear()
      await setup.onTenantCreated?.(scope)
      expect(flush).not.toHaveBeenCalled()
      expect(await (await GET(request)).json()).toEqual(saved)
    } finally {
      await container.dispose()
    }
  })
})
