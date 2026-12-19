import type { CommandHandler } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import { conflict } from '@open-mercato/shared/lib/crud/errors'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { assertCommandFeatures, withRequiredFeatures } from '@open-mercato/core/modules/wms/commands/featureGuard'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/core/modules/wms/commands/shared'
import { invalidateWmsInventoryEnricherCache } from '@open-mercato/core/modules/wms/lib/invalidateInventoryEnricherCache'
import {
  reRunReservationInputSchema,
  resolveAssignmentFeatureScope,
  type ReRunReservationInput,
} from '@open-mercato/core/modules/wms/commands/sales-order-assignment'
import { isSalesOrderCancelled, reserveInventoryForConfirmedOrder } from '../lib/salesOrderInventoryAutomation'

const reRunReservationHandler: CommandHandler<ReRunReservationInput, { ok: boolean }> = {
  id: 'wms.sales-order.re-run-reservation',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const input = reRunReservationInputSchema.parse(rawInput)
    if (ctx.auth) {
      ensureTenantScope(ctx, input.tenantId)
      ensureOrganizationScope(ctx, input.organizationId)
      await assertCommandFeatures(
        { ...ctx, selectedOrganizationId: input.organizationId },
        [['wms.manage_reservations']],
      )
    }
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
    await invalidateWmsInventoryEnricherCache(ctx.container, input.tenantId, 'all')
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

registerCommand(withRequiredFeatures(reRunReservationHandler, [['wms.manage_reservations']], resolveAssignmentFeatureScope))
