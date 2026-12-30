/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { enforceCommandReplayAuthorization } from '@open-mercato/shared/lib/commands/replay-authorization'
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

function createCtx(
  em: ReturnType<typeof createEm>,
  checkSalesOrderExists: jest.Mock | null = jest.fn().mockResolvedValue(true),
  userHasAllFeatures = jest.fn().mockResolvedValue(true),
) {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === WMS_SALES_ORDER_SCOPE_LOOKUP) return checkSalesOrderExists ?? undefined
        if (name === 'rbacService') return { userHasAllFeatures }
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
    const { registerSalesOrderWarehouseAssignmentCommands } = await import('../sales-order-assignment')
    registerSalesOrderWarehouseAssignmentCommands()
  })

  it('assigns a warehouse to a sales order', async () => {
    const em = createEm()
    const checkSalesOrderExists = jest.fn().mockResolvedValue(true)
    em.findOne
      .mockResolvedValueOnce({
        id: 'warehouse-1',
        tenantId: TENANT,
        organizationId: ORG,
        isActive: true,
      })
      .mockResolvedValueOnce(null)

    const handler = commandRegistry.get('wms.sales-order.assign-warehouse')
    const ctx = createCtx(em, checkSalesOrderExists)
    const result = await handler!.execute!(
      {
        salesOrderId: 'order-1',
        warehouseId: 'warehouse-1',
        tenantId: TENANT,
        organizationId: ORG,
      },
      ctx,
    )

    expect(result).toEqual({
      assignmentId: 'assignment-new',
      warehouseId: 'warehouse-1',
    })
    expect(checkSalesOrderExists).toHaveBeenCalledWith(
      'order-1',
      { tenantId: TENANT, organizationId: ORG },
      ctx.container,
    )
    expect(em.create).toHaveBeenCalled()
    expect(em.flush).toHaveBeenCalled()
  })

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

  it('restores the previous warehouse when undoing a warehouse reassignment (#11525)', async () => {
    const warehouseA = { id: 'warehouse-a', tenantId: TENANT, organizationId: ORG, isActive: true }
    const warehouseB = { id: 'warehouse-b', tenantId: TENANT, organizationId: ORG, isActive: true }
    const assignment = {
      id: 'assignment-1',
      salesOrderId: 'order-1',
      warehouse: warehouseA as { id: string },
      notes: 'original note' as string | null,
      organizationId: ORG,
      tenantId: TENANT,
      assignedBy: 'user-1' as string | null,
      deletedAt: null as Date | null,
      updatedAt: new Date(),
    }

    const em = createEm()
    const deleteByTags = jest.fn(async () => 1)
    const ctx = {
      ...createCtx(em),
      container: {
        resolve: (name: string) => {
          if (name === 'em') return em
          if (name === WMS_SALES_ORDER_SCOPE_LOOKUP) return async () => true
          if (name === 'rbacService') return { userHasAllFeatures: async () => true }
          if (name === 'cache') return { deleteByTags }
          throw new Error(`Unexpected resolve: ${name}`)
        },
      },
    }

    const handler = commandRegistry.get('wms.sales-order.assign-warehouse')!
    const input = {
      salesOrderId: 'order-1',
      warehouseId: 'warehouse-b',
      notes: 'reassigned note',
      tenantId: TENANT,
      organizationId: ORG,
    }

    em.findOne
      .mockResolvedValueOnce(assignment) // prepare -> loadAssignment (currently warehouseA)
      .mockResolvedValueOnce(warehouseB) // execute -> load Warehouse B
      .mockResolvedValueOnce(assignment) // execute -> loadAssignment
      .mockResolvedValueOnce(assignment) // captureAfter -> loadAssignment (now warehouseB)
      .mockResolvedValueOnce(assignment) // undo -> loadAssignment by id
      .mockResolvedValueOnce(warehouseA) // undo -> load Warehouse A

    const prepared = await handler.prepare!(input, ctx as never)
    const result = await handler.execute!(input, ctx as never)
    expect(assignment.warehouse).toBe(warehouseB)

    const afterSnapshot = await handler.captureAfter!(input, result, ctx as never)
    // Mirrors CommandBus.execute: snapshotsWithAfter = { ...snapshots, after: afterSnapshot }
    const logMeta = await handler.buildLog!({
      input,
      result,
      ctx: ctx as never,
      snapshots: { ...(prepared as Record<string, unknown>), after: afterSnapshot },
    })

    const undoPayload = (logMeta?.payload as { undo?: Record<string, unknown> })?.undo
    expect(undoPayload).toEqual({
      before: expect.objectContaining({ id: 'assignment-1', warehouseId: 'warehouse-a', notes: 'original note' }),
      after: expect.objectContaining({ id: 'assignment-1', warehouseId: 'warehouse-b', notes: 'reassigned note' }),
    })

    await handler.undo!({
      input,
      logEntry: { commandPayload: logMeta?.payload },
      ctx: ctx as never,
    } as never)

    expect(assignment.warehouse).toBe(warehouseA)
    expect(assignment.notes).toBe('original note')
    expect(assignment.deletedAt).toBeNull()
    expect(deleteByTags).toHaveBeenCalled()
  })

  it('also restores legacy double-nested after snapshots on undo (#11525)', async () => {
    const warehouseA = { id: 'warehouse-a', tenantId: TENANT, organizationId: ORG, isActive: true }
    const warehouseB = { id: 'warehouse-b', tenantId: TENANT, organizationId: ORG, isActive: true }
    const assignment = {
      id: 'assignment-1',
      salesOrderId: 'order-1',
      warehouse: warehouseB as { id: string },
      notes: 'reassigned' as string | null,
      organizationId: ORG,
      tenantId: TENANT,
      deletedAt: null as Date | null,
      updatedAt: new Date(),
    }

    const em = createEm()
    em.findOne
      .mockResolvedValueOnce(assignment)
      .mockResolvedValueOnce(warehouseA)

    const handler = commandRegistry.get('wms.sales-order.assign-warehouse')!
    await handler.undo!({
      logEntry: {
        commandPayload: {
          undo: {
            before: {
              id: 'assignment-1',
              salesOrderId: 'order-1',
              warehouseId: 'warehouse-a',
              notes: 'before note',
              organizationId: ORG,
              tenantId: TENANT,
            },
            after: {
              after: {
                id: 'assignment-1',
                salesOrderId: 'order-1',
                warehouseId: 'warehouse-b',
                notes: 'reassigned',
                organizationId: ORG,
                tenantId: TENANT,
              },
            },
          },
        },
      },
      ctx: createCtx(em) as never,
    } as never)

    expect(assignment.warehouse).toBe(warehouseA)
    expect(assignment.notes).toBe('before note')
  })

  it('soft-deletes an initial assignment on undo when before is null or previous warehouse was deleted', async () => {
    const em = createEm()
    const assignment = {
      id: 'assignment-1',
      salesOrderId: 'order-1',
      warehouse: { id: 'warehouse-b' },
      notes: null as string | null,
      organizationId: ORG,
      tenantId: TENANT,
      deletedAt: null as Date | null,
    }
    em.findOne.mockResolvedValueOnce(assignment)

    const handler = commandRegistry.get('wms.sales-order.assign-warehouse')!
    await handler.undo!({
      logEntry: {
        commandPayload: {
          undo: {
            before: null,
            after: {
              id: 'assignment-1',
              salesOrderId: 'order-1',
              warehouseId: 'warehouse-b',
              notes: null,
              organizationId: ORG,
              tenantId: TENANT,
            },
          },
        },
      },
      ctx: createCtx(em) as never,
    } as never)

    expect(assignment.deletedAt).toBeInstanceOf(Date)
    expect(em.flush).toHaveBeenCalledTimes(1)

    const missingPrevAssignment = { ...assignment, deletedAt: null as Date | null }
    em.findOne.mockResolvedValueOnce(missingPrevAssignment).mockResolvedValueOnce(null)
    await handler.undo!({
      logEntry: {
        commandPayload: {
          undo: {
            before: {
              id: 'assignment-1',
              salesOrderId: 'order-1',
              warehouseId: 'warehouse-deleted',
              notes: null,
              organizationId: ORG,
              tenantId: TENANT,
            },
            after: {
              id: 'assignment-1',
              salesOrderId: 'order-1',
              warehouseId: 'warehouse-b',
              notes: null,
              organizationId: ORG,
              tenantId: TENANT,
            },
          },
        },
      },
      ctx: createCtx(em) as never,
    } as never)

    expect(missingPrevAssignment.deletedAt).toBeInstanceOf(Date)
    expect(em.flush).toHaveBeenCalledTimes(2)
  })

  it.each(['assign-warehouse', 'unassign-warehouse'])(
    'checks current reservation permissions in the logged organization before undoing %s',
    async (action) => {
      const em = createEm()
      const userHasAllFeatures = jest.fn().mockResolvedValue(false)
      const handler = commandRegistry.get(`wms.sales-order.${action}`)!
      const snapshot = {
        id: 'assignment-1',
        salesOrderId: 'order-1',
        warehouseId: 'warehouse-1',
        organizationId: 'org-2',
        tenantId: TENANT,
        notes: null,
      }
      const ctx = {
        ...createCtx(em, jest.fn(), userHasAllFeatures),
        organizationScope: { tenantId: TENANT, selectedId: ORG, allowedIds: [ORG, 'org-2'], filterIds: [ORG, 'org-2'] },
      }

      await expect(enforceCommandReplayAuthorization({
        handler,
        operation: 'undo',
        ctx: ctx as never,
        logEntry: { commandPayload: { undo: { before: snapshot } } } as never,
        em,
      })).rejects.toMatchObject({ status: 403 })
      expect(userHasAllFeatures).toHaveBeenCalledWith(
        'user-1', ['wms.manage_reservations'], { tenantId: TENANT, organizationId: 'org-2' },
      )
      expect(em.findOne).not.toHaveBeenCalled()
    },
  )

  it('rejects cross-organization assignment undo with 403 before querying', async () => {
    const em = createEm()
    const handler = commandRegistry.get('wms.sales-order.assign-warehouse')!
    await expect(
      handler.undo!({
        logEntry: {
          commandPayload: {
            undo: {
              before: null,
              after: {
                id: 'assignment-1',
                salesOrderId: 'order-1',
                warehouseId: 'warehouse-b',
                notes: null,
                organizationId: 'org-other',
                tenantId: TENANT,
              },
            },
          },
        },
        ctx: createCtx(em) as never,
      } as never),
    ).rejects.toMatchObject({ status: 403 })
    expect(em.findOne).not.toHaveBeenCalled()
  })
})
