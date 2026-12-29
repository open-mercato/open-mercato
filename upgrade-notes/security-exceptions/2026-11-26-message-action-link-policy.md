---
pr: 12784
surface: "Messages action hrefs in compose, draft and execute (STABLE)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-11-26-message-action-link-policy.md
---

## Message-supplied action links (2026-11-26, #12784)

STABLE Messages action hrefs require relative destinations. A bridge allowing off-origin destinations would preserve the redirect flaw.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #10460, closes #3487). See the [upgrade note](../unreleased/2026-11-26-message-action-link-policy.md) and [compatibility spec](../../.ai/specs/2026-11-26-message-action-link-policy.md).
