/**
 * `reason` query value the browser session refresh adds to its sign-in redirect when the session
 * could not be checked because the key store is unavailable. The session cookies are kept, and the
 * sign-in page shows the translated service-unavailable notice instead of a raw JSON error.
 */
export const SESSION_CHECK_UNAVAILABLE_REASON = 'service_unavailable'
