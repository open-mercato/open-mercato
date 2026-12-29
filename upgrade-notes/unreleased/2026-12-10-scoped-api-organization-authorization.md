---
pr: 10585
spec: .ai/specs/implemented/2026-05-29-org-scope-fail-open-authorization-hardening.md
---

## Scoped API organization authorization (#10338)

After #10543 added the explicit organization grant check for authenticated
callers, #10338 extends it to scoped payloads without an authenticated actor.
Non-string organization values return 400. Sales document numbering verifies
that the target belongs to the effective tenant and checks permissions in that
organization before allocating a number. Customer record routes return a
localized 404 for denied targets.

**Clients and module authors.** Omit the organization override to use the current
authorized organization, or supply an organization the caller can act in. Pass
trusted request scope to custom scoped-payload handlers and check permissions in
the actual target before reading or writing organization-owned data.

**Operators.** Review organization grants and sales document-number permissions
used by API integrations. Grant access to each intended target only when the
integration needs it. No database migration or credential rotation is required.

Keeping the previous authorization behavior as a compatibility bridge would
retain the unauthorized operation. [@kmrosiek acknowledged the emergency
exception](https://github.com/open-mercato/open-mercato/pull/10585#pullrequestreview-6206695416). See the
[specification](../../.ai/specs/implemented/2026-05-29-org-scope-fail-open-authorization-hardening.md#migration--backward-compatibility).
