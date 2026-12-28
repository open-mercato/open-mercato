---
pr: 12788
surface: "messages attachment-link/forward/email helpers & staging provenance (STABLE §7, §3)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-10-01-attachment-access-resolvers.md
---

## Message attachment source authorization and email delivery auth (2026-12-16)

Previously, message attachment linking accepted arbitrary same-organization attachment IDs (including resolver-less foreign owners and another principal's library staging) and reparented them onto the caller's draft, while queued email delivery did not recheck live sender `messages.email` authorization and read raw storage paths directly without `attachmentService.readScoped`. Providing a deprecation bridge that continues accepting unowned staging, unverified source links, or unauthenticated email attachment reads would preserve the unauthorized file exfiltration and privilege bypass throughout the deprecation window.

Every attachment upload now stamps server-only upload provenance (`__openMercatoUpload`), message attachment linking and forwarding fail closed (`403`) without authorized source access, copied sources receive fresh IDs and download URLs while leaving source rows untouched, and `send-email.worker.ts` / `email-sender.ts` require live sender `messages.email` permission and `attachmentService.readScoped` for message attachments. Existing transient pre-upgrade staging must be re-uploaded, and direct helper callers must pass authenticated access contexts.

Piotr Karwatka (`@pkarw`) acknowledged the Emergency Security Exception waiver of steps 1–3 on 2026-12-16. See the [upgrade note](../unreleased/2026-12-16-messages-email-and-attachment-source-auth.md).
