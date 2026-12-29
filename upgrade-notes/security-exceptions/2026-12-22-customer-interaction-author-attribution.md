---
surface: "PUT /api/customers/interactions, PUT /api/customers/activities, and customers.interactions.update authorUserId update behavior (STABLE §7)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-12-22-customer-interaction-author-attribution.md
---

## Customer interaction update author attribution (2026-12-22)

Previously, `PUT /api/customers/interactions`, `PUT /api/customers/activities`, and `customers.interactions.update` copied any caller-supplied `authorUserId` onto non-email CRM interactions for any authenticated user or API key permitted to update interactions, allowing non-privileged callers and API keys to reattribute interactions to another user or clear attribution (CWE-863 / CWE-915, #13211). Retaining unrestricted `authorUserId` reassignment behind a deprecation bridge, flag, or toggle would keep the attribution-spoofing vulnerability exploitable throughout the deprecation window.

The update command now permits changing or clearing `authorUserId` on non-email interactions only for an authenticated non-API-key superadmin session (`ctx.auth?.isSuperAdmin === true && ctx.auth.isApiKey !== true`), matching `customers.interactions.create` and the earlier `customers.comments.update` fix (#8759 / PR #8782). Email interactions continue to follow `ensureInteractionPrivacyChangeAccess`, `ownerUserId` assignment and all request/response shapes remain unchanged, and `requireInteractionUsersInScope` continues to validate supplied user references before mutation. Clients should omit `authorUserId` during ordinary edits and use a non-key superadmin session for intentional attribution corrections; operators should review historical attribution against independent records where needed.

Deprecation steps 1–3 are waived under the Emergency Security Exception by core-team maintainer `@pkarw` on 2026-12-22 (independent core-team PR review/approval remains required on the replacement PR). See the [upgrade note](../unreleased/2026-12-22-customer-interaction-author-attribution.md) and [compatibility rationale](../../.ai/specs/2026-12-22-customer-interaction-author-attribution.md#migration--backward-compatibility).
