"use client"

import type { InjectionWidgetComponentProps } from '@open-mercato/shared/modules/widgets/injection'
import { hasFeature } from '@open-mercato/shared/security/features'
import { useWidgetFeatureGrants } from '@open-mercato/ui/backend/injection/useWidgetFeatureGrants'
import { CarrierShipmentsSection } from '../../../components/CarrierShipmentsSection'

type OrderShippingContext = {
  documentId?: string
  resourceId?: string
  organizationId?: string | null
  tenantId?: string | null
}

type OrderRecord = {
  id?: string
}

function resolveNonEmptyId(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export default function OrderCarrierShipmentsWidget({
  context,
  data,
}: InjectionWidgetComponentProps) {
  const { grantedFeatures, hasAclSource, isReady } = useWidgetFeatureGrants()
  const canRead = isReady
    && hasAclSource
    && (
      hasFeature(grantedFeatures, 'shipping_carriers.view')
      || hasFeature(grantedFeatures, 'shipping_carriers.manage')
    )

  const ctx = (typeof context === 'object' && context !== null ? context : null) as OrderShippingContext | null
  const record = (typeof data === 'object' && data !== null ? data : null) as OrderRecord | null
  const orderId = resolveNonEmptyId(ctx?.documentId)
    ?? resolveNonEmptyId(ctx?.resourceId)
    ?? resolveNonEmptyId(record?.id)

  if (!canRead || !orderId) return null

  return (
    <CarrierShipmentsSection
      orderId={orderId}
      organizationId={ctx?.organizationId ?? null}
      tenantId={ctx?.tenantId ?? null}
    />
  )
}
