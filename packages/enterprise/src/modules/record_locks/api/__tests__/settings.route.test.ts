import { GET, POST } from '@open-mercato/enterprise/modules/record_locks/api/settings/route'
import { resolveRecordLocksApiContext } from '@open-mercato/enterprise/modules/record_locks/api/utils'

jest.mock('@open-mercato/enterprise/modules/record_locks/api/utils', () => ({
  resolveRecordLocksApiContext: jest.fn(),
}))

function makeRequest(body: unknown) {
  return new Request('http://localhost/api/record_locks/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

<<<<<<< HEAD
=======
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
    recordLockService: { saveSettingsRecord },
  } as unknown as Awaited<ReturnType<typeof resolveRecordLocksApiContext>>)
  return { saveSettingsRecord, persist }
}

>>>>>>> 6129772e7a (fix(auth): require all-organization access for tenant-wide settings writes (#13902) (#14303))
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

    ;(resolveRecordLocksApiContext as jest.Mock).mockResolvedValue({
      recordLockService: {
        getSettings: jest.fn().mockResolvedValue(settings),
      },
    })

    const response = await GET(new Request('http://localhost/api/record_locks/settings'))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({ settings })
  })

  test('POST returns 400 when payload is invalid', async () => {
    ;(resolveRecordLocksApiContext as jest.Mock).mockResolvedValue({
      recordLockService: { saveSettings: jest.fn() },
    })

    const response = await POST(makeRequest({ enabled: 'yes' }))
    expect(response.status).toBe(400)
  })

  test('POST saves and returns settings', async () => {
    const settings = {
      enabled: true,
      strategy: 'pessimistic',
      timeoutSeconds: 600,
      heartbeatSeconds: 30,
      enabledResources: ['sales.quote'],
      allowForceUnlock: true,
      allowIncomingOverride: true,
      notifyOnConflict: true,
    }

    const saveSettings = jest.fn().mockResolvedValue(settings)
    ;(resolveRecordLocksApiContext as jest.Mock).mockResolvedValue({
      recordLockService: { saveSettings },
    })

    const response = await POST(makeRequest(settings))
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toEqual({ settings })
    expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      enabled: true,
      strategy: 'pessimistic',
      timeoutSeconds: 600,
      heartbeatSeconds: 30,
      enabledResources: ['sales.quote'],
      allowForceUnlock: true,
      notifyOnConflict: true,
<<<<<<< HEAD
    }))
=======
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
>>>>>>> 6129772e7a (fix(auth): require all-organization access for tenant-wide settings writes (#13902) (#14303))
  })
})
