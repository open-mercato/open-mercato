import { validateDeclaredDatabaseBinding } from '@open-mercato/shared/lib/db/declarations'
import { databaseDeclarations } from '../database'

jest.mock('@open-mercato/shared/lib/db/declarations', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/db/declarations'),
  validateDeclaredDatabaseBinding: jest.fn(),
}))

const provider = databaseDeclarations.jobProviders![0]
const queue = 'example-todos-bulk-complete'
const tenantId = '820a5378-bd74-493a-a9be-cf9770f65c27'
const organizationId = '52fedd83-3904-4a43-92a4-ca4773939cf6'
const payload = { operationId: 'legacy-job', scope: { tenantId, organizationId } }
const job = { queue, workerIds: ['example:todos-bulk-complete'], payload }

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(validateDeclaredDatabaseBinding).mockResolvedValue(true)
})

it('validates the tenant and organization of an existing queued Todo payload', async () => {
  expect(provider.matches(job)).toBe(true)
  expect(provider.matches({ ...job, queue: 'example-todos-bulk-dispatch' })).toBe(false)
  const context = { kind: 'tenant', tenantId, source: 'worker', operation: queue }
  await expect(provider.resolve(job)).resolves.toEqual(context)
  expect(validateDeclaredDatabaseBinding).toHaveBeenCalledWith(
    { context, organization: { id: organizationId } },
    { requireValidator: true },
  )
})

it('rejects a conflicting tenant from transport metadata before lookup', async () => {
  await expect(provider.resolve({ ...job, metadata: { tenantId: organizationId } })).rejects.toThrow('Conflicting')
  expect(validateDeclaredDatabaseBinding).not.toHaveBeenCalled()
})

it('rejects a payload without Todo scope even if metadata supplies a tenant', async () => {
  await expect(provider.resolve({ ...job, payload: {}, metadata: { tenantId } })).rejects.toThrow()
  expect(validateDeclaredDatabaseBinding).not.toHaveBeenCalled()
})

it('rejects a tenant or organization that fails persisted binding validation', async () => {
  jest.mocked(validateDeclaredDatabaseBinding).mockResolvedValue(false)
  await expect(provider.resolve(job)).rejects.toThrow('persisted active tenant binding')
})
