/**
 * Portal-local import path for the portal `returnTo` helpers.
 *
 * The implementation lives in `@open-mercato/shared/lib/navigation/portalReturnTo` so modules that
 * contribute portal pages (for example `sales`) can build login links without importing the
 * `portal` module, which may be disabled.
 */
export {
  PORTAL_RETURN_TO_PARAM,
  buildPortalLoginHref,
  extractPortalReturnTo,
  resolvePortalPostLoginHref,
  sanitizePortalOrgSlug,
  sanitizePortalReturnTo,
} from '@open-mercato/shared/lib/navigation/portalReturnTo'
