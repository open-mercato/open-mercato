/** @jest-environment node */

import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const leftId = '33333333-3333-4333-8333-333333333333'
const rightId = '44444444-4444-4444-8444-444444444444'
const companyId = '55555555-5555-4555-8555-555555555555'

const findWithDecryption = jest.fn()
const loadCustomFieldValues = jest.fn(async () => ({}))
const userHasAllFeatures = jest.fn(async () => true)
const collectEntityMergeParticipantPreviews = jest.fn(async () => [])
const customerMergePreflight = jest.fn(async () => ({ blockers: [], warnings: [], requiresConfirmation: [] }))
let mockRecordAccessFixture: RecordAccessFixture | null = null
let mockAllowedCustomerIds: string[] = [leftId, rightId, companyId]

function makeKyselyEm() {
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      const match = compiled.sql.match(/where "__ra_root"\."id" in \(([^)]+)\)/)
      const candidateCount = match ? match[1].split(',').length : 0
      const candidates = new Set(compiled.parameters.slice(0, candidateCount).map(String))
      return {
        rows: mockAllowedCustomerIds.filter((id) => candidates.has(id)).map((id) => ({ id })) as R[],
      }
    },
    async *streamQuery() {
      throw new Error('not supported')
    },
  }
  const driver: Driver = {
    async init() {},
    async acquireConnection() { return connection },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  }
  const db = new Kysely<Record<string, Record<string, unknown>>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return {
    getKysely: () => db,
    getMetadata: () => ({
      find: (name: string) => {
        if (name === 'CustomerEntity') return { tableName: 'customer_entities' }
        if (name === 'CustomerAddress') return { tableName: 'customer_addresses' }
        return undefined
      },
    }),
  }
}

function makeContainer(em = makeKyselyEm()) {
  return {
    hasRegistration: jest.fn((key: string) =>
      key === 'em'
        ? true
        : key === 'accessScopeQueryHook' || key === 'accessScopeFieldHook'
          ? mockRecordAccessFixture !== null
          : false,
    ),
    resolve: jest.fn((key: string) => {
      if (key === 'em') return em
      if (key === 'rbacService') return { userHasAllFeatures }
      if (key === 'accessScopeQueryHook') return mockRecordAccessFixture?.queryHook ?? null
      if (key === 'accessScopeFieldHook') return mockRecordAccessFixture?.fieldHook ?? null
      return undefined
    }),
  }
}

const initialEm = makeKyselyEm()
const context = {
  auth: { sub: 'user-1', tenantId, orgId: organizationId, roles: ['admin'], isApiKey: false },
  selectedOrganizationId: organizationId,
  container: makeContainer(initialEm),
  em: initialEm,
  commandContext: { container: makeContainer(initialEm), auth: { sub: 'user-1', tenantId, orgId: organizationId } },
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: (...args: unknown[]) => loadCustomFieldValues(...args),
}))

jest.mock('../customFieldRouting', () => ({
  CUSTOMER_ENTITY_ID: 'customers:customer_entity',
  PERSON_ENTITY_ID: 'customers:customer_person_profile',
  COMPANY_ENTITY_ID: 'customers:customer_company_profile',
  resolvePersonCustomFieldRouting: jest.fn(async () => new Map()),
  resolveCompanyCustomFieldRouting: jest.fn(async () => new Map()),
  mergePersonCustomFieldValues: jest.fn((_routing: unknown, entityVals: Record<string, unknown>, profileVals: Record<string, unknown>) => ({
    ...entityVals,
    ...profileVals,
  })),
  mergeCompanyCustomFieldValues: jest.fn((_routing: unknown, entityVals: Record<string, unknown>, profileVals: Record<string, unknown>) => ({
    ...entityVals,
    ...profileVals,
  })),
}))

jest.mock('../interactionRequestContext', () => ({
  resolveCustomersRequestContext: jest.fn(async () => context),
  resolveAuthActorId: jest.fn(() => 'user-1'),
}))

jest.mock('../entityMergePreflight', () => ({
  customerMergeFeatureCheck: jest.fn(() => async () => true),
  customerMergePreflight: (...args: unknown[]) => customerMergePreflight(...args),
}))

jest.mock('@open-mercato/shared/lib/entities/merge-participants', () => ({
  collectEntityMergeParticipantPreviews: (...args: unknown[]) => collectEntityMergeParticipantPreviews(...args),
}))

import { CustomerAddress, CustomerEntity, CustomerPersonProfile } from '../../data/entities'
import { customerMergeRoute } from '../entityMergeRoute'

describe('customerMergeRoute GET record-access guard', () => {
  const { GET } = customerMergeRoute('person')

  const personEntity = (id: string, overrides: Record<string, unknown> = {}) => ({
    id,
    kind: 'person',
    tenantId,
    organizationId,
    displayName: `Person ${id}`,
    primaryEmail: `person-${id}@example.com`,
    primaryPhone: '+48111222333',
    isActive: true,
    createdAt: new Date('2026-11-24T10:00:00.000Z'),
    updatedAt: new Date('2026-11-24T10:00:00.000Z'),
    ...overrides,
  })

  const personProfile = (entityId: string, linkedCompanyId?: string) => ({
    id: `profile-${entityId}`,
    entity: { id: entityId },
    firstName: 'Ada',
    lastName: 'Lovelace',
    company: linkedCompanyId ? { id: linkedCompanyId } : null,
  })

  const personAddress = (entityId: string) => ({
    id: `addr-${entityId}`,
    entity: { id: entityId },
    name: 'HQ',
    purpose: 'work',
    companyName: null,
    addressLine1: '123 Secret St',
    addressLine2: null,
    city: 'Warsaw',
    region: null,
    postalCode: '00-001',
    country: 'PL',
    buildingNumber: null,
    flatNumber: null,
    latitude: null,
    longitude: null,
    isPrimary: true,
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockRecordAccessFixture = null
    mockAllowedCustomerIds = [leftId, rightId, companyId]
    loadCustomFieldValues.mockResolvedValue({})
    const freshEm = makeKyselyEm()
    context.em = freshEm
    context.container = makeContainer(freshEm)
    context.commandContext = { container: context.container, auth: { sub: 'user-1', tenantId, orgId: organizationId } }
    findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CustomerEntity && where.kind === 'person') {
        return [
          personEntity(leftId),
          personEntity(rightId, { primaryPhone: null }),
        ]
      }
      if (entity === CustomerPersonProfile) return [personProfile(leftId, companyId), personProfile(rightId)]
      if (entity === CustomerAddress) return [personAddress(leftId)]
      if (entity === CustomerEntity && where.kind === 'company') {
        return [{ id: companyId, kind: 'company', tenantId, organizationId, displayName: 'Linked Corp' }]
      }
      return []
    })
  })

  const getRequest = () => new Request(`http://localhost/api/customers/people/merge?left=${leftId}&right=${rightId}`)

  it('returns 404 before participant previews when record access denies customers:customer_entity', async () => {
    mockRecordAccessFixture = createRecordAccessFixture({
      decisions: { 'customers:customer_entity': { kind: 'deny', reason: 'not-shared' } },
    })

    const response = await GET(getRequest())

    expect(response.status).toBe(404)
    expect(collectEntityMergeParticipantPreviews).not.toHaveBeenCalled()
    expect(customerMergePreflight).not.toHaveBeenCalled()
    expect(mockRecordAccessFixture.decideCalls).toHaveLength(1)
    expect(mockRecordAccessFixture.decideCalls[0].entityId).toBe('customers:customer_entity')
  })

  it('returns 404 before participant previews when only one of the two records is readable (partial denial)', async () => {
    mockAllowedCustomerIds = [leftId]
    mockRecordAccessFixture = createRecordAccessFixture({
      decisions: {
        'customers:customer_entity': {
          kind: 'terms',
          terms: [{ op: 'in', column: 'id', values: [leftId] }],
          fingerprint: 'only-left',
        },
      },
    })

    const response = await GET(getRequest())

    expect(response.status).toBe(404)
    expect(collectEntityMergeParticipantPreviews).not.toHaveBeenCalled()
    expect(customerMergePreflight).not.toHaveBeenCalled()
  })

  it('clears both fields.companyEntityId and fieldLabels.companyEntityId when the linked company is unreadable', async () => {
    mockAllowedCustomerIds = [leftId, rightId]
    mockRecordAccessFixture = createRecordAccessFixture({
      decisions: {
        'customers:customer_entity': {
          kind: 'terms',
          terms: [{ op: 'in', column: 'id', values: [leftId, rightId] }],
          fingerprint: 'no-linked-company',
        },
      },
    })

    const response = await GET(getRequest())

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.left.fields.companyEntityId).toBeNull()
    expect(body.left.fieldLabels.companyEntityId).toBeNull()
    expect(JSON.stringify(body)).not.toContain(companyId)
    expect(JSON.stringify(body)).not.toContain('Linked Corp')
  })

  it('projects hidden/masked fields across entity, profile, custom fields, and addresses while preserving nulls', async () => {
    loadCustomFieldValues.mockImplementation(async (args: { entityId: string }) => {
      if (args.entityId === 'customers:customer_entity') {
        return {
          [leftId]: { cf_secret_note: 'top-secret', cf_tier: 'gold', cf_empty: null },
          [rightId]: { cf_secret_note: null, cf_tier: null },
        }
      }
      return {}
    })
    mockRecordAccessFixture = createRecordAccessFixture({
      decisions: { 'customers:customer_entity': { kind: 'unrestricted' } },
      fieldLevels: {
        'customers:customer_entity': {
          primaryEmail: 'hidden',
          primaryPhone: 'masked',
          cf_secret_note: 'hidden',
          secret_note: 'hidden',
          cf_tier: 'masked',
          tier: 'masked',
        },
        'customers:customer_person_profile': {
          lastName: 'masked',
        },
        'customers:customer_address': {
          addressLine1: 'masked',
          addressLine2: 'masked',
        },
      },
    })

    const response = await GET(getRequest())

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.left.fields.primaryEmail).toBeUndefined()
    expect(body.left.fields.primaryPhone).toBe('••••')
    expect(body.left.fields.lastName).toBe('••••')
    expect(body.right.fields.primaryPhone).toBeNull()
    expect(body.left.customFields.secret_note).toBeUndefined()
    expect(body.left.customFields.tier).toBe('••••')
    expect(body.left.customFields.empty).toBeNull()
    expect(body.left.addresses[0].addressLine1).toBe('••••')
    expect(body.left.addresses[0].addressLine2).toBeNull()
    expect(JSON.stringify(body)).not.toContain(`person-${leftId}@example.com`)
    expect(JSON.stringify(body)).not.toContain('top-secret')
    expect(JSON.stringify(body)).not.toContain('123 Secret St')
  })

  it('returns 200 with previews when record access allows customers:customer_entity', async () => {
    mockRecordAccessFixture = createRecordAccessFixture({
      decisions: { 'customers:customer_entity': { kind: 'unrestricted' } },
    })

    const response = await GET(getRequest())

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.left.id).toBe(leftId)
    expect(body.right.id).toBe(rightId)
    expect(body.left.fields.companyEntityId).toBe(companyId)
    expect(body.left.fieldLabels.companyEntityId).toBe('Linked Corp')
  })

  it('projects hidden nextInteractionName by setting fields.nextInteraction to null', async () => {
    findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CustomerEntity && where.kind === 'person') {
        return [
          personEntity(leftId, {
            nextInteractionAt: new Date('2026-12-01T09:00:00.000Z'),
            nextInteractionName: 'Secret Executive Call',
            nextInteractionRefId: 'ref-secret-1',
            nextInteractionIcon: 'phone',
            nextInteractionColor: '#123456',
          }),
          personEntity(rightId),
        ]
      }
      if (entity === CustomerPersonProfile) return [personProfile(leftId, companyId), personProfile(rightId)]
      if (entity === CustomerAddress) return [personAddress(leftId)]
      if (entity === CustomerEntity && where.kind === 'company') {
        return [{ id: companyId, kind: 'company', tenantId, organizationId, displayName: 'Linked Corp' }]
      }
      return []
    })
    mockRecordAccessFixture = createRecordAccessFixture({
      decisions: { 'customers:customer_entity': { kind: 'unrestricted' } },
      fieldLevels: {
        'customers:customer_entity': {
          nextInteractionName: 'hidden',
        },
      },
    })

    const response = await GET(getRequest())

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.left.fields.nextInteraction).toBeNull()
    expect(JSON.stringify(body)).not.toContain('Secret Executive Call')
    expect(JSON.stringify(body)).not.toContain('ref-secret-1')
  })

  it('projects hidden nextInteractionRefId inside nextInteraction while keeping visible at and name', async () => {
    findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CustomerEntity && where.kind === 'person') {
        return [
          personEntity(leftId, {
            nextInteractionAt: new Date('2026-12-01T09:00:00.000Z'),
            nextInteractionName: 'Public Follow-up',
            nextInteractionRefId: 'ref-hidden-2',
            nextInteractionIcon: 'calendar',
            nextInteractionColor: '#abcdef',
          }),
          personEntity(rightId),
        ]
      }
      if (entity === CustomerPersonProfile) return [personProfile(leftId, companyId), personProfile(rightId)]
      if (entity === CustomerAddress) return [personAddress(leftId)]
      if (entity === CustomerEntity && where.kind === 'company') {
        return [{ id: companyId, kind: 'company', tenantId, organizationId, displayName: 'Linked Corp' }]
      }
      return []
    })
    mockRecordAccessFixture = createRecordAccessFixture({
      decisions: { 'customers:customer_entity': { kind: 'unrestricted' } },
      fieldLevels: {
        'customers:customer_entity': {
          nextInteractionRefId: 'hidden',
        },
      },
    })

    const response = await GET(getRequest())

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.left.fields.nextInteraction).toEqual({
      at: '2026-12-01T09:00:00.000Z',
      name: 'Public Follow-up',
      refId: null,
      icon: 'calendar',
      color: '#abcdef',
    })
    expect(JSON.stringify(body)).not.toContain('ref-hidden-2')
  })

  describe('survivorId directional preflight (#12461)', () => {
    const thirdId = '66666666-6666-4666-8666-666666666666'
    const withSurvivor = (survivorId?: string) =>
      new Request(`http://localhost/api/customers/people/merge?left=${leftId}&right=${rightId}${survivorId ? `&survivorId=${survivorId}` : ''}`)
    const lastParticipantInput = () => (collectEntityMergeParticipantPreviews.mock.calls as unknown[][]).at(-1)![0] as {
      survivorId: string
      sourceId: string
      decisionContext: { leftId: string; rightId: string }
      relatedRecords: Array<{ survivorId: string; sourceId: string }>
    }

    beforeEach(() => {
      mockRecordAccessFixture = createRecordAccessFixture({
        decisions: { 'customers:customer_entity': { kind: 'unrestricted' } },
      })
    })

    it('defaults to the left record as survivor when survivorId is omitted', async () => {
      const response = await GET(withSurvivor())
      expect(response.status).toBe(200)
      expect((await response.json()).survivorId).toBe(leftId)
      const input = lastParticipantInput()
      expect(input).toMatchObject({ survivorId: leftId, sourceId: rightId, decisionContext: { leftId, rightId } })
      expect(input.relatedRecords[0]).toEqual({ entityId: 'customers:customer_person_profile', survivorId: `profile-${leftId}`, sourceId: `profile-${rightId}` })
    })

    it('swaps survivor and source for the participant input and preflight when survivorId is the right record', async () => {
      const response = await GET(withSurvivor(rightId))
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.survivorId).toBe(rightId)
      expect(body.left.id).toBe(leftId)
      expect(body.right.id).toBe(rightId)
      for (const input of [lastParticipantInput(), customerMergePreflight.mock.calls.at(-1)![0] as ReturnType<typeof lastParticipantInput>]) {
        expect(input).toMatchObject({ survivorId: rightId, sourceId: leftId, decisionContext: { leftId, rightId } })
        expect(input.relatedRecords[0]).toMatchObject({ survivorId: `profile-${rightId}`, sourceId: `profile-${leftId}` })
      }
    })

    it('accepts an explicit left survivorId and keeps the comparison columns fixed', async () => {
      const response = await GET(withSurvivor(leftId))
      expect(response.status).toBe(200)
      expect((await response.json()).survivorId).toBe(leftId)
      expect(lastParticipantInput()).toMatchObject({ survivorId: leftId, sourceId: rightId, decisionContext: { leftId, rightId } })
    })

    it('rejects a third-record survivorId with 400 before loading previews', async () => {
      const response = await GET(withSurvivor(thirdId))
      expect(response.status).toBe(400)
      expect(collectEntityMergeParticipantPreviews).not.toHaveBeenCalled()
      expect(customerMergePreflight).not.toHaveBeenCalled()
    })

    it('rejects a malformed survivorId with 400', async () => {
      const response = await GET(withSurvivor('not-a-uuid'))
      expect(response.status).toBe(400)
      expect(collectEntityMergeParticipantPreviews).not.toHaveBeenCalled()
    })
  })
})
