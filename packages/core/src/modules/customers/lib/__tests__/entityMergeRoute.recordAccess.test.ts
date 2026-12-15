/** @jest-environment node */

import { createRecordAccessFixture, type RecordAccessFixture } from '@open-mercato/shared/lib/access/__fixtures__/recordAccessFixture'

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const leftId = '33333333-3333-4333-8333-333333333333'
const rightId = '44444444-4444-4444-8444-444444444444'
const companyId = '55555555-5555-4555-8555-555555555555'

const findWithDecryption = jest.fn()
const userHasAllFeatures = jest.fn(async () => true)
const collectEntityMergeParticipantPreviews = jest.fn(async () => [])
const customerMergePreflight = jest.fn(async () => ({ blockers: [], warnings: [], requiresConfirmation: [] }))
let mockRecordAccessFixture: RecordAccessFixture | null = null

function makeContainer() {
  return {
    hasRegistration: jest.fn((key: string) =>
      key === 'accessScopeQueryHook' || key === 'accessScopeFieldHook'
        ? mockRecordAccessFixture !== null
        : false,
    ),
    resolve: jest.fn((key: string) => {
      if (key === 'rbacService') return { userHasAllFeatures }
      if (key === 'accessScopeQueryHook') return mockRecordAccessFixture?.queryHook ?? null
      if (key === 'accessScopeFieldHook') return mockRecordAccessFixture?.fieldHook ?? null
      return undefined
    }),
  }
}

const context = {
  auth: { sub: 'user-1', tenantId, orgId: organizationId, roles: ['admin'], isApiKey: false },
  selectedOrganizationId: organizationId,
  container: makeContainer(),
  em: {},
  commandContext: { container: makeContainer(), auth: { sub: 'user-1', tenantId, orgId: organizationId } },
}

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

jest.mock('@open-mercato/shared/lib/crud/custom-fields', () => ({
  loadCustomFieldValues: jest.fn(async () => ({})),
}))

jest.mock('../customFieldRouting', () => ({
  CUSTOMER_ENTITY_ID: 'customers:customer_entity',
  PERSON_ENTITY_ID: 'customers:customer_person_profile',
  COMPANY_ENTITY_ID: 'customers:customer_company_profile',
  resolvePersonCustomFieldRouting: jest.fn(async () => ({})),
  resolveCompanyCustomFieldRouting: jest.fn(async () => ({})),
  mergePersonCustomFieldValues: jest.fn(() => ({})),
  mergeCompanyCustomFieldValues: jest.fn(() => ({})),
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

import { CustomerEntity, CustomerPersonProfile } from '../../data/entities'
import { customerMergeRoute } from '../entityMergeRoute'

describe('customerMergeRoute GET record-access guard', () => {
  const { GET } = customerMergeRoute('person')

  const personEntity = (id: string) => ({
    id,
    kind: 'person',
    tenantId,
    organizationId,
    displayName: `Person ${id}`,
    isActive: true,
    createdAt: new Date('2026-11-24T10:00:00.000Z'),
    updatedAt: new Date('2026-11-24T10:00:00.000Z'),
  })

  const personProfile = (entityId: string, linkedCompanyId?: string) => ({
    id: `profile-${entityId}`,
    entity: { id: entityId },
    firstName: 'Ada',
    lastName: 'Lovelace',
    company: linkedCompanyId ? { id: linkedCompanyId } : null,
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockRecordAccessFixture = null
    context.container = makeContainer()
    context.commandContext = { container: context.container, auth: { sub: 'user-1', tenantId, orgId: organizationId } }
    findWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
      if (entity === CustomerEntity && where.kind === 'person') return [personEntity(leftId), personEntity(rightId)]
      if (entity === CustomerPersonProfile) return [personProfile(leftId, companyId), personProfile(rightId)]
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

  it('returns 200 with previews when record access allows customers:customer_entity', async () => {
    mockRecordAccessFixture = createRecordAccessFixture({
      decisions: { 'customers:customer_entity': { kind: 'unrestricted' } },
    })

    const response = await GET(getRequest())

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.left.id).toBe(leftId)
    expect(body.right.id).toBe(rightId)
    expect(body.left.fieldLabels.companyEntityId).toBe('Linked Corp')
  })
})
