---
title: "Scoped option loaders must distinguish failure from empty results"
modules: ["customer_accounts","ui","guided_tours"]
areas: ["backend-ui","testing"]
topics: ["error-states","data-scoping","ui-components","access-control"]
---

# Scoped option loaders must distinguish failure from empty results

**Evidence**: [QA on #8470](https://github.com/open-mercato/open-mercato/pull/8470#issuecomment-6576565839) returned HTTP 500 for the create-user dialog's target-organization roles request. The loader converted that failure to an empty list, hiding the role picker without an error or recovery action. Successful creation and server-side organization validation still worked, so happy-path coverage did not expose the defect.

**Rule**: Keep loading, failed, valid-empty and loaded option states distinct. Render the shared loading/error components and a localized retry for failures. Store the request's organization with its result and render options only when that organization still matches the current selection; ignore late successes and failures after a scope change. Retry the current scope without resetting entered form values.

**Verification**: Exercise HTTP and transport failures, malformed success payloads, retry recovery with form-value preservation, valid empty results, and a delayed failure after switching organizations. Browser evidence must confirm that the failure is visible and actionable; a successful create alone is insufficient.

**Scoped cache follow-up (#13046)**: A component effect guard is insufficient when a page-global promise caches user-scoped config. Key or invalidate that cache with the established organization-scope epoch; hide results whose saved epoch differs from the current epoch and reject late results at the loader boundary. Test enabled-to-disabled and disabled-to-enabled transitions with the real loader, plus old success/failure responses arriving after the new request. Mocking the loader itself conceals this failure.

**Selected-organization follow-up (#13046 QA)**: Refreshing a scoped cache cannot correct a server route that still evaluates permissions against the home organization. Reuse the authorized request-scope resolver used by the resource API; test selected-organization grants and denials plus rejected selections without home-organization fallback. The account-menu QA at ae2 passed its super-admin scenarios yet exposed this ordinary-user gap.
