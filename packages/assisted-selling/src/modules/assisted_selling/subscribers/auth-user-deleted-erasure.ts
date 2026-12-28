import { handleAuthUserDeletedErasure } from '../lib/erasureSubscribers'

export const metadata = {
  event: 'auth.user.deleted',
  persistent: true,
  id: 'assisted_selling:auth-user-deleted-erasure',
}

export default handleAuthUserDeletedErasure
