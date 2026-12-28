# Vercel deployment access provider for Enterprise Edition

Depends on the provider contract in [Cloudflare Zero Trust access](2026-11-24-cloudflare-zero-trust-access.md#infrastructure-provider-registration).

## TLDR

Use Vercel Deployment Protection to guard a selected Open Mercato surface through a dedicated Vercel project. Start with a staff-only reference deployment that forwards to a private Open Mercato origin. Reuse the same surface inventory and authenticated request context as the Cloudflare deployment. Staff sign in through Open Mercato, with optional Enterprise OIDC through a separately configured identity provider.

## Overview and problem

Vercel applies Deployment Protection at the project level. Open Mercato needs to protect staff, general frontend and portal independently, including shared routes. A single mixed project cannot express that split. Operators need a supported way to keep public hosts open while ensuring a production, preview or generated deployment URL cannot expose protected content. [Vercel Deployment Protection](https://vercel.com/docs/deployment-protection).

## Proposed solution

Use one Enterprise adapter for Vercel project admission. Ship the staff project first with independent public frontend and portal hostnames. A later phase adds tested frontend and portal project profiles using the same adapter. The product runtime and workers stay on the existing Open Mercato infrastructure.

| Vercel service | Role and limits |
|---|---|
| Deployment Protection with Vercel Authentication | Reference browser gate. Enable All Deployments protection on the dedicated guarded project and require authorized Vercel users. Verify entitlement and enforcement for production custom domains, previews and generated URLs. Password Protection and Trusted IPs offer different access policies and are outside the reference profile. [Protection methods](https://vercel.com/docs/deployment-protection/methods-to-protect-deployments) |
| Custom domains and project routing | Assign exact surface hosts to their projects. Reject every other host at the gateway, including platform aliases. Keep preview infrastructure and bindings separate from production. [Deployment Protection](https://vercel.com/docs/deployment-protection) |
| Node.js Functions and Secure Compute | Run the Enterprise gateway on a Node.js Function with private connectivity to the ingress. Verify connectivity from every configured region and environment. Plain rewrites lack the gateway's authenticated request context, and all upstream routing comes from the fixed inventory. [Vercel runtimes](https://vercel.com/docs/functions/runtimes), [Vercel rewrites](https://vercel.com/docs/routing/rewrites) |
| Vercel Firewall | Optional defense in depth. The Deployment Protection and authenticated origin transport requirements still apply. [Vercel security](https://vercel.com/security) |
| OIDC Federation | Workload identity for outbound Vercel calls. A deployment token provides no visitor identity or staff sign-in. V1 uses the shared signed ingress context. An alternative workload-authenticated transport needs its own conformance review. [Vercel OIDC](https://vercel.com/docs/oidc) |

## Architecture

- Ship a server-only Vercel adapter and deployment gateway in the dedicated planned workspace `packages/enterprise-deployment-access-vercel/` (`@open-mercato/enterprise-deployment-access-vercel`), with private/restricted commercial packaging and runtime gating on `OM_ENABLE_ENTERPRISE_MODULES=true` under the current [Enterprise package rules](../../../packages/enterprise/AGENTS.md). This is a package-location correction to the design, not provider delivery. Register it explicitly using the shared app and template provider hooks. Keep Vercel dependencies, settings validation and deployment assets in Enterprise. A public deployment can run without the adapter.
- The Vercel gateway runs only after project protection. Its dedicated deployment signing identity and private origin path authenticate the gateway to the shared provider host. Pin the gateway key and issuer to the exact project, environment and surface binding. Use a distinct signing identity for each binding and separate credentials across environments. Validate the authenticated envelope against the canonical request before forwarding or dispatch. A raw header, cookie or client-provided project identifier carries no trust.
- Treat protection as a deployment invariant. Require operator-owned project configuration, activation checks that verify the expected protection and exact domain assignment, and unauthenticated probes of each reachable URL class. Require a current, bounded protection attestation from a trusted deployment control plane at the origin. If settings drift, verification is stale or checks are inconclusive, deny affected traffic. Bind that attestation to the project, environment, hostname set, expected policy, deployed gateway revision, and signing identity. Issue it only after successful settings checks and unauthenticated probes. The origin verifies its signature and expiry using a separate control-plane verification key. Define the maximum drift detection window as the attestation lifetime and require operators to disable origin admission before changing the project policy. For activation, test direct network access and prove alternate deployments cannot use production signing keys.
- Return deployment admission only. The reviewed Vercel services supply no trusted audience-bound browser principal for the shared provider contract. Reject bindings requiring verified human or service identity at activation. Keep automatic perimeter-to-staff sign-in off. Existing Enterprise OIDC with Auth0 can be used after Vercel admission when operators independently authorize users in both systems.
- Keep service APIs, webhooks, probes, private recovery and internal forwards on their explicitly inventoried listeners with their existing independent authentication. Disable shareable links, Deployment Protection Exceptions and automation bypass for the reference projects. Leave the protected surface unavailable if the required settings cannot be enforced.
- Verify canonical host and path before signing. Preserve cookie domains, relative redirects and SSO callbacks, and omit shared caching for protected or personalized responses. Use the existing ingress expiry and connection limit rules. Measure the gateway's effective streaming duration and request/response size limits. Set a stream reconnect deadline below the platform limit and exercise downloads, images and uploads at supported sizes. An unsupported required route or payload blocks activation. [Vercel Function limits](https://vercel.com/docs/functions/limitations), [Function duration](https://vercel.com/docs/functions/configuring-functions/duration).

## Data models and API contracts

No database changes. Deployment settings bind the expected project and environment, approved domains, configured surface and trusted gateway signer. Settings and deployment signing keys remain server-side in deployment configuration. Public URLs, request methods, sessions and tenant authorization retain their existing application contracts. Admission failures use the shared denial or unavailable response semantics, with Vercel potentially challenging a request before the gateway. Existing staff and portal login pages remain the application entry points after admission.

## UI walkthrough

[Interactive Vercel staff flow](../../prototypes/deployment-access/index.html#s3) (proposal — `Acceptance: pending`) uses Open Mercato’s design system and actual staff login, MFA, backend, and Enterprise SSO layouts to show the hosted Vercel project challenge, Auth0 OIDC staff sign-in, and Enterprise SSO configuration. [Prototype overview and screen map](../../prototypes/deployment-access/README.md).

![Vercel Deployment Protection hosted project challenge](assets/deployment-access/04-vercel-challenge.png)

![Open Mercato staff login with Auth0 OIDC home-realm discovery](assets/deployment-access/05-staff-login-sso.png)

![Enterprise SSO settings — Auth0 Staff OIDC](assets/deployment-access/11-sso-settings-auth0.png)

## Risks and impact

| Risk | Severity | Mitigation and residual impact |
|---|---|---|
| Project policy drifts or an alias reaches production | High | Verify enforced protection, pin exact hosts and keys, test alternate URLs and block expired attestations. A bounded drift window remains. |
| An open project reaches shared resources | High | Check resource and surface ownership at every dispatch and keep deployment signing identities independent. |
| Gateway limits interrupt media or SSE | High | Verify actual staging traffic, constrain reconnect duration, and leave the profile disabled if required operations are unsupported. |
| Admission is unavailable during an outage | Medium | Fail closed on the guarded project, retain unrelated surfaces, and rehearse private recovery and return to the last verified deployment. |

## Implementation plan

1. **Staff reference deployment.** Implement provider registration, settings validation, signing and verification, the private gateway, and protection attestation. Document provisioning, plan prerequisites, monitoring, rotation and rollback. Validate the complete staff surface before activation.
2. **Additional surface profiles.** Extend the deployment manifests to frontend and portal projects. Verify native customer sign-in and tenant scoping through canonical and custom URLs, and establish separate activation evidence for each profile.

## Integration coverage

Use isolated deployment profiles, a fake Vercel admission boundary in CI, fixture-owned test identities and a real sandbox project for activation evidence. Remove test projects or bindings and fixtures after the pilot.

| Entry points | Coverage |
|---|---|
| Gateway and origin | Allowed authenticated Vercel visit, unauthenticated custom and generated URLs, preview isolation, protection configuration drift, expired attestation, direct origin, wrong signer/environment, unclassified methods, absent or tampered context, and rewrite/internal dispatch. |
| Staff pages and APIs | Native login, deep link, logout, MFA and RBAC, optional existing OIDC callback with a configured provider, downloads and images, upload limits, SSE reconnect and no shared cache. |
| Frontend and portal | Open and protected combinations, verified custom tenant domains, same-host APIs, shared media, and cross-host or cross-tenant denials. |
| Non-browser traffic | Named signed callbacks, scoped service API and probes on their assigned listeners, protected-project bypass attempts denied, and private recovery. |

## Migration and backward compatibility

Activation is opt-in and does not migrate any stored identities. Canary one protected project before moving its canonical domain. Roll back to a previously verified profile or withdraw the affected host from service. Revoke the retired gateway signing identity and keep the origin private during the transition.

## Final compliance report

The adapter uses the shared infrastructure contract, follows the Enterprise package boundary, and preserves native authorization. Routes and UI reuse existing entry points. Live Vercel policy, connectivity and runtime limits are implementation acceptance gates.

## Changelog

- 2026-12-02 — Initial Vercel implementation design.
- 2026-12-02 — Replace low-fidelity discovery wireframes with the interactive Open Mercato design-system prototype and refreshed visual evidence.

- 2026-12-17 — Reconcile planned provider package placement with current Enterprise workspace rules; preserve admission-only Vercel semantics and future pilot gates.
