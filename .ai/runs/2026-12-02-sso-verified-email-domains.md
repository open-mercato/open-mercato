# Execution Plan: Verify Enterprise SSO Email Domains

Source doc: .ai/specs/enterprise/2026-11-26-sso-verified-email-domains.md
Refs: #10805
Issue: #10684
Engine: om-auto-create-pr (steps: 11, --loop: no)

## Goal

Require DNS TXT domain ownership verification before an email domain can route staff users to an organization's Enterprise SSO identity provider, bind Home Realm Discovery (HRD) to initiation and callback within resolved tenant scope, keep local password sign-in independent on `/login`, support the `OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION` compatibility mode and default-off `OM_SSO_LEGACY_INITIATION` bridge, and ship full tests, docs, upgrade notes, and live browser QA evidence.

## Scope

- **Data model & migration**: Add `SsoDomainProof` entity (`sso_domain_proofs` table), migration, and snapshot update in `packages/enterprise/src/modules/sso/` with `(sso_config_id, normalized_domain)` uniqueness and partial unique index on `(normalized_domain) WHERE verified_at IS NOT NULL AND released_at IS NULL`.
- **Services & domain-proof lifecycle**: Add `domain-ownership-policy.ts`, `dns-resolver.ts`, `domain-proof.ts`, `hrd-binding.ts`, and `SsoDomainProofService`; update `SsoConfigService`, `HrdService`, `SsoService`, `AccountLinkingService`, `di.ts`, `events.ts`, `data/validators.ts`.
- **API routes**: Add `POST /api/sso/config/[id]/domains/challenge`, `POST /api/sso/config/[id]/domains/verify`, and `POST /api/sso/config/[id]/domains/release` (superadmin-only audited release); extend `GET /api/sso/config/[id]`, `GET/POST/DELETE /api/sso/config/[id]/domains`, `POST /api/sso/config/[id]/activate`, `POST /api/sso/hrd`, `GET /api/sso/initiate`, `GET/POST /api/sso/callback/oidc`.
- **Frontend UI & i18n**: Update SSO config detail Domains tab (`SsoDomainsTab` + readiness banner) matching the acceptance prototype and design system tokens, update `login-sso` widget to render an independent SSO button without hiding local password controls, and synchronize all 5 SSO locale files (`en`, `de`, `es`, `ko`, `pl`).
- **Docs, env examples & upgrade notes**: Update `apps/docs/docs/enterprise/sso/{index,entra-id-setup,google-workspace-setup,zitadel-setup}.mdx`, `apps/mercato/.env.example`, `packages/create-app/template/.env.example`, `UPGRADE_NOTES.md`, and `BACKWARD_COMPATIBILITY.md`. Build docs.
- **Tests & verification**: Unit tests, migration tests, API & UI Playwright integration tests, full `validation.commands` gate, `om-auto-review-pr --autofix`, and `om-auto-qa-pr` with published screenshots.

## Non-goals

- Periodic background DNS re-verification (explicitly deferred by spec).
- Built-in SSO-only password blocking in `POST /api/auth/login` (explicitly outside spec).
- Changing customer portal domain management, SCIM provisioning, or SSO identity linking contracts.
- Archiving the spec file (archived only after deployment + evidence per spec 3.2).

## Risks

- Existing integration tests (`TC-SSO-001`, `TC-SSO-002`, `TC-SSO-UI-001`) assume unverified domains activate directly or expect exact button/row selectors — keep DOM hooks backward-compatible and update fixtures to verify domain proofs where activation is tested under enforcement.
- Optimistic locking conflicts on domain proof edits must surface cleanly via `surfaceSsoAdminError` / `surfaceRecordConflict`.
- DNS checks must never run inside DB transactions and must reject rotated/expired/removed proofs atomically on commit.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Prepare existing and new claims

- [x] 1.1 Characterize current configuration details and domain mutations — ae2c546bf0
- [x] 1.2 Add scoped domain proof entity, migration, partial unique index, and DNS resolver abstraction — c17a33df58
- [x] 1.3 Add challenge, verify, and superadmin release routes plus Domains tab UI and i18n — 179b01f949
- [x] 1.4 Publish rollout checklist and operator recovery documentation — f41634fbd8

### Phase 2: Enforce and migrate

- [x] 2.1 Characterize existing anonymous HRD, IdP initiation, and callback behavior — 3446fcd39f
- [x] 2.2 Add verified eligibility, scoped HRD, bound initiation, default-off legacy bridge, callback recheck, and separate login UI action — e4c8913706
- [x] 2.3 Replace configured-domain exclusivity at cutover in add/activate paths with verified ownership and retention semantics — 61f36c7715
- [x] 2.4 Add compatibility entries in UPGRADE_NOTES.md and BACKWARD_COMPATIBILITY.md — f41634fbd8
- [x] 2.5 Implement and test OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION, env examples, official docs, and docs build — f41634fbd8, c1c03c5812

### Phase 3: Acceptance

- [x] 3.1 Run full validation gate, unit/integration suites, and live browser QA with PR screenshots — e943ba3dc1, b479d72612, 96bbb8fa76, f2d3fd0d9e
- [x] 3.2 Run code review loop and finalize PR summary, labels, and spec PR cross-link — PR #11538

PR: #11538
