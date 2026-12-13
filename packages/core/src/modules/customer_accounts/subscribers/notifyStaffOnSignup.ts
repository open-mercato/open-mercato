import type { SubscriberContext } from '@open-mercato/events/types'
import { notifyCustomerAccountStaff } from '../lib/notifyCustomerAccountStaff'

export const metadata = {
  event: 'customer_accounts.user.created',
  persistent: true,
  id: 'customer_accounts:notify-staff-on-signup',
}

export default async function handle(payload: unknown, ctx: SubscriberContext): Promise<void> {
  return notifyCustomerAccountStaff(payload, ctx, 'customer_accounts.user.signup')
}
