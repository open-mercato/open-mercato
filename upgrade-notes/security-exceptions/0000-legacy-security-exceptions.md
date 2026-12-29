# Legacy Security Exception & Compatibility Entries

Frozen archive of dated Emergency Security Exception and compatibility entries migrated verbatim from [`BACKWARD_COMPATIBILITY.md`](../../BACKWARD_COMPATIBILITY.md) (relative links adjusted for this directory).

Do **not** edit this archive in feature or bugfix PRs. Add new Emergency Security Exception records as individual files under `upgrade-notes/security-exceptions/{YYYY-MM-DD}-{kebab-case-slug}.md`.

[up]: ../../UPGRADE_NOTES.md

---

## Passkey MFA Verification Payload (2026-08-14)

#3852 removed the non-cryptographic passkey verification shape (STABLE §7): both compared values were server-disclosed, so a bridge would retain the bypass. The [full record](../compatibility-records/2026-08-14-passkey-mfa-verification.md) preserves the exception requirements and migration.

## Query-index scope (2026-08-28)

[Reindex/catalogue contracts and migration][up].

## 2026-10-01 — Passkey enrollment (#6800)

STABLE `PUT /api/security/mfa/provider/passkey`: unverified keys bypass verification; a bridge preserves the exploit. [@haxiorz approved waiver/migration](https://github.com/open-mercato/open-mercato/pull/6824#issuecomment-6505351158).

Clients use WebAuthn; operators audit key provenance, re-enroll with recovery. [Spec](../../.ai/specs/enterprise/2026-10-01-passkey-enrollment-require-webauthn-attestation.md); [migration](../versions/0.8.0-to-0.9.0.md).

## Discord AI Proposals (2026-10-13)

[Waiver](../versions/0.8.0-to-0.9.0.md#discord-proposals)

---

## Attachment owner access (2026-10-01, #6726)

STABLE HTTP/service BREAK (403/404/504), Documents only: org-wide files bypass sharing; bridging would retain disclosure. Discovery/schema additive. [Migration](../versions/0.9.0-to-0.10.0.md#documents-attachments-enforce-owner-permissions-at-host-urls-6726); [spec](../../.ai/specs/2026-10-01-attachment-access-resolvers.md). [@haxiorz: steps 1–3 waived; migration acknowledged](https://github.com/open-mercato/open-mercato/pull/6829#issuecomment-6505350022).

## #7220

[Cache fix][up]

---

## Public pay links (2026-10-27, #7823)

STABLE API §7: `GET /api/checkout/pay/:slug` omits admin fields; retaining them preserves disclosure. Client/operator migration: [notes][up]. @haxiorz [approved](https://github.com/open-mercato/open-mercato/pull/8087#issuecomment-6505348826) on 2026-10-29: steps 1–3 waived for all 18 admin fields; client/operator migration acknowledged.

## #3805 2026-10-31

STABLE tools/execute writes bypass approval; no bridge. [Migrate](../versions/0.9.0-to-0.10.0.md#issue-3805)

## Workflow List Pagination Bounds (2026-10-29, #7534)

STABLE API (§7): supported `limit=101`/`offset=100001` now return 400. Unbounded reads/offsets amplify authenticated resource use; bridging retains it. Emergency Security Exception: named human maintainer approval required before merge; no automated waiver.

Migration: clients page/filter and handle 400; operators deploy, no DB/config changes. [Details](../versions/0.9.0-to-0.10.0.md#workflow-list-pagination-bounds-7534); [spec](../../.ai/specs/implemented/2026-04-14-code-based-workflow-definitions.md).

## SCIM rate limiting (2026-10-27)

SCIM adds 429/503 before credentials; honor Retry-After. Optional `beforeAuth: ApiRouteBeforeAuth` is additive. See [contract and migration](../../.ai/specs/enterprise/implemented/SPEC-ENT-004-2026-02-19-sso-directory-sync.md#migration--backward-compatibility).

## Encrypted search contexts (#7872)

STABLE: omit encrypted custom fields. Missing/failing resolver excludes all. A bridge leaks fields. Named waiver pending. [Migration](../../.ai/specs/2026-10-30-search-build-context-encrypted-custom-fields.md).

## Compose encryption (2026-11-01, #7231)

STABLE: unsafe keys/HTTP Vault rejected; bridges retain exposure. [Migration][up].
Named human waiver of steps 1–3 required.

## Encryption maintenance (2026-11-02 #6767; 2026-11-12)

Stop writers; restart replicas. Owner-approved Core unprotected rotation: `--acknowledge-unprotected-key-rotation`. [Flags, migration, stable formats][up].

## Attachment owner access on direct readers (2026-11-03, #6282)

STABLE behavior BREAK, protected owners only (e.g. Documents): the `attachments.*` AI tools, chat `attachmentIds`, the pending-action recheck, `catalog.draft_description_from_media` and Messages compose, reply and draft linking deny protected attachments the caller may not access, and CLI, worker and MCP processes whose generated bootstrap registrations are missing or fail to load deny every direct read and refuse attachment writes; without it they bypass the #6726 owner policy, and a bridge would keep that bypass. New exports and optional tool context and Messages link fields are additive; the spec lists them. [Migration](../versions/0.9.0-to-0.10.0.md#ai-attachment-tools-ai-chat-attachments-and-messages-linking-enforce-attachment-owner-policies-6282); [spec](../../.ai/specs/2026-11-03-attachment-direct-reader-owner-access.md). Human maintainer waiver: PENDING.

## #7809 2026-11-06

STABLE CLI: production defaults/policy bypass preserve exposure; steps 1–3 waived by @pkarw. [Migration and approval](../../.ai/specs/2026-11-06-production-bootstrap-credentials.md).

## File-agent attachment read authorization (2026-11-10, #9117)

STABLE: nonempty inputs require principal/owner read access; bridges retain disclosure. [Migration/spec](../unreleased/0000-bootstrap-from-0.10.0.md#file-agent-attachment-inputs-enforce-read-permissions-9117). Steps 1–3 waived by @pkarw on 2026-11-13.

## 2026-11-07 — Private next-interaction subjects (#8888)

STABLE shared projections return NULL for private email subjects and unresolved historical linked names. Keys, types, scheduling, manual names and authorized readers stay. A bridge leaks subjects. Clients use unnamed fallbacks and authorized reads. Apply the idempotent repair and rebuild declared query indexes and configured search providers before reopening reads. See `.ai/specs/2026-11-07-private-next-interaction-projections.md` and UPGRADE_NOTES. [@pkarw waived steps 1–3](https://github.com/open-mercato/open-mercato/pull/8973#issuecomment-6852915966) on 2026-11-13.

## Credential writes (2026-11-13, #8582)

FROZEN schemas/STABLE CLI+service+API: policy bypass is the vulnerability; a bridge retains it. Piotr Karwatka (@pkarw) waived steps 1–3. [Scope, approval, migration](../../.ai/specs/2026-11-12-credential-policy-enforcement.md#migration--backward-compatibility).

## Comment authors (2026-11-12, #8759)

STABLE command/API: unrestricted attribution permits forgery; a bridge retains it. Piotr Karwatka (@pkarw) waived steps 1–3 for #8782. [Migration](../unreleased/0000-bootstrap-from-0.10.0.md#customer-comment-update-attribution-8759).

## 2026-11 — CRUD security (#3827, #9154, #9106)

STABLE API limits sorts, deleted rows, labels and global reads. Relation options need owner policy (2026-11-24). Bridges leak data. Use Staff timesheets. Named waiver pending. [Upgrade][up].

## 2026-11-19 — Entity translation authorization (#9139)

STABLE translation API/localization require target permissions and registered text fields. A bridge leaks data. [Migration](../unreleased/0000-bootstrap-from-0.10.0.md#entity-translation-authorization-and-field-registration-9139). [Piotr Karwatka (@pkarw) waived steps 1–3 on 2026-11-20](https://github.com/open-mercato/open-mercato/pull/9970#issuecomment-7042760775).

## MFA audit (2026-11-15, #9144)

STABLE `security.mfa.method.remove`: bridging retains seed disclosure and factor restoration.
Steps 1–3 waiver awaits named human approval. Clients re-enroll; operators purge
history and rotate factors: [migration](../unreleased/0000-bootstrap-from-0.10.0.md#mfa-removal-audit-history-9144).

## SSO authority (2026-11-15, #9014)

STABLE SSO/SCIM APIs and `SsoConfigService`/`ScimTokenService` reject configs/tokens without a live authorized author (403). A bridge permits escalation. Pass `actorUserId` in direct calls, re-save configs, and reissue tokens. [Piotr Karwatka (@pkarw) waived steps 1–3 on 2026-11-20](https://github.com/open-mercato/open-mercato/pull/10070#issuecomment-7042761315). [Upgrade](../unreleased/0000-bootstrap-from-0.10.0.md#sso-configuration-and-scim-authority-9014); [Spec](../../.ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md).

## #9118 (2026-11-13)

STABLE settings PUT rejects masked keys on URL change; bridges leak keys. [Spec](../../.ai/specs/enterprise/2026-07-11-agent-web-search-tool.md). Steps 1–3 [waived by @kmrosiek](https://github.com/open-mercato/open-mercato/pull/9438#issuecomment-7583965661).

## 2026-11-22 — Attachment assignment label authorization (#10336)

STABLE attachment API/helper shapes stay. Optional labels/links need tenant/org scope to prevent disclosure. Pass verified auth or use assignment metadata. [Upgrade](../unreleased/0000-bootstrap-from-0.10.0.md#attachment-assignment-label-authorization-10336) and [spec](../../.ai/specs/2026-07-05-attachment-metadata-assignment-layout.md#security-follow-up-10336).

## #10331 #10332 (2026-11-23)

STABLE UMES/SQL: bridge keeps flaws. [Fix][up].

## 2026-11-24 — Trace ingest

STABLE API: legacy signatures leave org unverified. Rotate scoped keys and reuse workflow run IDs. [Migration][up]. Named waiver pending.

## 2026-11-25 — Encrypted custom field writes

STABLE encrypted tenant custom-field writes return 503 without a data key to prevent plaintext storage. Restore key access, retry, and review historical values. [Migration](../unreleased/0000-bootstrap-from-0.10.0.md#encrypted-tenant-custom-field-writes-require-a-usable-key) · [Spec](../../.ai/specs/2026-11-25-encrypted-custom-field-write-availability.md). Named waiver pending.

## MCP HTTP session token, no fallback (2026-11-14, #5173)

STABLE: remove header-only HTTP auth. An opt-in retains the bypass. Named waiver pending. [Migration](../unreleased/0000-bootstrap-from-0.10.0.md#mcp-http-tool-calls-require-a-per-user-session-token-no-fallback-5173).

## Workflow events (2026-11-20, #9134)

STABLE configs: opt-in and instance scope. A bridge retains the bypass. [Upgrade][up].

## 2026-11-25 — MCP Code Mode

STABLE `execute`: set direct or use typed tools. A bridge preserves implicit writes. Named waiver pending.

## #9142 (2026-11-26)

STABLE task fields. A bridge retains bypass. Waiver due. [Guide](../unreleased/0000-bootstrap-from-0.10.0.md#task-fields-9142).

## #8165 (2026-12-02)

STABLE `GET /api/workflows/work-inbox` adds optional `meta.sourceIssues` and page-scoped diagnostics; ADDITIVE-ONLY `WorkInboxSourceProvider.bounded`. List-only providers are reported and bridged through `list` for one minor; `list` is `@deprecated`. [Guide](../unreleased/0000-bootstrap-from-0.10.0.md#bounded-work-inbox-pagination-8165).

## #10684 (2026-12-02)

STABLE SSO: initiate needs HRD `handoff`, HRD and activation need a verified domain, `SsoService.initiateLogin` needs a binding. Bridge: `OM_SSO_LEGACY_INITIATION` (off, one minor). Named waiver pending. [Guide](../unreleased/0000-bootstrap-from-0.10.0.md#enterprise-sso-email-domains-require-dns-ownership-proof-10684).

## #10599 (2026-12-02)

STABLE instigator audit route: 403 for others' chains without `audit_logs.view_tenant`. Bridge leaks. Named waiver pending. [Guide](../unreleased/0000-bootstrap-from-0.10.0.md#instigator-audit-chain-is-self-only-without-audit_logsview_tenant-10599).

## #10604 (2026-12-02)

STABLE security: tenant-wide enforcement/sudo writes 403 for org-restricted admins; narrower scopes only tighten; ADDITIVE-ONLY scope fields. Bridge escalates. Named waiver pending. [Guide](../unreleased/0000-bootstrap-from-0.10.0.md#mfa-enforcement-and-sudo-precedence-narrower-scopes-can-only-tighten-10604).

## #10605 (2026-12-02)

STABLE `actionRisk` only raises; ADDITIVE-ONLY server `risk` tiers, undeclared = `high`. Bridge trusts agents. Named waiver pending. [Guide](../unreleased/0000-bootstrap-from-0.10.0.md#agent-auto-approval-reads-action-risk-from-the-server-not-the-agent-10605).

## #7530 (2026-12-02)

ADDITIVE-ONLY `handleOidcCallback` `options` and `mfaChallenge` result; STABLE callback sends enrolled users to MFA. No bridge. Named waiver pending. [Guide](../unreleased/0000-bootstrap-from-0.10.0.md#enterprise-sso-logins-now-complete-local-mfa-7530).

## #10609 (2026-12-02)

STABLE signal routes refuse reserved keys, internal names and engine-owned waits. A bridge retains forgery. Waiver due. [Guide](../unreleased/0000-bootstrap-from-0.10.0.md#signal-payloads-10609).

## 2026-11-26 — Vector-index entity authorization (#10693)

STABLE `GET /api/search/index` needs entity view and org scope. A bridge leaks rows. [Migration](../unreleased/0000-bootstrap-from-0.10.0.md#vector-index-entity-authorization-10693) · [Spec](../../.ai/specs/2026-11-26-vector-index-entity-authorization.md). Named waiver pending.

## Staff credential email (2026-11-27, #10594)

STABLE superadmin reset/invite email uses the instance provider. Tenant fallback retains exposure. Named waiver pending. [Migration](../../.ai/specs/2026-06-03-pluggable-email-providers.md).

## 2026-11-27 — Staff and organization boundaries (#10503, #10543)

STABLE APIs §7 require org grants (403 for explicitly empty scope). Grant scope and handle 403. Email changes via `PUT /api/auth/profile` need current-password proof and reauthentication. ADDITIVE-ONLY schema §8 uses owner-unique partition codes. Rehome incompatible references. A bridge retains unscoped access or unverified changes. [Migration and specs][up]. Named waiver pending.

## [System keys (2026-11-25)](../unreleased/0000-bootstrap-from-0.10.0.md#system-dictionary-preservation-10341)

STABLE PATCH/DELETE. Backports need a named waiver.

## #10788 (2026-11-26)

STABLE audit scope. Bridge leaks. Waived by @kmrosiek. [Guide](../unreleased/0000-bootstrap-from-0.10.0.md#audit-log-scope-10788).

## Staff/ACL grant ceilings (2026-11-26, #10687, #10598)

STABLE staff/ACL writes cap target grants. Bridging permits unauthorized writes. @kmrosiek cleared waiver. [Migration, spec and decision][up].

## Profile email change notice and passwordless policy (2026-12-02, #8678)

STABLE `PUT /api/auth/profile`: an email or password change by an account without a local password returns 403 (was 400); a committed email change notifies the old address. Shapes and URLs unchanged. [Migration](../unreleased/0000-bootstrap-from-0.10.0.md#profile-email-changes-notify-the-previous-address-8678) · [Spec](../../.ai/specs/2026-11-04-profile-email-step-up.md#migration--backward-compatibility). Named waiver pending.

## 2026-11-05 — #8760

STABLE HTTP private bytes require `attachments.view`; a bridge preserves the bypass.
[Migration/spec](../../.ai/specs/2026-11-05-private-attachment-read-permission.md).
Steps 1–3 [waived by @pkarw](https://github.com/open-mercato/open-mercato/pull/8774#issuecomment-6829115158).

## Portal MFA (2026-12-02)

ADDITIVE sign-in and extension contracts. [Migration](../unreleased/2026-12-10-customer-portal-mfa.md#customer-portal-second-factor-sign-in-branch).

## 2026-12-02 — #11545

STABLE: message attachments require participant access. A bridge leaks private files. [Migration][up]. Named waiver pending.

## 2026-12-03 — #11582

STABLE credentials service throws for a blob no key opens, not `{}`; a bridge would keep callers overwriting unreadable secrets. Steps 1–3 [waived by @kmrosiek (PR author)](https://github.com/open-mercato/open-mercato/pull/11582#issuecomment-7384840166). Not waived: a `getDek`-only `tenantEncryptionService` stays bridged (§9). [Guide](../unreleased/0000-bootstrap-from-0.10.0.md#kms-unavailable-phase1-dual-key-read).

## 2026-12-03 — #11603

STABLE: empty audit-log access scope returns no rows. No waiver. [Migration][up].

## #10338 (2026-11-25)

STABLE beyond #10543: check actorless org targets; non-string targets return 400, Sales rejects foreign-tenant targets, CRM masks denials with localized 404s. A bridge permits unauthorized writes. [@kmrosiek waived steps 1–3](https://github.com/open-mercato/open-mercato/pull/10585#pullrequestreview-6206695416). [Migration][up].

## Workflow milestone browser event (2026-12-07, #11886)

FROZEN event payload (§5). Browser stream for `workflows.instance.milestone_reached` omits `data` (may carry private workflow output; bridge would continue disclosing it). Server subscribers retain full events. Clients read details via authorized workflow API; update custom listeners before deploy. No DB/config changes. [Upgrade notes][up] · [Spec](../../.ai/specs/2026-12-07-server-side-security-boundaries.md#migration--backward-compatibility). Named Emergency Security Exception ack pending.

## Search reindex conflict progress (2026-12-07, #11886)

STABLE API (§7). `POST /api/search/reindex` `409` omits `lock` when the job is outside caller's org scope (bridge would disclose foreign progress; authorized jobs keep shape). Clients must treat `lock` as optional; deploy updated consumers first. Rollback restoring foreign progress is not a bridge. No DB/config changes. [Upgrade notes](../unreleased/0000-bootstrap-from-0.10.0.md#server-side-authorization-and-execution-checks) · [Spec](../../.ai/specs/2026-12-07-server-side-security-boundaries.md#migration--backward-compatibility). Named Emergency Security Exception ack pending.

## 2026-12-08 — #11831

ADDITIVE-ONLY database schema (§8) `search_tokens` compact keyed HMAC cutover & STABLE CLI (§13) key-less preflight/init exit 78 & server bootstrap fail-closed (`OM_SEARCH_ENABLED=true`). Bridge retains reversible PII hashes. Steps 1–3 [waived by @kmrosiek](https://github.com/open-mercato/open-mercato/pull/11916#issuecomment-7513004276). [Migration](../unreleased/0000-bootstrap-from-0.10.0.md#compact-keyed-search_tokens-storage-and-zero-downtime-shadow-cutover-11831).

## 2026-12-10 — #12135

STABLE MCP default: unset `OM_MCP_MUTATION_MODE` in prod → `approval` (was `direct`). Fail-open unset removed; explicit `direct` kept. Steps 1–3 [@kmrosiek decision](https://github.com/open-mercato/open-mercato/pull/12135#issuecomment-7587288575). [Guide](../unreleased/2026-12-10-mcp-mutation-mode-production-approval.md).

## 2026-12-10 — #12179

STABLE API (§7): non-PII checkout transaction searches return empty for non-UUID terms; relation `labelField=email` on `checkout_transactions` returns `400`. Bridge retains PII disclosure. Steps 1–3 [waived by @pkarw](https://github.com/open-mercato/open-mercato/pull/12179#issuecomment-7592754149). [Migration](../unreleased/2026-12-10-checkout-transaction-pii-search.md).

## #12234 (2026-12-10)

STABLE: AO tool ACL `intersect`, MCP mutation `approval`. Waived by @kmrosiek. [Guide](../unreleased/2026-12-10-ao-mcp-safe-defaults.md).
