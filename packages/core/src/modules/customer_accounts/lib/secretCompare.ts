// Constant-time secret comparison for header-based shared-secret authentication.
// Plain `===`/`!==` on strings short-circuits on the first mismatching byte and
// leaks the matching prefix length through CPU timing. The custom-domain
// `domain-check` and `domain-resolve` routes guard cross-tenant data with these
// header secrets, so the comparison MUST be constant-time.
//
// `crypto.timingSafeEqual` requires equal-length buffers (it throws otherwise).
// We always do a length check first; the resulting length leak is negligible
// compared to the byte-by-byte leak of plain `!==`.

export { secretEqual } from '@open-mercato/shared/lib/auth/secretCompare'
