# GDPR-ready deployments — program spec

> **Tracker:** open-mercato/open-mercato#8593
> **Kind:** program spec. It orders work and names the spec that carries each package. Implement from the carrier specs, not from this file.
> **Scope record:** [Scope minimization analysis, 2026-11-20](../analysis/ANALYSIS-2026-11-20-gdpr-scope-minimization.md): per-spec dispositions, legal baseline, items moved out.

Extends: .ai/specs/2026-08-18-tenant-legal-documents-and-consent-versioning.md
Extends: .ai/specs/2026-10-22-crm-contact-permissions-and-consent-history.md
Extends: .ai/specs/enterprise/2026-11-13-sign-in-activity.md

## TLDR

Twelve work packages cover deployment safeguards, data-subject workflows, retention, and operator procedures. The [Data Exit Kit](../enterprise/2026-11-25-data-exit-kit.md) delivers tenant and organization exports. Enterprise `data_exit` is the commercial caller for subject export, anonymization, and erasure. Module owners implement their own handlers and cleanup through the shared public privacy contract. Program closure requires coverage across all Open Mercato modules and checks for every official or app module enabled in an Enterprise deployment.

**Out of scope:** the controller's own legal work (lawful basis, DPAs, RoPA content, DPIA, breach register), Art. 32 hardening that GDPR does not specifically require, and convenience features. They are listed in the scope record. The security items there should be filed as ordinary issues outside this program.

## Problem Statement

Verified against `main` (2026-11-20):

- **No cross-module export or erasure.** Only `forms` has subject tooling. Deleting a CRM person is refused when deals link to it, and nothing anonymizes. Undo/audit snapshots keep deleted records indefinitely, and some keep credentials: `command-bus.ts` stores command input as a redo envelope, so password-change commands without `undo` store both passwords.
- **User deletion leaves data behind.** `auth.user.deleted` carries `id`. The channel and SSO cascade subscribers read `userId`, so their cleanup never runs. Portal-user delete only soft-deletes and leaves email, password hash and name.
- **Retention is mostly absent.** Existing pruners (portal sessions/tokens, integration logs, forms retention) are not scheduled. Action logs, notifications, webhook deliveries, soft-deleted AI chats and failed queue jobs are never pruned. Access logs are already bounded inline.
- **Published secrets.** The runtime accepts a tenant encryption key whose value is published in the repository's history. Production Compose files default Meilisearch and Postgres secrets and `DEMO_MODE`.
- **No deployment guidance.** There is no sub-processor list, rights procedure, restore-after-erasure procedure or breach runbook.

## Scope rule

Every candidate requirement was classified against the [legal baseline](../analysis/ANALYSIS-2026-11-20-gdpr-scope-minimization.md#legal-baseline):

| Tier | Meaning | Treatment |
|---|---|---|
| **T1** | Legally required capability: without it a controller using Open Mercato cannot comply | In this program |
| **T1-P** | The law accepts a documented procedure | Deployment docs only |
| **T2** | Art. 32 hardening: risk-based good practice, not a specific GDPR obligation | Out. Filed as security issues |
| **T3** | Convenience, commercial or industry rule | Out. Deferred |

## Legal basis

Each row names the minimum the platform must provide. Sources are official EU texts, EDPB guidance or national DPAs. The scope record has the full verified list.

| Obligation | Platform minimum | WP | Official source |
|---|---|---|---|
| Art. 12(2)–(3) facilitate rights within one month | Staff/admin tooling to find, export and erase one person, or a reviewed list of people in one run. A self-service portal is **not** required | 6 | [EDPB Guidelines 01/2022](https://www.edpb.europa.eu/documents/guideline/guidelines-012022-on-data-subject-rights-right-of-access_en) §136; [CNIL dev guide sheet 13](https://www.cnil.fr/en/sheet-ndeg13-prepare-exercise-peoples-rights) |
| Art. 15 access, Art. 20 portability | A complete copy in a commonly used, machine-readable form (JSON + files) | 4, 5, 6 | [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj) Art. 15(3), 20(1); [CJEU C-487/21](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:62021CJ0487); [WP242 rev.01](https://ec.europa.eu/newsroom/article29/items/611233) |
| Art. 16 rectification | Staff can correct every stored item, including a portal user's sign-in email, without closing the account | 12 | [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj) Art. 16, Art. 5(1)(d) |
| Art. 17 erasure, 17(3) retention exceptions | Erase or irreversibly anonymize every live copy: rows, files, audit snapshots, search indexes, caches. AI chat transcripts that quote the person end by a tenant-set period. Keep only legally required fields with a reason | 1, 2, 4, 5, 6 | [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj) Art. 17, Recital 26; [WP216 anonymisation](https://ec.europa.eu/justice/article-29/documentation/opinion-recommendation/files/2014/wp216_en.pdf); [EDPB CEF 2025 erasure report](https://www.edpb.europa.eu/system/files/documents/2026-02/edpb_cef-report_2025_right-to-erasure_en.pdf) |
| Erasure vs backups | Procedure: keep an erasure register, re-apply erasures after any restore | 11 | [EDPB CEF 2025](https://www.edpb.europa.eu/system/files/documents/2026-02/edpb_cef-report_2025_right-to-erasure_en.pdf) Issue 6 |
| Art. 18 restriction, Art. 19 recipients | Procedure (Recital 67: move the data out, or mark it and block use). The docs say the procedure may fall short of Recital 67's "technical means" and that the controller records its compensating measures | 11 | [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj) Art. 18–19, Recital 67 |
| Art. 21(3) marketing objection; ePrivacy Art. 13 | A person-level marketing objection honoured by every marketing send path. The product sends no bulk marketing today; `List-Unsubscribe` is a Gmail/Yahoo rule, not law | 8 | [ePrivacy Directive (consolidated)](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:02002L0058-20091219) Art. 13 |
| Art. 7(1), 7(3) consent | Where the platform records consent: who, when, which text version. Withdrawal as easy as the grant: where a checkbox collected the consent, a toggle withdraws it | 9 | [EDPB Guidelines 05/2020](https://www.edpb.europa.eu/documents/guideline/guidelines-052020-on-consent-under-regulation-2016679_en) §§106–108, §114 |
| ePrivacy Art. 5(3) cookies | None while the core sets only strictly necessary first-party cookies. The docs list them | 11 | [WP194](https://ec.europa.eu/justice/article-29/documentation/opinion-recommendation/files/2012/wp194_en.pdf); [EDPB Guidelines 2/2023](https://www.edpb.europa.eu/documents/guideline/guidelines-22023-on-technical-scope-of-art-53-of-eprivacy-directive_en) |
| Art. 13/14 transparency | The controller's identity and notice are per tenant; the vendor is never hard-coded as controller | 9 | [WP260 rev.01](https://ec.europa.eu/newsroom/article29/items/622227) |
| Art. 5(1)(e) storage limitation | Bulk and age-based deletion, including a batch erasure of the people a periodic review selected; controller-set periods; bounded logs and AI chat transcripts | 5, 6, 7 | [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj) Recital 39; [EDPB Guidelines 4/2019](https://www.edpb.europa.eu/documents/guideline/guidelines-42019-on-article-25-data-protection-by-design-and-by-default_en); [CNIL sheet 14](https://www.cnil.fr/en/sheet-ndeg14-define-data-retention-period) |
| Art. 28(3)(e),(g) processor duties | Request tooling for the tenant; return (a decrypted tenant export, since a database dump is ciphertext) or delete all tenant data at the end of service | 6, 7, 11 | [EDPB Guidelines 07/2020](https://www.edpb.europa.eu/documents/guideline/guidelines-072020-on-the-concepts-of-controller-and-processor-in-the-gdpr_en) §§130–142 |
| Art. 30, Art. 35 | Controller documents. The docs supply templates and the per-module data inventory | 11 | [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj) Art. 30; [WP248 rev.01](https://ec.europa.eu/newsroom/article29/items/611236) |
| Art. 32 security (baseline only) | No published default secrets in production; no credentials in audit history | 2, 3 | [GDPR](https://eur-lex.europa.eu/eli/reg/2016/679/oj) Art. 32; [ENISA handbook](https://www.enisa.europa.eu/publications/handbook-on-security-of-personal-data-processing) |
| Art. 33–34 breach | Logs that let the controller detect and scope a breach (sign-ins, exports); a runbook | 10, 11 | [EDPB Guidelines 9/2022](https://www.edpb.europa.eu/documents/guideline/guidelines-92022-on-personal-data-breach-notification-under-gdpr_en) §37 |
| Chapter V transfers | Each external provider can be chosen, replaced or disabled, and its data flow documented. EU-only defaults are **not** required | 11 | [EDPB Recommendations 01/2020](https://www.edpb.europa.eu/documents/recommendation/recommendations-012020-on-measures-that-supplement-transfer-tools-to_en); [SCCs 2021/914](https://eur-lex.europa.eu/eli/dec_impl/2021/914/oj); [DPF 2023/1795](https://eur-lex.europa.eu/eli/dec_impl/2023/1795/oj) |

## Edition rule

**Enterprise owns operation entry points.** The installed, registered `data_exit` package owns the subject admin workspace, authorization, HTTP API under `/api/data_exit`, CLI, and job orchestration. The runner reads the generated `Module.privacy` registry, invokes enabled owner drivers and reports their results. Module-owned drivers read, export, anonymize, erase and clean up their own tables, files, audit history, indexes and other derived data. Cleanup is dispatched through the same contract. Each owner decides what it can erase and what it must retain.

**Distribution.** Commercial package installation and registration enable the workflow. When Enterprise packages move to private repositories, private npm access will control installation and updates. Authorization inside an installed Enterprise deployment remains scoped to the tenant, organization and operator permission. OSS modules and tests can load the public contracts and owner drivers without any Enterprise package or runtime billing service. OSS-only deployments have no bundled cross-module subject-request caller.

**Coverage.** A module the client enables must declare each applicable table and derived store, including core, Enterprise, official, and app modules. Each operation reports missing coverage by scope and owner under `notCovered`. Known unrelated and exempt stores need explicit declarations. Standalone app tests reject new uncovered tables. The Enterprise closure gate also tests negative cases where enabled owners, drivers, or stores lack coverage.

**Enterprise governance.** The `privacy` module owns business-record and action-log retention, whole-tenant purge, and the separately specified request inbox and portal intake. The [retention and tenant purge spec](../enterprise/GDPR/2026-11-16-privacy-dsr-engine.md) defines independent permissions and CLI/API parity for dry run, apply and retention schedule registration. Data Exit owns subject execution and tenant returns. The sign-in log (WP10) and tenant legal documents (WP9) follow their existing trackers (#8106, #5423).

## Work packages

| WP | Package | GDPR | Ed. | Carrier | Depends on |
|---|---|---|---|---|---|
| 1 | User-delete cascade fix: subscribers read `id`; delete per-user stores and stored credentials; portal-user delete clears contact data and credentials; CRM person delete no longer fails for people with company roles | 17, 32 | O | [privacy-coverage](2026-11-16-privacy-coverage.md) Phase 1 | — |
| 2 | No passwords, hashes or tokens in command audit/undo history; cleanup migration; `stripped_at` + `actionLogService.stripForResources` | 32, 17 | O | [audit-snapshot-redaction](2026-11-16-audit-snapshot-redaction.md) | — |
| 3 | Production refuses published encryption secrets; production Compose stops defaulting Meilisearch/Postgres secrets and demo mode | 32 | O | [runtime-encryption-key-guard](2026-11-16-runtime-encryption-key-guard.md) | — |
| 4 | Public `privacy.ts` contract, discovery, per-operation registry and coverage checks. Update Create Mercato App templates and managed harness, module scaffold and developer guides, and source-linked module facts. Verify new platform and standalone modules through their normal test entry points. | 15, 17, 20, 25 | O | [privacy-data-class-contract](2026-11-16-privacy-data-class-contract.md); [implementation plan](../enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md#-implementation-plan) | — |
| 5 | Module-owned handlers for every personal-data store and derived copy, with explicit reasons for legally retained records and exempt stores. Include core, Enterprise and official modules, plus coverage checks in generated and installed app modules. Add a tenant setting to age out AI conversations. | 5(1)(e), 15, 17, 17(3) | O / E | [privacy-coverage](2026-11-16-privacy-coverage.md); [Enterprise coverage](../enterprise/GDPR/2026-11-16-privacy-coverage-enterprise.md) | 4 |
| 6 | Enterprise Data Exit subject resolution, export, anonymization and erasure through a scoped API, CLI and central admin workspace. Dispatch module-owned writes and cleanup with preview, explicit confirmation, run evidence, batch and retry. | 12, 15, 17, 20, 5(2) | E | [subject export](../enterprise/GDPR/2026-11-25-data-exit-gdpr-subject-export.md); [subject erasure](../enterprise/GDPR/2026-12-08-data-exit-gdpr-subject-erasure.md) | 2, 4, 5 |
| 7 | Schedule and bound operational pruners (OSS). Deliver the business-record and action-log retention runner (#2980) and tenant purge separately (Enterprise). Use the shipped Data Exit Kit for decrypted tenant return and validate the exported scope and manifest against offboarding requirements. | 5(1)(e), 28(3)(g) | O / E | [operational retention](2026-11-16-operational-retention-pruners.md); [retention and tenant purge](../enterprise/GDPR/2026-11-16-privacy-dsr-engine.md); [Data Exit Kit](../enterprise/2026-11-25-data-exit-kit.md) | OSS: —. Enterprise retention/purge: 4, 5. |
| 8 | Marketing objection: the person-level `do_not_contact` / `do_not_email` suppression flags, checked before every CRM outreach send | 21(3) | O (`customers`; ships in both editions) | [10-22 consent spec](../2026-10-22-crm-contact-permissions-and-consent-history.md), smallest slice: the suppression flags and the sender-side suppression check. Purpose-level permission history is not required. Tracked in #7700 (`do_not_contact` / `do_not_email`) | — |
| 9 | Tenant-owned `/privacy` and `/terms` with neutral defaults; controller identity at every collection point (onboarding sign-up, checkout); append-only consent evidence. **Required addition:** a `marketing_email` event also records the consent label's i18n key and a SHA-256 of the rendered label text, because the carrier attaches no document to marketing consent and Art. 7(1) needs the shown wording. **Second required addition (Art. 7(3)):** the carrier ships no withdraw surface, yet onboarding collects `marketing_email` with one checkbox. The signed-in staff user gets a toggle on the profile page that records `withdrawn` through the carrier's `consentLogService.record`; an admin with `auth.users.edit` gets a "Record withdrawal" action in `UserConsentsPanel` for withdrawals received by email or phone | 13, 14, 7(1), 7(3) | E (#5423) | [08-18 legal documents spec](../2026-08-18-tenant-legal-documents-and-consent-versioning.md) Phases 1–3 (Phase 4, checkout prefill, is not required) | — |
| 10 | Durable sign-in log with IP and user agent, 90-day retention (11-13 spec Phases 1–2); one action-log entry per server-side data export (actor, entity kind, format, row count), so a breach can be scoped | 32(1)(d), 33 | E (#8106) + O seam (export entry) | [11-13 sign-in spec](../enterprise/2026-11-13-sign-in-activity.md); export entry: [audit-snapshot redaction](2026-11-16-audit-snapshot-redaction.md) §7 | — |
| 11 | Deployment docs: roles, sub-processors, hardening, rights procedures (restriction, Art. 19, objection), retention table, backups and restore, breach runbook and register template, RoPA templates, DPIA notes, tenant offboarding | 13–14 facts, 18, 19, 28, 30, 33–35, Ch. V | O (docs) | [gdpr-deployment-docs](2026-11-16-gdpr-deployment-docs.md) | Stage 2 pages follow the features they describe |
| 12 | Portal sign-in email correction: a staff action changes a portal user's email, ends their sessions and requires the new address to be verified; the old address gets a notice. The account, with its orders and claims, stays | 16, 5(1)(d) | O | [privacy-coverage](2026-11-16-privacy-coverage.md) Phase 7 | — |

### Feature placement and requirements carried forward

| Capability | Placement | Required outcome |
|---|---|---|
| WP1–3 and WP12 | Existing OSS owner modules and audit/encryption carriers | Keep ordinary delete/cascade repairs, credential history redaction, secure production startup, and portal sign-in email rectification independently deliverable. Subject erasure continues to use the stronger owner-driver path. |
| WP4–5 | Shared contract and owner packages | Preserve identifier-only requests, per-module safe export, owner-aware retention and anonymization, and deletion of dependants and derived copies. Complete every module inventory entry and preserve the bounded AI transcript policy. |
| WP6 | Enterprise `data_exit` | Preserve operator export, scoped anonymization and strict hard delete, and inspected batch over reviewed subject IDs. Carry preview, explicit confirmation, optional second approval, progress, durable recovery, and restricted outcome evidence through the same workflow. Operator-led execution remains available independently of any request inbox or portal intake. |
| WP7 | Existing OSS pruners, Enterprise `privacy` retention and purge, shipped Enterprise Data Exit Kit | Preserve separate age- and business-record retention and installation-superadmin tenant purge with all-organization scope, a soft-delete gate and a confirmed dry run. Deliver API and CLI parity for those governance operations. Use the Data Exit Kit for tenant return with scope isolation, decrypted permitted fields, secret exclusion, external files, and explicit manifest gaps. |
| WP8–10 | Existing consent, marketing, legal document and sign-in/audit carriers | Preserve outreach suppression, tenant notices, consent evidence and withdrawal, sign-in logging, and server-side export evidence. |
| WP11 | Operator and deployment guides | Preserve manual intake, restriction and recipient notice, retention windows, backup replay, breach response, processing/impact registers, and tenant offboarding. Publish procedures in step with the corresponding feature. |

WP8 is the only marketing obligation. The product sends no bulk marketing today: form invitations, staff notifications and 1:1 CRM email are not campaigns. If a campaign feature is added later, it must also add an opt-out in every message (ePrivacy Art. 13(2)).

## Phasing

| Phase | Packages | Exit |
|---|---|---|
| 1 — Live defects and docs | WP1, WP2, WP3, WP12, WP11 stage 1 | Shipped independently. No contract dependency |
| 2 — Contract and first module waves | WP4, then WP5 (core modules). WP7 (OSS) in parallel | Coverage baseline shrinks as owners land. CRM preview and owner-driver tests unblock the Enterprise vertical slice. |
| 3 — Enterprise request tooling and all-module closure | WP6, remaining WP5, WP7 (Enterprise), WP11 stage 2 | **Enterprise closure gate:** empty platform coverage baseline, supported official modules and a reference downstream app enabled, no unknown coverage, and `TC-PRIVACY-013/014/016` passing. Exercise export and erasure through real entry points and verify residue across databases, search, attachments and other configured stores. Validate standalone module discovery and coverage tests. |
| 4 — Transparency and logging | WP8, WP9, WP10 | Can run in parallel with phases 2–3 on their own trackers |

## Known limits

The deployment docs ([index page](2026-11-16-gdpr-deployment-docs.md)) state each of these in plain words:

- Restriction (Art. 18), recipient notification (Art. 19) and backup re-application are procedures, not product features. Recital 67 expects restriction in automated systems to be ensured "in principle" by technical means, so the docs say the procedure may fall short of that and ask the controller to record its compensating measures.
- AI chat transcripts that quote a person's records are not found by that person's erasure. They end by the tenant's conversation retention period; unset keeps them.
- An OSS-only installation has owner drivers and ordinary module operations. The bundled subject-request workflow requires the registered Enterprise caller. Controllers using either edition remain responsible for their request procedures.
- Official modules (`external/official-modules`) follow the same coverage contract in their own repository. An enabled downstream module with unknown coverage appears in `notCovered` and blocks destructive apply until addressed. The standalone app’s coverage test prevents new unclassified tables.
- Operational copies (logs, queue jobs, webhook deliveries) are not removed by an erasure. They expire by their published retention windows.
- Free-text mentions of a person inside other people's records are not found automatically; the docs' erasure procedure includes a manual free-text search step.

## Risks & Impact Review

#### Erasure removes the wrong person
- **Scenario**: a lookup by email matches a different person's record.
- **Severity**: High
- **Affected area**: WP6.
- **Mitigation**: dry run by default; the report lists every matched record before `--apply`; matching uses exact identifiers only.
- **Residual risk**: operator error after review.

#### New pruners delete data an operator expected to keep
- **Scenario**: the first run after upgrade deletes old operational rows.
- **Severity**: Medium
- **Affected area**: WP7.
- **Mitigation**: every window is published in one upgrade note and configurable per table; `0` disables a pruner.
- **Residual risk**: an operator who skips the upgrade notes.

#### Production refuses to start after upgrade
- **Scenario**: an instance runs on a published key.
- **Severity**: High
- **Affected area**: WP3.
- **Mitigation**: an explicit refusal message with a runbook link; dev escape variable; the BACKWARD_COMPATIBILITY Emergency Security Exception with maintainer approval.
- **Residual risk**: downtime until the key is rotated.

#### OSS deployers read "GDPR-ready" as applying to OSS
- **Scenario**: an OSS deployer assumes the OSS edition alone meets GDPR.
- **Severity**: Medium
- **Affected area**: OSS deployments, WP11.
- **Mitigation**: the docs index states plainly that the compliance target is Enterprise and lists what OSS lacks.
- **Residual risk**: none beyond the disclosure.

#### Handlers drift as modules change
- **Scenario**: a module adds a table holding personal data and no handler covers it.
- **Severity**: Medium
- **Affected area**: WP4–5.
- **Mitigation**: the coverage test fails on any new table that is neither claimed by a class nor exempted.
- **Residual risk**: a wrong exemption reason passes review.

## Open questions for the maintainer (not gating)

1. WP8 needs an owner. Its suppression slice is tracked in #7700, which also carries the wider CRM field model; the GDPR minimum is the two flags and the sender-side check.
2. WP3's dev-only escape variable (`OM_ALLOW_PUBLISHED_DEV_KEY`) needs a named maintainer approval under the `BACKWARD_COMPATIBILITY.md` Emergency Security Exception.
3. WP9 adds two requirements to the 08-18 carrier: the marketing-consent wording (label key plus rendered-text hash) and a withdrawal surface. Its owner should confirm both before implementation.
4. The security items moved out of this program are filed (#10174–#10181) or recorded as checked and not filed, in the scope record's *Post-minimization review*.

## Final Compliance Report — 2026-11-20

| Rule source | Rule | Status | Notes |
|---|---|---|---|
| root AGENTS.md | No cross-module ORM relations / table access | Compliant | Owner handlers via DI; tenant export and tenant purge are documented exceptions (operator-run end-of-service duties for one departing tenant) |
| root AGENTS.md | Tenant scoping | Compliant | Every handler query carries `tenant_id` |
| root AGENTS.md | Integration tests ship with features | Compliant | Each carrier lists its integration coverage |
| `.ai/specs/AGENTS.md` | No enterprise-only scope in OSS dir | Compliant | Request runner and Enterprise handlers live under `enterprise/GDPR/` |
| `BACKWARD_COMPATIBILITY.md` | Breaking defaults follow the protocol | Compliant | WP3 uses the Emergency Security Exception; pruner defaults get upgrade notes |

## Changelog

- **2026-12-09** — Assigned subject execution to Enterprise Data Exit and retained separate Enterprise retention and purge. Established module-owned cleanup, private-publishing boundaries, mandatory all-module rollout and authoring deliverables.
- **2026-11-20 (d)**: Post-minimization review against the 41-spec draft (scope record, *Post-minimization review*). Added WP12 (portal sign-in email correction, Art. 16). WP9 gains a consent-withdrawal surface (Art. 7(3)). WP6 gains batch erasure for periodic reviews. WP7 gains a decrypted tenant export (Art. 28(3)(g)). WP5 ends AI chat transcripts by a tenant setting. The Enterprise closure gate adds a column-level residue scan. The Recital 67 caveat on restriction comes back from the pre-minimization draft.
- **2026-11-20 (c)**: States the Enterprise/core tandem explicitly. Enterprise runs the flows; every core module ships its handler. The Enterprise closure gate requires an empty baseline and an end-to-end test with all modules enabled. Runs report unregistered enabled modules under `notCovered`.
- **2026-11-20 (b)**: Enterprise stated as the compliance target. WP9 now points at 08-18 Phases 1–3 with the marketing-wording addition, because that carrier rejects versioning `user_consents` rows. WP10's export entry is now specified in audit-snapshot redaction §7. WP8 is narrowed to the 10-22 suppression flags.
- **2026-11-20**: Rewritten to the minimal legal scope. 41 child specs (~21.5k lines) reduced to 8 (~2.4k lines with this program); T2/T3 items moved out (see scope record); pre-existing specs edited on this branch reverted to `main`.
- **2026-11-15**: Initial program (superseded by the 2026-11-20 rewrite; full draft in git history at `d3e5a87243`).
