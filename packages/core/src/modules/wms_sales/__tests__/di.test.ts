import { E } from '#generated/entities.ids.generated'
import {
  WMS_ORDER_RESERVATION_LABELS,
  WMS_SALES_ORDER_SCOPE_LOOKUP,
} from '@open-mercato/core/modules/wms/lib/integrationLabels'
import { isProcessDiRegistrar } from '@open-mercato/shared/lib/di/process-registrar'
import { checkScopedSalesOrderExists, register } from '../di'

describe('wms_sales DI registration', () => {
  it('registers reservation label lookup and sales order scope lookup tokens', () => {
    const registered: Record<string, unknown> = {}
    const container = {
      register: jest.fn((entries: Record<string, unknown>) => {
        Object.assign(registered, entries)
      }),
    }

    register(container as never)

    expect(isProcessDiRegistrar(register)).toBe(true)
    expect(container.register).toHaveBeenCalledTimes(1)
    expect(registered).toHaveProperty(WMS_ORDER_RESERVATION_LABELS)
    expect(registered).toHaveProperty(WMS_SALES_ORDER_SCOPE_LOOKUP)
  })

  it('checkScopedSalesOrderExists returns true when QueryEngine finds the scoped order and false otherwise', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce({ items: [{ id: 'order-1' }] })
      .mockResolvedValueOnce({ items: [] })
    const resolver = {
      resolve: (name: string) => {
        if (name === 'queryEngine') return { query }
        throw new Error(`Unexpected dependency: ${name}`)
      },
    }

    await expect(
      checkScopedSalesOrderExists('order-1', { tenantId: 'tenant-1', organizationId: 'org-1' }, resolver),
    ).resolves.toBe(true)
    await expect(
      checkScopedSalesOrderExists('order-2', { tenantId: 'tenant-1', organizationId: 'org-2' }, resolver),
    ).resolves.toBe(false)

    expect(query).toHaveBeenNthCalledWith(
      1,
      E.sales.sales_order,
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        filters: { id: { $eq: 'order-1' } },
      }),
    )
    expect(query).toHaveBeenNthCalledWith(
      2,
      E.sales.sales_order,
      expect.objectContaining({
        tenantId: 'tenant-1',
        organizationId: 'org-2',
        filters: { id: { $eq: 'order-2' } },
      }),
    )
  })
})
