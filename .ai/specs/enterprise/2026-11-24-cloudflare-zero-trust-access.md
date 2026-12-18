# Cloudflare Zero Trust access for Enterprise Edition

Extends: .ai/specs/enterprise/implemented/SPEC-ENT-004-2026-02-19-sso-directory-sync.md
Extends: .ai/specs/enterprise/2026-11-15-sso-authority-ceiling.md
Extends: .ai/specs/implemented/SPEC-060-2026-03-04-customer-identity-portal-auth.md
Extends: .ai/specs/implemented/2026-04-08-portal-custom-domain-routing.md
Extends: .ai/specs/2026-11-09-portal-canonical-scope-compatibility.md

Companion: [Vercel deployment access provider](2026-12-02-vercel-deployment-access-provider.md)

## 📝 TLDR

Enterprise deployment operators would be able to require Cloudflare Access independently for the staff backend, application frontend, and customer portal. On a protected staff backend, an optional Enterprise SSO handoff would let an eligible staff member enter Open Mercato without entering separate Open Mercato credentials. An infrastructure provider contract lets deployments select an ingress implementation. The first implementation uses Cloudflare Access and ships in Enterprise. Open Mercato controls staff and customer sessions, permissions, and tenant scope.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|---|---|---|---|
| Q1 | Should access enforcement and staff sign-in ship independently? | One design with two releases. Ship the three-surface gate first. The optional staff handoff depends on that gate. | Operators gain perimeter protection while the federation path is validated. | Reversible |
| Q2 | Who configures protection, and what is selected by default? | Deployment operators choose exact surface hostnames and audiences. All three surfaces and automatic sign-in start off. | An operator can protect staff without affecting shoppers or customers on other hosts. | Reversible |
| Q3 | How should Cloudflare feed staff sign-in? | Use Cloudflare Access for SaaS as the Enterprise SSO OIDC provider. Start with existing authorized staff. | Reuses the staff session, account linking, and authority checks. The compatibility test gates enablement. | Reversible |

## 📝 Overview

The target is an Enterprise deployment with an operator-managed Cloudflare Zero Trust account and control of its ingress and DNS. An operator may enable any subset of the three spaces, including staff only, frontend only, staff and frontend together, or all three. Portal protection is its own choice. A protected portal still asks a customer to sign in using the existing portal flow where required.

Grafana documents optional automatic login for one configured OAuth provider, and Argo CD retains an application RBAC policy alongside OIDC. Apply both patterns by selecting one explicit staff SSO configuration per staff host and preserving Open Mercato authorization. Cloudflare documents self-hosted application assertions and a separate authorization-code OIDC provider. [Grafana automatic OAuth login](https://grafana.com/docs/grafana/latest/setup-grafana/configure-access/configure-authentication/#automatic-oauth-login), [Argo CD RBAC](https://argo-cd.readthedocs.io/en/stable/operator-manual/rbac/), [Cloudflare application token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/), [Cloudflare generic OIDC application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/saas-apps/generic-oidc-saas/).

## 📝 Problem Statement

The staff backend and general frontend share an application origin. Portal pages are dispatched through the frontend and can also be rewritten from custom hostnames. The Next.js proxy matcher skips API routes, whose tenant and authorization logic executes separately. Applying a policy to a page prefix alone therefore does not establish a boundary around the space's API, downloads, or event stream. Staff SSO already exchanges OIDC codes and issues scoped staff sessions. Customer accounts use their own identity and session model. [Next.js proxy](../../../apps/mercato/src/proxy.ts), [API dispatcher](../../../apps/mercato/src/app/api/%5B...slug%5D/route.ts), [Enterprise SSO service](../../../packages/enterprise/src/modules/sso/services/ssoService.ts), [Customer Accounts guide](../../../packages/core/src/modules/customer_accounts/AGENTS.md).

## 📝 Proposed Solution

Ship the deployment access provider host and a Cloudflare adapter with an Enterprise ingress profile for exact hostnames, with a private upstream and origin-side Access verification. Build on the existing private-origin Traefik deployment as the reference topology. Keep Cloudflare policies, identity providers, and device requirements operator-managed. Offer an optional staff-only OIDC handoff from a protected staff host to a single active Enterprise SSO configuration. Google Workspace is the reference identity provider configured in Cloudflare for both applications.

V1 uses dedicated surface hostnames when the profile is enabled. On a portal hostname the existing verified custom-domain mapping identifies the organization. During rollout an operator must include or retire legacy hostname and path aliases for protected content. Wildcard tenant onboarding, editing Cloudflare policies from Open Mercato, and Cloudflare-to-portal identity federation are outside v1.

## 📝 Delta

### Capability: cloudflare-zero-trust-access

#### ADDED Requirement: Independent Access protection for three spaces

An enabled Enterprise ingress profile SHALL serve each space only through its configured hosts and SHALL require that space's Cloudflare Access application assertion when protection is enabled.

##### Scenario: Staff and frontend protected, portal open

- WHEN the operator protects staff and frontend and leaves portal protection off
- THEN requests for staff and frontend require their distinct Access audiences, while portal pages and portal APIs use their existing customer authentication without an Access challenge

##### Scenario: Protected portal with an open frontend

- WHEN the portal is protected and the application frontend is open
- THEN canonical portal URLs, verified portal custom hosts, and the portal's API operations cannot serve that portal through the open frontend or another host using an unrelated audience

##### Scenario: Access and application authorization

- WHEN a user passes the correct Access policy but lacks the application session or permission needed by the target
- THEN Open Mercato runs its existing login or denial flow before serving the target

#### ADDED Requirement: Optional automatic Enterprise staff sign-in

On a protected staff host with automatic sign-in enabled, an eligible browser visit with a valid human Access assertion and no staff session SHALL start the existing Enterprise SSO flow using the configured OIDC provider.

##### Scenario: Google Workspace user with existing staff access

- WHEN a staff member signs into Access through Google Workspace, the active Cloudflare session satisfies both application policies, and the federated identity is eligible in the selected Open Mercato organization
- THEN Open Mercato issues its normal staff session after the OIDC checks and any required Open Mercato challenge, and takes the user to the original permitted staff page without a second Open Mercato credential prompt

##### Scenario: Wrong identity, missing entitlement, or provider failure

- WHEN the edge and OIDC identities disagree, the account is unlinked and ineligible for existing-account linking, or any Access, SSO, or application security check fails
- THEN the attempt issues no staff session and a repeat automatic redirect is suppressed

## 📝 Architecture

### Infrastructure provider registration

Follow the explicit app registrations used by [cache](../../../apps/mercato/src/providers/cache.ts), [KMS](../../../apps/mercato/src/providers/kms.ts), and [queue](../../../apps/mercato/src/providers/queue.example.ts). Define an additive server-only contract at `@open-mercato/shared/lib/deployment-access/provider` with a registry in `apps/mercato/src/providers/deployment-access.ts` and mirror its template counterpart. The stock registry is empty. A deployment explicitly registers adapter IDs, lazy loaders, and settings factories. Each gated surface binding names one registered provider and a provider-specific policy reference. Validate settings and declared capabilities before serving traffic. Only then resolve the provider through the application infrastructure composition root and expose the request context reader through DI. OSS builds and workers without a selected profile never load Enterprise or vendor code. An active deployment with an unavailable registration refuses startup or readiness.

| Contract owner | Responsibility |
|---|---|
| Shared provider host | Own the versioned profile, canonical host and route inventory, ingress-to-app trust protocol, and admission checks shared by all providers. Supply the adapter with the resolved binding, canonical request, expected principal class, and deployment settings. |
| Provider adapter | Validate its settings and report supported policy capabilities during activation. For each gated request return an admitted result with verified capabilities, an opaque policy reference and any verified principal/expiry, a denial, or an unavailable result. The host checks returned capabilities against the binding. |
| Application | Consume an authenticated request context containing the surface, canonical host, applicable organization, binding ID and optional verified identity. Apply native sessions, roles, permissions and tenant scope. An admission result cannot create a staff or portal session. |

A binding declares whether it needs deployment admission, verified human identity, or a verified service identity. Provider results distinguish deployment admission without principal information from verified human and service identities. Require a verified human identity and expiry for identity-bound SSO, and a verified service identity plus native credentials for identity-bound machine routes. On guarded streams cap lifetime by the profile's stream limit and any available verified expiry. No provider chain or automatic fallback applies to a binding. Open surfaces still undergo surface ownership checks when the profile is enabled. Provider-neutral conformance tests include a fake project-level provider with admission only and the Cloudflare adapter with signed identities.

The Cloudflare implementation belongs in the Enterprise distribution in the dedicated planned workspace `packages/enterprise-deployment-access-cloudflare/` (`@open-mercato/enterprise-deployment-access-cloudflare`), exposed through its server-only entry point. Follow the current [Enterprise package rules](../../../packages/enterprise/AGENTS.md): private workspace, restricted publication, commercial package license and runtime gating on `OM_ENABLE_ENTERPRISE_MODULES=true`; no provider dependencies or package files are added by this design PR. It owns the Cloudflare settings schema, Access assertion verification and Tunnel deployment guide. Gate both registration and use through the existing Enterprise entitlement boundary. Keep Cloudflare imports, claim schemas and configuration keys inside that Enterprise implementation. Operators manage Cloudflare policy and Tunnel resources outside the app. A new vendor can provide its own package and registration without changing Cloudflare or the shared policy model.

### Trusted ingress context

After classification and admission, the trusted ingress authenticates its request to the app with a short-lived signed internal envelope. Use an existing JOSE library and separate deployment-owned signing and verification keys. Bind the envelope to an ingress issuer, app audience, active profile revision, listener and binding IDs, HTTP method, canonical external host and path, allowed upstream dispatch target, expiry, and request identifier. Carry only the verified context required by the handler. Strip externally supplied context headers at the boundary, and keep app origin ports private. Validate the signature, time window, receiver, profile and request binding on entry to the app before any protected handler can run. Context keys rotate with a bounded overlap. The app preserves verified context in server-only request scope for rewrites. A rewrite or in-process dispatch must validate its target and surface against the same inventory. Internal HTTP forwards re-enter through an authorized private ingress or a separately authenticated internal listener with its own narrow operation inventory.

With the profile active, missing, expired, malformed, or inconsistent context denies the request before handler execution, including on an open surface and for shared handlers reached by a rewrite or internal dispatch. Operators explicitly inventory public inert assets and private infrastructure endpoints. Disabled-mode behavior derives solely from deployment configuration. Tests run through the production ingress and application entry points and cover valid rewrites, cross-surface rewrites, missing or tampered context, internal HTTP and in-process dispatches, stale revisions, and canonical host or target mismatches.

### Cloudflare ingress and routing

Deploy Cloudflare Tunnel in front of one trusted Enterprise ingress and keep application origin ports private. Enforce the versioned profile before forwarding to any Next.js route, including framework routes outside the module API catch-all. Generate or validate the profile against the deployment's actual pages and API methods, including contributed modules. Accept exact normalized hosts on trusted listeners, with the origin reachable only through the ingress. The ingress serves separate private listeners for operator and service networks. Strip client-supplied routing and identity headers at the trust boundary. Only trusted forwarding data may reach the application. Preserve the canonical host used by portal custom-domain and SSO URL resolution.

| Surface | Routes and dependencies to account for |
|---|---|
| Staff backend | `/backend`, staff login and logout, Enterprise SSO start and callback, staff API methods, protected downloads, staff event streams, and framework requests serving staff pages. |
| Application frontend | Public-facing module pages outside the portal and staff auth routes, plus their storefront or other frontend API methods and callbacks used by browsers. The site's own application policies still apply. |
| Customer portal | `/{orgSlug}/portal/**` and equivalent verified custom-host URLs, plus portal login, customer account and portal APIs, customer downloads and streams, and framework requests serving portal pages. Resolve scope with existing portal helpers. |

- Classify by canonical route and HTTP method, including auth endpoints, SSR, RSC, prefetch, files, API methods outside the module router, and aliases. Match the same normalized route the upstream will see. Reject ambiguous encodings, host/path conflicts, unknown hosts, and unclassified executable routes before forwarding. Public static assets must be explicitly identified as inert.
- Every route or method has an allowed surface. The reference inventory must support all eight combinations for the shipped app. A shared operation is available only where its application-side scope is provable. Core reads the authenticated ingress context described above. If a contributed route lacks ownership or an enforceable scope, it is excluded before activating the profile. An open host cannot proxy arbitrary paths into a protected host.
- Classify stock attachment file and image reads explicitly. On the frontend, serve only records deliberately published to that frontend and allowed by the existing unauthenticated attachment check, independent of any supplied staff credentials. On the portal, use the owning customer feature's scoped authorization and same-host delivery. On the staff host, retain native staff attachment access and ACL checks. Any portal-exclusive or frontend-exclusive resource must be denied through the other hosts. Reuse the existing attachment access evaluator and add a trusted surface boundary before reading the bytes. Test file, image, signed URLs and optimizers across hosts. Shared translation and static build resources may be available on all hosts when they expose only invariant assets. [File route](../../../packages/core/src/modules/attachments/api/file/%5Bid%5D/route.ts), [Image route](../../../packages/core/src/modules/attachments/api/image/%5Bid%5D/%5B%5B...slug%5D%5D/route.ts).
- When portal protection is enabled, known aliases must redirect to the protected canonical portal hostname or be rejected before serving portal pages. Preserve ordinary alias handling for an open portal. Register staff and frontend hosts as platform domains and map portal hosts through the verified custom-domain resolver. Resolve portal API scope from the host and existing persisted customer identity. Include `domain-resolve` in the private internal route inventory where needed for custom-domain resolution. Keep public caching disabled for gated pages, APIs, personalized downloads, and SSO routes. Permit caching for explicitly public build assets.
- Pin a separate Access audience per protected surface or security zone. Validate exactly one `Cf-Access-Jwt-Assertion` with RS256 and the configured team's public keys. Require exact issuer, matching audience, application token type, expiration, and valid applicable time claims. Reject global-session and OIDC tokens at this boundary. Bound key fetch time, coalesce refreshes on rotation, and reject assertions when no valid verification key is available. The provider hostname and keys come from trusted deployment configuration. [Cloudflare JWT validation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/).
- For protected browser routes require a signed application JWT with nonblank `sub` and `email` and no `common_name` claim. For a service JWT require an explicitly configured Client ID in signed `common_name`, the documented empty `sub`, and no `email` claim. Reject mixed, malformed and ambiguous principal claims and reject the other principal class on either listener even if all common JWT checks pass. Confirm the documented shapes in the staging pilot before enabling the bindings. [Cloudflare application token payloads](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/#payload). For operator-approved automation, an independent Access Service Auth audience may admit a service credential on a declared machine hostname and exact routes/methods. Also require the existing Open Mercato machine authentication and permission checks. Required external webhooks may use a dedicated public callback host with only named methods and existing provider signature checks. Health probes and backend-to-backend calls use private listeners with explicit route and network scope. These service listeners expose no browser entry points or broad API exception. A separate private recovery hostname requires independently authenticated operator-network access and allows only the existing password and MFA entry points, their session dependencies, and named SSO administration routes protected by native RBAC. It stays unreachable from every public hostname.
- Account for session expiry on streaming connections. Bound protected stream lifetime by the verified Access expiry as well as existing application stream limits and require a fresh Access check on reconnect. Cloudflare policy changes can propagate later than Open Mercato deactivation. The deployment runbook covers revoking Access and Open Mercato sessions during offboarding. [Cloudflare session management](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/), [Google Workspace group propagation](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/google-workspace/#group-membership-not-reflected-in-access-policies).

### Optional staff sign-in

1. Configure a Cloudflare self-hosted Access application for the staff host and a separate Cloudflare Access for SaaS OIDC application on the same team using the authorized Google Workspace identity provider. The latter has its own policy, issuer, client ID, client secret, and exact HTTPS callback. Approve the same staff population in both applications. The reference rollout targets an organization without another active or inactive SSO configuration, since only one non-deleted config per organization is supported. An organization with an existing config keeps it and can adopt protection-only. Migrating an existing provider and its identity links is outside this proposal. Cloudflare may reuse the browser's active Access session, subject to provider, policy, and session lifetime.
2. An admitted top-level GET for a staff page that requires authentication starts Enterprise SSO after normal session resolution and refresh find no valid staff session. Use an optional server-side staff login handoff at that decision point. Bind the attempt to the configured staff host, SSO config ID/version, and a sanitized same-host staff return path. If native session verification is temporarily unavailable, preserve the native retryable error. The dedicated provider config always requires the protected-host handoff for automatic and explicit sign-in, even if a caller supplies its ID directly to the generic initiate route. Explicit retries use the same guarded path. The existing OIDC flow supplies state, PKCE, and nonce. Exclude APIs, speculative requests, assets, callback, logout, and error entry points from automatic starts. An authenticated staff visit proceeds through ordinary authorization.
3. On the callback, require the current human staff Access assertion again and the same host, Access subject, and configuration as the start. Resolve the OIDC identity using validated issuer, client audience, state, nonce, and code exchange. Require a verified email from that OIDC provider that matches the human assertion's email using the existing identity normalization rules. Bind the staff account by the existing configuration-scoped OIDC subject link. An initial link to an existing staff account requires explicitly enabled and authorized Enterprise SSO verified-email linking within the configured tenant and organization. No account is created, and role mappings and SCIM/JIT settings outside this dedicated config remain untouched. Default this config to JIT off and no group-to-role mappings. Derive staff permissions through existing Enterprise SSO authority and live Open Mercato RBAC.
4. Build on the existing Enterprise SSO MFA-admission path described below. Keep its canonical Security challenge and provisional session identity; do not introduce a parallel factor flow. The protected configuration must withhold usable staff access and refresh credentials until the applicable login policy is satisfied and current SSO authority is revalidated. If the required policy cannot be enforced, the handoff remains unavailable to the affected account and policy. Cloudflare posture and MFA independently control perimeter admission; neither substitutes for application authorization.
5. Local sign-out revokes the Open Mercato session and suppresses automatic starts for the signed-out browser until explicit sign-in. Document the separate Cloudflare sign-out and revocation actions. Preserve a tested private recovery path for authorized operators using the dedicated recovery hostname and existing password break-glass and MFA policy. Application sign-in errors fall back to the existing login experience and rules within the protected staff host.

### Existing SSO admission and protected handoff obligations

**Current code, not new delivery:** the [OIDC callback](../../../packages/enterprise/src/modules/sso/api/callback/oidc/route.ts) softly resolves `loginMfaAdmissionService` and passes it to [SsoService](../../../packages/enterprise/src/modules/sso/services/ssoService.ts). The service creates a provisional persisted session and signs credentials internally before `admitLocalMfa`. A challenge replaces the returned access token with a pending token; the callback sends a 10-minute `auth_token` with `mfa_pending`, clears `session_token`, and redirects to the existing MFA UI. Missing admission currently returns no challenge, configured IdP assurance can skip local admission, and admission exceptions attempt to revoke the provisional session. These existing generic behaviors do **not** establish the stricter protected-profile guarantees below. Enrollment and emergency bypass are distinct admission outcomes, not successful factor proofs. [Security admission](../../../packages/enterprise/src/modules/security/lib/login-mfa-admission.ts), [factor verification](../../../packages/enterprise/src/modules/security/api/mfa/verify/route.ts), [verified token](../../../packages/enterprise/src/modules/security/api/mfa/_shared.ts).

The new protected binding requires these Phase 2 implementation and activation conditions:

| Admission case | Required protected behavior |
|---|---|
| Admission port missing, malformed, disabled or unavailable; challenge creation throws | Fail closed before publishing usable access/refresh credentials, including when IdP assurance claims are present. Reject activation if the canonical Security service cannot be resolved; recheck availability for every attempt. Revoke/discard any provisional session on failure, suppress automatic retries, and retain the existing generic error/retry surface. Never reinterpret missing admission as `not_required`. |
| Configured IdP assurance | Reuse [the existing assurance matcher](../../../packages/enterprise/src/modules/sso/lib/mfa-assurance.ts): policy must explicitly configure accepted `mfaAssuranceAcrValues` or `mfaAssuranceAmrValues`; verified ID-token `acr` matches one configured value and `amr` contains every configured method when those respective rules exist. Both rules apply when both are configured. Empty policy, missing or mismatched claims, perimeter MFA and unverified headers never satisfy it. A match can replace the local challenge only when the protected configuration explicitly permits that substitution; the conservative default leaves the assurance lists empty and requires native admission. The Security capability must still be available; enrollment or a separately required local/step-up factor cannot be skipped by assurance. |
| Canonical admission requires a factor | Return only the short-lived pending token bound to the same user, tenant, organization and provisional session `sid`, with no refresh cookie and no usable normal access credential in cookies, response bodies, redirect URLs or logs. Pending credentials cannot authorize staff pages/APIs or refresh. Invalid, expired, exhausted or replayed factor proofs cannot promote the session. Use existing challenge methods and replay/attempt controls. |
| Enrollment required, or emergency bypass active | Keep the protected handoff disabled for the affected attempt until enrollment/policy is satisfied. An explicit emergency bypass does not count as a verified factor and is not accepted by this opt-in handoff. Preserve the existing independently authenticated private recovery path and its native policy; do not change global emergency behavior or weaken generic SSO. |
| No factor required, accepted IdP assurance, or completed local challenge | Recheck the live account, subject link, config active/deleted state and bound config revision, tenant/organization, config-author authority and role ceiling before making any staff credential usable. `not_required` permits completion only when the applicable protected policy truly imposes no enrollment, local or step-up obligation. Preserve persisted session SSO provenance; issue final credentials using native contracts only after every required check. |
| Authority or binding changes during a pending factor | On completion, reject a deactivated/deleted config or account, revoked/unlinked identity, changed config revision/author authority/role ceiling, changed tenant/organization, or changed protected host/Access identity/profile binding. Revoke the provisional session and pending attempt, publish no final credentials, and require a fresh guarded start. A valid factor alone cannot revive revoked authority or cached roles. A final live check and session publication must serialize with the existing SSO revocation/authority locking so a concurrent revocation cannot leave a usable session. |

Provisional refresh secrets remain server-side and unreleased while pending. Revoke abandoned/expired/failed provisional attempts with bounded cleanup; never log their secrets. Reuse the native pending-token expiry and challenge ownership rather than inventing a second token format. The existing verification endpoint returns `/backend`; restoring the original permitted staff deep link after MFA is a **planned protected-handoff requirement**, carried in protected attempt state and sanitized again at completion, not a claim that the generic completion endpoint already restores it. Retain the protected host/config/Access binding across the pending challenge without storing raw provider tokens. No public cookie names, route signatures, DI keys or generic SSO behavior change in this design PR; scoped implementation and regression coverage ship separately.

**Phase 2 acceptance gate.** Before enabling auto sign-in, verify a real non-production Cloudflare and Google Workspace configuration. Confirm OIDC discovery, code flow with S256/state/nonce, exact callback, verified email claim and identity match, Access session reuse without an extra credential prompt, application MFA as required, sign-out, and revocation. Cloudflare's OIDC documentation establishes protocol support. It does not certify these behaviors for an Open Mercato deployment. Missing claim or incompatible policy leaves the protection-only profile available. [Cloudflare generic OIDC application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/saas-apps/generic-oidc-saas/), [Open Mercato Google Workspace SSO setup](../../../apps/docs/docs/enterprise/sso/google-workspace-setup.mdx).

### Auth0 compatibility

Auth0 applies as an OIDC identity provider for existing Enterprise staff SSO. Configure an Auth0 Regular Web Application with a pinned issuer, exact callback, and authorization code flow. Pilot it independently with existing scoped staff subject links, JIT off, no role mappings and native MFA and revocation tests. Check whether the current OIDC settings and callback support discovery, state, nonce, S256 and claims before documenting support. Use the existing encrypted client configuration and authority checks. Auth0 Universal Login and its ID tokens are for the login flow. Perimeter use with Auth0 would require a separately designed gateway adapter that runs its own authentication transaction and issues authenticated ingress context. An Auth0 login does not imply access to a Vercel protected project or to a customer portal account. The Cloudflare handoff's Google Workspace pilot remains the reference for that combination. [Auth0 authorization code flow](https://auth0.com/docs/get-started/authentication-and-authorization-flow/authorization-code-flow), [Auth0 account linking](https://auth0.com/docs/manage-users/user-accounts/user-account-linking/link-user-accounts).

## 📝 Data Models

No new entities or migrations are proposed. A deployment-owned profile holds enabled surface/host bindings, expected team issuer and audiences, exact route/method inventory, and the optional staff host-to-SSO configuration binding. A protected portal host must resolve to the verified scope already stored by Customer Accounts.

Reuse encrypted `SsoConfig` provider credentials, existing `SsoIdentity` links, and staff session provenance. Store only the minimal comparison data for a pending staff handoff in its short-lived protected SSO state. Do not persist Access JWTs, OIDC tokens, or raw user identifiers in logs. Record audit and metrics outcomes by surface, decision reason class, and request correlation ID. Staff SSO uses its existing scoped events.

## 📝 API Contracts

| Entry point | Proposed behavior with the profile enabled |
|---|---|
| Each admitted page/API route | The ingress sends the canonical request through after its host, route, and Access checks. Unauthorized origin requests return generic 403 and never invoke the application handler. Unclassified host-route combinations return 404. Indeterminate key availability returns a retryable 503. Existing application route statuses and payloads apply after admission. |
| `GET /api/sso/initiate` and `GET/POST /api/sso/callback/oidc` | Preserve their public shape. The Cloudflare provider binding selects its server-configured host and requires the protected handoff state on initiation and callback, including explicit staff sign-in. Other SSO configs follow their existing behavior. The reference OIDC app uses the GET authorization-code callback. The ingress applies the Staff audience to both routes. |
| Staff/customer APIs and public callbacks | Continue using their own credentials and feature/tenant guards. An Access assertion is never accepted as an application bearer credential. Preserve browser/API differences when Cloudflare challenges a request before origin. |

## 📝 UI/UX

The Cloudflare-hosted challenge precedes the existing Open Mercato page or login. Automatic staff sign-in follows a normal browser redirect back to the original permitted page and reuses the existing localized SSO failure and MFA surfaces. After sign-out or a failed automatic attempt, the existing staff sign-in action lets users retry intentionally. Portal users continue to see the existing portal login when their destination requires it. Deployment configuration lives in operator-managed files and existing Enterprise SSO configuration. This design adds no new product screens.

[Interactive Open Mercato prototype](../../prototypes/deployment-access/index.html) (proposal — `Acceptance: pending`). The connected screens use Open Mercato’s design system and existing login, MFA, backend `AppShell`, `PortalShell`, and Enterprise SSO layouts to walk through the 3-surface protection matrix, hosted Cloudflare Access challenge/denial, Open Mercato MFA, restored Orders deep link, sign-out and retry recovery, customer portal isolation, and Enterprise SSO settings. [Prototype overview and screen map](../../prototypes/deployment-access/README.md).

![Deployment access overview and three-surface protection matrix](assets/deployment-access/01-overview-matrix.png)

![Cloudflare Access hosted staff challenge](assets/deployment-access/02-cloudflare-challenge.png)

![Open Mercato MFA challenge with SSO provenance](assets/deployment-access/07-mfa-challenge.png)

![Open Mercato staff backend Orders after deep-link restoration](assets/deployment-access/08-staff-orders-backend.png)

![Enterprise SSO settings — Cloudflare Staff OIDC](assets/deployment-access/10-sso-settings-cloudflare.png)

## 📝 Edge Cases & Failure Scenarios

- A disabled Enterprise profile or an installation with no profile uses the existing deployment and app authentication. A missing issuer/audience, invalid route coverage, or ambiguous host in an enabled profile blocks activation. An upgrade with a new unclassified route blocks the affected rollout until its surface is declared.
- Expired, missing, or wrong-audience application assertions fail at the ingress even when a valid Open Mercato cookie or API key is present. If Cloudflare or its signing keys are unavailable, the protected surface fails closed while independent ungated surfaces remain available.
- A user can pass Access and still have no eligible staff or customer account. Preserve generic errors, deny cross-organization account selection, and do not treat matching email domains, group membership, or an existing staff browser session as evidence of portal identity.
- A malformed callback, changed Access identity, changed SSO config, revoked config author, deactivated staff account, or unsuccessful MFA fails before publishing usable session credentials; provisional server-side sessions are revoked as described above. Concurrent attempts follow the existing SSO session and authority locking. Sanitize redirect targets and test the signed-out landing page and expired-state retries for loops.
- Rehearse outbound provider/webhook behavior and private service calls with the ingress enforced. Activation requires that necessary integrations have their explicit host/route and independent authentication. No implicit bypass is created on failure.

## Migration & Backward Compatibility

Existing deployments opt in individually. Preserve API URLs, methods, cookie formats and names, event IDs, application roles, tenant resolution, and built-in sign-in options subject to the existing local SSO policy. Enabling a surface changes the network prerequisite for that surface and may require consumers to move to its canonical hostname or an approved integration endpoint. Start with a separate staging hostname and a complete inventory before moving production traffic. Roll back an affected surface by routing to a previously approved secured profile, or taking it offline while repairing policy. Keep the origin private throughout. Turn off automatic starts to restore explicit staff sign-in behind Access, with the provider still bound to its protected host. To retire the Cloudflare provider, deactivate its Enterprise SSO configuration and revoke its sessions before removing the host binding.

## 📝 Risks & Impact Review

| Risk | Severity | Mitigation and residual impact |
|---|---|---|
| Unclassified or misclassified API, rewritten route, cache, or alternate origin serves a protected resource | High | Require private upstream networking, canonical combined host/route validation, no-store for protected responses, and coverage tests through real ingress. Custom modules need profiling before rollout. |
| Automatic login attempts the wrong account or grants authority beyond the configured organization | High | Pin the SSO config to the host, bind and verify the transaction across both proofs, reuse existing account linking and live authority, and verify the actual IdP claim configuration before enabling. |
| Cloudflare or IdP configuration fails, causing lockout or repeated redirects | High | Validate before activation, canary on staging, fail closed per configured surface, suppress automatic retries, and rehearse private recovery. Availability still depends on Cloudflare for protected public entry points. |
| Deactivation lags through Cloudflare caches or open streams | Medium | Validate on each request, cap stream lifetime, revoke Access and app sessions, and use live Open Mercato SSO checks. Access revocation and app-session revocation are separate actions. |
| Portal custom domain cuts over to a different tenant or frontend session | High | Make verified domain scope authoritative and test both slug and custom-host access, including domain disablement and cross-host cookies. |

## 📋 Phasing

- **Phase 1 — Per-surface Access protection.** Deploy the provider contract, Cloudflare adapter and three-space ingress coverage with ordinary Open Mercato authentication.
- **Phase 2 — Optional staff sign-in.** Add and pilot the OIDC handoff on a protected staff host. The gate from Phase 1 remains deployable on its own.

## 📋 Implementation Plan

### Phase 1 — Per-surface Access protection

1. Inventory the three spaces and their HTTP methods, custom-host aliases, auth routes, direct framework routes, downloads, streams, and integrations. Freeze staff, storefront, and portal routes against the disabled profile. Add the shared profile schema, provider type and opt-in app/template registration. Test disabled mode, unknown or unavailable adapters, incompatible capabilities and the no-Enterprise build.
2. Implement authenticated request context and fail-closed dispatch, plus the Enterprise Cloudflare adapter for the private-origin/Tunnel reference deployment. Complete the stock inventory, including surface restrictions for shared media handlers. Validate assertions with a local test issuer and verify all eight protection combinations.
3. Wire portal custom hosts and exact service/callback routes. Add alerts and a deployment/rollback runbook. Verify the full browser flows and native authorization after the gate.

### Phase 2 — Optional staff sign-in

4. Probe the documented Cloudflare OIDC exchange in staging with Google Workspace. Record discovery, PKCE, nonce, verified claim availability, and whether the browser's Access session can be reused. Keep automatic mode off.
5. Add the staff-only handoff and protected callback binding using the Enterprise SSO state and authorization services. Extend the existing callback/admission path with the protected binding requirements above, including missing-service denial, configured assurance, enrollment/bypass outcomes, provisional credential containment and post-factor authority revalidation; reuse the canonical MFA challenge and persisted SSO provenance. Deploy the handoff off by default.
6. Run the full browser and API acceptance gate in staging with Google Workspace, including MFA, session issuance, logout, revocation and recovery. Enable the handoff only after the gate passes.
7. Archive each shipped phase's Delta into the Enterprise capability record at `.ai/specs/enterprise/capabilities/cloudflare-zero-trust-access.md` in its implementation PR.

## Integration coverage

Use repository-native integration tests, isolated API fixtures and a local signed test issuer. Clean up created staff, portal users and tenants, configurations, test keys, and custom domains. Run browser tests through the actual ingress with enterprise modules enabled. Keep the live Cloudflare sandbox acceptance separate so CI needs no real provider credentials.

| Path or flow | Coverage |
|---|---|
| Surface selection and browser navigation | All eight on/off combinations at the policy layer, plus browser staff-only, frontend-only, staff+frontend, portal-only, all-enabled and disabled deployments as applicable. Verify ordinary frontend requests and client navigation, staff login/deep link/logout, and portal login/profile via slug and custom domain. |
| Staff, frontend, and portal API routes | Fixture-backed requests require the appropriate audience, valid native login and feature, include direct framework endpoints and shared routes, and reject misrouted host/tenant requests. Cover attachments, streaming expiry/reconnect, prefetch, caching and alternate ingress paths. |
| Machine and callback routes | Valid Access Service Auth plus a scoped native API credential admits only declared routes. Reject a valid human token on the service listener and a valid service token on the browser listener, using matching audiences to exercise principal classification. Provider-signature validation, health probes, and private portal domain resolution work on their designated listeners. |
| OIDC initiation and callback | Eligible and prelinked staff, approved first verified-email link, wrong host or direct generic initiation, unverified/missing/mismatched claims, login-state and provider mismatch, revocation race, tenant/organization mismatch, and role/authority ceiling. Check manual SSO with automatic mode off. |
| Protected SSO MFA admission | Exercise both GET/POST callback methods and `/api/security/mfa/challenge`, `/prepare`, `/verify`, `/recovery` plus staff refresh through real entry points. Assert no usable access or refresh credential before policy completion in cookies, bodies, redirects or logs. Missing/null/malformed admission and admission exceptions deny even with matching assurance; cleanup revokes the provisional session. Unconfigured assurance, wrong `acr`, missing required `amr` and partial matches require local admission; a fully configured verified match substitutes only where allowed. Enrollment and emergency bypass cannot silently complete protected handoff. |
| Pending factor authority and lifecycle | While the challenge is outstanding, deactivate/delete config or user, unlink identity, revoke config-author authority, change role ceiling/revision/scope/host/Access identity, and race each with factor completion: reject and revoke with no usable session. Check wrong user/tenant/organization/session challenge, expiry/abandonment cleanup, invalid/replayed/exhausted factors, refresh rejection while pending, successful unchanged-authority completion, live RBAC and sanitized deep-link restoration. Keep generic SSO without the protected binding unchanged. |
| Auth0 staff OIDC compatibility | Separate sandbox pilot on the existing SSO entry points. Cover a prelinked subject, invalid issuer/audience/state/nonce, missing required verified claims, Open Mercato MFA, entitlement revocation, and continued separation from perimeter and customer sessions. |
| Staff browser flow | Google Workspace session reuse in staging, deep-link restoration, application MFA enforcement, no implicit account switching during the handoff, expired Access, provider outage, explicit retry, logout loop prevention and private recovery. Verify that portal cookies are only issued through portal auth. |

## Final Compliance Report

The design assigns enforcement and configuration to Enterprise, retains the existing portal and staff authority boundaries, and proposes no persisted schema or public API changes. Verification for this design covers current routing and SSO code and provider documentation. Runtime acceptance requires the ingress matrix and the separate Cloudflare/Google Workspace pilot described above.

## Changelog

- 2026-11-24 — Initial Enterprise proposal for independent Cloudflare Access protection and optional staff sign-in.
- 2026-12-02 — Define infrastructure provider registration, authenticated dispatch and Cloudflare principal predicates. Link the Vercel implementation proposal and scope Auth0 to staff OIDC compatibility.
- 2026-12-02 — Replace low-fidelity discovery wireframes with an interactive Open Mercato design-system prototype (`.ai/prototypes/deployment-access/`) and refreshed visual evidence (`assets/deployment-access/`).

- 2026-12-17 — Reconcile inherited review 6363600889 with existing provisional SSO sessions, canonical Security admission, configured IdP assurance and pending-factor authority checks; distinguish proposed protected guarantees from current generic behavior.

- 2026-12-17 — Align planned external-provider package placement with current dedicated Enterprise workspace rules; provider registration and trust architecture remain unchanged.
