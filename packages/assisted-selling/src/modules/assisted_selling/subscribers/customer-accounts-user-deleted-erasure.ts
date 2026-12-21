import { handleCustomerAccountsUserDeletedErasure } from '../lib/erasureSubscribers'

export const metadata = {
  event: 'customer_accounts.user.deleted',
  persistent: true,
  id: 'assisted_selling:customer-user-deleted-erasure',
}

export default handleCustomerAccountsUserDeletedErasure
