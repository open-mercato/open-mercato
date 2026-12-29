# AI assistant tenant-wide settings authorization

**Date:** 2026-12-29
**Status:** Implemented in PR #14760; Emergency Security Exception waived by `@kmrosiek` on 2026-12-29.
**Issue:** #14754
**Scope:** OSS, `@open-mercato/ai-assistant`.

## TLDR

Require unrestricted all-organization `ai_assistant.settings.manage` authority before changing AI settings, provider/model allowlists, and agent loop, prompt, or mutation-policy overrides.

## Overview

Organization-restricted administrators retain their existing read access. Writes require the shared `requireTenantWideWriteAccess` guard, including when a caller selects “All organizations”.

## Problem Statement

A feature granted for one organization previously authorized configuration mutations with tenant-wide consequences. Keeping that authorization path during a bridge release would retain the privilege escalation.

## Proposed Solution

Authorize before parsing request bodies, checking environment allowlists, or writing records. Preserve the existing single-organization feature check and add the all-organization check. Reject API-key and missing-tenant writes to settings and allowlists. Translate organization-selection `CrudHttpError` failures into their original HTTP status, body, and headers.

## Architecture

Reuse request-scoped authentication, the cached AI request container, the existing RBAC service, and `@open-mercato/shared/lib/auth/tenantWideWriteAccess`. Existing repositories, optimistic-lock headers, and audit side effects remain in place.

## Data Models

No schema, migration, privacy classification, retention, or data-exit changes. Existing override rows remain stored and readable subject to the existing access checks.

## API Contracts

| Route under `/api/ai_assistant` | Mutation methods |
| --- | --- |
| `/settings` | PUT, DELETE |
| `/settings/allowlist` | PUT, DELETE |
| `/ai/agents/[agentId]/loop-override` | PUT, DELETE |
| `/ai/agents/[agentId]/prompt-override` | POST |
| `/ai/agents/[agentId]/mutation-policy` | POST, DELETE |

Organization-restricted administrators now receive `403` for these mutations. Unrestricted administrators and superadmins retain supported writes. Rejected organization selections return the existing `403` or `422` error instead of an unhandled `500`, preserving any cookie-clearance headers. URLs, methods, request schemas, and successful response fields remain available.

## Migration & Backward Compatibility

This changes authorization and error behavior on STABLE API routes. Deprecation steps 1–3 were waived by core-team maintainer `@kmrosiek` on 2026-12-29 under the Emergency Security Exception ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/14760#issuecomment-8187797576)) because continuing to permit organization-restricted writes would preserve the vulnerability.

Client authors must handle `403` without retrying as a different organization and handle `422` by selecting an authorized organization. Operator-managed automation that used an API key to mutate settings or allowlists must move to a supported authenticated administrator flow. Operators should delegate these settings to an administrator intentionally granted `ai_assistant.settings.manage` for all organizations; do not broaden an organization administrator's unrelated grants solely to hide the denial. Existing configuration needs no data conversion, but operators should review values written by previously organization-restricted actors. Downgrading restores the vulnerable authorization behavior.

See the [upgrade fragment](../../upgrade-notes/unreleased/2026-12-29-ai-assistant-tenant-wide-settings-authorization.md) and [exception record](../../upgrade-notes/security-exceptions/2026-12-29-ai-assistant-tenant-wide-settings-authorization.md).

## Integration Coverage

`TC-AI-TENANT-WIDE-SETTINGS-SCOPE-14754.spec.ts` exercises all nine mutation methods with real persisted role/user/organization fixtures: organization-restricted denial, unrestricted success, non-home selected-organization writes, “All organizations” denial, rejected organization selection, persisted-value checks, and fixture cleanup. Route unit tests cover authentication, API-key denial, authorization ordering, propagated error headers, and unexpected RBAC failures. No UI components change; the observable boundary is the API response.

## Risks & Impact Review

| Risk | Severity | Mitigation | Residual risk |
| --- | --- | --- | --- |
| Existing restricted administrators or API-key integrations lose writes | High | Explicit migration guidance and human-approved security exception | Operators must update their administration flow |
| Incorrect selected-organization handling | High | Non-superadmin and non-home-organization integration assertions | Broader integration CI remains required |
| Rollback restores unauthorized configuration writes | High | Document rollback impact | Historical configuration must be reviewed by operators |

## Final Compliance Report

No contract identifiers or response fields are removed. Hosted checks on `d6dbcbfb1cc0b1aaca6b3cc5c841c6398d2a7376` passed `ephemeral-integration (1/1)` and all unit/lint/build suites, and independent live ephemeral QA passed across all five routes. The Emergency Security Exception waiver was signed off by core-team maintainer `@kmrosiek` on 2026-12-29 ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/14760#issuecomment-8187797576)).

## Changelog

- 2026-12-29: Recorded core-team Emergency Security Exception waiver sign-off by `@kmrosiek` (PR #14760).
- 2026-12-29: Documented implemented authorization behavior, integration coverage, client/operator migration, and pending security-exception sign-off.
