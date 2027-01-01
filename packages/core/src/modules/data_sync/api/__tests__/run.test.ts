/** @jest-environment node */

import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockGetIntegration = jest.fn()
const mockGetDataSyncAdapter = jest.fn()
const mockStartDataSyncRun = jest.fn()

const mockSyncRunService = {
  findRunningOverlap: jest.fn(),
  resolveCursor: jest.fn(),
  resolveResumeCursor: jest.fn(),
}

const mockProgressService = {}

const mockIntegrationStateService = {
  isEnabled: jest.fn(),
}

const mockCrudMutationGuardService = {
  validateMutation: jest.fn(),
  afterMutationSuccess: jest.fn(),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(() => mockCreateRequestContainer()),
}))

jest.mock('@open-mercato/shared/lib/http/readJsonSafe', () => ({
  readJsonSafe: jest.fn((request: Request) => request.json()),
}))

jest.mock('@open-mercato/shared/modules/integrations/types', () => ({
  getIntegration: jest.fn((id: string) => mockGetIntegration(id)),
}))

jest.mock('../../lib/adapter-registry', () => ({
  getDataSyncAdapter: jest.fn((providerKey: string) => mockGetDataSyncAdapter(providerKey)),
}))

jest.mock('../../lib/start-run', () => ({
  startDataSyncRun: jest.fn((input) => mockStartDataSyncRun(input)),
}))

type RouteModule = typeof import('../run')
let postHandler: RouteModule['POST']

beforeAll(async () => {
  const routeModule = await import('../run')
  postHandler = routeModule.POST
})

describe('data_sync run route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    })
    mockCreateRequestContainer.mockResolvedValue({
      resolve: (token: string) => {
        if (token === 'dataSyncRunService') return mockSyncRunService
        if (token === 'progressService') return mockProgressService
        if (token === 'integrationStateService') return mockIntegrationStateService
        if (token === 'crudMutationGuardService') return mockCrudMutationGuardService
        throw new Error(`Unexpected token: ${token}`)
      },
    })
    mockCrudMutationGuardService.validateMutation.mockResolvedValue({ ok: true, shouldRunAfterSuccess: true, metadata: null })
    mockCrudMutationGuardService.afterMutationSuccess.mockResolvedValue(undefined)
    mockGetIntegration.mockReturnValue({
      id: 'sync_excel',
      providerKey: 'excel',
    })
    mockGetDataSyncAdapter.mockReturnValue({
      providerKey: 'excel',
      runMode: 'generic',
      direction: 'import',
      supportedEntities: ['customers.person'],
      streamImport: jest.fn(),
    })
    mockIntegrationStateService.isEnabled.mockResolvedValue(true)
    mockSyncRunService.findRunningOverlap.mockResolvedValue(null)
    mockSyncRunService.resolveCursor.mockResolvedValue(null)
    mockSyncRunService.resolveResumeCursor.mockResolvedValue(null)
    mockStartDataSyncRun.mockResolvedValue({
      run: { id: '11111111-1111-4111-8111-111111111111' },
      progressJob: { id: '22222222-2222-4222-8222-222222222222' },
    })
  })

  it('returns a controlled 422 for provider-managed adapters', async () => {
    mockGetDataSyncAdapter.mockReturnValueOnce({
      providerKey: 'excel',
      runMode: 'provider',
      direction: 'import',
      supportedEntities: ['customers.person'],
      streamImport: jest.fn(),
    })

    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'sync_excel',
        entityType: 'customers.person',
        direction: 'import',
      }),
    }))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({
      error: 'This integration must be started from its provider-specific import flow.',
      settingsPath: '/backend/integrations/sync_excel',
    })
    expect(mockStartDataSyncRun).not.toHaveBeenCalled()
  })

  it.each([
    { direction: 'import', streamExport: jest.fn() },
    { direction: 'bidirectional', streamImport: jest.fn() },
  ])('refuses export when the direction or stream method is unsupported', async (adapter) => {
    mockGetDataSyncAdapter.mockReturnValueOnce({ ...adapter, supportedEntities: ['customers.person'] })
    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({ integrationId: 'generic_sync', entityType: 'customers.person', direction: 'export' }),
    }))
    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({ code: 'unsupportedDirection' })
    expect(mockStartDataSyncRun).not.toHaveBeenCalled()
  })

  it('does not accept a provider input snapshot from an operator', async () => {
    mockGetDataSyncAdapter.mockReturnValueOnce({
      direction: 'import', streamImport: jest.fn(), supportedEntities: ['customers.person'],
      runParameters: [{ key: '__omRunInput', type: 'string', label: 'Saved input' }],
    })
    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync', entityType: 'customers.person', direction: 'import',
        parameters: { __omRunInput: 'operator-supplied' },
      }),
    }))
    expect(response.status).toBe(201)
    expect(mockStartDataSyncRun.mock.calls[0][0].input.parameters).toBeNull()
  })

  it('starts generic adapters normally', async () => {
    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync',
        entityType: 'customers.person',
        direction: 'import',
        batchSize: 10,
      }),
    }))

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toEqual({
      id: '11111111-1111-4111-8111-111111111111',
      progressJobId: '22222222-2222-4222-8222-222222222222',
    })
    expect(mockStartDataSyncRun).toHaveBeenCalled()
    expect(mockCrudMutationGuardService.validateMutation).toHaveBeenCalledWith(expect.objectContaining({
      resourceKind: 'data_sync.run',
      operation: 'custom',
    }))
    expect(mockCrudMutationGuardService.afterMutationSuccess).toHaveBeenCalledWith(expect.objectContaining({
      resourceKind: 'data_sync.run',
      resourceId: '11111111-1111-4111-8111-111111111111',
    }))
  })

  it('starts an incremental run from the shared cursor row by default', async () => {
    await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync',
        entityType: 'customers.person',
        direction: 'import',
      }),
    }))

    expect(mockSyncRunService.resolveCursor).not.toHaveBeenCalled()
    expect(mockSyncRunService.resolveResumeCursor).not.toHaveBeenCalled()
    expect(mockStartDataSyncRun).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({ cursor: null, resolveCursorOnAdmission: 'shared' }),
    }))
  })

  it('resumes from the most recent unfinished run when the adapter opted out of the shared cursor row', async () => {
    mockGetDataSyncAdapter.mockReturnValueOnce({
      providerKey: 'excel',
      runMode: 'generic',
      direction: 'import',
      supportedEntities: ['customers.person'],
      streamImport: jest.fn(),
      persistsSharedCursor: (entityType: string) => entityType !== 'customers.person',
    })

    await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync',
        entityType: 'customers.person',
        direction: 'import',
      }),
    }))

    expect(mockSyncRunService.resolveCursor).not.toHaveBeenCalled()
    expect(mockSyncRunService.resolveResumeCursor).not.toHaveBeenCalled()
    expect(mockStartDataSyncRun).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({ cursor: null, resolveCursorOnAdmission: 'resume' }),
    }))
  })

  it('still starts a full run from a null cursor when fullSync is requested', async () => {
    mockGetDataSyncAdapter.mockReturnValueOnce({
      providerKey: 'excel',
      runMode: 'generic',
      direction: 'import',
      supportedEntities: ['customers.person'],
      streamImport: jest.fn(),
      persistsSharedCursor: () => false,
    })

    await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync',
        entityType: 'customers.person',
        direction: 'import',
        fullSync: true,
      }),
    }))

    expect(mockSyncRunService.resolveCursor).not.toHaveBeenCalled()
    expect(mockSyncRunService.resolveResumeCursor).not.toHaveBeenCalled()
    expect(mockStartDataSyncRun).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({ cursor: null }),
    }))
    expect(mockStartDataSyncRun.mock.calls[0][0].input.resolveCursorOnAdmission).toBeUndefined()
  })

  // `supportsStartControl` governs what the dashboard offers, never what the
  // API accepts: an API client, a script, or a stale browser tab may still post
  // the field and must get the documented behaviour.
  it('honours fullSync even when the adapter declares the control inapplicable', async () => {
    mockSyncRunService.resolveCursor.mockResolvedValue('shared-cursor')
    mockGetDataSyncAdapter.mockReturnValueOnce({
      providerKey: 'excel',
      runMode: 'generic',
      direction: 'import',
      supportedEntities: ['customers.person'],
      streamImport: jest.fn(),
      supportsStartControl: () => false,
    })

    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync',
        entityType: 'customers.person',
        direction: 'import',
        fullSync: true,
        batchSize: 25,
      }),
    }))

    expect(response.status).toBe(201)
    expect(mockSyncRunService.resolveCursor).not.toHaveBeenCalled()
    expect(mockStartDataSyncRun).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({ cursor: null, batchSize: 25 }),
    }))
  })

  // The route must not substitute a page size of its own: only an undefined one
  // reaches `startDataSyncRun`'s resolution of the adapter's declared default.
  it('forwards no page size when the request names none', async () => {
    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync',
        entityType: 'customers.person',
        direction: 'import',
      }),
    }))

    expect(response.status).toBe(201)
    expect(mockStartDataSyncRun).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({ batchSize: undefined }),
    }))
  })

  it('normalizes declared run parameters and forwards them to the run', async () => {
    mockGetDataSyncAdapter.mockReturnValueOnce({
      providerKey: 'excel',
      runMode: 'generic',
      direction: 'import',
      supportedEntities: ['customers.person'],
      streamImport: jest.fn(),
      runParameters: [
        { key: 'dryRun', label: 'Dry run', type: 'boolean', defaultValue: false },
        { key: 'startId', label: 'Start id', type: 'number', min: 0 },
      ],
    })

    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync',
        entityType: 'customers.person',
        direction: 'import',
        parameters: { dryRun: 'true', startId: '42' },
      }),
    }))

    expect(response.status).toBe(201)
    expect(mockStartDataSyncRun).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({
        parameters: { dryRun: true, startId: 42 },
      }),
    }))
  })

  it('rejects invalid run parameters with a 422', async () => {
    mockGetDataSyncAdapter.mockReturnValueOnce({
      providerKey: 'excel',
      runMode: 'generic',
      direction: 'import',
      supportedEntities: ['customers.person'],
      streamImport: jest.fn(),
      runParameters: [
        { key: 'startId', label: 'Start id', type: 'number', min: 0 },
      ],
    })

    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync',
        entityType: 'customers.person',
        direction: 'import',
        parameters: { startId: '-5' },
      }),
    }))

    expect(response.status).toBe(422)
    const body = await response.json()
    expect(body.error).toBe('Invalid run parameters')
    expect(mockStartDataSyncRun).not.toHaveBeenCalled()
  })

  afterEach(() => registerMutationGuards([]))

  it('runs create-only guards before starting a new sync run', async () => {
    registerMutationGuards([{
      moduleId: 'data_sync',
      guards: [{
        id: 'data_sync.test-create',
        targetEntity: 'data_sync.run',
        operations: ['create'],
        validate: async () => ({ ok: false, status: 423 }),
      }],
    }])
    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({ integrationId: 'generic_sync', entityType: 'customers.person', direction: 'import' }),
    }))
    expect(response.status).toBe(423)
    expect(mockStartDataSyncRun).not.toHaveBeenCalled()
    expect(mockCrudMutationGuardService.validateMutation).toHaveBeenCalledWith(expect.objectContaining({ operation: 'custom' }))
  })

  it('short-circuits the run when the mutation guard blocks it', async () => {
    mockCrudMutationGuardService.validateMutation.mockResolvedValueOnce({
      ok: false,
      status: 403,
      body: { error: 'Blocked by guard' },
    })

    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync',
        entityType: 'customers.person',
        direction: 'import',
      }),
    }))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Blocked by guard' })
    expect(mockStartDataSyncRun).not.toHaveBeenCalled()
    expect(mockCrudMutationGuardService.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('does not run the after-success hook when the guard opts out', async () => {
    mockCrudMutationGuardService.validateMutation.mockResolvedValueOnce({
      ok: true,
      shouldRunAfterSuccess: false,
      metadata: null,
    })

    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync',
        entityType: 'customers.person',
        direction: 'import',
      }),
    }))

    expect(response.status).toBe(201)
    expect(mockStartDataSyncRun).toHaveBeenCalled()
    expect(mockCrudMutationGuardService.afterMutationSuccess).not.toHaveBeenCalled()
  })

  it('does not leak the error message or stack in the 500 response (CWE-209)', async () => {
    const internalDetail = '/srv/app/internal at customers_pkey; connection tenant_secret'
    mockStartDataSyncRun.mockRejectedValueOnce(new Error(internalDetail))

    const response = await postHandler(new Request('http://localhost/api/data_sync/run', {
      method: 'POST',
      body: JSON.stringify({
        integrationId: 'generic_sync',
        entityType: 'customers.person',
        direction: 'import',
      }),
    }))

    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body).toEqual({ error: 'Failed to start data sync run.' })
    expect(JSON.stringify(body)).not.toContain(internalDetail)
  })
})
