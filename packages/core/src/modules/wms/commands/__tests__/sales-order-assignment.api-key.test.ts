/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { WMS_SALES_ORDER_SCOPE_LOOKUP } from '../../lib/integrationLabels'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (emInstance: { findOne: jest.Mock }, entity: unknown, filters: unknown) =>
    emInstance.findOne(entity, filters),
}))

const TENANT = 'tenant-1'
const ORG = 'org-1'
const USER_ID = '11111111-1111-4111-8111-111111111111'
const KEY_ID = '22222222-2222-4222-8222-222222222222'
const KEY_CREATOR_ID = '33333333-3333-4333-8333-333333333333'

const WAREHOUSE = { id: 'warehouse-1', tenantId: TENANT, organizationId: ORG, isActive: true }
const INPUT = { salesOrderId: 'order-1', warehouseId: 'warehouse-1', tenantId: TENANT, organizationId: ORG }

type Auth = Record<string, unknown>

const sessionAuth: Auth = { sub: USER_ID, tenantId: TENANT, orgId: ORG }
const apiKeyAuth: Auth = {
  sub: `api_key:${KEY_ID}`,
  tenantId: TENANT,
  orgId: ORG,
  isApiKey: true,
  keyId: KEY_ID,
  keyName: 'integration',
  userId: KEY_CREATOR_ID,
}

function createEm() {
  const em = {
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => ({ id: 'assignment-new', ...payload })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  return em
}

function createCtx(em: ReturnType<typeof createEm>, auth: Auth) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === WMS_SALES_ORDER_SCOPE_LOOKUP) return async () => true
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth,
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

async function assign(auth: Auth, existing: Record<string, unknown> | null) {
  const em = createEm()
  em.findOne.mockResolvedValueOnce(WAREHOUSE).mockResolvedValueOnce(existing)
  const handler = commandRegistry.get('wms.sales-order.assign-warehouse')
  await handler!.execute!({ ...INPUT }, createCtx(em, auth) as never)
  return em
}

describe('wms.sales-order.assign-warehouse actor (assigned_by is a uuid column)', () => {
  beforeAll(async () => {
    const { registerSalesOrderWarehouseAssignmentCommands } = await import('../sales-order-assignment')
    registerSalesOrderWarehouseAssignmentCommands()
  })

  it('records the API key id, not the "api_key:<id>" subject, on a new assignment', async () => {
    const em = await assign(apiKeyAuth, null)
    expect(em.create).toHaveBeenCalledTimes(1)
    expect(em.create.mock.calls[0][1]).toMatchObject({ assignedBy: KEY_ID })
  })

  it('records the API key id when it updates an existing assignment', async () => {
    const existing: Record<string, unknown> = {
      id: 'assignment-1',
      salesOrderId: 'order-1',
      warehouse: { id: 'warehouse-0' },
      assignedBy: USER_ID,
      notes: null,
    }
    const em = await assign(apiKeyAuth, existing)
    expect(em.create).not.toHaveBeenCalled()
    expect(existing.assignedBy).toBe(KEY_ID)
  })

  it('keeps recording the user id for a session caller', async () => {
    const em = await assign(sessionAuth, null)
    expect(em.create.mock.calls[0][1]).toMatchObject({ assignedBy: USER_ID })
  })
})
