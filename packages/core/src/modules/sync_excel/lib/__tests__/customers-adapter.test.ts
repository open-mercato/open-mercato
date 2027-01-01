import { Readable } from 'stream'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  buildPersonPayload,
  parseCursor,
  syncExcelCustomersAdapter,
} from '../adapters/customers'
import type { DataMapping } from '../../../data_sync/lib/adapter'
import { runInputAvailability } from '../../../data_sync/lib/run-input'

const mockOpenStream = jest.fn()
const mockRelease = jest.fn(async () => undefined)
const mockOpenScoped = jest.fn()
const mockFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockFindWithDecryption = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>

function setUploadCsv(lines: string[]): void {
  const buffer = Buffer.from(lines.join('\n'))
  mockOpenStream.mockImplementation(() => Readable.from([buffer]))
}

function setLivePeople(personIds: string[]): void {
  mockEm.count.mockImplementation(async (_entity: unknown, criteria: Record<string, unknown>) => (
    criteria?.kind === 'person' && personIds.includes(String(criteria.id)) ? 1 : 0
  ))
}

async function runImport(mapping: DataMapping = mappingRecord.mapping, batchSize = 50) {
  const batches = []
  for await (const batch of syncExcelCustomersAdapter.streamImport!({
    entityType: 'customers.person',
    batchSize,
    credentials: {},
    mapping,
    scope: {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
    },
    runId: 'run-1',
    requestedBy: 'user-1',
  })) {
    batches.push(batch)
  }
  return batches
}

const mockCommandBus = {
  execute: jest.fn(),
}

const mockExternalIdMappingService = {
  lookupLocalId: jest.fn(),
  storeExternalIdMapping: jest.fn(),
}

const uploadRecord = {
  id: '11111111-1111-4111-8111-111111111111',
  attachmentId: '22222222-2222-4222-8222-222222222222',
  status: 'uploaded',
  syncRunId: null as string | null,
}

const mappingRecord = {
  mapping: {
    entityType: 'customers.person',
    matchStrategy: 'externalId',
    matchField: 'person.externalId',
    fields: [
      { externalField: 'Record Id', localField: 'person.externalId', mappingKind: 'external_id', dedupeRole: 'primary' },
      { externalField: 'First Name', localField: 'person.firstName', mappingKind: 'core' },
      { externalField: 'Last Name', localField: 'person.lastName', mappingKind: 'core' },
      { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
      { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
      { externalField: 'Address Line 1', localField: 'address.addressLine1', mappingKind: 'core' },
      { externalField: 'City', localField: 'address.city', mappingKind: 'core' },
      { externalField: 'Postal Code', localField: 'address.postalCode', mappingKind: 'core' },
      { externalField: 'Favorite Color', localField: 'cf:favorite_color', mappingKind: 'custom_field' },
    ],
  } satisfies DataMapping,
}

const mockEm = {
  findOne: jest.fn(),
  find: jest.fn(),
  count: jest.fn(),
  flush: jest.fn(async () => undefined),
  nativeUpdate: jest.fn(async (_entity: unknown, where: { syncRunId: string }, update: { status: string }) => {
    if (where.syncRunId !== uploadRecord.syncRunId) return 0
    uploadRecord.status = update.status
    return 1
  }),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'commandBus') return mockCommandBus
    if (token === 'externalIdMappingService') return mockExternalIdMappingService
    if (token === 'attachmentService') return { openScoped: mockOpenScoped }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

describe('sync_excel customers adapter', () => {
  const requesterContext = expect.objectContaining({
    auth: expect.objectContaining({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }),
    organizationScope: expect.objectContaining({ tenantId: 'tenant-1', selectedId: 'org-1', allowedIds: ['org-1'] }),
    organizationIds: ['org-1'],
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockOpenScoped.mockResolvedValue({ openStream: mockOpenStream, release: mockRelease })
    uploadRecord.status = 'uploaded'
    uploadRecord.syncRunId = null
    mockEm.findOne.mockImplementation(async (_entity: unknown, criteria: Record<string, unknown>) => {
      if (criteria?.syncRunId === 'run-1') return uploadRecord
      if (criteria?.id === uploadRecord.id) return uploadRecord
      if (criteria?.integrationId === 'sync_excel') return mappingRecord
      return null
    })
    mockEm.find.mockResolvedValue([])
    setLivePeople([])
    setUploadCsv([
      'Record Id,First Name,Last Name,Lead Name,Email,Address Line 1,City,Postal Code,Favorite Color',
      'ext-1,Ada,Lovelace,Ada Lovelace,ada@example.com,123 Main St,Austin,78701,Blue',
    ])
    mockExternalIdMappingService.lookupLocalId.mockResolvedValue(null)
    mockExternalIdMappingService.storeExternalIdMapping.mockResolvedValue(undefined)
    mockCommandBus.execute.mockResolvedValue({
      result: {
        entityId: '33333333-3333-4333-8333-333333333333',
        personId: '44444444-4444-4444-8444-444444444444',
      },
    })
    mockFindOneWithDecryption.mockImplementation(async (_entityManager: unknown, _entity: unknown, criteria: Record<string, unknown>) => {
      if (criteria?.syncRunId === 'run-1') return uploadRecord as any
      if (criteria?.id === uploadRecord.id) return uploadRecord as any
      if (criteria?.integrationId === 'sync_excel') return mappingRecord as any
      return null
    })
    mockFindWithDecryption.mockImplementation(async (_entityManager: unknown, _entity: unknown, criteria: Record<string, unknown>) => {
      if (criteria?.entityId) return []
      if (criteria?.kind === 'person') return []
      if (criteria?.isPrimary) return []
      return []
    })
  })

  it('parses persisted cursors without retaining inline payloads', () => {
    expect(parseCursor('{"uploadId":"abc","offset":12}')).toEqual({ uploadId: 'abc', offset: 12 })
    expect(parseCursor('{"uploadId":"abc","offset":12,"inlineCsvBase64":"YWJj"}')).toEqual({
      uploadId: 'abc',
      offset: 12,
    })
    expect(parseCursor('not-json')).toBeNull()
  })

  it('refuses to open a private upload without an authenticated worker subject', async () => {
    const batches = syncExcelCustomersAdapter.streamImport!({
      entityType: 'customers.person',
      batchSize: 50,
      credentials: {},
      mapping: mappingRecord.mapping,
      scope: { organizationId: 'org-1', tenantId: 'tenant-1' },
      runId: 'run-1',
    })

    await expect(batches[Symbol.asyncIterator]().next()).rejects.toThrow('Start this CSV import from a signed-in session.')
    expect(mockOpenScoped).not.toHaveBeenCalled()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('builds create payloads from mapped rows', () => {
    const payload = buildPersonPayload(
      {
        'Record Id': 'ext-1',
        'Lead Name': 'Ada Lovelace',
        Email: 'ADA@example.com',
        'Address Line 1': '123 Main St',
        City: 'Austin',
        'Postal Code': '78701',
        'Favorite Color': 'Blue',
      },
      mappingRecord.mapping as any,
      {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
    )

    expect(payload.values.externalId).toBe('ext-1')
    expect(payload.values.primaryEmail).toBe('ada@example.com')
    expect(payload.customFields).toEqual({ favorite_color: 'Blue' })
    expect(payload.addressValues).toEqual({
      addressLine1: '123 Main St',
      city: 'Austin',
      postalCode: '78701',
    })
    expect(payload.createInput).toMatchObject({
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      firstName: 'Ada',
      lastName: 'Lovelace',
      displayName: 'Ada Lovelace',
      primaryEmail: 'ada@example.com',
    })
  })

  it('normalizes import phone numbers with a known country before building payloads', () => {
    const payload = buildPersonPayload(
      {
        'Record Id': 'ext-2',
        'Lead Name': 'Paul Sullivan',
        Email: 'psullivan@revenueml.com',
        Mobile: '416-893-2731',
        Country: 'Canada',
      },
      {
        entityType: 'customers.person',
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Record Id', localField: 'person.externalId', mappingKind: 'external_id', dedupeRole: 'primary' },
          { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
          { externalField: 'Mobile', localField: 'person.primaryPhone', mappingKind: 'core' },
        ],
      } as any,
      {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
    )

    expect(payload.values.primaryPhone).toBe('+14168932731')
    expect(payload.createInput).toMatchObject({
      primaryPhone: '+14168932731',
    })
  })

  it('drops invalid optional phones instead of failing the row payload', () => {
    const payload = buildPersonPayload(
      {
        'Record Id': 'ext-3',
        'Lead Name': 'Ben Example',
        Email: 'ben@example.com',
        Mobile: '98.50197.00',
      },
      {
        entityType: 'customers.person',
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Record Id', localField: 'person.externalId', mappingKind: 'external_id', dedupeRole: 'primary' },
          { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
          { externalField: 'Mobile', localField: 'person.primaryPhone', mappingKind: 'core' },
        ],
      } as any,
      {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
    )

    expect(payload.values.primaryPhone).toBeNull()
    expect(payload.createInput).toEqual(expect.not.objectContaining({
      primaryPhone: expect.anything(),
    }))
  })

  it('imports rows and creates people with external-id mappings', async () => {
    const batches = []
    for await (const batch of syncExcelCustomersAdapter.streamImport!({
      entityType: 'customers.person',
      batchSize: 50,
      credentials: {},
      mapping: mappingRecord.mapping as any,
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      runId: 'run-1',
      requestedBy: 'user-1',
    })) {
      batches.push(batch)
    }

    expect(batches).toHaveLength(1)
    expect(batches[0]).toMatchObject({
      totalEstimate: 1,
      processedCount: 1,
      hasMore: false,
      refreshCoverageEntityTypes: expect.arrayContaining([
        'customers:customer_entity',
        'customers:customer_person_profile',
        'customers:customer_address',
      ]),
    })
    expect(batches[0].items[0]).toMatchObject({
      externalId: 'ext-1',
      action: 'create',
      data: expect.objectContaining({
        localId: '33333333-3333-4333-8333-333333333333',
        sourceIdentifier: 'ext-1',
      }),
    })
    expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.people.create', expect.objectContaining({
      input: expect.objectContaining({
        firstName: 'Ada',
        lastName: 'Lovelace',
        displayName: 'Ada Lovelace',
        primaryEmail: 'ada@example.com',
        customFields: {
          favorite_color: 'Blue',
        },
      }),
      ctx: requesterContext,
    }))
    expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.addresses.create', expect.objectContaining({
      input: expect.objectContaining({
        entityId: '33333333-3333-4333-8333-333333333333',
        addressLine1: '123 Main St',
        city: 'Austin',
        postalCode: '78701',
        isPrimary: true,
      }),
      ctx: requesterContext,
    }))
    expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledWith(
      'sync_excel',
      'customers.person',
      '33333333-3333-4333-8333-333333333333',
      'ext-1',
      {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
    )
    expect(uploadRecord.status).toBe('completed')
  })

  it('imports rows from attachment storage and keeps payloads out of cursors', async () => {
    const batches = []
    for await (const batch of syncExcelCustomersAdapter.streamImport!({
      entityType: 'customers.person',
      batchSize: 50,
      credentials: {},
      mapping: mappingRecord.mapping as any,
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      runId: 'run-1',
      requestedBy: 'user-1',
      cursor: JSON.stringify({
        uploadId: uploadRecord.id,
        offset: 0,
        inlineCsvBase64: Buffer.from('legacy').toString('base64'),
      }),
    })) {
      batches.push(batch)
    }

    expect(batches).toHaveLength(1)
    expect(mockOpenScoped).toHaveBeenCalledWith(expect.objectContaining({
      attachmentId: uploadRecord.attachmentId,
      expectedOwner: { entityId: 'sync_excel:upload', recordId: uploadRecord.id },
      expectedPartitionCode: 'privateAttachments',
      auth: expect.objectContaining({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }),
    }))
    expect(mockOpenStream).toHaveBeenCalledTimes(2)
    expect(mockRelease).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(batches[0].cursor))).toEqual({
      uploadId: uploadRecord.id,
      offset: 1,
    })
  })

  it('streams persisted CSV rows by batch without reading the whole upload buffer', async () => {
    mockOpenStream.mockImplementation(() => Readable.from([
      Buffer.from([
        'Record Id,Lead Name,Email',
        'ext-1,Ada Lovelace,ada@example.com',
        'ext-2,Grace Hopper,grace@example.com',
      ].join('\n')),
    ]))

    const batches = []
    for await (const batch of syncExcelCustomersAdapter.streamImport!({
      entityType: 'customers.person',
      batchSize: 1,
      credentials: {},
      mapping: {
        entityType: 'customers.person',
        matchStrategy: 'externalId',
        matchField: 'person.externalId',
        fields: [
          { externalField: 'Record Id', localField: 'person.externalId', mappingKind: 'external_id', dedupeRole: 'primary' },
          { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        ],
      },
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      runId: 'run-1',
      requestedBy: 'user-1',
    })) {
      batches.push(batch)
    }

    expect(mockOpenScoped).toHaveBeenCalledWith(expect.objectContaining({
      attachmentId: uploadRecord.attachmentId,
      expectedOwner: { entityId: 'sync_excel:upload', recordId: uploadRecord.id },
      expectedPartitionCode: 'privateAttachments',
      auth: expect.objectContaining({ sub: 'user-1', tenantId: 'tenant-1', orgId: 'org-1' }),
    }))
    expect(mockOpenStream).toHaveBeenCalledTimes(2)
    expect(mockRelease).toHaveBeenCalledTimes(1)
    expect(batches).toHaveLength(2)
    expect(batches.map((batch) => ({
      cursor: JSON.parse(String(batch.cursor)),
      hasMore: batch.hasMore,
      processedCount: batch.processedCount,
      totalEstimate: batch.totalEstimate,
    }))).toEqual([
      {
        cursor: { uploadId: uploadRecord.id, offset: 1 },
        hasMore: true,
        processedCount: 1,
        totalEstimate: 2,
      },
      {
        cursor: { uploadId: uploadRecord.id, offset: 2 },
        hasMore: false,
        processedCount: 1,
        totalEstimate: 2,
      },
    ])
  })


  it('falls back to email dedupe and updates existing people', async () => {
    setUploadCsv([
      'Email,Lead Name,Address Line 1,City,Favorite Color',
      'ada@example.com,Ada Lovelace,500 Updated Ave,Dallas,Purple',
    ])
    mockFindOneWithDecryption.mockImplementation(async (_entityManager: unknown, _entity: unknown, criteria: Record<string, unknown>) => {
      if (criteria?.syncRunId === 'run-1') return uploadRecord as any
      return null
    })
    mockCommandBus.execute.mockResolvedValue({ result: { entityId: 'existing-person-id' } })
    mockFindWithDecryption.mockImplementation(async (_entityManager: unknown, _entity: unknown, criteria: Record<string, unknown>) => {
      if (criteria?.entityId) return []
      if (criteria?.kind === 'person') {
        return [
          {
            id: 'existing-person-id',
            primaryEmail: 'Ada@Example.com',
            createdAt: new Date('2024-01-01T00:00:00.000Z'),
          } as any,
        ]
      }
      if (criteria?.isPrimary) {
        return [
          {
            id: 'existing-primary-address-id',
          } as any,
        ]
      }
      return []
    })

    const batches = []
    for await (const batch of syncExcelCustomersAdapter.streamImport!({
      entityType: 'customers.person',
      batchSize: 50,
      credentials: {},
      mapping: {
        entityType: 'customers.person',
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
          { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Address Line 1', localField: 'address.addressLine1', mappingKind: 'core' },
          { externalField: 'City', localField: 'address.city', mappingKind: 'core' },
          { externalField: 'Favorite Color', localField: 'cf:favorite_color', mappingKind: 'custom_field' },
        ],
      },
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      runId: 'run-1',
      requestedBy: 'user-1',
    })) {
      batches.push(batch)
    }

    expect(batches[0].items[0]).toMatchObject({
      action: 'update',
      data: expect.objectContaining({
        localId: 'existing-person-id',
      }),
    })
    expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.people.update', expect.objectContaining({
      input: expect.objectContaining({
        id: 'existing-person-id',
        primaryEmail: 'ada@example.com',
        displayName: 'Ada Lovelace',
        customFields: {
          favorite_color: 'Purple',
        },
      }),
      ctx: requesterContext,
    }))
    expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.addresses.update', expect.objectContaining({
      input: expect.objectContaining({
        id: 'existing-primary-address-id',
        expectedEntityId: 'existing-person-id',
        addressLine1: '500 Updated Ave',
        city: 'Dallas',
        isPrimary: true,
      }),
      ctx: requesterContext,
    }))
    expect(mockFindOneWithDecryption).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ primaryEmail: 'ada@example.com' }),
      expect.anything(),
      expect.anything(),
    )
  })

  it('builds the email dedupe index once for the remaining import rows', async () => {
    setUploadCsv([
      'Email,Lead Name',
      'ada@example.com,Ada Lovelace',
      'ADA@example.com,Augusta Ada',
      'alan@example.com,Alan Turing',
    ])
    const personScanCriteria: Array<Record<string, unknown>> = []
    mockFindWithDecryption.mockImplementation(async (_entityManager: unknown, _entity: unknown, criteria: Record<string, unknown>) => {
      if (criteria?.entityId) return []
      if (criteria?.kind === 'person') {
        personScanCriteria.push(criteria)
        return []
      }
      return []
    })

    const batches = []
    for await (const batch of syncExcelCustomersAdapter.streamImport!({
      entityType: 'customers.person',
      batchSize: 1,
      credentials: {},
      mapping: {
        entityType: 'customers.person',
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
          { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
        ],
      },
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      runId: 'run-1',
      requestedBy: 'user-1',
    })) {
      batches.push(batch)
    }

    expect(batches).toHaveLength(3)
    expect(batches.map((batch) => batch.items[0]?.action)).toEqual(['create', 'update', 'create'])
    const personCommands = mockCommandBus.execute.mock.calls.filter(([command]) => String(command).startsWith('customers.people.'))
    expect(personCommands.map(([command]) => command)).toEqual([
      'customers.people.create',
      'customers.people.update',
      'customers.people.create',
    ])
    expect(personCommands[1]?.[1]).toEqual(expect.objectContaining({
      input: expect.objectContaining({
        id: '33333333-3333-4333-8333-333333333333',
        primaryEmail: 'ada@example.com',
        displayName: 'Augusta Ada',
      }),
    }))
    expect(personScanCriteria).toHaveLength(1)
    expect(personScanCriteria[0]).toMatchObject({
      kind: 'person',
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      deletedAt: null,
      isActive: true,
    })
  })

  const personMapping: DataMapping = {
    entityType: 'customers.person',
    matchStrategy: 'externalId',
    fields: [
      { externalField: 'Record Id', localField: 'person.externalId', mappingKind: 'external_id' },
      { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core' },
      { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
    ],
  }

  function setEmailCandidates(people: Array<{ id: string; primaryEmail: string }>) {
    mockFindWithDecryption.mockImplementation(async (_manager, _entity, criteria) => (
      typeof criteria === 'object' && criteria && 'kind' in criteria && criteria.kind === 'person' ? people : []
    ))
  }

  it.each(['externalId', 'email'] as const)('rejects conflicting identities with %s matching before any write', async (matchStrategy) => {
    setUploadCsv(['Record Id,Email,Lead Name', 'ext-existing,ada@example.com,Ada Lovelace'])
    mockExternalIdMappingService.lookupLocalId.mockResolvedValueOnce('external-existing-id')
    setLivePeople(['external-existing-id'])
    setEmailCandidates([{ id: 'email-existing-id', primaryEmail: 'ada@example.com' }])
    const batches = await runImport({ ...personMapping, matchStrategy })
    expect(batches[0].items[0]).toMatchObject({
      action: 'failed',
      data: { errorCode: 'sync_excel.identity_conflict' },
    })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
    expect(mockExternalIdMappingService.storeExternalIdMapping).not.toHaveBeenCalled()
  })

  it.each([
    { email: ' ADA@EXAMPLE.COM ', matches: true },
    { email: 'different@example.com', matches: false },
  ])('checks a newly mapped person against the current decrypted email ($email) when the index is stale', async ({ email, matches }) => {
    setUploadCsv(['Record Id,Email,Lead Name', 'ext-a,ada@example.com,Ada Lovelace'])
    mockExternalIdMappingService.lookupLocalId.mockResolvedValue('person-a')
    setLivePeople(['person-a'])
    setEmailCandidates([])
    const lookup = mockFindOneWithDecryption.getMockImplementation()!
    mockFindOneWithDecryption.mockImplementation(async (...args) => {
      const criteria = args[2]
      if (criteria && typeof criteria === 'object' && 'id' in criteria && criteria.id === 'person-a') {
        return { id: 'person-a', primaryEmail: email }
      }
      return lookup(...args)
    })
    const batches = await runImport({ ...personMapping, matchStrategy: 'email' })
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      mockEm,
      expect.anything(),
      { ...scope, id: 'person-a', kind: 'person', isActive: true, deletedAt: null },
      expect.objectContaining({ disableIdentityMap: true }),
      scope,
    )
    if (matches) {
      expect(batches[0].items[0]).toMatchObject({ action: 'update', data: { localId: 'person-a' } })
    } else {
      expect(batches[0].items[0]).toMatchObject({ action: 'failed', data: { errorCode: 'sync_excel.email_mismatch' } })
      expect(mockCommandBus.execute).not.toHaveBeenCalled()
      expect(mockExternalIdMappingService.storeExternalIdMapping).not.toHaveBeenCalled()
    }
  })

  it('requires source ID matching before replacing an existing person’s email with an unmatched address', async () => {
    setUploadCsv(['Record Id,Email,Lead Name', 'ext-a,new@example.com,Ada Lovelace'])
    mockExternalIdMappingService.lookupLocalId.mockResolvedValue('person-a')
    setLivePeople(['person-a'])
    setEmailCandidates([{ id: 'person-a', primaryEmail: 'old@example.com' }])
    const byEmail = await runImport({ ...personMapping, matchStrategy: 'email' })
    expect(byEmail[0].items[0]).toMatchObject({ action: 'failed', data: { errorCode: 'sync_excel.email_mismatch' } })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
    expect(mockExternalIdMappingService.storeExternalIdMapping).not.toHaveBeenCalled()
    const byId = await runImport(personMapping)
    expect(byId[0].items[0]).toMatchObject({ action: 'update', data: { localId: 'person-a' } })
  })

  it('refuses to choose between multiple people with the same normalized email', async () => {
    setUploadCsv(['Record Id,Email,Lead Name', ',ada@example.com,Ada Lovelace'])
    setEmailCandidates([
      { id: 'person-1', primaryEmail: 'ADA@example.com' },
      { id: 'person-2', primaryEmail: 'ada@example.com' },
    ])
    const batches = await runImport({ ...personMapping, matchStrategy: 'email' })
    expect(batches[0].items[0]).toMatchObject({ action: 'failed', data: { errorCode: 'sync_excel.ambiguous_email' } })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('releases a vacated email between batches and keeps both people distinct on replay', async () => {
    setUploadCsv([
      'Record Id,Email,Lead Name',
      'ext-a,new@example.com,Ada Lovelace',
      'ext-b,old@example.com,Ben Jones',
    ])
    setLivePeople(['person-a', 'person-b'])
    const identities = new Map([['ext-a', 'person-a']])
    mockExternalIdMappingService.lookupLocalId.mockImplementation(async (_provider, _type, key) => identities.get(key))
    mockExternalIdMappingService.storeExternalIdMapping.mockImplementation(async (_provider, _type, id, key) => identities.set(key, id))
    mockCommandBus.execute.mockResolvedValue({ result: { entityId: 'person-b' } })
    setEmailCandidates([{ id: 'person-a', primaryEmail: 'OLD@example.com' }])
    const first = await runImport(personMapping, 1)
    expect(first.map((batch) => batch.items[0].action)).toEqual(['update', 'create'])
    setEmailCandidates([
      { id: 'person-a', primaryEmail: 'new@example.com' },
      { id: 'person-b', primaryEmail: 'old@example.com' },
    ])
    const replay = await runImport(personMapping, 1)
    expect(replay.map((batch) => batch.items[0].data.localId)).toEqual(['person-a', 'person-b'])
    expect([...identities]).toEqual([['ext-a', 'person-a'], ['ext-b', 'person-b']])
  })

  it('rejects named rows without a durable identity on every replay', async () => {
    setUploadCsv(['Record Id,Email,Lead Name', ', ,Ada Lovelace'])
    for (const matchStrategy of ['externalId', 'email'] as const) {
      const batches = await runImport({ ...personMapping, matchStrategy })
      expect(batches[0].items[0]).toMatchObject({ action: 'failed', data: { errorCode: 'sync_excel.missing_identity' } })
    }
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
    expect(mockExternalIdMappingService.storeExternalIdMapping).not.toHaveBeenCalled()
  })

  it('recovers the external ID on replay when a create with no email committed before the acknowledgement was lost', async () => {
    setUploadCsv(['Record Id,Email,Lead Name', 'ext-a,,Ada Lovelace'])
    type Subscriber = { afterCreate: (input: unknown) => Promise<void> }
    let subscriber!: Subscriber
    const transaction = {}
    const mappingEm = {}
    const tx = {
      getTransactionContext: () => transaction,
      getEventManager: () => ({ registerSubscriber: (value: Subscriber) => { subscriber = value } }),
      isInTransaction: () => true,
      execute: jest.fn().mockResolvedValue([]),
      fork: jest.fn().mockReturnValue(mappingEm),
    }
    setLivePeople(['person-a'])
    let mappedId: string | null = null
    mockExternalIdMappingService.lookupLocalId.mockImplementation(async () => mappedId)
    mockExternalIdMappingService.storeExternalIdMapping.mockImplementation(async (_provider, _type, id) => { mappedId = id })
    mockCommandBus.execute.mockImplementationOnce(async (_command, { ctx }) => {
      await ctx.beforeTransactionalWrite(tx)
      await subscriber.afterCreate({
        em: tx,
        entity: { kind: 'person', id: 'person-a', organizationId: 'org-1', tenantId: 'tenant-1' },
      })
      throw new Error('lost acknowledgement')
    })
    const first = await runImport(personMapping)
    expect(first[0].items[0]).toMatchObject({ action: 'failed', data: { errorMessage: 'lost acknowledgement' } })
    expect(tx.fork).toHaveBeenCalledWith({ keepTransactionContext: true })
    expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledWith(
      'sync_excel', 'customers.person', 'person-a', 'ext-a', { organizationId: 'org-1', tenantId: 'tenant-1' }, mappingEm,
    )
    const retry = await runImport(personMapping)
    expect(retry[0].items[0]).toMatchObject({ action: 'update', data: { localId: 'person-a' } })
    expect(mockCommandBus.execute.mock.calls.map(([command]) => command)).toEqual([
      'customers.people.create', 'customers.people.update',
    ])
  })

  it('reuses the winner of a concurrent email-only create and refreshes the stale email index', async () => {
    setUploadCsv(['Record Id,Email,Lead Name', ',ada@example.com,Ada Lovelace', ',ada@example.com,Ada Byron'])
    const tx = {
      getTransactionContext: () => ({}),
      isInTransaction: () => true,
      execute: jest.fn().mockResolvedValue([]),
    }
    const originalLookup = mockFindOneWithDecryption.getMockImplementation()!
    mockFindOneWithDecryption.mockImplementation(async (...args) => {
      if (args[0] === tx) return { id: 'person-a', primaryEmail: 'ADA@example.com' } as never
      return originalLookup(...args)
    })
    mockExternalIdMappingService.lookupLocalId.mockResolvedValue('person-a')
    mockCommandBus.execute.mockImplementationOnce(async (_command, { ctx }) => {
      await ctx.beforeTransactionalWrite(tx)
      throw new Error('unexpected second person creation')
    })
    const result = await runImport(personMapping)
    expect(mockExternalIdMappingService.lookupLocalId).toHaveBeenCalledWith(
      'sync_excel', `sync_excel.upload_row:${uploadRecord.id}`, `${uploadRecord.id}:1`,
      { organizationId: 'org-1', tenantId: 'tenant-1' }, tx,
    )
    expect(result[0].items.map((item) => item.data.localId)).toEqual(['person-a', 'person-a'])
    expect(mockCommandBus.execute.mock.calls.map(([command]) => command)).toEqual([
      'customers.people.create', 'customers.people.update',
    ])
    expect(mockExternalIdMappingService.storeExternalIdMapping).not.toHaveBeenCalled()
  })

  it('checks the scoped upload at admission before accepting a retry', async () => {
    const available = runInputAvailability(syncExcelCustomersAdapter)!
    const tx = { count: jest.fn().mockResolvedValueOnce(0).mockResolvedValueOnce(1) }
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    const cursor = JSON.stringify({ uploadId: uploadRecord.id, offset: 0 })
    expect(await available(tx as never, cursor, scope)).toBe(false)
    expect(tx.count).toHaveBeenCalledWith(expect.anything(), { ...scope, id: uploadRecord.id, entityType: 'customers.person' })
    expect(await available(tx as never, cursor, scope)).toBe(true)
  })

  it('does not settle a resumed upload when the previous generator closes late', async () => {
    setUploadCsv(['Record Id,Email,Lead Name', 'ext-a,a@example.com,Ada', 'ext-b,b@example.com,Ben'])
    const iterator = syncExcelCustomersAdapter.streamImport!({
      entityType: 'customers.person',
      batchSize: 1,
      credentials: {},
      mapping: personMapping,
      scope: { organizationId: 'org-1', tenantId: 'tenant-1' },
      runId: 'run-1',
      requestedBy: 'user-1',
    })[Symbol.asyncIterator]()
    expect((await iterator.next()).done).toBe(false)
    uploadRecord.syncRunId = 'run-2'
    await iterator.return?.()
    expect(uploadRecord.status).toBe('importing')
    expect(uploadRecord.syncRunId).toBe('run-2')
  })

  it('coerces typed custom fields before creating people', async () => {
    setUploadCsv([
      'Email,Lead Name,Newsletter,Score,Ratio,Start Date',
      'ada@example.com,Ada Lovelace,tak,42,3.14,2026-05-13',
    ])
    mockFindWithDecryption.mockImplementation(async (_entityManager: unknown, _entity: unknown, criteria: Record<string, unknown>) => {
      if (criteria?.entityId) {
        return [
          { key: 'newsletter', kind: 'boolean', entityId: 'customers:customer_entity', organizationId: 'org-1', tenantId: 'tenant-1' } as any,
          { key: 'score', kind: 'integer', entityId: 'customers:customer_entity', organizationId: 'org-1', tenantId: 'tenant-1' } as any,
          { key: 'ratio', kind: 'float', entityId: 'customers:customer_person_profile', organizationId: 'org-1', tenantId: 'tenant-1' } as any,
          { key: 'start_date', kind: 'date', entityId: 'customers:customer_person_profile', organizationId: 'org-1', tenantId: 'tenant-1' } as any,
        ]
      }
      if (criteria?.kind === 'person') return []
      return []
    })

    const batches = []
    for await (const batch of syncExcelCustomersAdapter.streamImport!({
      entityType: 'customers.person',
      batchSize: 50,
      credentials: {},
      mapping: {
        entityType: 'customers.person',
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
          { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Newsletter', localField: 'cf:newsletter', mappingKind: 'custom_field' },
          { externalField: 'Score', localField: 'cf:score', mappingKind: 'custom_field' },
          { externalField: 'Ratio', localField: 'cf:ratio', mappingKind: 'custom_field' },
          { externalField: 'Start Date', localField: 'cf:start_date', mappingKind: 'custom_field' },
        ],
      },
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      runId: 'run-1',
      requestedBy: 'user-1',
    })) {
      batches.push(batch)
    }

    expect(batches[0].items[0]).toMatchObject({ action: 'create' })
    expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.people.create', expect.objectContaining({
      input: expect.objectContaining({
        customFields: {
          newsletter: true,
          score: 42,
          ratio: 3.14,
          start_date: '2026-05-13',
        },
      }),
    }))
  })

  it('fails only the row when a typed custom field value cannot be coerced', async () => {
    setUploadCsv([
      'Email,Lead Name,Newsletter',
      'ada@example.com,Ada Lovelace,perhaps',
    ])
    mockFindWithDecryption.mockImplementation(async (_entityManager: unknown, _entity: unknown, criteria: Record<string, unknown>) => {
      if (criteria?.entityId) {
        return [
          { key: 'newsletter', kind: 'boolean', entityId: 'customers:customer_entity', organizationId: 'org-1', tenantId: 'tenant-1' } as any,
        ]
      }
      if (criteria?.kind === 'person') return []
      return []
    })

    const batches = []
    for await (const batch of syncExcelCustomersAdapter.streamImport!({
      entityType: 'customers.person',
      batchSize: 50,
      credentials: {},
      mapping: {
        entityType: 'customers.person',
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
          { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Newsletter', localField: 'cf:newsletter', mappingKind: 'custom_field' },
        ],
      },
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      runId: 'run-1',
      requestedBy: 'user-1',
    })) {
      batches.push(batch)
    }

    expect(batches[0].items[0]).toMatchObject({
      action: 'failed',
      data: expect.objectContaining({
        errorMessage: 'Custom field "newsletter" expects a boolean value.',
      }),
    })
    expect(mockCommandBus.execute).not.toHaveBeenCalledWith('customers.people.create', expect.anything())
  })

  it('skips address upsert when mapped address values are missing address line 1', async () => {
    setUploadCsv([
      'Record Id,First Name,Last Name,Email,City',
      'ext-2,Grace,Hopper,grace@example.com,Arlington',
    ])

    const batches = []
    for await (const batch of syncExcelCustomersAdapter.streamImport!({
      entityType: 'customers.person',
      batchSize: 50,
      credentials: {},
      mapping: {
        entityType: 'customers.person',
        matchStrategy: 'externalId',
        matchField: 'person.externalId',
        fields: [
          { externalField: 'Record Id', localField: 'person.externalId', mappingKind: 'external_id', dedupeRole: 'primary' },
          { externalField: 'First Name', localField: 'person.firstName', mappingKind: 'core' },
          { externalField: 'Last Name', localField: 'person.lastName', mappingKind: 'core' },
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
          { externalField: 'City', localField: 'address.city', mappingKind: 'core' },
        ],
      },
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      runId: 'run-1',
      requestedBy: 'user-1',
    })) {
      batches.push(batch)
    }

    expect(batches[0].items[0]).toMatchObject({
      action: 'create',
      externalId: 'ext-2',
    })
    expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.people.create', expect.anything())
    expect(mockCommandBus.execute).not.toHaveBeenCalledWith('customers.addresses.create', expect.anything())
    expect(mockCommandBus.execute).not.toHaveBeenCalledWith('customers.addresses.update', expect.anything())
  })

  it('stops the row walk mid-page when the signal aborts, without yielding the partial page', async () => {
    setUploadCsv([
      'Record Id,First Name,Last Name,Lead Name,Email,Address Line 1,City,Postal Code,Favorite Color',
      'ext-1,Ada,Lovelace,Ada Lovelace,ada@example.com,123 Main St,Austin,78701,Blue',
      'ext-2,Alan,Turing,Alan Turing,alan@example.com,55 Bletchley Rd,Milton,MK3,Green',
      'ext-3,Grace,Hopper,Grace Hopper,grace@example.com,9 Navy Way,Arlington,22204,Red',
    ])
    const controller = new AbortController()
    // Cancel lands while the first row is going through the command bus.
    mockCommandBus.execute.mockImplementation(async () => {
      controller.abort()
      return {
        result: {
          entityId: '33333333-3333-4333-8333-333333333333',
          personId: '44444444-4444-4444-8444-444444444444',
        },
      }
    })

    const batches = []
    for await (const batch of syncExcelCustomersAdapter.streamImport!({
      entityType: 'customers.person',
      batchSize: 50,
      credentials: {},
      mapping: mappingRecord.mapping as any,
      scope: {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
      },
      runId: 'run-1',
      requestedBy: 'user-1',
      signal: controller.signal,
    })) {
      batches.push(batch)
    }

    // The return sits above the yield, so the abandoned page is never emitted and the engine never
    // commits a cursor past rows it did not apply.
    expect(batches).toEqual([])
    // Row 1 was applied before the abort; rows 2 and 3 were never started. Counted per person
    // rather than per command, because one row can issue several commands (person, then address).
    const personCreates = mockCommandBus.execute.mock.calls.filter(([command]) => command === 'customers.people.create')
    expect(personCreates).toHaveLength(1)
    expect(uploadRecord.status).toBe('failed')
    expect(mockEm.nativeUpdate).toHaveBeenCalledWith(
      expect.anything(),
      { id: uploadRecord.id, organizationId: 'org-1', tenantId: 'tenant-1', syncRunId: 'run-1', status: 'importing' },
      expect.objectContaining({ status: 'failed' }),
    )
  })

  describe('external id pointing at a person that no longer exists', () => {
    const identityMapping: DataMapping = {
      entityType: 'customers.person',
      matchStrategy: 'externalId',
      matchField: 'person.externalId',
      fields: [
        { externalField: 'Record Id', localField: 'person.externalId', mappingKind: 'external_id', dedupeRole: 'primary' },
        { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
        { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
      ],
    }

    function failUpdatesOfMissingPeople(livePersonIds: string[]): void {
      mockCommandBus.execute.mockImplementation(async (command: string, payload: { input: { id?: string } }) => {
        if (command === 'customers.people.update') {
          if (!livePersonIds.includes(String(payload.input.id))) throw new Error('Person not found')
          return { result: { entityId: payload.input.id } }
        }
        return {
          result: {
            entityId: '33333333-3333-4333-8333-333333333333',
            personId: '44444444-4444-4444-8444-444444444444',
          },
        }
      })
    }

    it('creates the person again and re-points the mapping when the mapped person was deleted', async () => {
      setUploadCsv([
        'Record Id,Email,Lead Name',
        'ext-deleted,ada@example.com,Ada Lovelace',
      ])
      mockExternalIdMappingService.lookupLocalId.mockResolvedValue('deleted-person-id')
      setLivePeople([])
      failUpdatesOfMissingPeople([])

      const batches = await runImport(identityMapping)

      expect(batches[0].items[0]).toMatchObject({
        externalId: 'ext-deleted',
        action: 'create',
        data: expect.objectContaining({ localId: '33333333-3333-4333-8333-333333333333' }),
      })
      expect(mockCommandBus.execute).not.toHaveBeenCalledWith('customers.people.update', expect.anything())
      expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.people.create', expect.objectContaining({
        input: expect.objectContaining({ displayName: 'Ada Lovelace', primaryEmail: 'ada@example.com' }),
      }))
      expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledTimes(1)
      expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledWith(
        'sync_excel',
        'customers.person',
        '33333333-3333-4333-8333-333333333333',
        'ext-deleted',
        { organizationId: 'org-1', tenantId: 'tenant-1' },
      )
      expect(mockEm.count).toHaveBeenCalledWith(expect.anything(), {
        id: 'deleted-person-id',
        kind: 'person',
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        deletedAt: null,
      })
    })

    it('falls back to the email match and re-points the mapping when the mapped person was deleted', async () => {
      setUploadCsv([
        'Record Id,Email,Lead Name',
        'ext-deleted,ada@example.com,Ada Lovelace',
      ])
      mockExternalIdMappingService.lookupLocalId.mockResolvedValue('deleted-person-id')
      setLivePeople(['recreated-person-id'])
      failUpdatesOfMissingPeople(['recreated-person-id'])
      mockFindWithDecryption.mockImplementation(async (_entityManager: unknown, _entity: unknown, criteria: Record<string, unknown>) => {
        if (criteria?.kind === 'person') {
          return [
            {
              id: 'recreated-person-id',
              primaryEmail: 'ada@example.com',
              createdAt: new Date('2024-03-01T00:00:00.000Z'),
            } as never,
          ]
        }
        return []
      })

      const batches = await runImport(identityMapping)

      expect(batches[0].items[0]).toMatchObject({
        externalId: 'ext-deleted',
        action: 'update',
        data: expect.objectContaining({ localId: 'recreated-person-id' }),
      })
      expect(mockCommandBus.execute).not.toHaveBeenCalledWith('customers.people.create', expect.anything())
      expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledTimes(1)
      expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledWith(
        'sync_excel',
        'customers.person',
        'recreated-person-id',
        'ext-deleted',
        { organizationId: 'org-1', tenantId: 'tenant-1' },
      )
    })

    it('creates one person for two rows that share a deleted external id', async () => {
      setUploadCsv([
        'Record Id,Email,Lead Name',
        'ext-deleted,,Ada Lovelace',
        'ext-deleted,,Ada Byron',
      ])
      let mappedPersonId = 'deleted-person-id'
      mockExternalIdMappingService.lookupLocalId.mockImplementation(async () => mappedPersonId)
      mockExternalIdMappingService.storeExternalIdMapping.mockImplementation(async (_integrationId: string, _entityType: string, localId: string) => {
        mappedPersonId = localId
      })
      setLivePeople(['33333333-3333-4333-8333-333333333333'])
      failUpdatesOfMissingPeople(['33333333-3333-4333-8333-333333333333'])

      const batches = await runImport(identityMapping)

      expect(batches[0].items.map((item) => item.action)).toEqual(['create', 'update'])
      const personCommands = mockCommandBus.execute.mock.calls.filter(([command]) => String(command).startsWith('customers.people.'))
      expect(personCommands.map(([command]) => command)).toEqual(['customers.people.create', 'customers.people.update'])
      expect(personCommands[1]?.[1]).toEqual(expect.objectContaining({
        input: expect.objectContaining({ id: '33333333-3333-4333-8333-333333333333', displayName: 'Ada Byron' }),
      }))
    })
  })

  it('stores the external-id mapping before the address step', async () => {
    await runImport()

    const addressCall = mockCommandBus.execute.mock.calls.findIndex(([command]) => command === 'customers.addresses.create')
    expect(addressCall).toBeGreaterThan(-1)
    expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledTimes(1)
    expect(mockExternalIdMappingService.storeExternalIdMapping.mock.invocationCallOrder[0])
      .toBeLessThan(mockCommandBus.execute.mock.invocationCallOrder[addressCall])
  })

  describe('address step failing after the person was written', () => {
    function failAddressCommands(): void {
      mockCommandBus.execute.mockImplementation(async (command: string, payload: { input: { id?: string } }) => {
        if (command.startsWith('customers.addresses.')) throw new Error('Invalid address')
        if (command === 'customers.people.update') return { result: { entityId: payload.input.id } }
        return {
          result: {
            entityId: '33333333-3333-4333-8333-333333333333',
            personId: '44444444-4444-4444-8444-444444444444',
          },
        }
      })
    }

    it('keeps the mapping of a created person when its address is rejected', async () => {
      failAddressCommands()

      const batches = await runImport()

      expect(batches[0].items[0]).toMatchObject({
        externalId: 'ext-1',
        action: 'failed',
        data: expect.objectContaining({ rowNumber: 1, errorMessage: 'Invalid address' }),
      })
      expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.people.create', expect.anything())
      expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledTimes(1)
      expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledWith(
        'sync_excel',
        'customers.person',
        '33333333-3333-4333-8333-333333333333',
        'ext-1',
        { organizationId: 'org-1', tenantId: 'tenant-1' },
      )
    })

    it('re-points a stale mapping to the recreated person even when its address is rejected', async () => {
      mockExternalIdMappingService.lookupLocalId.mockResolvedValue('deleted-person-id')
      failAddressCommands()

      const batches = await runImport()

      expect(batches[0].items[0]).toMatchObject({ externalId: 'ext-1', action: 'failed' })
      expect(mockCommandBus.execute).not.toHaveBeenCalledWith('customers.people.update', expect.anything())
      expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledTimes(1)
      expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledWith(
        'sync_excel',
        'customers.person',
        '33333333-3333-4333-8333-333333333333',
        'ext-1',
        { organizationId: 'org-1', tenantId: 'tenant-1' },
      )
    })

    it('stores the mapping of an email-matched person when its address is rejected', async () => {
      mockFindWithDecryption.mockImplementation(async (_entityManager: unknown, _entity: unknown, criteria: Record<string, unknown>) => {
        if (criteria?.kind === 'person') {
          return [
            {
              id: 'existing-person-id',
              primaryEmail: 'ada@example.com',
              createdAt: new Date('2024-01-01T00:00:00.000Z'),
            } as never,
          ]
        }
        return []
      })
      failAddressCommands()

      const batches = await runImport()

      expect(batches[0].items[0]).toMatchObject({ externalId: 'ext-1', action: 'failed' })
      expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.people.update', expect.objectContaining({
        input: expect.objectContaining({ id: 'existing-person-id' }),
      }))
      expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledTimes(1)
      expect(mockExternalIdMappingService.storeExternalIdMapping).toHaveBeenCalledWith(
        'sync_excel',
        'customers.person',
        'existing-person-id',
        'ext-1',
        { organizationId: 'org-1', tenantId: 'tenant-1' },
      )
    })

    it('matches a later row by email to the person whose address was rejected', async () => {
      setUploadCsv([
        'Email,Lead Name,Address Line 1',
        'ada@example.com,Ada Lovelace,123 Main St',
        'ada@example.com,Ada Byron,',
      ])
      failAddressCommands()

      const batches = await runImport({
        entityType: 'customers.person',
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core', dedupeRole: 'secondary' },
          { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Address Line 1', localField: 'address.addressLine1', mappingKind: 'core' },
        ],
      })

      expect(batches[0].items.map((item) => item.action)).toEqual(['failed', 'update'])
      const personCommands = mockCommandBus.execute.mock.calls.filter(([command]) => String(command).startsWith('customers.people.'))
      expect(personCommands.map(([command]) => command)).toEqual(['customers.people.create', 'customers.people.update'])
      expect(personCommands[1]?.[1]).toEqual(expect.objectContaining({
        input: expect.objectContaining({ id: '33333333-3333-4333-8333-333333333333', displayName: 'Ada Byron' }),
      }))
    })
  })

  describe('duplicate CSV headers and positional mapping', () => {
    it.each([
      [1, 2, 'first@example.test'],
      [2, 1, 'second@example.test'],
    ])('imports only the selected duplicate Email column (%i, skipping %i) across initial and resumed runs', async (selectedIndex, skippedIndex, expectedEmail) => {
      setUploadCsv([
        'Id,Lead Name,Email,Email',
        'ext-1,Ada Lovelace,first@example.test,second@example.test',
        'ext-2,Grace Hopper,first@example.test,second@example.test',
      ])
      const mapping = {
        entityType: 'customers.person',
        matchStrategy: 'externalId' as const,
        matchField: 'person.externalId',
        fields: [
          { externalField: 'Id', externalColumnIndex: 0, localField: 'person.externalId', mappingKind: 'external_id' as const, dedupeRole: 'primary' as const },
          { externalField: 'Lead Name', externalColumnIndex: 1, localField: 'person.displayName', mappingKind: 'core' as const },
          { externalField: 'Email', externalColumnIndex: selectedIndex + 1, localField: 'person.primaryEmail', mappingKind: 'core' as const, dedupeRole: 'secondary' as const },
          { externalField: 'Email', externalColumnIndex: skippedIndex + 1, localField: 'person.primaryEmail', mappingKind: 'ignore' as const },
        ],
      }

      const firstBatches = await runImport(mapping, 1)
      expect(firstBatches).toHaveLength(2)
      expect(JSON.parse(firstBatches[0].cursor)).toEqual({ uploadId: uploadRecord.id, offset: 1 })
      expect(mockCommandBus.execute).toHaveBeenNthCalledWith(1, 'customers.people.create', expect.objectContaining({
        input: expect.objectContaining({ displayName: 'Ada Lovelace', primaryEmail: expectedEmail }),
      }))

      mockCommandBus.execute.mockClear()
      const resumedBatches = []
      for await (const batch of syncExcelCustomersAdapter.streamImport!({
        entityType: 'customers.person',
        batchSize: 1,
        cursor: firstBatches[0].cursor,
        credentials: {},
        mapping,
        scope: { organizationId: 'org-1', tenantId: 'tenant-1' },
        runId: 'run-1',
        requestedBy: 'user-1',
      })) {
        resumedBatches.push(batch)
      }

      expect(resumedBatches).toHaveLength(1)
      expect(JSON.parse(resumedBatches[0].cursor)).toEqual({ uploadId: uploadRecord.id, offset: 2 })
      expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.people.create', expect.objectContaining({
        input: expect.objectContaining({ displayName: 'Grace Hopper', primaryEmail: expectedEmail }),
      }))
    })

    it('rejects ambiguous legacy mappings before writing any records', async () => {
      setUploadCsv([
        'Id,Lead Name,Email,Email',
        'ext-1,Ada Lovelace,first@example.test,second@example.test',
      ])

      await expect(runImport({
        entityType: 'customers.person',
        matchStrategy: 'email',
        matchField: 'person.primaryEmail',
        fields: [
          { externalField: 'Lead Name', localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Email', localField: 'person.primaryEmail', mappingKind: 'core' },
        ],
      })).rejects.toThrow('Ambiguous column mapping for "Email" (columns 3, 4)')

      expect(mockCommandBus.execute).not.toHaveBeenCalled()
      expect(uploadRecord.status).toBe('failed')
    })

    it('resolves blank generated-label collisions in both directions when selected by position', async () => {
      setUploadCsv([
        'Lead Name,,Column 2,Id',
        'Ada Lovelace,from-blank,from-literal,ext-ada',
      ])
      await runImport({
        entityType: 'customers.person',
        matchStrategy: 'custom',
        fields: [
          { externalField: 'Id', externalColumnIndex: 3, localField: 'person.externalId', mappingKind: 'external_id' },
          { externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Column 2', externalColumnIndex: 1, localField: 'person.description', mappingKind: 'core' },
        ],
      })
      expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.people.create', expect.objectContaining({
        input: expect.objectContaining({ description: 'from-blank' }),
      }))

      mockCommandBus.execute.mockClear()
      setUploadCsv([
        'Lead Name,Column 3,,Id',
        'Grace Hopper,from-literal,from-blank,ext-grace',
      ])
      await runImport({
        entityType: 'customers.person',
        matchStrategy: 'custom',
        fields: [
          { externalField: 'Id', externalColumnIndex: 3, localField: 'person.externalId', mappingKind: 'external_id' },
          { externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName', mappingKind: 'core' },
          { externalField: 'Column 3', externalColumnIndex: 2, localField: 'person.description', mappingKind: 'core' },
        ],
      })
      expect(mockCommandBus.execute).toHaveBeenCalledWith('customers.people.create', expect.objectContaining({
        input: expect.objectContaining({ description: 'from-blank' }),
      }))
    })

    it('uses the mapped duplicate Country column when normalizing imported phone numbers', () => {
      const payload = buildPersonPayload(
        ['Ada Lovelace', '416-893-2731', 'Poland', 'Canada'],
        {
          entityType: 'customers.person',
          matchStrategy: 'custom',
          fields: [
            { externalField: 'Lead Name', externalColumnIndex: 0, localField: 'person.displayName', mappingKind: 'core' },
            { externalField: 'Mobile', externalColumnIndex: 1, localField: 'person.primaryPhone', mappingKind: 'core' },
            { externalField: 'Country', externalColumnIndex: 3, localField: 'address.country', mappingKind: 'core' },
          ],
        },
        { organizationId: 'org-1', tenantId: 'tenant-1' },
        { headers: ['Lead Name', 'Mobile', 'Country', 'Country'] },
      )

      expect(payload.values.primaryPhone).toBe('+14168932731')
      expect(payload.addressValues.country).toBe('Canada')
    })
  })
})
