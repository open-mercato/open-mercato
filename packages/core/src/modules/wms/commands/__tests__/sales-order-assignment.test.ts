/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'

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

function createEm() {
  const persisted: unknown[] = []
  const em = {
    persisted,
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => {
      const record = { id: 'assignment-new', ...payload }
      persisted.push(record)
      return record
    }),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
    fork: jest.fn(),
  }
  em.fork.mockReturnValue(em)
  return em
}

function createCtx(em: ReturnType<typeof createEm>) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    auth: { sub: 'user-1', tenantId: TENANT, orgId: ORG },
    organizationScope: null,
    selectedOrganizationId: ORG,
    organizationIds: [ORG],
  }
}

describe('wms sales order warehouse assignment commands', () => {
  beforeAll(async () => {
    await import('../sales-order-assignment')
  })

  it('assigns a warehouse to a sales order', async () => {
    const em = createEm()
    em.findOne
      .mockResolvedValueOnce({
        id: 'warehouse-1',
        tenantId: TENANT,
        organizationId: ORG,
        isActive: true,
      })
      .mockResolvedValueOnce(null)

    const handler = commandRegistry.get('wms.sales-order.assign-warehouse')
    const result = await handler!.execute!(
      {
        salesOrderId: 'order-1',
        warehouseId: 'warehouse-1',
        tenantId: TENANT,
        organizationId: ORG,
      },
      createCtx(em),
    )

    expect(result).toEqual({
      assignmentId: 'assignment-new',
      warehouseId: 'warehouse-1',
    })
    expect(em.create).toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalled()
  })

<<<<<<< HEAD
=======
  it('returns 404 without writing when the scoped lookup finds no order', async () => {
    const em = createEm()
    const checkSalesOrderExists = jest.fn().mockResolvedValue(false)
    em.findOne.mockResolvedValueOnce({
      id: 'warehouse-1',
      tenantId: TENANT,
      organizationId: ORG,
      isActive: true,
    })
    const handler = commandRegistry.get('wms.sales-order.assign-warehouse')

    await expect(handler!.execute!({
      salesOrderId: 'order-1',
      warehouseId: 'warehouse-1',
      tenantId: TENANT,
      organizationId: ORG,
    }, createCtx(em, checkSalesOrderExists))).rejects.toMatchObject({
      status: 404,
      body: { error: 'Sales order not found.' },
    })

    expect(em.findOne).toHaveBeenCalledTimes(1)
    expect(em.create).not.toHaveBeenCalled()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses assignments while order verification is unavailable', async () => {
    const em = createEm()
    em.findOne.mockResolvedValueOnce({
      id: 'warehouse-1',
      tenantId: TENANT,
      organizationId: ORG,
      isActive: true,
    })
    const handler = commandRegistry.get('wms.sales-order.assign-warehouse')!

    await expect(handler.execute({
      salesOrderId: 'order-1',
      warehouseId: 'warehouse-1',
      tenantId: TENANT,
      organizationId: ORG,
    }, createCtx(em, null))).rejects.toMatchObject({
      status: 503,
      body: { code: 'sales_order_scope_verification_unavailable' },
    })
    expect(em.persist).not.toHaveBeenCalled()
  })

  it.each([
    { tenantId: TENANT, organizationId: 'org-2' },
    { tenantId: 'tenant-2', organizationId: ORG },
  ])('validates assignment scope before any lookups (%j)', async (scope) => {
    const em = createEm()
    const checkSalesOrderExists = jest.fn()
    const handler = commandRegistry.get('wms.sales-order.assign-warehouse')
    const input = { salesOrderId: 'order-1', warehouseId: 'warehouse-1', ...scope }
    const expectedStatus = scope.tenantId !== TENANT ? 404 : 403

    await expect(handler!.prepare!(input, createCtx(em, checkSalesOrderExists))).rejects.toMatchObject({ status: expectedStatus })
    await expect(handler!.execute!(input, createCtx(em, checkSalesOrderExists))).rejects.toMatchObject({ status: expectedStatus })
    expect(em.findOne).not.toHaveBeenCalled()
    expect(checkSalesOrderExists).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  it.each(['assign-warehouse', 'unassign-warehouse'])(
    'requires the reservation feature in the target organization before %s',
    async (action) => {
      const em = createEm()
      const checkSalesOrderExists = jest.fn()
      const grants = jest.fn(async (_user: string, _features: string[], scope: { organizationId: string }) =>
        scope.organizationId === ORG)
      const ctx = {
        ...createCtx(em, checkSalesOrderExists, grants),
        organizationScope: { tenantId: TENANT, selectedId: ORG, allowedIds: [ORG, 'org-2'], filterIds: [ORG, 'org-2'] },
      }
      const handler = commandRegistry.get(`wms.sales-order.${action}`)!
      const input = { salesOrderId: 'order-1', warehouseId: 'warehouse-1', tenantId: TENANT, organizationId: 'org-2' }

      if (handler.prepare) await expect(handler.prepare(input, ctx)).rejects.toMatchObject({ status: 403 })
      await expect(handler.execute(input, ctx)).rejects.toMatchObject({ status: 403 })
      expect(grants).toHaveBeenCalledWith('user-1', ['wms.manage_reservations'], {
        tenantId: TENANT,
        organizationId: 'org-2',
      })
      expect(checkSalesOrderExists).not.toHaveBeenCalled()
      expect(em.findOne).not.toHaveBeenCalled()
      expect(em.flush).not.toHaveBeenCalled()
    },
  )

  it('rejects an unassignment outside the actor organization before reading the assignment', async () => {
    const em = createEm()
    const handler = commandRegistry.get('wms.sales-order.unassign-warehouse')
    const input = { salesOrderId: 'order-1', tenantId: TENANT, organizationId: 'org-2' }

    await expect(handler!.prepare!(input, createCtx(em))).rejects.toMatchObject({ status: 403 })
    await expect(handler!.execute!(input, createCtx(em))).rejects.toMatchObject({ status: 403 })
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

>>>>>>> 540d45783e (fix(shared,auth): return 404 on cross-tenant write scope mismatch and unknown user ACL (#13964) (#14598))
  it('soft-deletes an explicit assignment on unassign', async () => {
    const em = createEm()
    const existing = {
      id: 'assignment-1',
      salesOrderId: 'order-1',
      warehouse: { id: 'warehouse-1' },
      deletedAt: null as Date | null,
    }
    em.findOne.mockResolvedValue(existing)

    const handler = commandRegistry.get('wms.sales-order.unassign-warehouse')
    const result = await handler!.execute!(
      {
        salesOrderId: 'order-1',
        tenantId: TENANT,
        organizationId: ORG,
      },
      createCtx(em),
    )

    expect(result).toEqual({ ok: true })
    expect(existing.deletedAt).toBeInstanceOf(Date)
    expect(em.flush).toHaveBeenCalled()
  })
})
