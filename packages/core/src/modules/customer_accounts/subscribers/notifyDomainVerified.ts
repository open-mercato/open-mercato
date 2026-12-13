import type { SubscriberContext } from '@open-mercato/events/types'
import { notifyCustomerAccountStaff } from '../lib/notifyCustomerAccountStaff'

export const metadata = {
  event: 'customer_accounts.domain_mapping.verified',
  persistent: true,
  id: 'customer_accounts:notify-domain-verified',
}

export default async function handle(payload: unknown, ctx: SubscriberContext): Promise<void> {
  return notifyCustomerAccountStaff(payload, ctx, 'customer_accounts.domain_mapping.verified')
}
