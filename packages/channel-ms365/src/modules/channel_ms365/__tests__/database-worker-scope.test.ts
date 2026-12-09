import { databaseDeclarations } from '../database'
import { validateDeclaredDatabaseBinding } from '@open-mercato/shared/lib/db/declarations'
import { CONTACTS_IMPORT_QUEUE, CONTACTS_IMPORT_RETENTION_QUEUE } from '../lib/contacts-import-queue'

jest.mock('@open-mercato/shared/lib/db/declarations', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/db/declarations'), validateDeclaredDatabaseBinding: jest.fn(),
}))
const provider = databaseDeclarations.jobProviders![0]
const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '22222222-2222-4222-8222-222222222222'
const organizationId = '33333333-3333-4333-8333-333333333333'
const userId = '44444444-4444-4444-8444-444444444444'
const importId = '55555555-5555-4555-8555-555555555555'
const resolve = (payload: unknown, metadata?: Record<string, unknown>) =>
  provider.resolve({ queue: CONTACTS_IMPORT_QUEUE, workerIds: [], payload, metadata })

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(validateDeclaredDatabaseBinding).mockResolvedValue(true)
})

it('owns only the contacts import queue', () => {
  expect(databaseDeclarations.jobProviders).toHaveLength(1)
  expect(provider.matches({ queue: CONTACTS_IMPORT_QUEUE, workerIds: [], payload: {} })).toBe(true)
  expect(provider.matches({ queue: CONTACTS_IMPORT_RETENTION_QUEUE, workerIds: [], payload: {} })).toBe(false)
})

it('resolves the tenant from the nested job scope after persisted binding validation', async () => {
  await expect(resolve({ importId, scope: { tenantId, organizationId, userId } })).resolves.toMatchObject({
    kind: 'tenant',
    tenantId,
    source: 'worker',
    operation: CONTACTS_IMPORT_QUEUE,
  })
  expect(validateDeclaredDatabaseBinding).toHaveBeenCalledWith(
    { context: expect.objectContaining({ tenantId }), organization: { id: organizationId } },
    { requireValidator: true },
  )
})

it('accepts matching queue metadata', async () => {
  await expect(resolve({ importId, scope: { tenantId, organizationId, userId } }, { tenantId })).resolves.toMatchObject({ tenantId })
})

it.each([
  { importId },
  { importId, scope: { tenantId: 'invalid', organizationId } },
  { importId, scope: { tenantId, organizationId: 'invalid' } },
  { importId, scope: { tenantId } },
])('rejects a missing or invalid scope before binding work (%j)', async (payload) => {
  await expect(resolve(payload)).rejects.toThrow()
  expect(validateDeclaredDatabaseBinding).not.toHaveBeenCalled()
})

it('rejects conflicting queue metadata', async () => {
  await expect(resolve({ importId, scope: { tenantId, organizationId, userId } }, { tenantId: otherTenantId })).rejects.toThrow('conflicting')
  expect(validateDeclaredDatabaseBinding).not.toHaveBeenCalled()
})

it('rejects a removed persisted tenant or organization', async () => {
  jest.mocked(validateDeclaredDatabaseBinding).mockResolvedValue(false)
  await expect(resolve({ importId, scope: { tenantId, organizationId, userId } })).rejects.toThrow('persisted active')
})
