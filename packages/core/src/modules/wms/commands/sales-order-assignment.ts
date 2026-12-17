import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
<<<<<<< HEAD
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError, conflict } from '@open-mercato/shared/lib/crud/errors'
=======
import { assertCommandFeatures, withRequiredFeatures } from './featureGuard'
import type { CommandReplayAuthorizationArgs, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CrudHttpError, notFound } from '@open-mercato/shared/lib/crud/errors'
>>>>>>> 40ea67d936 (fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes (#12772))
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { SalesOrderWarehouseAssignment, Warehouse } from '../data/entities'
import type { SalesOrderWarehouseAssignInput, SalesOrderWarehouseUnassignInput } from '../data/validators'
import { z } from 'zod'
<<<<<<< HEAD
import { isSalesOrderCancelled, reserveInventoryForConfirmedOrder } from '../lib/salesOrderInventoryAutomation'
=======
import {
  WMS_SALES_ORDER_SCOPE_LOOKUP,
  type WmsSalesOrderScopeLookup,
} from '../lib/integrationLabels'
>>>>>>> 40ea67d936 (fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes (#12772))
import { invalidateWmsInventoryEnricherCache } from '../lib/invalidateInventoryEnricherCache'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { ensureOrganizationScope, ensureTenantScope } from './shared'

const assignmentFeatures = [['wms.manage_reservations']] as const

type AssignmentSnapshot = {
  id: string
  salesOrderId: string
  warehouseId: string
  notes: string | null
  organizationId: string
  tenantId: string
}

type AssignWarehouseUndoPayload = {
  before: AssignmentSnapshot | null
  after: AssignmentSnapshot | null
}

type UnassignWarehouseUndoPayload = {
  before: AssignmentSnapshot | null
}

// These commands emit no WMS event, so the enricher-cache subscribers never see
// them. `wms.sales-order-inventory` surfaces the assigned warehouse, so every
// path here that writes an assignment — including the undo handlers — drops the
// warehouse tag itself.
async function invalidateAssignmentEnricherCache(
  ctx: CommandRuntimeContext,
  tenantId: string | null | undefined,
): Promise<void> {
  await invalidateWmsInventoryEnricherCache(ctx.container, tenantId, 'warehouse')
}

function resolveScope(
  ctx: CommandRuntimeContext,
  fallback?: { tenantId?: string | null; organizationId?: string | null },
) {
  return {
    tenantId: fallback?.tenantId ?? ctx.auth?.tenantId ?? null,
    organizationId: fallback?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
  }
}

function ensureAssignmentScope(ctx: CommandRuntimeContext, scope: ReturnType<typeof resolveScope>): void {
  if (!ctx.auth) return
  if (scope.tenantId) ensureTenantScope(ctx, scope.tenantId)
  if (scope.organizationId) ensureOrganizationScope(ctx, scope.organizationId)
}

export function resolveAssignmentFeatureScope(
  input: { tenantId?: string | null; organizationId?: string | null },
  ctx: CommandRuntimeContext,
) {
  const scope = resolveScope(ctx, input)
  ensureAssignmentScope(ctx, scope)
  return scope
}

function resolveEm(ctx: CommandRuntimeContext): EntityManager {
  return (ctx.container.resolve('em') as EntityManager).fork()
}

async function loadAssignment(
  em: EntityManager,
  salesOrderId: string,
  scope: ReturnType<typeof resolveScope>,
): Promise<SalesOrderWarehouseAssignment | null> {
  if (!scope.organizationId || !scope.tenantId) return null
  return findOneWithDecryption(
    em,
    SalesOrderWarehouseAssignment,
    {
      salesOrderId,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      deletedAt: null,
    },
    undefined,
    scope as { organizationId: string; tenantId: string },
  )
}

function snapshotAssignment(
  assignment: SalesOrderWarehouseAssignment | null,
): AssignmentSnapshot | null {
  if (!assignment) return null
  const warehouseRel = assignment.warehouse as { id?: string } | undefined
  const warehouseId = warehouseRel?.id ?? ''
  return {
    id: assignment.id,
    salesOrderId: assignment.salesOrderId,
    warehouseId,
    notes: assignment.notes ?? null,
    organizationId: assignment.organizationId,
    tenantId: assignment.tenantId,
  }
}

<<<<<<< HEAD
=======
function isAssignmentSnapshot(value: unknown): value is AssignmentSnapshot {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string' &&
    record.id.length > 0 &&
    typeof record.salesOrderId === 'string' &&
    record.salesOrderId.length > 0 &&
    typeof record.tenantId === 'string' &&
    record.tenantId.length > 0 &&
    typeof record.organizationId === 'string' &&
    record.organizationId.length > 0
  )
}

function unwrapAssignmentSnapshot(
  value: unknown,
  nestedKey: 'before' | 'after',
): AssignmentSnapshot | null {
  if (isAssignmentSnapshot(value)) return value
  if (!value || typeof value !== 'object') return null
  const nested = (value as Record<string, unknown>)[nestedKey]
  return isAssignmentSnapshot(nested) ? nested : null
}

async function authorizeAssignmentReplay({
  operation,
  ctx,
  logEntry,
}: CommandReplayAuthorizationArgs<SalesOrderWarehouseUnassignInput>): Promise<void> {
  if (operation !== 'undo') return
  const payload = extractUndoPayload<AssignWarehouseUndoPayload>(logEntry)
  const snapshot = unwrapAssignmentSnapshot(payload?.after, 'after') ?? unwrapAssignmentSnapshot(payload?.before, 'before')
  if (!snapshot) return
  await assertCommandFeatures(ctx, assignmentFeatures, resolveAssignmentFeatureScope(snapshot, ctx))
}

>>>>>>> 40ea67d936 (fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes (#12772))
const assignWarehouseHandler: CommandHandler<
  SalesOrderWarehouseAssignInput,
  { assignmentId: string; warehouseId: string }
> = {
  id: 'wms.sales-order.assign-warehouse',
  authorizeReplay: authorizeAssignmentReplay,

  prepare: async (input, ctx) => {
    const scope = resolveScope(ctx, input)
    const em = resolveEm(ctx)
    const existing = await loadAssignment(em, input.salesOrderId, scope)
    return { before: snapshotAssignment(existing) }
  },

  execute: async (input, ctx) => {
    const scope = resolveScope(ctx, input)
    if (!scope.tenantId || !scope.organizationId) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }
    ensureAssignmentScope(ctx, scope)
    const em = resolveEm(ctx)

    const warehouse = await findOneWithDecryption(
      em,
      Warehouse,
      {
        id: input.warehouseId,
        organizationId: scope.organizationId,
        tenantId: scope.tenantId,
        deletedAt: null,
      },
      undefined,
      scope as { organizationId: string; tenantId: string },
    )
    if (!warehouse) throw new CrudHttpError(404, { error: 'Warehouse not found.' })
    ensureTenantScope(ctx, warehouse.tenantId)
    ensureOrganizationScope(ctx, warehouse.organizationId)
    if (!warehouse.isActive) throw new CrudHttpError(422, { error: 'Warehouse is inactive.' })

    const checkSalesOrderExists = tryResolve<WmsSalesOrderScopeLookup>(
      ctx.container,
      WMS_SALES_ORDER_SCOPE_LOOKUP,
    )
    if (!checkSalesOrderExists) {
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(503, {
        error: translate('wms.errors.internalServerError', 'Internal server error'),
        code: 'sales_order_scope_verification_unavailable',
      })
    }
    const orderExists = await checkSalesOrderExists(
      input.salesOrderId,
      { tenantId: scope.tenantId, organizationId: scope.organizationId },
      ctx.container,
    )
    if (!orderExists) {
      const { translate } = await resolveTranslations()
      throw notFound(translate('wms.errors.salesOrder.notFound', 'Sales order not found.'))
    }

    const existing = await loadAssignment(em, input.salesOrderId, scope)

    if (existing) {
      existing.warehouse = warehouse
      existing.notes = input.notes ?? null
      existing.assignedBy = ctx.auth?.sub ?? null
      existing.updatedAt = new Date()
      await em.flush()
      await invalidateAssignmentEnricherCache(ctx, scope.tenantId)
      return { assignmentId: existing.id, warehouseId: warehouse.id }
    }

    const assignment = em.create(SalesOrderWarehouseAssignment, {
      salesOrderId: input.salesOrderId,
      warehouse,
      organizationId: scope.organizationId,
      tenantId: scope.tenantId,
      assignedBy: ctx.auth?.sub ?? null,
      notes: input.notes ?? null,
    })
    em.persist(assignment)
    await em.flush()
    await invalidateAssignmentEnricherCache(ctx, scope.tenantId)
    return { assignmentId: assignment.id, warehouseId: warehouse.id }
  },

  captureAfter: async (input, _result, ctx) => {
    const scope = resolveScope(ctx, input)
    const em = resolveEm(ctx)
    const updated = await loadAssignment(em, input.salesOrderId, scope)
    return { after: snapshotAssignment(updated) }
  },

  buildLog: async ({ input, result, ctx, snapshots }) => {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.salesOrder.assignWarehouse', 'Assign warehouse to order'),
      resourceKind: 'wms.sales_order_warehouse_assignment',
      resourceId: result?.assignmentId ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
      payload: {
        undo: {
          before: (snapshots as { before?: AssignmentSnapshot | null })?.before ?? null,
          after: (snapshots as { after?: AssignmentSnapshot | null })?.after ?? null,
        } satisfies AssignWarehouseUndoPayload,
      },
    }
  },

  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<AssignWarehouseUndoPayload>(logEntry)
    if (!payload) return
    const em = resolveEm(ctx)

    const after = payload.after
    const before = payload.before

    if (after) {
      const scope = { tenantId: after.tenantId, organizationId: after.organizationId }
      const assignment = await findOneWithDecryption(
        em,
        SalesOrderWarehouseAssignment,
        { id: after.id, organizationId: after.organizationId, tenantId: after.tenantId },
        undefined,
        scope,
      )
      if (!assignment) return

      if (!before) {
        assignment.deletedAt = new Date()
        await em.flush()
        await invalidateAssignmentEnricherCache(ctx, scope.tenantId)
        return
      }

      const previousWarehouse = await findOneWithDecryption(
        em,
        Warehouse,
        {
          id: before.warehouseId,
          organizationId: scope.organizationId,
          tenantId: scope.tenantId,
          deletedAt: null,
        },
        undefined,
        scope,
      )
      if (!previousWarehouse) {
        assignment.deletedAt = new Date()
        await em.flush()
        await invalidateAssignmentEnricherCache(ctx, scope.tenantId)
        return
      }

      assignment.warehouse = previousWarehouse
      assignment.notes = before.notes ?? null
      await em.flush()
      await invalidateAssignmentEnricherCache(ctx, scope.tenantId)
    }
  },
}

const unassignWarehouseHandler: CommandHandler<
  SalesOrderWarehouseUnassignInput,
  { ok: true }
> = {
  id: 'wms.sales-order.unassign-warehouse',
  authorizeReplay: authorizeAssignmentReplay,

  prepare: async (input, ctx) => {
    const scope = resolveScope(ctx, input)
    ensureAssignmentScope(ctx, scope)
    const em = resolveEm(ctx)
    const existing = await loadAssignment(em, input.salesOrderId, scope)
    return { before: snapshotAssignment(existing) }
  },

  execute: async (input, ctx) => {
    const scope = resolveScope(ctx, input)
    if (!scope.tenantId || !scope.organizationId) {
      throw new CrudHttpError(401, { error: 'Unauthorized' })
    }
    ensureAssignmentScope(ctx, scope)
    const em = resolveEm(ctx)
    const existing = await loadAssignment(em, input.salesOrderId, scope)

    if (existing) {
      existing.deletedAt = new Date()
      await em.flush()
      await invalidateAssignmentEnricherCache(ctx, scope.tenantId)
    }

    return { ok: true as const }
  },

  buildLog: async ({ input, ctx, snapshots }) => {
    const { translate } = await resolveTranslations()
    const before = (snapshots as { before?: AssignmentSnapshot | null })?.before ?? null
    return {
      actionLabel: translate('wms.audit.salesOrder.unassignWarehouse', 'Remove warehouse assignment from order'),
      resourceKind: 'wms.sales_order_warehouse_assignment',
      resourceId: before?.id ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
      payload: {
        undo: { before } satisfies UnassignWarehouseUndoPayload,
      },
    }
  },

  undo: async ({ logEntry, ctx }) => {
    const payload = extractUndoPayload<UnassignWarehouseUndoPayload>(logEntry)
    const before = payload?.before
    if (!before?.salesOrderId || !before.warehouseId) return

    const scope = { tenantId: before.tenantId, organizationId: before.organizationId }
    ensureAssignmentScope(ctx, scope)
    const em = resolveEm(ctx)

    const existingDeleted = await findOneWithDecryption(
      em,
      SalesOrderWarehouseAssignment,
      { id: before.id, organizationId: before.organizationId, tenantId: before.tenantId },
      undefined,
      scope,
    )

    if (existingDeleted) {
      existingDeleted.deletedAt = null
      await em.flush()
      await invalidateAssignmentEnricherCache(ctx, scope.tenantId)
      return
    }

    const warehouse = await findOneWithDecryption(
      em,
      Warehouse,
      {
        id: before.warehouseId,
        organizationId: before.organizationId,
        tenantId: before.tenantId,
        deletedAt: null,
      },
      undefined,
      scope,
    )
    if (!warehouse) return

    const restored = em.create(SalesOrderWarehouseAssignment, {
      salesOrderId: before.salesOrderId,
      warehouse,
      organizationId: before.organizationId,
      tenantId: before.tenantId,
      notes: before.notes ?? null,
    })
    em.persist(restored)
    await em.flush()
    await invalidateAssignmentEnricherCache(ctx, scope.tenantId)
  },
}

<<<<<<< HEAD
registerCommand(assignWarehouseHandler)
registerCommand(unassignWarehouseHandler)
=======
export function registerSalesOrderWarehouseAssignmentCommands(): void {
  registerCommand(withRequiredFeatures(assignWarehouseHandler, assignmentFeatures, resolveAssignmentFeatureScope))
  registerCommand(withRequiredFeatures(unassignWarehouseHandler, assignmentFeatures, resolveAssignmentFeatureScope))
}
>>>>>>> 40ea67d936 (fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes (#12772))

export const reRunReservationInputSchema = z.object({
  salesOrderId: z.string().uuid(),
  organizationId: z.string().uuid(),
  tenantId: z.string().uuid(),
})
export type ReRunReservationInput = z.infer<typeof reRunReservationInputSchema>

const reRunReservationHandler: CommandHandler<ReRunReservationInput, { ok: boolean }> = {
  id: 'wms.sales-order.re-run-reservation',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const input = reRunReservationInputSchema.parse(rawInput)
    ensureAssignmentScope(ctx, input)
    const eventCtx = {
      resolve: <T>(name: string) => ctx.container.resolve<T>(name),
    }
    const lifecyclePayload = {
      orderId: input.salesOrderId,
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    }
    if (await isSalesOrderCancelled(lifecyclePayload, eventCtx)) {
      const { translate } = await resolveTranslations()
      throw conflict(
        translate(
          'wms.errors.salesOrder.reRunReservationCancelled',
          'A cancelled order cannot hold a stock reservation.',
        ),
      )
    }
    await reserveInventoryForConfirmedOrder(lifecyclePayload, eventCtx)
    return { ok: true }
  },
  async buildLog({ input, ctx }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.salesOrder.reRunReservation', 'Re-run reservation for order'),
      resourceKind: 'wms.sales_order_reservation',
      resourceId: input?.salesOrderId ?? null,
      tenantId: input?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? ctx.auth?.orgId ?? null,
    }
  },
}

registerCommand(reRunReservationHandler)
