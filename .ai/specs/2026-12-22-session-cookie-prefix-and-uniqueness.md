# Session cookie prefixes and unambiguous authentication

Date: 2026-12-22. Status: implemented pending CI validation. PR: #14049.

## TLDR

Use optional HTTPS session-cookie prefixes and reject ambiguous credentials consistently at API and server-page boundaries.

## Overview

This change centralizes cookie naming and options without changing the default deployment.

## Problem Statement

Subdomain cookies can create ambiguous same-name credentials; framework cookie stores lose the duplicates before authentication sees them.

## Proposed Solution

Read the raw request header before the parsed cookie store and share prefix-aware issuance/clearing.

## Architecture

Shared helpers are pure functions. Staff and portal server authentication read Next headers directly before existing canonical identity validation. Issuers continue to own their session lifecycle; no new DI service or cross-module relationship is introduced.

## Data Models

No tables, persisted columns or privacy classifications change. Cookies remain browser session credentials.

## API Contracts

Existing routes, response bodies, bearer authentication and default cookie names remain. The additive shared helper entry point accepts typed cookie names/options and returns missing, duplicate or present reads.

## Behavior

`OM_SESSION_COOKIE_PREFIX` accepts empty (default), `__Host-`, or `__Secure-`. Shared cookie helpers name and issue staff and customer-portal access and refresh cookies. Prefixes always require Secure; `__Host-` forces Path=/ and has no Domain. Auth, refresh, logout, dispatcher clearing and onboarding use the same helpers. Bearer authentication remains available.

Authentication rejects duplicate active access-cookie names before parsing credentials. Raw request Cookie headers are checked in both API and server-page paths because Next.js RequestCookies collapses same-name entries; its getAll result cannot prove uniqueness. Duplicate refresh cookies are never selected for refresh or revocation.

## Migration & Backward Compatibility

The shared `lib/auth/cookies` entry point and configuration are additive. Existing exported cookie constants keep their values. Empty prefix preserves existing names and normal single-cookie behavior. No route, schema, ACL, event, or response field is removed. Ambiguous credentials have no stable authentication semantics and are rejected consistently.

Operators enabling a prefix must first configure HTTPS and deploy the setting consistently to every application instance. Existing browser sessions use the old names and require sign-in again; no fallback to unprefixed credentials is accepted after enabling a prefix. Reverting the setting may make still-valid legacy unprefixed cookies active again; clear all historical cookie names and revoke old sessions when a clean session cutover is required. Clear old domain/path cookies when diagnosing a duplicate-cookie rejection. Clients should send exactly one active access/refresh cookie and update custom cookie readers to the configured names, or continue using bearer tokens.

## Coverage

Unit regressions cover prefix options and clearing, header uniqueness, active-name matching, staff/portal issuance, refresh and logout, and actual Next RequestCookies deduplication before server-page authentication.

`TC-AUTH-SESSION-COOKIE-UNIQUENESS.spec.ts` creates its own user and role, obtains a real session, verifies single-cookie API and `/backend/profile/time-zone` access (auth-only in OSS and Enterprise), rejects both duplicate orderings on those boundaries, and cleans up fixtures. The test discovers the issued active name and also runs on prefixed HTTPS environments. The existing TC-PORTAL-013-canonical-auth-scope.spec.ts also verifies real portal API/server-page single-cookie access and both duplicate-cookie orderings before its persisted organization/tenant boundary checks. Portal issuance and real-parser rejection also have focused consuming unit coverage. Actual browser HTTPS-prefix enforcement, MFA and external-IdP SSO scenarios remain in the human QA checklist and hosted regression suite.

## Changelog

- 2026-12-22: Documented additive cookie naming, raw-header uniqueness and rollout behavior; added staff boundary integration regression.


## Risks & Impact Review

- Prefix rollout requires HTTPS and consistent instance configuration; a mismatch causes sign-in failures. The opt-in default protects existing deployments from a naming migration.
- Next parsed cookie stores cannot establish uniqueness. Raw-header checks cover both staff and portal server consumers; real-parser regression tests prevent substitution of an unrealistic mock.
- Invalid prefixes fail closed with a configuration error. Operators should validate the setting before rollout.
- Dependency resolutions are kept compatible with existing major ranges: older domutils consumers remain on their supported majors. Their remaining advisories are not asserted resolved.
- Live prefixed HTTPS, portal, MFA and SSO QA require the applicable environment and enabled modules; focused passing unit tests are not claimed as those live results.

## Final Compliance Report

No schema or monetary changes; tenant/organization identity validation is preserved. No public import, route, event, ACL or existing cookie constant is removed. Default names remain unchanged. Unit tests, a self-contained staff API/server-page integration test and operator/client migration notes accompany the change. Hosted CI and environment-dependent QA remain validation gates, not assumed outcomes.
