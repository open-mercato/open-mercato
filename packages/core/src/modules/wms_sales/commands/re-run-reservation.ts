import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { registerCommand } from '@open-mercato/shared/lib/commands'
import {
  ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
  isExplicitlyEmptyOrganizationScope,
} from '@open-mercato/shared/lib/auth/organizationScope'
import { conflict, CrudHttpError, forbidden, notFound } from '@open-mercato/shared/lib/crud/errors'
import { AdvisoryLockUnavailableError } from '@open-mercato/shared/lib/db/advisoryLock'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { withRequiredFeatures } from '@open-mercato/core/modules/wms/commands/featureGuard'
import { ensureOrganizationScope, ensureTenantScope } from '@open-mercato/core/modules/wms/commands/shared'
import { invalidateWmsInventoryEnricherCache } from '@open-mercato/core/modules/wms/lib/invalidateInventoryEnricherCache'
import {
  reRunReservationInputSchema,
  type ReRunReservationInput,
} from '@open-mercato/core/modules/wms/commands/sales-order-assignment'
import {
  isOrganizationAllowedByScope,
  normalizeScopeId,
  throwIfSelectionRejected,
} from '../lib/authorizedOrgScope'
import { rerunOrderReservations } from '../lib/salesOrderInventoryAutomation'
import type { ReservationStatus } from '../lib/orderStockDemand'

type RerunResult = { ok: boolean; status: ReservationStatus; unitMismatch: boolean }

async function resolveRerunReservationFeatureScope(
  input: { tenantId?: string | null; organizationId?: string | null },
  ctx: CommandRuntimeContext,
) {
  const scope = ctx.organizationScope
  if (ctx.auth && scope) {
    await throwIfSelectionRejected(scope, ctx.request)
    if (isExplicitlyEmptyOrganizationScope(scope)) {
      throw forbidden()
    }
  }
  const tenantId =
    normalizeScopeId(input?.tenantId)
    ?? normalizeScopeId(scope?.tenantId)
    ?? normalizeScopeId(ctx.auth?.tenantId)
  const organizationId =
    normalizeScopeId(input?.organizationId)
    ?? normalizeScopeId(ctx.selectedOrganizationId)
    ?? (scope ? null : normalizeScopeId(ctx.auth?.orgId))
  if (ctx.auth) {
    if (tenantId) ensureTenantScope(ctx, tenantId)
    if (scope) {
      if (!organizationId) {
        const { translate } = await resolveTranslations()
        throw new CrudHttpError(400, {
          error: translate('api.errors.organizationScopeRequired', 'Select an organization to access this resource'),
          code: ORGANIZATION_SCOPE_REQUIRED_ERROR_CODE,
        })
      }
      if (!isOrganizationAllowedByScope(scope, organizationId)) {
        throw forbidden()
      }
    }
    if (organizationId) ensureOrganizationScope(ctx, organizationId)
  }
  return { tenantId, organizationId }
}

const reRunReservationHandler: CommandHandler<ReRunReservationInput, RerunResult> = {
  id: 'wms.sales-order.re-run-reservation',
  isUndoable: false,
  async execute(rawInput, ctx) {
    const input = reRunReservationInputSchema.parse(rawInput)
    if (ctx.auth) {
      ensureTenantScope(ctx, input.tenantId)
      ensureOrganizationScope(ctx, input.organizationId)
    }
    const eventCtx = {
      container: ctx.container,
      resolve: <T>(name: string) => ctx.container.resolve<T>(name),
    }
    const outcome = await rerunOrderReservations(eventCtx, {
      tenantId: input.tenantId,
      organizationId: input.organizationId,
    }, input.salesOrderId).catch(async (error: unknown) => {
      if (!(error instanceof AdvisoryLockUnavailableError) || error.reason === 'commit_unknown') throw error
      const { translate } = await resolveTranslations()
      throw new CrudHttpError(503, translate('wms_sales.errors.reservationBusy', 'Inventory is busy. Please retry the reservation.'), { cause: error })
    })
    if (outcome.outcome !== 'checked') {
      const { translate } = await resolveTranslations()
      if (outcome.outcome === 'missing') throw notFound(translate('wms.errors.salesOrder.notFound', 'Sales order not found.'))
      if (outcome.outcome === 'cancelled') {
        throw conflict(translate('wms.errors.salesOrder.reRunReservationCancelled', 'A cancelled order cannot hold a stock reservation.'))
      }
      throw conflict(translate('wms_sales.errors.ineligibleOrder', 'This order is not eligible for a reservation retry.'))
    }
    await invalidateWmsInventoryEnricherCache(ctx.container, input.tenantId, 'all')
    return { ok: true, status: outcome.status, unitMismatch: outcome.unitMismatch }
  },
  async buildLog({ input, ctx }) {
    const { translate } = await resolveTranslations()
    return {
      actionLabel: translate('wms.audit.salesOrder.reRunReservation', 'Re-run reservation for order'),
      resourceKind: 'wms.sales_order_reservation',
      resourceId: input?.salesOrderId ?? null,
      tenantId: input?.tenantId ?? ctx.organizationScope?.tenantId ?? ctx.auth?.tenantId ?? null,
      organizationId: input?.organizationId ?? ctx.selectedOrganizationId ?? (ctx.organizationScope ? null : ctx.auth?.orgId ?? null),
    }
  },
}

registerCommand(withRequiredFeatures(reRunReservationHandler, [['wms.manage_reservations']], resolveRerunReservationFeatureScope))
