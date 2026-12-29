import { NextResponse } from 'next/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { isShippingProviderNotRegisteredError } from './shipping-service'

const logger = createLogger('shipping_carriers')

const upstreamFailedKey = 'shipping_carriers.errors.upstreamFailed'
const upstreamFailedFallback = 'Carrier provider request failed. Try again later.'

export async function shippingCarrierUpstreamErrorResponse(routeId: string, error: unknown) {
  const { translate } = await resolveTranslations()
  if (isShippingProviderNotRegisteredError(error)) {
    return NextResponse.json(
      { error: translate('shipping_carriers.errors.unknownProvider', 'Unknown shipping provider') },
      { status: 422 },
    )
  }
  logger.error('Provider upstream error', { routeId, err: error })
  return NextResponse.json({ error: translate(upstreamFailedKey, upstreamFailedFallback) }, { status: 502 })
}
