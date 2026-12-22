# Sales quote send refresh (#8137)

Status: Implemented; pending review and release.

## Problem and solution
The send action deliberately commits the quote before email delivery (#1415). The route starts scoped `sales.quote` CRUD cache invalidation after commit and waits for it before responding. Primary email delivery stays synchronous and can proceed while invalidation runs. On success or committed delivery failure, the detail page closes the dialog and reloads the committed status, validity and `updatedAt`. It reports a delivery failure explicitly. The reload runs independently of the guarded send, so a failed read follows the document retry flow. Precommit errors and optimistic-lock conflicts retain their existing handling.

The detail page exposes the send action only to users with the existing `sales.quotes.manage` feature, matching the API guard.

## Migration & Backward Compatibility
No database, route, ACL or successful response changes. HTTP 400 and its `error` string remain on email failure. The error body adds optional `quoteSent: true` only when delivery fails after the quote has been durably saved. Existing clients keep seeing an error; the updated detail page uses the optional field to refresh. No deprecation is required for this additive field.

## Coverage
- API unit regression: tenant/org/id-scoped invalidation on success and email failure; invalidation starts after commit; committed failure marker.
- Detail page regression: successful and failed delivery both close the dialog, reload validity and version, and use the refreshed optimistic-lock header for another send.
- Existing email integration flow: warm the exact quote detail URL, send, re-read the same URL without cache busting, assert cache miss and fresh status/version/validity. Run with `ENABLE_CRUD_API_CACHE=true` to exercise cache invalidation.
- Separate send/edit integration regression: warm detail, send, read the same URL, then edit using the refreshed optimistic-lock version.
- Browser regression: resend uses the refreshed version after successful delivery and a simulated postcommit delivery failure. At a narrow viewport, a long address fits in the send dialog and the refreshed detail page stays within the viewport. The route unit test exercises a delivery exception.
- Permission regression: a user with only quote-view access can open the page, lacks the send action, and gets HTTP 403 from a direct send request.
- Existing quote editing regression retains intentional token invalidation on edits.

## Risks and validation
Cache invalidation remains scoped to the quote tenant, organization and record through the shared helper. Sending and email delivery remain separate outcomes. Manual QA must exercise SMTP failure and CRUD cache enabled; no QA approval is implied by unit tests. Validation outcomes are recorded in the PR/run evidence.

## Changelog
- 2026-11-04: Documented the correction and additive delivery-failure response for #8137.
- 2026-12-01: Preserved synchronous email delivery, CC handling and scoped cache invalidation from main.
