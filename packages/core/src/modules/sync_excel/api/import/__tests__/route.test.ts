/** @jest-environment node */
import { createFallbackTranslator } from '@open-mercato/shared/lib/i18n/translate'
import english from '../../../i18n/en.json'
import polish from '../../../i18n/pl.json'

let mockLocale: 'en' | 'pl' = 'en'
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: createFallbackTranslator(mockLocale === 'pl' ? polish : english) }),
}))

import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { SyncRunOverlapError } from '@open-mercato/core/modules/data_sync/lib/sync-run-service'

const mockGetAuthFromRequest = jest.fn()
const mockReadJsonSafe = jest.fn()
const mockStartDataSyncRun = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockResolveSyncExcelConcreteScope = jest.fn()

const mockUpload = {
  id: '11111111-1111-4111-8111-111111111111',
  attachmentId: '66666666-6666-4666-8666-666666666666',
  filename: 'Leads.csv',
  entityType: 'customers.person',
  headers: ['Record Id', 'First Name', 'Last Name', 'Unused'] as string[],
  status: 'uploaded',
  syncRunId: null as string | null,
}

const mockExistingMapping = {
  mapping: {},
}

const transactionEvents: string[] = []
const mockInvalidateCredentialsMap = jest.fn(async () => {
  transactionEvents.push('invalidate')
})

const mockEm = {
  findOne: jest.fn(),
  create: jest.fn((Entity: unknown, data: Record<string, unknown>) => ({ __entity: Entity, ...data })),
  persist: jest.fn(),
  flush: jest.fn(async () => undefined),
  transactional: jest.fn(async (work: (tx: unknown) => unknown) => {
    transactionEvents.push('begin')
    try {
      const result = await work(mockEm)
      await mockEm.flush()
      transactionEvents.push('commit')
      return result
    } catch (error) {
      transactionEvents.push('rollback')
      throw error
    }
  }),
}

const mockSyncRunService = {
  findRunningOverlap: jest.fn(async () => null),
}

const mockProgressService = {}
const mockAttachmentService = { describeScoped: jest.fn() }

const mockCredentialsService = {
  save: jest.fn(async (
    _integrationId: string,
    _credentials: Record<string, unknown>,
    _scope: Record<string, unknown>,
    options?: { deferAfterCommit?: (callback: () => void | Promise<void>) => void },
  ) => {
    options?.deferAfterCommit?.(mockInvalidateCredentialsMap)
  }),
}

const mockIntegrationStateService = {
  upsert: jest.fn(async () => undefined),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'dataSyncRunService') return mockSyncRunService
    if (token === 'progressService') return mockProgressService
    if (token === 'attachmentService') return mockAttachmentService
    if (token === 'integrationCredentialsService') return mockCredentialsService
    if (token === 'integrationStateService') return mockIntegrationStateService
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((request: Request) => mockGetAuthFromRequest(request)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/http/readJsonSafe', () => ({
  readJsonSafe: jest.fn((request: Request) => mockReadJsonSafe(request)),
}))

jest.mock('@open-mercato/core/modules/data_sync/lib/start-run', () => ({
  startDataSyncRun: jest.fn((params: unknown) => mockStartDataSyncRun(params)),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../../../lib/scope', () => ({
  resolveSyncExcelConcreteScope: jest.fn((params: unknown) => mockResolveSyncExcelConcreteScope(params)),
}))

const mockRunRouteMutationGuards = jest.fn()
const mockRunAfterSuccess = jest.fn(async () => undefined)

jest.mock('@open-mercato/shared/lib/crud/route-mutation-guard', () => ({
  runRouteMutationGuards: jest.fn((params: unknown) => mockRunRouteMutationGuards(params)),
}))

type RouteModule = typeof import('../route')
let postHandler: RouteModule['POST']

beforeAll(async () => {
  const routeModule = await import('../route')
  postHandler = routeModule.POST
})

describe('sync_excel import route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockLocale = 'en'
    transactionEvents.length = 0
    mockIntegrationStateService.upsert.mockResolvedValue(undefined)
    mockUpload.status = 'uploaded'
    mockUpload.syncRunId = null
    mockUpload.headers = ['Record Id', 'First Name', 'Last Name', 'Unused']
    mockAttachmentService.describeScoped.mockResolvedValue({ id: mockUpload.attachmentId })
    mockRunRouteMutationGuards.mockResolvedValue({ ok: true, runAfterSuccess: mockRunAfterSuccess })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: 'user-1',
      tenantId: '22222222-2222-4222-8222-222222222222',
      orgId: '33333333-3333-4333-8333-333333333333',
    })
    mockReadJsonSafe.mockResolvedValue({
      uploadId: mockUpload.id,
      entityType: 'customers.person',
      batchSize: 50,
      mapping: {
        entityType: 'customers.person',
        matchStrategy: 'externalId',
        matchField: 'person.externalId',
        fields: [
          { externalField: 'Record Id', localField: 'person.externalId', mappingKind: 'external_id' },
          { externalField: 'First Name', localField: 'person.firstName', mappingKind: 'core' },
          { externalField: 'Last Name', localField: 'person.lastName', mappingKind: 'core' },
        ],
        unmappedColumns: ['Unused'],
      },
    })
    mockResolveSyncExcelConcreteScope.mockResolvedValue({
      ok: true,
      scope: {
        organizationId: '33333333-3333-4333-8333-333333333333',
        tenantId: '22222222-2222-4222-8222-222222222222',
      },
    })
    mockFindOneWithDecryption.mockImplementation(async (_em: unknown, _entity: unknown, criteria: Record<string, unknown>) => {
      if (criteria?.id === mockUpload.id) return mockUpload
      if (criteria?.integrationId === 'sync_excel' && criteria?.entityType === 'customers.person') {
        return mockExistingMapping
      }
      return null
    })
    mockStartDataSyncRun.mockImplementation(async (params: {
      onAdmitted?: (tx: unknown, deferAfterCommit: (cb: () => void | Promise<void>) => void) => Promise<void>
    }) => {
      const deferred: Array<() => void | Promise<void>> = []
      await mockEm.transactional(async (tx) => {
        await params.onAdmitted?.(tx, (cb) => { deferred.push(cb) })
      })
      for (const cb of deferred) await cb()
      return {
        run: {
          id: '44444444-4444-4444-8444-444444444444',
          status: 'pending',
        },
        progressJob: {
          id: '55555555-5555-4555-8555-555555555555',
        },
      }
    })
  })

  it('returns 401 when auth is missing', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce(null)

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', { method: 'POST' }))

    expect(response.status).toBe(401)
  })

  it('refuses to queue an import when the linked attachment fails owner access', async () => {
    mockAttachmentService.describeScoped.mockRejectedValueOnce(new CrudHttpError(404, { error: 'Attachment not found' }))

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', { method: 'POST' }))

    expect(response.status).toBe(404)
    expect(mockAttachmentService.describeScoped).toHaveBeenCalledWith(expect.objectContaining({
      attachmentId: mockUpload.attachmentId,
      expectedOwner: { entityId: 'sync_excel:upload', recordId: mockUpload.id },
      expectedPartitionCode: 'privateAttachments',
      requirePrivatePartition: true,
      auth: expect.objectContaining({ sub: 'user-1' }),
    }))
    expect(mockStartDataSyncRun).not.toHaveBeenCalled()
  })

  it('starts the run and persists the mapping without overwriting a fast worker’s completed upload', async () => {
    const startRun = mockStartDataSyncRun.getMockImplementation()!
    mockStartDataSyncRun.mockImplementationOnce(async (params: unknown) => {
      const result = await startRun(params)
      mockUpload.syncRunId = result.run.id
      mockUpload.status = 'completed'
      return result
    })
    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    }))

    expect(response.status).toBe(201)
    await expect(response.json()).resolves.toMatchObject({
      runId: '44444444-4444-4444-8444-444444444444',
      progressJobId: '55555555-5555-4555-8555-555555555555',
      status: 'pending',
    })

    expect(mockExistingMapping.mapping).toMatchObject({
      entityType: 'customers.person',
      matchStrategy: 'externalId',
    })
    expect(mockCredentialsService.save).toHaveBeenCalledWith(
      'sync_excel',
      {},
      {
        organizationId: '33333333-3333-4333-8333-333333333333',
        tenantId: '22222222-2222-4222-8222-222222222222',
      },
      { deferAfterCommit: expect.any(Function) },
    )
    expect(mockIntegrationStateService.upsert).toHaveBeenCalledWith('sync_excel', { isEnabled: true }, {
      organizationId: '33333333-3333-4333-8333-333333333333',
      tenantId: '22222222-2222-4222-8222-222222222222',
    })
    expect(mockStartDataSyncRun).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({
        integrationId: 'sync_excel',
        entityType: 'customers.person',
        direction: 'import',
        batchSize: 50,
        cursor: expect.stringContaining(`"uploadId":"${mockUpload.id}"`),
      }),
    }))
    const admitted = mockStartDataSyncRun.mock.calls[0][0].input
    expect(admitted.parameters).toEqual({ __omRunInput: { initialCursor: admitted.cursor, mapping: mockExistingMapping.mapping } })
    expect(JSON.parse(admitted.cursor)).toEqual({
      uploadId: mockUpload.id,
      offset: 0,
    })
    expect(mockUpload.syncRunId).toBe('44444444-4444-4444-8444-444444444444')
    expect(mockUpload.status).toBe('completed')
    expect(mockEm.transactional).toHaveBeenCalledTimes(1)
    expect(mockEm.flush).toHaveBeenCalled()
    expect(mockInvalidateCredentialsMap).toHaveBeenCalledTimes(1)
    expect(transactionEvents.slice(0, 3)).toEqual(['begin', 'commit', 'invalidate'])
  })

  it('suppresses deferred encryption-map invalidation when the outer transaction rolls back', async () => {
    mockIntegrationStateService.upsert.mockRejectedValueOnce(new Error('state write failed'))

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    }))

    expect(response.status).toBe(500)
    expect(mockCredentialsService.save).toHaveBeenCalledWith(
      'sync_excel',
      {},
      expect.objectContaining({
        organizationId: '33333333-3333-4333-8333-333333333333',
        tenantId: '22222222-2222-4222-8222-222222222222',
      }),
      { deferAfterCommit: expect.any(Function) },
    )
    expect(transactionEvents).toEqual(['begin', 'rollback'])
    expect(mockInvalidateCredentialsMap).not.toHaveBeenCalled()
  })

  it('returns 409 and leaves shared mapping, credentials, integration state, and upload intact when admission refuses a competing import', async () => {
    const previousMapping = { entityType: 'customers.person', matchStrategy: 'externalId', fields: [{ externalField: 'Winner' }] }
    mockExistingMapping.mapping = previousMapping
    mockStartDataSyncRun.mockRejectedValueOnce(new SyncRunOverlapError())

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    }))

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toEqual({
      error: 'A sync_excel import is already in progress for this entity type.',
    })
    expect(mockExistingMapping.mapping).toBe(previousMapping)
    expect(mockCredentialsService.save).not.toHaveBeenCalled()
    expect(mockIntegrationStateService.upsert).not.toHaveBeenCalled()
    expect(mockInvalidateCredentialsMap).not.toHaveBeenCalled()
    expect(mockUpload.status).toBe('uploaded')
    expect(mockUpload.syncRunId).toBeNull()
    expect(mockRunAfterSuccess).not.toHaveBeenCalled()
  })

  it('returns 422 when All organizations is selected', async () => {
    mockResolveSyncExcelConcreteScope.mockResolvedValueOnce({
      ok: false,
      status: 422,
      error: 'Select a concrete organization before importing CSV.',
    })

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'om_selected_org=__all__',
      },
      body: JSON.stringify({ ok: true }),
    }))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toEqual({ error: 'Select a concrete organization before importing CSV.' })
  })

  it('leaves an omitted batch size for the shared start helper to resolve', async () => {
    const { batchSize: _batchSize, ...payload } = await mockReadJsonSafe()
    mockReadJsonSafe.mockResolvedValueOnce(payload)

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }))

    expect(response.status).toBe(201)
    expect(mockStartDataSyncRun).toHaveBeenCalledTimes(1)
    expect(mockStartDataSyncRun.mock.calls[0][0].input.batchSize).toBeUndefined()
  })

  it.each([1, 100, 250, 1000])('preserves an explicit batch size of %i', async (batchSize) => {
    const payload = { ...await mockReadJsonSafe(), batchSize }
    mockReadJsonSafe.mockResolvedValueOnce(payload)

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }))

    expect(response.status).toBe(201)
    expect(mockStartDataSyncRun.mock.calls[0][0].input.batchSize).toBe(batchSize)
  })

  it.each([0, 1001, 1.5])('rejects an invalid batch size of %s', async (batchSize) => {
    const payload = { ...await mockReadJsonSafe(), batchSize }
    mockReadJsonSafe.mockResolvedValueOnce(payload)

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }))

    expect(response.status).toBe(422)
    expect(mockStartDataSyncRun).not.toHaveBeenCalled()
  })

  it('returns 404 when upload is missing', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce(null)

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }))

    expect(response.status).toBe(404)
  })

  it('does not leak the error message or stack in the 500 response (CWE-209)', async () => {
    const internalDetail = '/srv/app/internal at sync_runs_pkey; connection tenant_secret'
    mockStartDataSyncRun.mockRejectedValueOnce(new Error(internalDetail))

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    }))

    expect(response.status).toBe(500)
    const body = await response.json()
    expect(body).toEqual({ error: 'Failed to start sync_excel import.' })
    expect(JSON.stringify(body)).not.toContain(internalDetail)
  })

  it('blocks the import before persisting mapping or starting a run when a mutation guard rejects it', async () => {
    mockRunRouteMutationGuards.mockResolvedValueOnce({
      ok: false,
      errorStatus: 423,
      errorBody: { error: 'Record locked' },
      response: Response.json({ error: 'Record locked' }, { status: 423 }),
    })

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    }))

    expect(response.status).toBe(423)
    await expect(response.json()).resolves.toEqual({ error: 'Record locked' })
    expect(mockEm.transactional).not.toHaveBeenCalled()
    expect(mockCredentialsService.save).not.toHaveBeenCalled()
    expect(mockIntegrationStateService.upsert).not.toHaveBeenCalled()
    expect(mockStartDataSyncRun).not.toHaveBeenCalled()
    expect(mockUpload.status).toBe('uploaded')
    expect(mockRunAfterSuccess).not.toHaveBeenCalled()
  })

  it('runs the mutation guard as an update on the upload and its after-success hook once the run started', async () => {
    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    }))

    expect(response.status).toBe(201)
    expect(mockRunRouteMutationGuards).toHaveBeenCalledWith(expect.objectContaining({
      container: mockContainer,
      auth: {
        userId: 'user-1',
        tenantId: '22222222-2222-4222-8222-222222222222',
        organizationId: '33333333-3333-4333-8333-333333333333',
      },
      input: expect.objectContaining({
        resourceKind: 'sync_excel.upload',
        resourceId: mockUpload.id,
        operation: 'update',
        mutationPayload: expect.objectContaining({ uploadId: mockUpload.id, entityType: 'customers.person' }),
      }),
    }))
    expect(mockRunAfterSuccess).toHaveBeenCalledTimes(1)
    expect(mockStartDataSyncRun.mock.invocationCallOrder[0]).toBeLessThan(mockRunAfterSuccess.mock.invocationCallOrder[0])
  })

  it('applies a guard-modified payload to the import', async () => {
    mockRunRouteMutationGuards.mockResolvedValueOnce({
      ok: true,
      modifiedPayload: { batchSize: 10 },
      runAfterSuccess: mockRunAfterSuccess,
    })

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ok: true }),
    }))

    expect(response.status).toBe(201)
    expect(mockStartDataSyncRun).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.objectContaining({ batchSize: 10 }),
    }))
  })

  it.each(['en', 'pl'] as const)('rejects %s ambiguous mappings before persisting or starting a run', async (locale) => {
    mockLocale = locale
    mockUpload.headers = ['Id', 'Email', 'Email']
    mockReadJsonSafe.mockResolvedValueOnce({
      uploadId: mockUpload.id,
      entityType: 'customers.person',
      mapping: {
        entityType: 'customers.person',
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core' },
        ],
        unmappedColumns: ['Id'],
      },
    })

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({
      error: locale === 'pl' ? 'Niejednoznaczne mapowanie kolumny „Email” (kolumny 2, 3). Przed importem wybierz konkretną pozycję kolumny.' : expect.stringContaining('columns 2, 3'),
      conflicts: [{ externalField: 'Email', positions: [2, 3], columnIndices: [1, 2], reason: 'ambiguous_header' }],
    })
    expect(mockStartDataSyncRun).not.toHaveBeenCalled()
    expect(mockCredentialsService.save).not.toHaveBeenCalled()
    expect(mockIntegrationStateService.upsert).not.toHaveBeenCalled()
  })

  it('accepts explicit externalColumnIndex selections for duplicate headers', async () => {
    mockUpload.headers = ['Id', 'Email', 'Email']
    mockReadJsonSafe.mockResolvedValueOnce({
      uploadId: mockUpload.id,
      entityType: 'customers.person',
      mapping: {
        entityType: 'customers.person',
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Email', externalColumnIndex: 2, localField: 'person.primaryEmail', mappingKind: 'core' },
        ],
        unmappedColumns: ['Id', 'Email'],
        unmappedColumnIndices: [0, 1],
      },
    })

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }))

    expect(response.status).toBe(201)
    expect(mockExistingMapping.mapping).toMatchObject({
      fields: [{ externalField: 'Email', externalColumnIndex: 2, localField: 'person.primaryEmail' }],
      unmappedColumnIndices: [0, 1],
    })
  })

  it.each([
    [
      'duplicate localField across distinct duplicate columns',
      ['Id', 'Email', 'Email'],
      [
        { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core' },
        { externalField: 'Email', externalColumnIndex: 2, localField: 'person.primaryEmail', mappingKind: 'core' },
      ],
      'duplicate_target_field',
    ],
    [
      'header mismatch at explicit index',
      ['Id', 'Phone', 'Email'],
      [{ externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core' }],
      'header_mismatch',
    ],
    [
      'out-of-range explicit index',
      ['Id', 'Email'],
      [{ externalField: 'Email', externalColumnIndex: 5, localField: 'person.primaryEmail', mappingKind: 'core' }],
      'invalid_column_index',
    ],
    [
      'duplicate explicit index',
      ['Id', 'Email'],
      [
        { externalField: 'Email', externalColumnIndex: 1, localField: 'person.primaryEmail', mappingKind: 'core' },
        { externalField: 'Email', externalColumnIndex: 1, localField: 'person.description', mappingKind: 'core' },
      ],
      'duplicate_column_index',
    ],
    [
      'whitespace-only legacy externalField',
      ['Id', '', 'Email'],
      [{ externalField: '   ', localField: 'person.description', mappingKind: 'core' }],
      'ambiguous_header',
    ],
  ])('rejects %s with 422 before persisting mapping or starting a run', async (_label, headers, fields, expectedReason) => {
    mockUpload.headers = headers
    mockReadJsonSafe.mockResolvedValueOnce({
      uploadId: mockUpload.id,
      entityType: 'customers.person',
      mapping: {
        entityType: 'customers.person',
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields,
        unmappedColumns: [],
      },
    })

    const response = await postHandler(new Request('http://localhost/api/sync_excel/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }))

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({
      conflicts: [expect.objectContaining({ reason: expectedReason })],
    })
    expect(mockStartDataSyncRun).not.toHaveBeenCalled()
    expect(mockCredentialsService.save).not.toHaveBeenCalled()
    expect(mockIntegrationStateService.upsert).not.toHaveBeenCalled()
  })
})
