import { databaseDeclarations } from '../database'
import { validateDeclaredDatabaseBinding } from '@open-mercato/shared/lib/db/declarations'

const EUDR_PLOT_IMPORT_QUEUE = 'eudr-plot-import'

jest.mock('@open-mercato/shared/lib/db/declarations', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/db/declarations'),
  validateDeclaredDatabaseBinding: jest.fn(),
}))

const provider = databaseDeclarations.jobProviders![0]
const tenantA = '11111111-1111-4111-8111-111111111111'
const tenantB = '22222222-2222-4222-8222-222222222222'
const orgA = '33333333-3333-4333-8333-333333333333'
const orgB = '44444444-4444-4444-8444-444444444444'

const resolve = (payload: unknown, metadata?: Record<string, unknown>) =>
  provider.resolve({ queue: EUDR_PLOT_IMPORT_QUEUE, workerIds: [], payload, metadata })

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(validateDeclaredDatabaseBinding).mockResolvedValue(true)
})

it('matches the eudr-plot-import queue and resolves a validated tenant context', async () => {
  expect(provider.matches({ queue: EUDR_PLOT_IMPORT_QUEUE, workerIds: [], payload: {} })).toBe(true)
  expect(provider.matches({ queue: 'other-queue', workerIds: [], payload: {} })).toBe(false)

  await expect(resolve({ scope: { tenantId: tenantA.toUpperCase(), organizationId: orgA } }, { tenantId: tenantA }))
    .resolves.toMatchObject({ kind: 'tenant', tenantId: tenantA })

  expect(validateDeclaredDatabaseBinding).toHaveBeenCalledWith(
    { context: expect.objectContaining({ kind: 'tenant', tenantId: tenantA }), organization: { id: orgA } },
    { requireValidator: true },
  )
})

it('rejects missing or conflicting tenant and organization identities', async () => {
  await expect(resolve({})).rejects.toThrow(/tenant/)
  await expect(resolve({ scope: { tenantId: tenantA } }, { tenantId: tenantB })).rejects.toThrow(/tenant/)
  await expect(resolve({ organizationId: orgA, scope: { tenantId: tenantA, organizationId: orgB } }))
    .rejects.toThrow(/organization/)
  expect(validateDeclaredDatabaseBinding).not.toHaveBeenCalled()
})

it('fails closed when the tenant binding is not persisted or active', async () => {
  jest.mocked(validateDeclaredDatabaseBinding).mockResolvedValue(false)
  await expect(resolve({ scope: { tenantId: tenantA, organizationId: orgA } }))
    .rejects.toThrow(/active tenant binding/)
})
