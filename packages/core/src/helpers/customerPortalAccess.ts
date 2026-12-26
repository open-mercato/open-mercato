import type { CustomerAuthContext } from '@open-mercato/shared/modules/customer-auth'

/** Optional request-scoped portal identity. The provider owns both authentication
 * and feature checks, binding each check to the authenticated portal session. */
export const customerPortalAccessKey = 'core.customerPortalAccess'
export type CustomerPortalAccess = (request: Request) => Promise<{
  auth: CustomerAuthContext
  requireFeatures: (features: string[]) => Promise<void>
} | null>
