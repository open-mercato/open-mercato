import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { E } from '#generated/entities.ids.generated'
import { systemAccessSubject } from '@open-mercato/shared/lib/access/subject'
import { resolveNotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { buildFeatureNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { notificationTypes } from '../notifications'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'

const logger = createLogger('wms')

export const metadata = {
  event: 'wms.inventory.reservation_shortfall',
  persistent: true,
  id: 'wms:reservation-shortfall-notification',
}

type ShortfallLine = {
  catalogVariantId: string
  requiredQuantity: number
  reservedQuantity: number
  shortfallQuantity: number
}

type ShortfallPayload = {
  orderId: string
  orderNumber?: string | null
  shortfalls: ShortfallLine[]
  tenantId: string
  organizationId?: string | null
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
}

async function resolveShortfallSku(
  ctx: ResolverContext,
  catalogVariantId: string,
  organizationId: string | null | undefined,
  tenantId: string,
): Promise<string> {
  try {
    const queryEngine = ctx.resolve<QueryEngine>('queryEngine')
    const result = await queryEngine.query(E.catalog.catalog_product_variant, {
      tenantId,
      organizationId: organizationId ?? undefined,
      accessSubject: systemAccessSubject(tenantId, 'wms-reservation-shortfall-notification'),
      filters: { id: { $eq: catalogVariantId } },
      fields: ['id', 'sku', 'name'],
      page: { page: 1, pageSize: 1 },
    })
    const row = result.items?.[0] as { sku?: string | null; name?: string | null } | undefined
    const sku = typeof row?.sku === 'string' ? row.sku.trim() : ''
    if (sku) return sku
    const name = typeof row?.name === 'string' ? row.name.trim() : ''
    if (name) return name
  } catch {
    // fall through to variant id
  }
  return catalogVariantId
}

export default async function handle(payload: ShortfallPayload, ctx: ResolverContext) {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('notifications')) return
  try {
    const notificationService = resolveNotificationService(ctx)
    const typeDef = notificationTypes.find((type) => type.type === 'wms.inventory.reservation_shortfall')
    if (!typeDef) return

    const primaryShortfall = payload.shortfalls[0]
    const shortfallSku = primaryShortfall
      ? await resolveShortfallSku(
          ctx,
          primaryShortfall.catalogVariantId,
          payload.organizationId,
          payload.tenantId,
        )
      : ''
    const shortfallQuantity = primaryShortfall ? String(primaryShortfall.shortfallQuantity) : '0'
    const notificationInput = buildFeatureNotificationFromType(typeDef, {
      requiredFeature: 'wms.view',
      bodyVariables: {
        orderNumber: payload.orderNumber ?? payload.orderId,
        shortfallCount: String(payload.shortfalls.length),
        shortfallSku,
        shortfallQuantity,
        shortfallVariantId: primaryShortfall?.catalogVariantId ?? '',
      },
      sourceEntityType: 'sales:order',
      sourceEntityId: payload.orderId,
      linkHref: `/backend/sales/orders/${encodeURIComponent(payload.orderId)}`,
    })

    await notificationService.createForFeature(notificationInput, {
      tenantId: payload.tenantId,
      organizationId: payload.organizationId ?? null,
    })
  } catch (error) {
    logger.error('Failed to create notification', { subscriber: 'reservation-shortfall-notification', err: error })
    getTelemetryRuntime()?.reportError(error, {
      module: 'wms',
      code: 'wms.reservation_shortfall_notification_failed',
      attributes: { subscriber: metadata.id },
    })
  }
}
