import { applySettlement } from './gateway-payment-captured'

export const metadata = {
  event: 'payment_gateways.payment.refunded',
  persistent: true,
  id: 'checkout-gateway-payment-refunded',
}

export default async function handle(
  payload: Parameters<typeof applySettlement>[0],
  scope: Parameters<typeof applySettlement>[1],
) {
  return applySettlement(payload, scope, true)
}
