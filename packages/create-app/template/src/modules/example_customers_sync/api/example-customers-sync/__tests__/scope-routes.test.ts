/** @jest-environment node */

const enqueue = jest.fn(async () => undefined)
const resolveContainerValue = jest.fn()
const resolveOrganizationScopeForRequest = jest.fn()
const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const interactionId = '33333333-3333-4333-8333-333333333333'
const todoId = '44444444-4444-4444-8444-444444444444'

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: async () => ({
    sub: 'user-1',
    tenantId,
    orgId: organizationId,
    roles: ['admin'],
  }),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({ resolve: resolveContainerValue }),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (_key: string, fallback: string) => fallback }),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => resolveOrganizationScopeForRequest(...args),
}))

jest.mock('../../../lib/queue', () => ({
  EXAMPLE_CUSTOMERS_SYNC_RECONCILE_QUEUE: 'example-customers-sync-reconcile',
  getExampleCustomersSyncQueue: () => ({ enqueue }),
}))

import { GET as listMappings } from '../mappings/route'
import { POST as reconcile } from '../reconcile/route'

const mappingRow = {
  id: '55555555-5555-4555-8555-555555555555',
  interaction_id: interactionId,
  todo_id: todoId,
  sync_status: 'synced',
  last_synced_at: null,
  last_error: null,
  source_updated_at: null,
  created_at: '2026-01-01T00:00:00.000Z',
  updated_at: '2026-01-02T00:00:00.000Z',
  organization_id: organizationId,
  tenant_id: tenantId,
}

function makeEntityManager(rows: unknown[]) {
  const builder: Record<string, unknown> = {}
  for (const method of ['selectFrom', 'select', 'where', 'orderBy', 'limit']) {
    builder[method] = () => builder
  }
  builder.execute = async () => rows
  const entityManager = { fork: () => entityManager, getKysely: () => builder }
  return entityManager
}

function registerContainer(reader: unknown) {
  const entityManager = makeEntityManager([mappingRow])
  resolveContainerValue.mockImplementation((name: string) => {
    if (name === 'em') return entityManager
    if (name === 'customerInteractionReader') return reader
    throw new Error(`Unexpected container resolve: ${name}`)
  })
  return entityManager
}

describe('example customers sync route scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('rejects reconcile with an explicit body organization before queue or container access', async () => {
    resolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId,
      selectedId: organizationId,
      filterIds: [],
      allowedIds: [organizationId],
    })

    const response = await reconcile(new Request('http://localhost/api/example-customers-sync/reconcile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId }),
    }))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(enqueue).not.toHaveBeenCalled()
    expect(resolveContainerValue).not.toHaveBeenCalled()
  })

  it('rejects mappings when allowed organizations are explicitly empty before any data access', async () => {
    resolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId,
      selectedId: organizationId,
      filterIds: null,
      allowedIds: [],
    })

    const response = await listMappings(new Request('http://localhost/api/example-customers-sync/mappings'))

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual({ error: 'Forbidden' })
    expect(resolveContainerValue).not.toHaveBeenCalled()
  })
})

describe('example customers sync mappings interaction lookup', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resolveOrganizationScopeForRequest.mockResolvedValue({
      tenantId,
      selectedId: organizationId,
      filterIds: [organizationId],
      allowedIds: [organizationId],
    })
  })

  it('reads interaction summaries through the customers reader within the request organizations', async () => {
    const customer = { id: '66666666-6666-4666-8666-666666666666', displayName: 'Ada Lovelace', kind: 'person' }
    const reader = {
      loadInteractionSummaries: jest.fn(async () => [{
        id: interactionId,
        entityId: customer.id,
        title: 'Call back',
        status: 'planned',
        interactionType: 'task',
        customer,
      }]),
    }
    const entityManager = registerContainer(reader)

    const response = await listMappings(new Request('http://localhost/api/example-customers-sync/mappings'))

    expect(response.status).toBe(200)
    expect(reader.loadInteractionSummaries).toHaveBeenCalledWith(
      entityManager,
      { tenantId, organizationIds: [organizationId] },
      [interactionId],
    )
    const body = await response.json()
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({
      interactionId,
      todoId,
      interaction: { id: interactionId, title: 'Call back', status: 'planned', interactionType: 'task', customer },
    })
    expect(body.items[0].interaction).not.toHaveProperty('entityId')
  })

  it('lists mappings without interaction details when the customers reader is not registered', async () => {
    registerContainer(undefined)

    const response = await listMappings(new Request('http://localhost/api/example-customers-sync/mappings'))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.items).toHaveLength(1)
    expect(body.items[0]).toMatchObject({ interactionId, todoId, interaction: null })
  })
})
