# Audited business rule writes

## TLDR

Administrators can undo rule, set and membership changes from the last-operation bar. The nine write routes use the platform mutation guards, command interceptors and action log.

## Overview

[Issue #11202](https://github.com/open-mercato/open-mercato/issues/11202) covers configuration writes in `business_rules`. Evaluation, execution history, backend pages and read routes stay unchanged.

## Problem Statement

The custom routes wrote directly through the entity manager. A registered guard could not veto a change, workflows received no CRUD event, and administrators had no undo token.

## Proposed Solution

Keep the existing route schemas and permission checks. Dispatch each validated mutation through the shared command bus and include operation metadata in the HTTP response header.

## Architecture

1. Parse the body or query with Zod, using the authenticated tenant and organization. Run `runRouteMutationGuards` on the resource and operation in the table below. Revalidate transformed payloads and keep path and record IDs fixed.
2. Execute the command in the same transaction as the action log. Check scope, relationships, version and rule constraints against the final input. Keep the existing optimistic lock keys `business_rules.rule` and `business_rules.ruleSet`.
3. Queue CRUD effects for the command bus to flush after commit. Invalidate the discovery cache on rule changes. Invoke guard success callbacks only for committed writes.
4. Recheck current permissions and scope on replay. Undo applies the previous edited fields, toggles soft deletion, or restores/removes a membership with its original ID. Replay emits the corresponding CRUD event.

## Data Models

The existing rule, rule set and membership rows retain their schema. The audit module stores the undo payload and redo input. A rule create stores its ID for replay. Rule updates may include previous and replacement action configurations in the audit payload. Those fields follow the action log encryption and retention settings. Events carry scoped identifiers.

## API Contracts

All paths below start with `/api/business_rules/`. Command IDs combine the resource with the verb for POST, PUT or DELETE, respectively.

| Path | Guard resource | Command verbs |
| --- | --- | --- |
| `rules` | `business_rules.rule` | `create`, `update`, `delete` |
| `sets` | `business_rules.rule_set` | `create`, `update`, `delete` |
| `sets/[id]/members` | `business_rules.rule_set_member` | `add`, `update`, `remove` |

Each resource declares persistent `.created`, `.updated` and `.deleted` events. Adding or removing a member maps to create or delete. A rejected write returns the guard or interceptor error and issues no undo token.

## Migration & Backward Compatibility

No migration is required. Existing paths, methods, features, JSON responses and `business_rules.rule.execution_failed` remain available. Clients can ignore the additive `x-om-operation` header. Existing wildcard subscribers can now receive configuration events. Earlier writes have no retroactive history.

## Risks & Impact Review

| Risk | Mitigation | Residual risk |
| --- | --- | --- |
| High – a transformed payload changes scope or bypasses a grant check | Bind identifiers and scope, validate the effective command input, and check stored actions. | Registered extensions can still reject previously accepted writes. |
| High – a stale edit overwrites a rule | Check versions against locked rows and reject stale undo. | Clients that omit a version retain last-write-wins behavior. |
| Medium – history diverges after a failed write | Commit the mutation and audit entry together. Queue events for post-commit delivery. | Event delivery remains subject to the configured bus. |

## Implementation and verification

1. Cover guard denials and transformations for all nine routes in `write-guards.test.ts`. Preserve the existing route behavior tests.
2. Exercise scoped replay, effect identifiers, stale edits and date restoration in `commands/__tests__/writes.test.ts`.
3. Verify audit entries for all nine writes and rule create, update and delete undo through `TC-BR-11202`. Edit a rule in the browser, click Undo on the last-operation bar and check the restored name through the API. The existing `TC-LOCK-OSS-042` covers the edit forms' conflict handling.

## Final Compliance Report

The implementation follows the core custom-route and shared command conventions. No new UI, database tables, ACL features or production dependencies are required. The module's execution-log retention policy is unchanged.

## Changelog

- 2026-12-19 – Documented the write commands, additive events and operation header for #11202.

### Review — 2026-12-19

Scope review kept the three resources together because the same configuration workflow edits rules, groups them and orders their membership. Security and cache checks cover replay permissions, scoped lookups, post-commit invalidation and rejected writes. Only updates retain the previous edited rule fields for undo. Credentials configured in action definitions require the same protection in audit storage as in the original rule.
