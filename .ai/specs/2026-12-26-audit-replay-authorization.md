# Audit Replay Authorization Hardening

> **Lifecycle:** Active specification in `.ai/specs/` (implemented on the delivery branch; moves to `.ai/specs/implemented/` after deployment per `.ai/specs/AGENTS.md`).

## TLDR
**Key Points:**
- Introduce a declarative, fail-closed `replayAuthorization` contract on `CommandHandler` (supporting `features`, `selfUndoFeatures`, `undoFeatures`/`redoFeatures`, `requireSuperAdmin`, `tenantWide`, async `resolveScope`, `{ deny: true }`, and `{ custom: true }`), enforced centrally by `CommandBus` on every `undo` and `redo` with zero database schema changes.
- Make tenant-wide and `organization_id = null` replay require tenant-wide access by deriving scope from live rows/snapshots or declarative `tenantWide: true` and enforcing transaction-bound `resolveFeatureOrganizationAccessWithEntityManager(...).unrestricted` on both audit-log and command permissions, while preserving soft-deleted and out-of-selection `directory.organizations.*` replay (`#2398`, `TC-UNDO-001-organizations.spec.ts`).
- Apply record-level replay rules (ownership, target kind, scope) across `devices`, `directory.{organizations,tenants}`, `messages` (14 undoable commands), `communication_channels` (4 undoable commands), `calendar_sync` (4 undoable commands), `sales.{orders,quotes,invoices,credit_memos,notes,document-addresses}` (incl. `sales.documents.number.edit`), `customers.{interactions,activities,todos,labels}` (incl. `inbox_ops` self-undo), `staff` (team-members, leave-requests, timesheets tasks/tags/entries/comments), `auth.roles` (tenant-wide scope), `configs.date_locale`, `branding_profiles`, `customer_groups.groups.reorder`, and `catalog.products.update`, while keeping the `#14221` hooks on `feature_toggles.global.*`, `scheduler.jobs.*`, and `content.legal_*` and adding their declarative policies.
- Hide Undo/Redo controls in Version History (`VersionHistoryPanel`) and Audit Logs (`AuditLogsActions`) whenever the caller lacks the command's replay permission, and prevent future drift with a TypeScript-AST CI guard (`COVERAGE_CEILING = 0`, `acl.ts` feature-existence check, and two-way `makeCrudRoute ↔ CommandHandler` semantic parity).

**Scope & Related Issues:**
- Addresses open issue **#10694** (undo/redo after a feature is revoked) and builds on landed **#13937 / #14585** (`9b99bbc606b`: owner checks for `calendar_sync`, private `messages`, and `communication_channels` replay), adding declarative `replayAuthorization`, read-only `canReplay` UI previews, and `resolveScope` (including personal null-org calendar self-replay) while preserving all `#14585` tests and strictness.
- **Supersedes PR #10806** (reusing its feature-mapping and inventory-test concepts with credit to its author; `#10806` will be closed once this implementation lands).
- Builds on landed PRs **#13903 / #14221** (`0ab688edee7`: operator `authorizeReplay` guards on `feature_toggles.global.*`, `scheduler.jobs.*`, `content.legal_*`) and **#13902 / #14303** (`requireTenantWideWriteAccess`).
- Delivered in **one regular public PR on `main`** (phases are ordered commits inside that single PR, pushed together). No route-file shared-feature-constants refactor (CI parity covers drift).

**Delivery & Governance Gates:**
- **Fail-closed from the start**: no temporary allow-when-undeclared mode, feature flag, or toggle is shipped; third-party custom undoable commands without `replayAuthorization` fail `undo`/`redo` with `403 Forbidden`, and `organization_id = null` / `tenantWide` replay requires tenant-wide unrestricted access (both governed by `BACKWARD_COMPATIBILITY.md` Emergency Security Exception, upgrade note, exception record, `security` label, and named core-team sign-off).
- **Delivery (confirmed by the maintainer, 2026-12-28)**: one public PR on `main` that supersedes PR `#10806`; this spec is published in trimmed form.
- **Emergency Security Exception (confirmed, 2026-12-28)**: the waiver is signed by @kmrosiek in `upgrade-notes/security-exceptions/2026-12-26-audit-replay-fail-closed.md`; the record's `pr` field is filled in once the PR is open.

---

## Overview

Open Mercato records state-changing command executions in `action_logs` and exposes `POST /api/audit_logs/audit-logs/actions/undo` and `POST /api/audit_logs/audit-logs/actions/redo` to reverse or re-apply recent mutations. Because these endpoints dispatch directly through `CommandBus` rather than through the original domain HTTP route, the API dispatcher's `metadata.<METHOD>.requireFeatures` gate does not apply to them, and the command layer has to enforce the permission itself.

Before this change, replay authorization verified `audit_logs.{undo,redo}_{self,tenant}`, actor ownership and tenant/organization matching, while the command's own permission was checked only by commands implementing `handler.authorizeReplay`. Revoking a write feature therefore did not reliably stop `undo`/`redo` (#10694).

> **Market Reference**: Following **OWASP ASVS (V4/V8)**, **NIST SP 800-53 Rev. 5 (AC-3, AC-2(6)/(8))**, and CQRS command-bus authorization patterns (**Axon / NestJS CQRS / MediatR**), this spec adopts **Complete Mediation at the command layer**: authorization policy is declared on `CommandHandler` (channel-independent, evaluated against live RBAC state, zero DB migration, protecting pre-deploy `action_logs` immediately) and enforced centrally by `CommandBus` in fail-closed mode.

---

## Problem Statement

1. **Replay does not re-check the command's own permission (#10694).** The undo and redo routes verify the `audit_logs.{undo,redo}_{self,tenant}` features, the actor and the tenant/organization of the log entry. The permission that the original write required is checked again only when a command implements the optional `authorizeReplay` hook, and most undoable commands do not. There is no central rule and no signal when a new command omits the check.
2. **Record-level rules are not applied consistently on replay (#13937).** Direct routes and command `execute()` paths apply rules such as record ownership, target kind or project access. Replay has to apply the same rules, against the authenticated caller and before the log entry is claimed, for `messages`, `communication_channels` and `calendar_sync`, and for every other command family with such a rule.
3. **Tenant-wide records need tenant-wide access.** The scope recorded on a log entry is not always the scope of the record it describes. Replay must derive the scope from the record or from the command's declaration, and must require unrestricted tenant-wide access for tenant-wide records.
4. **Existing hooks do not declare features.** The hooks added in `#14221` enforce superadmin, scope and queue-target checks and must be preserved, but the matching module feature is not declared next to them.
5. **The UI offers actions the server will refuse.** `GET /api/audit_logs/audit-logs/actions` returns no per-entry `canUndo`/`canRedo`, so Version History and Audit Logs show Undo/Redo controls that end in `403`.

---

## Proposed Solution

1. **Declarative `replayAuthorization` contract on `CommandHandler` (replay-only, fail-closed):**
   - Add additive `replayAuthorization?: CommandReplayAuthorization` to `CommandHandler` (`packages/shared/src/lib/commands/types.ts`).
   - Enforce centrally in `CommandBus` on every `undo` and `redo` (atomic, safe-recovery, and legacy paths) without altering `execute()` or existing atomic interceptor ordering.
   - Fail closed (`403 Forbidden` + structured warning log) whenever an undoable command omits `replayAuthorization` (no temporary allow-when-undeclared mode or flag).
   - Support split `create`/`delete` ACLs via `selfUndoFeatures`: undoing one's **own** `create` (`actionLogBelongsToAuth(logEntry, ctx.auth)`) requires the `create` feature (so default `employee` with `warranty_claims.claim.create` can still undo their own claim), while undoing **someone else's** `create` requires `undoFeatures` (`delete`).
2. **Tenant-wide & `organization_id = null` rule (preserves I1 + I2):**
   - Derive target scope from live rows/snapshots (via async `resolveScope`, matching `#14221` `legal-documents.ts`) or declarative `tenantWide: true` on tenant-wide commands, never from `logEntry.organizationId` alone.
   - When the resolved target is tenant-wide (`policy.tenantWide === true`, `scope.tenantWide === true`, or `scope.organizationId === null` without personal-calendar self-replay exemption), enforce transaction-bound `rbac.resolveFeatureOrganizationAccessWithEntityManager(em, userId, required, { tenantId }).unrestricted === true` for **both** command features (in `CommandBus`) and `audit_logs.{undo,redo}_{self,tenant}` (in `replayAuthorization.ts`). When effective `tenantId` is null/empty (e.g. tenant-less global superadmin on `tenantId = null, organizationId = null` rows such as `feature_toggles.global.*`), skip `resolveFeatureOrganizationAccess*` (which returns `unrestricted: false` for empty `tenantId` at `rbacService.ts`) and verify live global superadmin ACL matching `readScope.ts`. Preserves `#2398` (unrestricted tenant admins with a concrete org selected), soft-deleted / out-of-selection `directory.organizations.*` targets (via one consistent `includeDeletedOrganization` rule across preflight, transaction guard, `CommandBus`, and `canUndo`/`canRedo`), and org-restricted owners' self-replay on their own personal `organization_id = null` calendar channels (`communication_channels` `channelType === 'calendar'`, matching `calendar-delete-policy.test.ts`).
3. **Special-case and record-level command policies (incl. `#13937`):**
   - Keep existing `#14221` `authorizeReplay` hooks on `feature_toggles.global.*`, `scheduler.jobs.*`, and `content.legal_*`, adding their declarative `replayAuthorization` policies.
   - Add record-level rules to `devices`, `directory.{organizations,tenants}`, `messages` (14 commands), `communication_channels` (4 commands), `calendar_sync` (4 commands), target-dependent/multi-route/bridge/in-command/owner-gated commands in `sales` (`orders`/`quotes`/`invoices`/`credit_memos` `sales.documents.number.edit`, `notes`, `document-addresses`), `customers` (`interactions.{create,update,delete}` incl. `inbox_ops` self-undo, deprecated bridges `activities.{create,update,delete}` & `todos.{create,unlink}`, `labels`), and `staff` (`team-members.create`, `leave-requests`, `timesheets` entries/tasks/tag-assignments/comments), `auth.roles.*` (`tenantWide: true` + `resolveScope`), `planner.availability.*` (`{ custom: true }`, 5 commands), `catalog.{products,priceKinds}`, `configs.date_locale` (`configs.date_locale.manage`), `branding_profiles`, `customer_groups.groups.reorder`, `wms/featureGuard.ts`, `dictionaries/commands/factory.ts`, and `business_rules/shared.ts`.
   - Use `{ deny: true }` for `staff.support_tickets.{portal_message,create_from_portal}`, `ledger_dimensions.dimensions.set` (updating `TC-JELD-001` undo to `systemActor: true, auth: null` in Phase 2 and adding the authenticated/superadmin `403` test in Phase 3), and `security.sudo.config.*` (`isUndoable: false`).
4. **Version History & Audit Logs UI permission hiding:**
   - Add additive `canUndo?: boolean` and `canRedo?: boolean` to `GET /api/audit_logs/audit-logs/actions` evaluated on candidate latest-per-resource rows only (using raw log entries for items surviving redaction, per-request ACL memoization, optional side-effect-free `canReplay` for owner-gated, target-dependent, and `{ custom: true }` commands — never invoking transactional/locking `authorizeReplay` — and fail-closed `false` on error), and update `VersionHistoryPanel.tsx` and `AuditLogsActions.tsx` to hide Undo/Redo when `false`.
5. **CI coverage, feature-existence, and two-way `makeCrudRoute` parity guard:**
   - Add a TypeScript-AST static guard test (`packages/core/src/__tests__/command-replay-authorization-coverage.test.ts`, using `typescript-js` like `declared-feature-guards.test.ts` and `read-scope-constructors.test.ts`, and allowlist checks via `scripts/lib/guard-allowlist.cjs`) scanning all `packages/` and `apps/mercato/src/` to enforce: (a) `COVERAGE_CEILING = 0` for all undo/redo-capable commands (including factory wrappers and variable `isUndoable` registrations such as `command-recovery-fixture`), (b) every referenced feature string exists in a module `acl.ts`, and (c) **two-way** `makeCrudRoute ↔ CommandHandler` semantic parity — rejecting both overly strict policies and overly permissive OR alternatives outside an enumerated `authorizeReplay`-backed allowlist — plus checked-in `CUSTOM_ROUTE_SOURCE_INVENTORY` (`commandId → sourceRoutePath[]`) and `ROUTELESS_COMMAND_INVENTORY` (deprecated bridges and internal-only commands).

### Design Decisions

| Decision | Rationale |
|----------|-----------|
| Declarative `replayAuthorization` on `CommandHandler` (no DB migration) | Complete Mediation at the command layer: channel-independent (HTTP, AI/MCP, workflows, redo chains), evaluates live policy, protects pre-deploy `action_logs` immediately, zero DB migration. |
| Fail-closed `403` from the start (Emergency Security Exception) | No temporary allow-when-undeclared mode/flag/toggle; a fail-open bridge would leave `#10694` unresolved. Requires `BACKWARD_COMPATIBILITY.md` exception record, upgrade note, `security` label, and named core-team sign-off. |
| `selfUndoFeatures` for split `create`/`delete` ACLs | Preserves legitimate self-undo for roles like default `employee` (`warranty_claims.claim.create` without `.delete`) while still requiring `.delete` when undoing another actor's creation. |
| `resolveFeatureOrganizationAccessWithEntityManager(...).unrestricted` + `tenantWide` / live-row `resolveScope` | Evaluates tenant-wide access per feature and takes the scope from the record or the declaration, while preserving `#2398` and soft-deleted `directory.organizations.*` replay. |
| Explicit `{ deny: true }` + `{ custom: true }` (6 commands total) | Makes the authorization mode explicit, so an `authorizeReplay` hook used for state preparation is never taken for an authorization check; `{ custom: true }` is strictly limited to `auth.users.update` (self-profile) and 5 `planner.availability.*` commands (preserving `planner` ↔ `staff` decoupling per `staff/AGENTS.md`). |
| Server-computed `canUndo`/`canRedo` on `GET /api/audit_logs/audit-logs/actions` | Single source of truth for both `VersionHistoryPanel` and `AuditLogsActions` without leaking command RBAC rules to client code or issuing per-row `/api/auth/feature-check` calls. |
| Drop route-file feature-constant refactor; rely on CI parity test | Avoids broad, noisy route churn across 100+ files; the TypeScript-AST `makeCrudRoute ↔ CommandHandler` parity + `acl.ts` existence guard catches drift directly in CI. |
| Structural `ReplayRbacService` + shared `actorSubject` helper in `@open-mercato/shared` | Preserves `@open-mercato/shared`'s zero-domain-import rule (`packages/shared/AGENTS.md`); `audit_logs/lib/actorSubject.ts` re-exports from `@open-mercato/shared` for 100% BC. |

---

## User Stories / Use Cases

- **Tenant Admin** revokes a user's or API key's write feature (or removes a functional role while keeping `employee`) and sees direct writes and `undo`/`redo` immediately return `403` and Undo/Redo buttons disappear from Version History.
- **Employee** holding `warranty_claims.claim.create` + `audit_logs.undo_self` (without `warranty_claims.claim.delete`) can still undo their own newly created warranty claim, while another user with `audit_logs.undo_tenant` needs `warranty_claims.claim.delete` to undo someone else's create.
- **Tenant Admin** relies on organization-restricted roles staying within their organizations: replaying tenant-wide records (for example price kinds, the date locale, feature-toggle overrides or branding profiles) requires unrestricted tenant-wide access.
- **User** with private messages, personal channels (`communication_channels`), personal devices (`devices`), or personal calendar connections (`calendar_sync`) keeps control of them: replay applies the same ownership rules as the direct routes.
- **Platform Developer** adding an undoable command gets an immediate CI failure if `replayAuthorization` is omitted, references a nonexistent ACL feature, or drifts from `makeCrudRoute`.

---

## Architecture

### Replay Authorization Pipeline

Atomic and legacy paths preserve existing interceptor ordering (see `.ai/lessons/authoritative-command-guards-must-validate-final-interceptor-input.md`): `enforceReplayAuthorization()` runs immediately before `handler.authorizeReplay()` on every path and strictly before `claimForUndo` / `claimForRedo`.

```mermaid
sequenceDiagram
    participant Client
    participant Route as undo/redo route.ts
    participant Bus as CommandBus
    participant ReplayAuth as replayAuthorization.ts
    participant Decl as enforceReplayAuthorization
    participant RBAC as RbacService (em)
    participant Handler as CommandHandler

    Client->>Route: POST /api/audit_logs/audit-logs/actions/{undo,redo}
    Route->>Route: Preflight: audit_logs.{undo,redo}_{self,tenant} (tenant-wide unrestricted if null-org/tenantWide), actor, tenant, org
    Route->>Bus: commandBus.undo() / commandBus.execute({ redoLogEntry })

    alt Atomic replay
        Bus->>Handler: 1. stabilizeReplay() [optional, row locks inside tx]
        Bus->>ReplayAuth: 2. replayTransactionGuard() [replayEm]
        Bus->>Bus: 3. runBeforeUndoInterceptors / runBeforeExecuteInterceptors
        Bus->>Decl: 4. enforceReplayAuthorization(handler, op, logEntry, replayCtx, replayEm)
        Decl->>RBAC: live transactional EM checks (features / tenantWide / superAdmin)
        Bus->>Handler: 5. handler.authorizeReplay() [optional domain/target/owner checks]
        Bus->>Bus: 6. claimForUndo / claimForRedo -> undo / redo / execute
    else Safe recovery replay
        Bus->>Handler: 1. stabilizeReplay()
        Bus->>ReplayAuth: 2. replayTransactionGuard() [transaction]
        Bus->>Decl: 3. enforceReplayAuthorization(handler, op, logEntry, ctx, transaction)
        Bus->>Handler: 4. handler.authorizeReplay()
        Bus->>Bus: 5. claimForUndo / claimForRedo -> undo / redo / execute
    else Legacy non-atomic replay
        Bus->>ReplayAuth: 1. replayTransactionGuard() [dedicated read tx]
        Bus->>Decl: 2. enforceReplayAuthorization(handler, op, logEntry, ctx, forkedEm)
        Decl->>RBAC: live forked EM checks (fail-closed if fork fails)
        Bus->>Handler: 3. handler.authorizeReplay()
        Bus->>Bus: 4. existing claim + beforeUndo/beforeExecute interceptors + undo/execute
    end
```

### Type Contract (`packages/shared/src/lib/commands/types.ts`)

Add the following **additive** exported types and optional field on `CommandHandler` (re-exported from `packages/shared/src/lib/commands/index.ts`):

```typescript
/**
 * Acceptable feature grant sets:
 * - `readonly string[]` — caller MUST hold ALL listed features (AND).
 * - `readonly (readonly string[])[]` — caller MUST hold ALL features in AT LEAST ONE inner set (OR of ANDs).
 */
export type CommandReplayFeatureRequirement =
  | readonly string[]
  | readonly (readonly string[])[]

export interface CommandReplayScope {
  readonly tenantId: string | null
  readonly organizationId: string | null
  /** Force tenant-wide unrestricted check regardless of `logEntry.organizationId`. */
  readonly tenantWide?: boolean
  /**
   * Signal soft-deleted-capable organization-target handling (`directory.organizations.*`):
   * passed through to `loadAclWithEntityManager` in `CommandBus`, and triggers the unified
   * deleted/out-of-selection org rule across audit preflight, transaction guard, and `canUndo`/`canRedo`.
   */
  readonly includeDeletedOrganization?: boolean
  /**
   * Optional recorded parent organization ID for `includeDeletedOrganization` targets
   * (e.g. `before?.parentId ?? after?.parentId` on `directory.organizations.*`) so org-restricted
   * managers can validate soft-deleted targets via recorded parent alongside direct/ancestor grants.
   */
  readonly recordedParentOrganizationId?: string | null
  /**
   * Exempt an org-restricted owner's self-replay of an `organization_id = null` personal record
   * that direct routes explicitly allow (specifically `communication_channels` calendar channels
   * where `channelType === 'calendar' && channel.userId === ctx.auth.sub`). Ignored when
   * `tenantWide` is true or `!actionLogBelongsToAuth(logEntry, ctx.auth)`.
   */
  readonly personalNullOrgSelfReplay?: boolean
}

export type CommandReplayScopeResolver = (params: {
  operation: CommandReplayOperation
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em: unknown
}) => CommandReplayScope | Promise<CommandReplayScope>

/**
 * Optional side-effect-free, non-transactional preview check for `GET /api/audit_logs/audit-logs/actions`
 * (`canUndo`/`canRedo`). Must NOT require `ctx.transactionalEm`, acquire row locks, mutate state,
 * or throw `409` on stale snapshots.
 */
export type CommandReplayCanReplayCheck = (params: {
  operation: CommandReplayOperation
  ctx: CommandRuntimeContext
  logEntry: CommandUndoLogEntry
  em: unknown
}) => boolean | Promise<boolean>

interface CommandReplayAuthorizationBase {
  /** Force tenant-wide unrestricted access check regardless of `logEntry.organizationId`. */
  readonly tenantWide?: boolean
  /** Optional custom target-scope resolver (sync or async; may inspect live row via `em` and snapshots). */
  readonly resolveScope?: CommandReplayScopeResolver
  /** Optional side-effect-free UI preview check for owner/record-gated commands (`canUndo`/`canRedo`). */
  readonly canReplay?: CommandReplayCanReplayCheck
}

export type CommandReplayAuthorization =
  | (CommandReplayAuthorizationBase & {
      /** Features required for both `undo` and `redo`. */
      readonly features: CommandReplayFeatureRequirement
      /** Optional override when undoing own log entry (`actionLogBelongsToAuth(logEntry, ctx.auth)`). */
      readonly selfUndoFeatures?: CommandReplayFeatureRequirement
      /** Optional override for `undo` (or non-self `undo` when `selfUndoFeatures` is also set). */
      readonly undoFeatures?: CommandReplayFeatureRequirement
      /** Optional override for `redo`. */
      readonly redoFeatures?: CommandReplayFeatureRequirement
      /** Additionally require canonical `isSuperAdmin === true` from live `tenantWide: true` ACL. */
      readonly requireSuperAdmin?: boolean
    })
  | (CommandReplayAuthorizationBase & {
      /** Distinct feature requirements for `undo` and `redo` (e.g. split create/delete). */
      readonly features?: undefined
      readonly selfUndoFeatures?: CommandReplayFeatureRequirement
      readonly undoFeatures: CommandReplayFeatureRequirement
      readonly redoFeatures: CommandReplayFeatureRequirement
      readonly requireSuperAdmin?: boolean
    })
  | (CommandReplayAuthorizationBase & {
      /** Superadmin-only replay (no feature check when feature keys are omitted). */
      readonly requireSuperAdmin: true
      readonly features?: CommandReplayFeatureRequirement
      readonly selfUndoFeatures?: CommandReplayFeatureRequirement
      readonly undoFeatures?: CommandReplayFeatureRequirement
      readonly redoFeatures?: CommandReplayFeatureRequirement
    })
  | {
      /**
       * Unconditionally deny replay for all authenticated actors (users and API keys,
       * including superadmins). Trusted `ctx.systemActor === true && !ctx.auth` still bypasses.
       */
      readonly deny: true
    }
  | {
      /**
       * Handler implements full domain replay authorization inside `authorizeReplay()`.
       * `CommandBus` verifies `typeof handler.authorizeReplay === 'function'` at runtime
       * (403 if absent). Strictly reserved for commands with no static base feature
       * (`auth.users.update`, `planner.availability.*`).
       */
      readonly custom: true
      /** Side-effect-free UI preview check for `canUndo`/`canRedo` (fail-closed `false` if omitted). */
      readonly canReplay?: CommandReplayCanReplayCheck
    }

export interface CommandHandler<TInput = unknown, TResult = unknown> {
  // ... existing members unchanged ...
  readonly replayAuthorization?: CommandReplayAuthorization
}
```

### Central Enforcement Rules (`packages/shared/src/lib/commands/replay-authorization.ts` & `command-bus.ts`)

Extract pure evaluation logic into `packages/shared/src/lib/commands/replay-authorization.ts` so both `CommandBus` (enforcement) and `GET /api/audit_logs/audit-logs/actions` (`canUndo`/`canRedo` UI computation) share one implementation. Move canonical subject matching (`actionLogBelongsToAuth`, `resolveCanonicalAuthSubject`, `resolveActionLogActorSubject`, `canonicalizeActorSubject`) to `packages/shared/src/lib/commands/actor-subject.ts` and re-export from `packages/core/src/modules/audit_logs/lib/actorSubject.ts` with a `@deprecated` JSDoc (`earliest-removal=0.14.0`, repo currently at `0.12.0`) per `BACKWARD_COMPATIBILITY.md` §4.

1. **Placement in `CommandBus`:**
   - **Atomic `undo`** (`command-bus.ts`): after `runBeforeUndoInterceptors`, immediately before `handler.authorizeReplay`, using `replayEm`.
   - **Atomic `redo`** (`command-bus.ts`): after `runBeforeExecuteInterceptors`, immediately before `handler.authorizeReplay`, using `replayEm`.
   - **Safe recovery replay** (`command-bus.ts`): after `runReplayTransactionGuard`, immediately before `handler.authorizeReplay`, using `transaction`.
   - **Legacy `undo`** (`command-bus.ts`) and **legacy `redo`** (`command-bus.ts`): after `runReplayTransactionGuard`, immediately before `handler.authorizeReplay`. When `ctx.transactionalEm` is absent and `rbacService` exposes `*WithEntityManager`, resolve and fork `em` (`em.fork()`); if resolving/forking `em` fails, **fail closed (`403`)** rather than falling back to cached RBAC reads. Cached fallback (`userHasAllFeatures` / `loadAcl` / `resolveFeatureOrganizationAccess`) is allowed ONLY when the registered `rbacService` (e.g. minimal unit-test double) does not define `*WithEntityManager` at all; if required methods are absent, fail closed.
2. **Actor, `api_key:`, & `systemActor` rules (evaluated BEFORE policy lookup):**
   - `ctx.systemActor === true && !ctx.auth`: allowed (trusted server-side invocation bypasses RBAC). Note: `systemActor: true` alone does NOT bypass while `ctx.auth` is set.
   - `!ctx.auth` (without `ctx.systemActor === true`) or blank/non-string `ctx.auth.sub`: **fail closed** → `forbidden()`.
   - **API keys (`api_key:<uuid>`)**: `RbacService` methods (`loadAclWithEntityManager`, `userHasAllFeaturesWithEntityManager`, `resolveFeatureOrganizationAccessWithEntityManager`, `rbacService.ts`) natively resolve `api_key:<uuid>`, enforce non-deleted/non-expired keys, intersect session-bound keys with owner ACLs, and honor `tenantWide`. `CommandBus` passes `ctx.auth.sub` directly.
3. **Policy evaluation rules:**
   - Missing `handler.replayAuthorization`: log `logger.warn('Command replay denied: missing replayAuthorization policy', { commandId, operation })` via `createLogger('shared')` and throw `forbidden()`.
   - `'deny' in policy && policy.deny === true`: throw `forbidden()` for all authenticated actors (including superadmins and API keys).
   - `'custom' in policy && policy.custom === true`: assert `typeof handler.authorizeReplay === 'function'`, else log warning and throw `forbidden()`. Delegate full authorization to `handler.authorizeReplay` (must cover both `undo` and `redo`).
   - Resolve target scope:
     - Default: `{ tenantId: logEntry.tenantId ?? ctx.auth.tenantId ?? null, organizationId: logEntry.organizationId ?? null }` (never substitutes `ctx.selectedOrganizationId` for `null`).
     - If `policy.resolveScope` is present, await `policy.resolveScope({ operation, ctx, logEntry, em })`.
     - **Personal null-org self-replay exemption (I2)**: `isPersonalNullOrgSelf = scope.personalNullOrgSelfReplay === true && policy.tenantWide !== true && scope.tenantWide !== true && actionLogBelongsToAuth(logEntry, ctx.auth)`.
     - Effective `isTenantWide = !isPersonalNullOrgSelf && (policy.tenantWide === true || scope.tenantWide === true || scope.organizationId === null)`.
     - Effective feature-check `organizationId = isPersonalNullOrgSelf ? (ctx.selectedOrganizationId ?? ctx.auth.orgId ?? null) : scope.organizationId`.
   - Resolve `rbacService` from `ctx.container` via structural `ReplayRbacService` interface (zero `@open-mercato/core` import). If resolution fails, throw `forbidden()`.
   - **`requireSuperAdmin === true`**: load live ACL via `loadAclWithEntityManager(em, ctx.auth.sub, { tenantId: scope.tenantId, organizationId: null, tenantWide: true })` (or `loadAcl` if `*WithEntityManager` is absent) and require `acl.isSuperAdmin === true`. (In `rbacService.ts`, `loadAclWithEntityManager` verifies `isGlobalSuperAdmin(em, userId, user.tenantId ?? null)` *before* checking `!scope.tenantId`, so a real global superadmin passes even when `scope.tenantId === null`, while a truly tenant-less non-superadmin fails closed.)
   - **Feature selection** (narrowing discriminated union safely):
     - `operation === 'undo'`:
       - If `policy.selfUndoFeatures !== undefined && actionLogBelongsToAuth(logEntry, ctx.auth)`: use `policy.selfUndoFeatures`.
       - Else: use `policy.undoFeatures ?? policy.features`.
     - `operation === 'redo'`: use `policy.redoFeatures ?? policy.features`.
     - **Rule for feature-less `requireSuperAdmin: true` (I1)**: if the selected requirement is `undefined` AND `policy.requireSuperAdmin === true`, skip the feature check (superadmin was already verified above). If the selected requirement is `undefined` and `policy.requireSuperAdmin !== true`, fail closed (`403`). Whenever a feature requirement IS provided (including alongside `requireSuperAdmin: true`), normalize `readonly string[]` to `[features]`, reject empty outer arrays, empty inner arrays, or empty/whitespace feature strings (`403`), and enforce it.
   - **Feature evaluation**:
     - When `isTenantWide === true`:
       - **Tenant-less / instance-wide `scope.tenantId === null` handling (I1)**: `resolveFeatureOrganizationAccessWithEntityManager` returns `{ unrestricted: false }` unconditionally when `!input.tenantId` (`rbacService.ts`). Therefore, when `!scope.tenantId` (e.g. `feature_toggles.global.*`, `content.legal_document_domains.*`, instance `content.legal_documents.*`, or a global superadmin request with `auth.tenantId === null` on a `tenantId = null` log), skip `resolveFeatureOrganizationAccess*` — matching `audit_logs/api/audit-logs/readScope.ts` — and require `loadAclWithEntityManager(em, ctx.auth.sub, { tenantId: null, organizationId: null, tenantWide: true })` to return `acl.isSuperAdmin === true` AND at least one inner feature set to pass `userHasAllFeaturesWithEntityManager(em, ctx.auth.sub, [...featureSet], { tenantId: null, organizationId: null })`. (Cross-tenant `#2685` remains blocked whenever `logEntry.tenantId !== null && ctx.auth.tenantId === null`.)
       - When `scope.tenantId` is non-empty: require at least one inner feature set to pass `rbac.resolveFeatureOrganizationAccessWithEntityManager(em, ctx.auth.sub, [...featureSet], { tenantId: scope.tenantId })` with `access.unrestricted === true` (falling back to `loadAclWithEntityManager(..., { tenantId: scope.tenantId, organizationId: null, tenantWide: true })` + `authorizeFeatures` only if a test double omits `resolveFeatureOrganizationAccessWithEntityManager`; never downgrading to merged `organizationId: null` ACL).
     - When `isTenantWide === false`: require at least one inner feature set to pass `rbac.userHasAllFeaturesWithEntityManager(em, ctx.auth.sub, [...featureSet], { tenantId: scope.tenantId, organizationId })` — or, when `scope.includeDeletedOrganization === true`, evaluate via `loadAclWithEntityManager(em, ctx.auth.sub, { tenantId: scope.tenantId, organizationId, includeDeletedOrganization: true })` (if the target row is absent/hard-deleted and `scope.recordedParentOrganizationId` is set, evaluate against `scope.recordedParentOrganizationId` before delegating to `handler.authorizeReplay`).
   - On failure: throw `forbidden()` (`CrudHttpError(403, { error: 'Forbidden' })`).
4. **Second production `commandBus.undo` caller (`packages/core/src/modules/catalog/ai-tools/mutation-pack.ts`):**
   - Compensating rollback calls `commandBus.undo(priceUndoToken, commandCtx)` without `replayTransactionGuard` for `catalog.prices.{create,update}` using the AI caller's `ctx.auth`. Because `CommandBus` enforces only the command's `replayAuthorization` (`catalog.pricing.manage`) and not `audit_logs.undo_self`, authorized AI rollbacks continue working and revoked callers fail closed. Add a dedicated unit test verifying this path.

### `organization_id = null` & Tenant-Wide Hardening (`audit_logs/lib/replayAuthorization.ts`)

1. **Handler & `resolveScope` wiring in `undo/route.ts` and `redo/route.ts` (N2):**
   - `authorizeAuditReplayWithEntityManager` receives only `(em, rbac, log, input)` and does not load handlers itself. Therefore, both `undo/route.ts` and `redo/route.ts` (and `GET /api/audit_logs/audit-logs/actions` when computing `canUndo`/`canRedo`) look up `commandRegistry.load(log.commandId)` in preflight (using request `em`) and inside their `ctx.replayTransactionGuard` closure (using `transactionalEm`), evaluate `policy.resolveScope({ operation, ctx, logEntry, em })` when present, compute `effectiveTargetOrganizationId = resolvedScope ? resolvedScope.organizationId : log.organizationId`, `personalNullOrgSelfReplay = Boolean(resolvedScope?.personalNullOrgSelfReplay && policy?.tenantWide !== true && resolvedScope.tenantWide !== true && actionLogBelongsToAuth(log, auth))`, `isTenantWide = !personalNullOrgSelfReplay && Boolean(policy?.tenantWide === true || resolvedScope?.tenantWide === true || effectiveTargetOrganizationId === null)`, `includeDeletedOrganization = Boolean(resolvedScope?.includeDeletedOrganization)`, and `recordedParentOrganizationId = resolvedScope?.recordedParentOrganizationId ?? null`, and pass those additive optional fields on `ReplayAuthorizationInput`.
2. **`isAuditReplayOrganizationAllowed` (`replayAuthorization.ts`) — strict for all standard commands:**
   - Keep `isAuditReplayOrganizationAllowed` pure, synchronous, and strict for all standard commands (`includeDeletedOrganization !== true`). Add additive optional `isTenantWide?: boolean` and `personalNullOrgSelfReplay?: boolean` to its input object and evaluate:
     ```typescript
     if (isExplicitlyEmptyOrganizationScope(input.scope)) return false
     if (input.personalNullOrgSelfReplay) return true
     if (input.isTenantWide || !input.targetOrganizationId) {
       return input.scope.allowedIds === null
     }
     ```
   - In `undo/route.ts` and `redo/route.ts` preflight:
     - When `includeDeletedOrganization !== true` (all standard commands): pass `targetOrganizationId: effectiveTargetOrganizationId`, `isTenantWide`, and `personalNullOrgSelfReplay` into `isAuditReplayOrganizationAllowed`. Whenever `isTenantWide` is true and `auth.tenantId` is non-empty, verify `rbac.resolveFeatureOrganizationAccess(auth.sub, [requiredAuditFeature], { tenantId: auth.tenantId }).unrestricted === true`. When `isTenantWide` is true and `!(auth.tenantId ?? null)` (tenant-less superadmin on a `log.tenantId === null, organizationId === null` row, **I1**), skip `resolveFeatureOrganizationAccess` (which denies empty `tenantId` at `rbacService.ts`) and require `loadAcl(..., { tenantId: null, organizationId: null, tenantWide: true }).isSuperAdmin === true` matching `readScope.ts` and `actions.route.test.ts` (while keeping `#2685` denial whenever `log.tenantId !== null`).
     - **Unified `includeDeletedOrganization === true` rule (`directory.organizations.*`)** — applied identically in route preflight, inside `authorizeAuditReplayWithEntityManager`, and in `GET /actions` (`canUndo`/`canRedo`):
       1. Compute `requiredAuditFeature` (`selfFeature` if `!log.actorUserId || actionLogBelongsToAuth(log, auth)`, else `tenantFeature`) and evaluate live `access = await rbac.resolveFeatureOrganizationAccessWithEntityManager(em, auth.sub, [requiredAuditFeature], { tenantId })` (or `resolveFeatureOrganizationAccess` in preflight/memoized `GET /actions`; tenant-less global superadmin verified via `loadAcl*` when `!tenantId`).
       2. **Unrestricted callers** (`!isExplicitlyEmptyOrganizationScope(scope)` AND `access.unrestricted === true` — or tenant-less global superadmin when `!tenantId`): **allowed regardless of `selectedOrganizationId` / `scope.filterIds`** (preserving `#2398` and all `TC-UNDO-001-organizations.spec.ts` cases, including soft-deleted child orgs and out-of-selection sibling root orgs; callers whose audit feature comes from an org-restricted role have `access.unrestricted === false` and do not take this path).
       3. **Org-restricted callers** (`access.unrestricted === false`): deny when `isTenantWide || !effectiveTargetOrganizationId` (e.g. root-org `create` with `parentId === null`); otherwise allow iff EITHER `isAuditReplayOrganizationAllowed(...)` passes (live target in caller's allowed/filtered scope) OR `isDeletedOrganizationTargetInScope(em, { tenantId, targetOrganizationId: effectiveTargetOrganizationId, recordedParentOrganizationId, scope, access, auditCheckInput })` (added to `packages/core/src/modules/directory/utils/organizationScope.ts`, which `replayAuthorization.ts` already imports — zero new cross-module imports, `module-decoupling.test.ts` compliant) confirms the target `Organization` row in `tenantId` has `deletedAt != null` AND either (a) `recordedParentOrganizationId` passes `isAuditReplayOrganizationAllowed` (recorded parent in live scope, matching `organizations.ts`) or (b) `access.filterOrganizationIds([{ id: target.id, ancestorIds: target.ancestorIds ?? [] }]).includes(target.id)` (direct or ancestor grant, matching `canManageDeletedTarget` at `organizations.ts`). Live orgs outside scope and deleted orgs outside scope are denied (`400` in audit layer, `403` in `CommandBus`, `canUndo`/`canRedo: false`).
3. **`authorizeAuditReplayWithEntityManager` (`replayAuthorization.ts`)**:
   - Apply the organization check to every log entry, including `organization_id = null`.
   - Accept additive optional `targetOrganizationId?: string | null` (defaulting to `log.organizationId`), `isTenantWide?: boolean`, `personalNullOrgSelfReplay?: boolean`, `includeDeletedOrganization?: boolean`, and `recordedParentOrganizationId?: string | null` on `ReplayAuthorizationInput`.
   - When `input.includeDeletedOrganization === true`: enforce the exact unified rule in item 2 above using transaction-bound `rbac.resolveFeatureOrganizationAccessWithEntityManager(em, ...)` and `isDeletedOrganizationTargetInScope(em, ...)` (so post-preflight scope narrowing is caught inside the replay transaction, while preserving `#2398`, `TC-UNDO-001-organizations.spec.ts`, and org-restricted soft-deleted targets).
   - Otherwise (`includeDeletedOrganization !== true`):
     - When `input.isTenantWide` is true:
       - If `input.auth.tenantId` is non-empty: verify `input.selfFeature` (and `input.tenantFeature` whenever `log.actorUserId && !actionLogBelongsToAuth(log, input.auth)`) via `rbac.resolveFeatureOrganizationAccessWithEntityManager(em, input.auth.sub, [feature], { tenantId: input.auth.tenantId })` requiring `access.unrestricted === true`.
       - If `!(input.auth.tenantId ?? null)` (**I1**, reachable only when `log.tenantId === null` after the `#2685` check): skip `resolveFeatureOrganizationAccessWithEntityManager` and require live `rbac.loadAclWithEntityManager(em, input.auth.sub, { tenantId: null, organizationId: null, tenantWide: true })` to satisfy `acl.isSuperAdmin === true` (already paired with `canReplaySelf`/`canReplayTenant`).
     - When `input.personalNullOrgSelfReplay === true && actionLogBelongsToAuth(log, input.auth)` (**I2**): keep the `canReplaySelf` check and allow the `organization_id = null` personal calendar channel without requiring `unrestricted === true` or `allowedIds === null`.
     - Always resolve `organizationScope` via `resolveOrganizationScope(...)` and check `isAuditReplayOrganizationAllowed` (passing `targetOrganizationId: input.targetOrganizationId !== undefined ? input.targetOrganizationId : log.organizationId`, `isTenantWide`, and `personalNullOrgSelfReplay`) so post-preflight scope narrowing is caught inside the replay transaction.
   - **Supersedes** `.ai/specs/2026-11-06-issue7370-descendant-replay-authorization.md` ("Tenant-level action logs with a null organization retain their existing behavior"); update `packages/core/src/modules/audit_logs/lib/__tests__/replayAuthorization.test.ts` accordingly (unrestricted tenant admin with concrete org selected → allowed `#2398`; tenant-less global superadmin on global row → allowed; org-restricted owner on personal `organization_id = null` calendar channel → allowed; user without unrestricted access on tenant-wide/non-exempt null-org row → denied; plus all 4 `directory.organizations.*` `includeDeletedOrganization` undo-delete/redo-create cases: superadmin with concrete org selected, unrestricted tenant admin with unrelated org selected, org-restricted manager allowed via recorded parent/direct grant, org-restricted manager denied outside scope).

### Special-Case Command Policies (incl. `#13937`)

1. **Preserve `#14221` hooks + add declarative policies:**
   - `packages/core/src/modules/feature_toggles/commands/global.ts` (`feature_toggles.global.{create,update,delete}`): **keep** existing `authorizeReplay` and `undo`/`redo` guards; add `replayAuthorization: { requireSuperAdmin: true, features: ['feature_toggles.global.manage'], tenantWide: true }`.
   - `packages/core/src/modules/feature_toggles/commands/overrides.ts` (`feature_toggles.overrides.changeState`): add `replayAuthorization: { features: ['feature_toggles.manage'], tenantWide: true }` (verified against `feature_toggles/acl.ts` & `api/overrides/route.ts`) and enforce `requireTenantWideWriteAccess` on creation `redo` path too.
   - `packages/scheduler/src/modules/scheduler/commands/jobs.ts` (`scheduler.jobs.{create,update,delete}`): **keep** existing `authorizeScheduleReplay` hook and `authorizeScheduleTargets` guards; add `replayAuthorization: { features: ['scheduler.jobs.manage'], resolveScope, canReplay }` (`canReplay` runs the hook's checks read-only) where `resolveScope` derives `{ tenantId, organizationId, tenantWide }` from live row + `before`/`after` snapshots (marking `scopeType: 'tenant'`/`'system'` as `tenantWide: true`).
   - `packages/content/src/modules/content/commands/legal-document-domains.ts` (`content.legal_document_domains.{create,update,delete}`): **keep** existing `authorizeLegalDocumentDomainReplay`; add `replayAuthorization: { requireSuperAdmin: true, features: ['content.legal_documents.manage'], tenantWide: true }`.
   - `packages/content/src/modules/content/commands/legal-documents.ts` (`content.legal_documents.{create,update,delete}`): **keep** existing `authorizeLegalDocumentReplay`; add `replayAuthorization: { features: ['content.legal_documents.manage'], tenantWide: true }` (instance/tenant documents have `organizationId = null`; `authorizeLegalDocumentReplay` derives `tenantId` from live row + snapshots and requires superadmin for `tenantId === null`).
2. **Tenant-wide commands (`tenantWide: true`):**
   - `packages/core/src/modules/catalog/commands/priceKinds.ts` (`catalog.priceKinds.{create,update,delete}`): `replayAuthorization: { features: ['catalog.settings.manage'], tenantWide: true }`.
   - `packages/core/src/modules/configs/commands/dateLocale.ts` (`configs.date_locale.update`): `replayAuthorization: { features: ['configs.date_locale.manage'], tenantWide: true }` (matching `DATE_LOCALE_MANAGE_FEATURE` at `dateLocale.ts` and `api/date-locale/route.ts`) and update `authorizeDateLocaleReplay` to use tenant-wide `resolveFeatureOrganizationAccessWithEntityManager(...).unrestricted` instead of org-scoped RBAC.
   - `packages/enterprise/src/modules/branding_profiles/commands/profile.ts` (`branding_profiles.profile.{save,reset}`): `replayAuthorization: { features: ['branding_profiles.manage'], tenantWide: true }`, update `authorizeBrandingReplay` to require tenant-wide `unrestricted`, and add `requireTenantWideWriteAccess` defense-in-depth in `execute`.
   - `packages/core/src/modules/customers/commands/dealStatusVocabulary.ts` (`customers.settings.save_deal_status_vocabulary`): `replayAuthorization: { features: ['customers.deals.manage'], tenantWide: true }` (matching `lib/dealStatusVocabularyAccess.ts` and `api/settings/deal-status-vocabulary/route.ts`; keeps `requireTenantDealStatusManageAccess` at `dealStatusVocabulary.ts`).
   - `packages/customer-groups/src/modules/customer_groups/commands/reorderGroups.ts` (`customer_groups.groups.reorder`): `replayAuthorization: { features: ['customer_groups.groups.manage'], tenantWide: true }` (consistent with `assertAllOrganizationsAccess`; `writeSupport.ts` and `adjustCredit.ts` helpers follow the declarative `replayAuthorization`).
   - `packages/enterprise/src/modules/agent_orchestrator/commands/`:
     - `autoApproval.ts` (`agent_orchestrator.autoApprovalPolicy.update`), `otelExport.ts` (`agent_orchestrator.otelExportSettings.update`), `webSearch.ts` (`agent_orchestrator.webSearchSettings.update`): `{ features: ['agent_orchestrator.agents.manage'], canReplay }` (keeping existing `authorizeReplay` hooks using `hasTenantWideFeatures` — unrestricted OR granted in every live organization of the tenant — plus conditional `trace.view_content` on `otelExport` and credential-undo refusal on `webSearch`; read-only `canReplay` mirrors both conditions).
     - `traceCapture.ts` (`agent_orchestrator.traceCapturePolicy.update`): `{ features: ['agent_orchestrator.agents.manage', 'agent_orchestrator.trace.view_content'], canReplay }` (keeping existing `authorizeReplay` using `hasTenantWideFeatures`).
     - `pricing.ts` (`agent_orchestrator.pricing.overrides.{create,retire}`): `{ features: ['agent_orchestrator.pricing.manage'], canReplay }` (keeping existing `authorizeReplay` using `hasTenantWideFeatures`).
     - `evalSets.ts` (`agent_orchestrator.evalSets.import`): `{ features: ['agent_orchestrator.eval.manage'] }` (**org-scoped**, NOT `tenantWide`; keeping existing `authorizeReplay` at `evalSets.ts`).
3. **`directory` commands:**
   - `packages/core/src/modules/directory/commands/organizations.ts` (`directory.organizations.{create,update,delete}`): add `replayAuthorization: { features: ['directory.organizations.manage'], resolveScope, canReplay }` where `resolveScope` derives target scope from live `Organization` row (without `deletedAt: null`) + `before`/`after` snapshots: root-org **`create`** (`parentId === null`) sets `{ tenantId, organizationId: null, tenantWide: true, includeDeletedOrganization: true }` (requiring unrestricted access per `assertOrganizationCreateRootAccess`); child-org `create` and any `update`/`delete` (including directly granted root-org updates/deletes) set `{ tenantId, organizationId: targetOrgId, includeDeletedOrganization: true, recordedParentOrganizationId: snapshot.parentId ?? liveRow?.parentId ?? null }`. Add pre-claim `authorizeReplay` invoking `assertOrganizationUndoTenantAccess` + `assertOrganizationReplayAccess` (using `ctx.transactionalEm`, rejecting with `403` before claim) and side-effect-free `canReplay` running the same read-only `resolveLockedOrganizationActorScope` + `assertOrganizationReplayAccess` check without `lockOrganizationHierarchyForTenant` so `GET /actions` matches route preflight and `CommandBus` identically.
   - `packages/core/src/modules/directory/commands/tenants.ts`: add `replayAuthorization: { requireSuperAdmin: true, tenantWide: true }` on `directory.tenants.delete` and on `directory.tenants.create` (`update`/`restore` have no `undo` or `redo`).
4. **`devices` commands (`packages/core/src/modules/devices/commands/{shared,register,update,deactivate}.ts`):**
   - Add `replayAuthorization: { features: [['devices.manage'], ['devices.admin']], canReplay }` on all 3 commands (where `canReplay` shares the read-only target-owner / `devices.admin` / `!auth.isApiKey` check with `authorizeDeviceReplay` for UI `canUndo`/`canRedo`). Note: direct routes (`api/[id]/route.ts`, `api/admin/devices/[id]/route.ts`) already reject org-restricted access to `organization_id = null` devices, so `devices` intentionally does NOT set `personalNullOrgSelfReplay`.
   - Update `authorizeDeviceReplay` (`shared.ts`) to: (a) collect target `userId`s from live `UserDevice`, `snapshots.before/after`, and `replayInput.userId`, (b) enforce `devices.admin` (via `rbac.userHasAllFeaturesWithEntityManager`) whenever any target `userId !== ctx.auth.sub` (or target cannot be resolved — fail closed), (c) keep `!auth.isApiKey` and `assertActorCanModifySuperAdminUserTarget`, and (d) scope `UserDevice` lookups by `tenantId` (`ensureTenantScope`).
5. **`#13937` — Private `messages` (`packages/core/src/modules/messages/commands/{messages,recipients,attachments,actions,confirmations}.ts`, 14 undoable commands):**
   - Declare base `replayAuthorization` matching each route/command feature + side-effect-free `canReplay` (sharing the owner/recipient/draft-owner + conditional `messages.email` check with `authorizeReplay`):
     - `messages.messages.compose`: `['messages.compose']` (`api/route.ts`), plus `authorizeReplay` & `canReplay` requiring `messages.email` when `sendViaEmail === true || visibility === 'public'` (matching `api/route.ts`).
     - `messages.messages.reply`, `messages.messages.forward`: `['messages.compose']` (`api/[id]/{reply,forward}/route.ts`), plus `authorizeReplay` & `canReplay` requiring `messages.email` **only** when `sendViaEmail === true` (matching `api/[id]/reply/route.ts` and `api/[id]/forward/route.ts`; `reply` copies `original.visibility` at `commands/messages.ts`, so internal replies in public threads do not require `messages.email`).
     - `messages.messages.update_draft`: `['messages.compose']` (`api/[id]/route.ts`), plus `authorizeReplay` & `canReplay` requiring `messages.email` **only** when the replayed update sends or schedules the draft (`isDraft === false || scheduledAt instanceof Date` in the command payload / state transition) AND (`visibility === 'public' || sendViaEmail === true || Boolean(senderChannelId)`), matching `PATCH /api/messages/[id]` (`api/[id]/route.ts`) and `updateDraftCommand.execute` (`commands/messages.ts`) — unsent/unscheduled draft edits do not require `messages.email` even when `senderChannelId` is stored on the draft.
     - `messages.messages.resend_failed`: `['messages.compose', 'messages.email']` (unconditional per `api/[id]/resend-failed/route.ts`).
     - `messages.messages.delete_for_actor`: `['messages.view']` (matching `api/[id]/route.ts` `DELETE`).
     - `messages.recipients.{mark_read,mark_unread,archive,unarchive}`: `['messages.view']` (matching `api/[id]/{read,archive}/route.ts`).
     - `messages.attachments.{link_to_draft,unlink_from_draft}` (**N4**): `['messages.attach_files']` (matching `messages/api/[id]/attachments/route.ts`, where both `POST` and `DELETE` require only `['messages.attach_files']`).
     - `messages.actions.record_terminal`, `messages.confirmations.confirm`: `['messages.actions']` (matching `messages/api/[id]/actions/[actionId]/route.ts`, the sole route invoking both via `actions.ts` and `message-types.ts`).
   - Note: direct `messages` routes (`lib/routeHelpers.ts`, `commands/shared.ts`) already enforce exact `hasOrganizationAccess` equality (denying org-scoped users on `organization_id = null` messages), so `messages` intentionally does NOT set `personalNullOrgSelfReplay`.
   - Add `authorizeReplay` (covering **both** `undo` and `redo`, using `ctx.transactionalEm ?? em`) on all 14 commands:
     - Derive tenant/org scope from live DB row + snapshots and enforce `ensureTenantScope`/`ensureOrganizationScope`.
     - Enforce strict actor ownership against `ctx.auth.sub` (the authenticated caller, on redo as well): sender/draft-owner (`message.senderUserId === ctx.auth.sub`, and `message.isDraft === true` for draft attachment/edit commands) for `messages.messages.{compose,update_draft,reply,forward,resend_failed}` and `messages.attachments.{link,unlink}_to_draft`; recipient (`recipientUserId === ctx.auth.sub`) for `messages.recipients.*` and `messages.actions.record_terminal`; actor (`sender` or `recipient === ctx.auth.sub` matching the deleted/confirmed scope) for `messages.messages.delete_for_actor` and `messages.confirmations.confirm`.
     - Scope `undo` queries (`Message`, `MessageRecipient`, `MessageConfirmation`) by `tenantId`.
6. **`#13937` — `communication_channels` (`packages/core/src/modules/communication_channels/commands/`, 4 undoable commands):**
   - `communication_channels.channel.disconnect` (`disconnect-channel.ts`) & `communication_channels.channel.delete` (`delete-channel.ts`): `replayAuthorization: { features: ['communication_channels.connect_user_channel'], resolveScope, canReplay }` + `authorizeReplay` verifying live/snapshot `channel.userId === ctx.auth.sub` (strict owner-only; `communication_channels.admin` grants no access to another user's personal mailbox per `acl.ts`) and tenant/org scope on **both** `undo` and `redo`.
     - **Personal `organization_id = null` calendar channel preservation (I2)**: `resolveScope` sets `personalNullOrgSelfReplay: true` **only** when `channel.channelType === 'calendar' && (channel.organizationId ?? null) === null && channel.userId === ctx.auth.sub` (matching `lib/request-org-scope.ts` and `calendar-delete-policy.test.ts`, where org-restricted owners can disconnect/delete their own org-less calendar channels while non-calendar org-less personal channels are already denied on direct routes).
   - `communication_channels.channel.admin_delete` (`admin-delete-channel.ts`): `replayAuthorization: { features: ['communication_channels.admin', 'communication_channels.manage'], resolveScope, canReplay }` (matching both `api/delete/admin/channels/[id]/route.ts` metadata `communication_channels.admin` and `assertCanManageChannel(..., 'communication_channels.manage')`; tenant-wide when channel `organizationId === null`) + `authorizeReplay` verifying `channel.userId == null` (tenant-wide channel only) and tenant/org scope on **both** `undo` and `redo`.
   - `communication_channels.conversation.reassign` (`reassign-conversation.ts`): `replayAuthorization: { features: ['communication_channels.assign'], canReplay }` (matching `api/put/threads/[threadId]/assign/route.ts`, which unconditionally requires `communication_channels.assign` for both personal and shared channels) + `authorizeReplay` calling `checkChannelAccess(ctx, channel, scope)` (enforcing strict mailbox ownership on personal channels and shared-channel access) and `ensureTenantScope`/`ensureOrganizationScope` pre-claim on **both** `undo` and `redo`.
7. **`#13937` — `calendar_sync` (`packages/calendar-sync/src/modules/calendar_sync/commands/{connection,event-link,promote,settings}.ts`, 4 undoable commands):**
   - `calendar_sync.connection.update`: `replayAuthorization: { features: ['calendar_sync.connect'], canReplay }` + `authorizeReplay` verifying `CalendarConnection.userId === ctx.auth.sub` and tenant/org scope on `undo` and `redo`.
   - `calendar_sync.event_link.update`: `replayAuthorization: { features: ['calendar_sync.connect', 'customers.interactions.manage'], canReplay }` + `authorizeReplay` verifying `CalendarConnection.userId === ctx.auth.sub` and tenant/org scope on `undo` and `redo` (also stamp `tenantId`/`organizationId` in `buildLog`).
   - `calendar_sync.external_event.promote`: `replayAuthorization: { features: ['calendar_sync.view', 'customers.interactions.manage'], canReplay }` + `authorizeReplay` verifying connection access (`userId === ctx.auth.sub` or non-redacted via `isExternalEventRedactedForViewer`) and tenant/org scope on `undo` and `redo`.
   - `calendar_sync.settings.update`: `replayAuthorization: { features: ['calendar_sync.configure'], canReplay }` + `authorizeReplay` enforcing tenant/org scope on `undo` and `redo`.
8. **`catalog.products.update`, `wms`, `business_rules`, `planner`, `auth.users.update`, `ledger_dimensions`:**
   - `packages/core/src/modules/catalog/commands/products.ts`: add `replayAuthorization: { features: ['catalog.products.manage'] }` on `create`/`update`/`delete`; add comment clarifying that `authorizeReplay` is redo-offer state preparation (`WeakMap` mutation), not auth (never called by `actions/route.ts`).
   - `packages/core/src/modules/wms/commands/featureGuard.ts`: stamp `replayAuthorization: { features: requirement, resolveScope }` unconditionally inside `withRequiredFeatures`, where `resolveScope` calls `extractReplayTargetScope(logEntry)` (inspecting `after` → `before` snapshots, then `logEntry.tenantId`/`logEntry.organizationId`, never substituting `ctx.selectedOrganizationId` for `null`), returning `{ tenantId: target.tenantId ?? ctx.auth?.tenantId ?? null, organizationId: target.organizationId ?? null }`. The same rule covers `undo` and `redo`, and replaces the cached `authorizeReplay` wrappers in `featureGuard.ts` and `sales-order-assignment.ts`.
   - `packages/core/src/modules/business_rules/commands/shared.ts`: stamp `replayAuthorization: { features: [entity === 'rule' ? 'business_rules.manage' : 'business_rules.manage_sets'] }` inside `writeHandlers()` (transactional RBAC) + read-only `canReplay` sharing the hook's check.
   - `packages/core/src/modules/dictionaries/commands/factory.ts`: parameterize `registerDictionaryEntryCommands` to accept `requiredFeatures` / `replayAuthorization` (NOT hardcoding `dictionaries.manage`, because `sales/commands/statuses.ts` reuses this factory for 15 `sales.*` status/adjustment-kind commands requiring `['sales.settings.manage']`, while `dictionaries/commands/entries.ts` passes `['dictionaries.manage']`).
   - `packages/core/src/modules/auth/commands/users.ts`: `auth.users.update` declares `replayAuthorization: { custom: true, canReplay }`; `auth.users.create` declares `{ undoFeatures: ['auth.users.delete'], redoFeatures: ['auth.users.create'], canReplay }` (matching existing `authorizeUserReplay` at `users.ts`, which unconditionally requires `auth.users.delete` on undo); `auth.users.delete` declares `{ undoFeatures: ['auth.users.create'], redoFeatures: ['auth.users.delete'], canReplay }`. The shared read-only `canReplay` checks self-profile (`update`), superadmin-target protection, and password-bearing log refusal (`users.ts`) without requiring `ctx.transactionalEm` or throwing `409` on stale snapshots (keeping full transactional `authorizeUserReplay` for `CommandBus` enforcement).
   - `packages/core/src/modules/auth/commands/roles.ts` (`auth.roles.{create,update,delete}`): `replayAuthorization: { features: ['auth.roles.manage'], tenantWide: true, resolveScope, canReplay }`, keeping existing transactional `authorizeRoleReplay` (`roles.ts`). Because `Role` is a tenant-level entity (`auth/api/roles/route.ts` `orgField: null`), `resolveScope({ logEntry, ctx, em })` derives `targetTenantId` from live `Role.tenantId` → `after?.tenantId` → `before?.tenantId` → `logEntry.tenantId` → `ctx.auth?.tenantId ?? null` and returns `{ tenantId: targetTenantId, organizationId: null, tenantWide: true }`. Replay therefore requires tenant-wide access (covered by the Emergency Security Exception / upgrade note), denying org-restricted managers, allowing unrestricted tenant admins (including with a concrete org selected, `#2398`), and allowing global superadmins (including cross-tenant `CommandBus` replay via `targetTenantId`, while HTTP `/undo`/`/redo` retains `#2685` tenant equality). Side-effect-free `canReplay` checks `assertActorCanAccessRoleTarget`, `assertActorCanModifySuperAdminRoleTarget`, tenant-move `isSuperAdmin`, and `auth.acl.manage` when restoring ACLs without requiring `ctx.transactionalEm` or throwing `409`.
   - `packages/core/src/modules/planner/commands/`:
     - 5 availability commands (`availability.{create,update,delete}`, `availability.date-specific.replace`, `availability.weekly.replace`): `replayAuthorization: { custom: true, canReplay }` + `authorizeReplay` invoking `assertAvailabilityWriteAccess` (`planner/api/access.ts`) — plus `assertNoProtectedDates` on `availability.date-specific.replace` when `!access.canManageAll && !access.canManageUnavailability` (`planner/api/availability-date-specific.ts`) and forbidding non-`canManageAll` `subjectType`/`subjectId` changes on `availability.update` (`planner/api/availability.ts`) — and enforcing tenant/org scope on **both** `undo` and `redo` (keeps `planner` decoupled from `staff` feature strings per `packages/core/src/modules/staff/AGENTS.md`; `canReplay` runs the same read-only check returning `false` on `403`).
     - 3 rule-set commands (`availability-rule-sets.{create,update,delete}`): `replayAuthorization: { features: ['planner.manage_availability'] }` + tenant/org scope checks in `undo`/`create.redo`.
   - `packages/ledger/src/modules/ledger_dimensions/commands/setJournalEntryLineDimension.ts`: `replayAuthorization: { deny: true }`. Update `TC-JELD-001-set-undo-isolation.spec.ts` in Phase 2 so `execute()` stays authenticated while the restore undo test passes `{ ...ctx, systemActor: true, auth: null }`, and add the authenticated/superadmin `403` assertion in Phase 3 once `CommandBus` enforcement is wired.
9. **Target-dependent, in-command-gated & ownership-gated commands in `sales`, `customers`, and `staff` (`authorizeReplay` + side-effect-free `canReplay` hooks):**
   - `packages/core/src/modules/sales/commands/documents.ts` (`sales.{orders,quotes,invoices,credit_memos}.update`, plus custom-number `create` / `sales.quotes.convert_to_order` `redo`): keep base `sales.<kind>.manage` policies intact (do NOT loosen them) and add **new** `authorizeReplay` (using live transactional `rbac.userHasAllFeaturesWithEntityManager` in the document's `{ tenantId, organizationId }`) + side-effect-free `canReplay` enforcing `sales.documents.number.edit` (matching `ensureDocumentNumberEditPermission` at `documents.ts`):
     - On `sales.{orders,quotes,invoices,credit_memos}.update` (`undo` and `redo`): load the live document row (`SalesOrder`/`SalesQuote`/`SalesInvoice`/`SalesCreditMemo`, scoped by `tenantId`/`organizationId`) and compare its number (`orderNumber`, `quoteNumber`, `invoiceNumber`, `creditMemoNumber`) against the snapshot numbers (`before.<doc>.<doc>Number`, `after.<doc>.<doc>Number`, and on `redo` the payload number); whenever the live number and target snapshot number differ OR `before` and `after` numbers differ (fail closed if numbers cannot be resolved on a number-changing update), require `sales.documents.number.edit`. When the number is unchanged, only the base `sales.<kind>.manage` feature applies.
     - On `sales.{orders,quotes,invoices,credit_memos}.create` and `sales.quotes.convert_to_order` (`redo` only): when the original `commandPayload` supplied a non-empty custom document number, require `sales.documents.number.edit` via live transactional RBAC (upgrading `execute`'s cached `ensureDocumentNumberEditPermission` check on redo and keeping `canRedo` UI accurate; `undo` deletes the document and does not require `sales.documents.number.edit`).
   - `packages/core/src/modules/sales/commands/notes.ts` (`sales.notes.{create,update,delete}`): base `features: [['sales.orders.manage'], ['sales.quotes.manage'], ['sales.invoices.manage'], ['sales.credit_memos.manage']]` + **new** `authorizeReplay` & `canReplay` deriving `contextType` (`order` | `quote` | `invoice` | `credit_memo`) from the live `SalesNote` row + `before`/`after` snapshots (fail closed if unresolved) and enforcing the matching `sales.<kind>.manage` feature (matching `api/notes/route.ts`) in the record's own tenant/organization via transactional RBAC for both `undo` and `redo`. All replay lookups are scoped by `tenantId` + `organizationId`.
   - `packages/core/src/modules/sales/commands/documentAddresses.ts` (`sales.document-addresses.{create,update,delete}`): base `features: [['sales.orders.manage'], ['sales.quotes.manage']]` + **new** `authorizeReplay` & `canReplay` deriving `documentKind` (`order` | `quote`, plus target kind on `update` matching `api/document-addresses/route.ts`) from the live row + `before`/`after` snapshots (fail closed if unresolved) and enforcing `sales.orders.manage` / `sales.quotes.manage` in the record's own tenant/organization for both `undo` and `redo`.
   - `packages/core/src/modules/customers/commands/interactions.ts` (`customers.interactions.{create,update,delete}`): multi-route commands dispatched by `/api/customers/interactions` & `/api/customers/todos` (`customers.interactions.manage`), `/api/sales/order-follow-ups` (`customers.interactions.manage` + read features on `create`), legacy `/api/customers/activities` (`customers.activities.manage` on `create`/`update`/`delete`), `/api/customers/interactions/[id]/visibility` (`customers.email.compose`, author-only on `update`), and non-route dispatcher `packages/core/src/modules/customers/inbox-actions.ts` (`log_activity` with `customers.activities.manage` and `draft_reply` email with `inbox_ops.replies.send` — both creating interactions with `source: 'inbox_ops'` and `authorUserId: hCtx.userId`). Default `employee` (`customers/setup.ts`, `packages/inbox-ops/src/modules/inbox_ops/setup.ts`) holds `customers.activities.manage`, `customers.email.compose`, `inbox_ops.replies.send`, and `audit_logs.undo_self` but NOT `customers.interactions.manage`, so a single-feature policy would break employee self-undo. Declare `features: [['customers.interactions.manage'], ['customers.activities.manage'], ['inbox_ops.replies.send']]` on `create`, `features: [['customers.interactions.manage'], ['customers.activities.manage']]` on `delete`, and `features: [['customers.interactions.manage'], ['customers.activities.manage'], ['customers.email.compose']]` on `update`, plus **new** `authorizeReplay` & side-effect-free `canReplay` (evaluated from live `CustomerInteraction` + `before`/`after` snapshots in the record's `{ tenantId, organizationId }` via live transactional RBAC — never relying on `LEGACY_ACTIVITY_WRITE`, which is absent on replay):
     1. `customers.interactions.manage` always passes the feature gate.
     2. `customers.activities.manage` passes for `adapter:activity` ONLY when at least one state is present and EVERY present state among `{ liveRow, before?.interaction, after?.interaction }` has `source === CUSTOMER_INTERACTION_ACTIVITY_ADAPTER_SOURCE` (`'adapter:activity'`) AND `!isTaskInteractionType(interactionType)` (denying canonical interactions and tasks).
     3. (`update` only) `customers.email.compose` (non-API-key actor) passes ONLY when `before?.interaction` and `after?.interaction` are both present, EVERY present state (`liveRow`, `before.interaction`, `after.interaction`) has `interactionType === 'email'` and `authorUserId === ctx.auth.sub`, AND `visibility` is the sole field differing between `before` and `after` (all other interaction fields and `custom` maps equal).
     4. (`create` only, `undo` and `redo`) For `source === 'inbox_ops'` interactions where at least one state is present, EVERY present state among `{ liveRow, before?.interaction, after?.interaction }` has `source === 'inbox_ops'`, `!isTaskInteractionType(interactionType)`, and `authorUserId === ctx.auth.sub`, AND `actionLogBelongsToAuth(logEntry, ctx.auth)`: `customers.activities.manage` passes (covering `log_activity`), and `inbox_ops.replies.send` passes ONLY when EVERY present state ALSO has `interactionType === 'email'` (covering `draft_reply`). Non-authors, non-`inbox_ops` canonical interactions, non-email `inbox_ops` interactions for `inbox_ops.replies.send`-only callers, and tasks remain denied without `customers.interactions.manage`.
     Keep existing `ensureInteractionMutationAccess`, `ensureInteractionRestoreAccess`, and `ensureInteractionPrivacyChangeAccess` checks (`interactions.ts`). (`customers.interactions.{complete,cancel}` are single-route and declare `{ features: ['customers.interactions.manage'] }`.)
   - **Deprecated customer compatibility bridges** (`packages/core/src/modules/customers/commands/activities.ts` & `todos.ts`, route-less — they delegate `undo`/`redo` to `customers.interactions.*`, so they declare the same policy themselves):
     - `customers.activities.{create,update,delete}`: declare `{ features: [['customers.interactions.manage'], ['customers.activities.manage']], canReplay }` and reuse the shared `customers.interactions.*` `authorizeReplay` & `canReplay` helper (enforcing rule 1 & rule 2 above — `customers.activities.manage` passes only when live row & snapshots have `source === 'adapter:activity'` & `!isTaskInteractionType`, denying canonical interactions and tasks).
     - `customers.todos.{create,unlink}`: declare `{ features: ['customers.interactions.manage'] }` (matching `/api/customers/todos` and denying `customers.activities.manage`-only callers from replaying task/todo logs; delegated canonical `undo`/`redo` keeps `ensureInteractionMutationAccess`/`ensureInteractionRestoreAccess`).
   - `packages/core/src/modules/customers/commands/labels.ts`:
     - `customers.labels.create`: `features: ['customers.people.manage']` (matching `api/labels/route.ts`) + **new** `authorizeReplay` & `canReplay` enforcing label ownership (`userId === resolveActorUserId(ctx)`) and tenant/org scope on both `undo` and `redo`, with lookups scoped by `tenantId` + `organizationId`.
     - `customers.labels.{assign,unassign}`: base `features: [['customers.companies.manage'], ['customers.people.manage']]` + **new** `authorizeReplay` & `canReplay` deriving `CustomerEntity.kind` from the live `CustomerEntity` (fail closed if unresolved), enforcing `customers.companies.manage` (`'company'`) or `customers.people.manage` (`'person'`) (matching `api/labels/{assign,unassign}/route.ts`) in the record's own tenant/organization AND verifying label ownership (`label.userId === resolveActorUserId(ctx)`) and tenant/org scope on both `undo` and `redo`, with lookups scoped by `tenantId` + `organizationId`.
   - `packages/core/src/modules/staff/commands/team-members.ts` (`staff.team-members.create`): base `features: [['staff.manage_team'], ['staff.leave_requests.send']]` + **new** `authorizeReplay` & `canReplay` requiring `staff.manage_team` OR self-profile ownership (`member.userId === ctx.auth.sub` with self-profile defaults matching `api/team-members/self/route.ts`) in the record's own tenant/organization, for both `undo` and `redo`.
   - `packages/core/src/modules/staff/commands/leave-requests.ts` (`staff.leave-requests.{create,update,delete}`): base `features: [['staff.leave_requests.manage'], ['staff.leave_requests.send'], ['staff.my_leave_requests.send']]` + **new** `authorizeReplay` & `canReplay` requiring `staff.leave_requests.manage` OR own leave request (`memberId === callerMemberId`, matching `assertOwnLeaveRequest` at `api/leave-requests.ts`) in the record's own tenant/organization, for both `undo` and `redo`.
   - `packages/core/src/modules/staff/commands/timesheets-entries.ts`:
     - `staff.timesheets.time_entries.{create,update,delete,start_timer}`: base `features: [['staff.timesheets.manage_own'], ['staff.timesheets.manage_all']]` + **new** `authorizeReplay` & `canReplay` requiring `staff.timesheets.manage_all` OR (entry `staffMemberId` belongs to caller's `StaffTeamMember` + `assertEntryProjectAccess`) in the record's own tenant/organization, for both `undo` and `redo`. For either path, a replay that would write a different `rateOverrideAmount` additionally requires `staff.timesheets.rates.view`, matching the direct write rule.
     - `staff.timesheets.time_entries.{stop_timer,start_timer_existing}`: `features: ['staff.timesheets.manage_own']` + **new** `authorizeReplay` & `canReplay` enforcing **strict owner-only** (`staffMemberId` in caller's own `StaffTeamMember` IDs, matching `execute`, with no `manage_all` exception) for both `undo` and `redo`.
   - `packages/core/src/modules/staff/commands/timesheets-tasks.ts` (`staff.timesheets.tasks.{create,update,delete,status_change}`): `features: ['staff.timesheets.tasks.manage']` + **new** `authorizeReplay` & `canReplay` resolving `timeProjectId` from live `StaffTimeTask` + `before`/`after` snapshots (both old and new `timeProjectId` on `update`; fail closed if unresolved) and enforcing `assertTaskProjectWriteAccess` / `assertProjectAccess` in the record's `{ tenantId, organizationId }` on **both** `undo` and `redo` (project access is evaluated at replay time).
   - `packages/core/src/modules/staff/commands/timesheets-tags.ts` (`staff.timesheets.tags.{assign_task,unassign_task,assign_entry,unassign_entry}`): `features: ['staff.timesheets.tasks.manage']` + **new** `authorizeReplay` & `canReplay` enforcing `ensureTenantScope`/`ensureOrganizationScope` and project/entry access on **both** `undo` and `redo` (same rules as `api/timesheets/tags/access.ts`): `assign_task`/`unassign_task` resolve the target `StaffTimeTask` in `{ tenantId, organizationId }` and enforce `assertProjectAccess` (fail closed if unresolved); `assign_entry`/`unassign_entry` resolve the target `StaffTimeEntry` in `{ tenantId, organizationId }` and enforce `requireAccessibleTimeEntry` (`canManageAll`, project membership when `timeProjectId != null`, or own `entry.staffMemberId === access.staffMemberId` when `timeProjectId == null`; fail closed if unresolved), keeping `assertEntryTagUndoAllowed`. (`staff.timesheets.tags.{create,update,delete}` are tenant/org tag definitions and stay `{ features: ['staff.timesheets.tasks.manage'] }`.)
   - `packages/core/src/modules/staff/commands/timesheets-task-assignment.ts` (`staff.timesheets.tasks.{claim,release}`): `features: ['staff.timesheets.tasks.view']` + **new** `authorizeReplay` & `canReplay` verifying project visibility (`assertProjectAccess`, matching `lib/time-tracking/taskAssignmentRoute.ts`) AND: unless the caller holds `staff.timesheets.tasks.manage`, `claim` `undo` requires caller's `StaffTeamMember` to be the claimed assignee (`nextAssigneeStaffMemberId`), `claim` `redo` requires `isActiveProjectAssigner`, and `release` `undo`/`redo` requires caller's `StaffTeamMember` to be the released/current assignee (`previousAssigneeStaffMemberId`).
   - `packages/core/src/modules/staff/commands/timesheets-task-comments.ts` (`staff.timesheets.task_comments.{create,update,delete}`): `features: ['staff.timesheets.tasks.manage']` + **new** `authorizeReplay` & `canReplay` enforcing project access, customer-comment immutability (`authorKind !== 'customer'`), and comment authorship (`authorUserId === ctx.auth.sub`) unless holding `staff.timesheets.manage_all` (matching `requireEditableComment`) on both `undo` and `redo`.

### Per-Module & Special-Case Command Policy Mapping (I2)

#### A. Special-Case, Split-Permission, Tenant-Wide, Superadmin, Deny, and Custom Commands

| Command(s) | `replayAuthorization` | `authorizeReplay` / Notes |
|---|---|---|
| `auth.users.update` | `{ custom: true, canReplay }` | Keeps existing transactional `authorizeReplay` (`users.ts`); `canReplay` does read-only self vs `auth.users.edit`, superadmin-target, and password-log checks without `transactionalEm` |
| `auth.roles.{create,update,delete}` (3) | `{ features: ['auth.roles.manage'], tenantWide: true, resolveScope, canReplay }` | Keeps transactional `authorizeRoleReplay` (`roles.ts`); `resolveScope` returns `{ tenantId: targetTenantId, organizationId: null, tenantWide: true }` (allows unrestricted admins + cross-tenant superadmins); `canReplay` does read-only target/superadmin/ACL checks |
| `planner.availability.{create,update,delete,date-specific.replace,weekly.replace}` (5) | `{ custom: true, canReplay }` | **Add** `authorizeReplay` + `canReplay` → `assertAvailabilityWriteAccess` (+ `assertNoProtectedDates` on `date-specific.replace`, non-`canManageAll` subject-change guard on `update`) + tenant/org scope (tested for `undo` + `redo`) |
| `staff.support_tickets.{portal_message,create_from_portal}` (2) | `{ deny: true }` | Portal-only / immutable customer messages (`commands/support-tickets.ts`) |
| `ledger_dimensions.dimensions.set` (1) | `{ deny: true }` | Backend-only (`acl.ts` `features: []`); `TC-JELD-001` undo uses `{ systemActor: true, auth: null }` (Phase 2); `403` test in Phase 3 |
| `security.sudo.config.{create,update,delete}` (3, `isUndoable: false`) | `{ deny: true }` | Already non-undoable (0 runtime-undoable commands in `security`); defense-in-depth |
| `feature_toggles.global.{create,update,delete}` (3) | `{ requireSuperAdmin: true, features: ['feature_toggles.global.manage'], tenantWide: true }` | Keeps `#14221` hook (`global.ts`); `tenantId: null` superadmin handled via I1 |
| `content.legal_document_domains.{create,update,delete}` (3) | `{ requireSuperAdmin: true, features: ['content.legal_documents.manage'], tenantWide: true }` | Keeps `#14221` hook (`legal-document-domains.ts`) |
| `directory.tenants.{create,delete}` | `{ requireSuperAdmin: true, tenantWide: true }` | Covers `delete` undo and `create` redo |
| `catalog.priceKinds.{create,update,delete}` (3) | `{ features: ['catalog.settings.manage'], tenantWide: true }` | Tenant-wide record |
| `feature_toggles.overrides.changeState` (1) | `{ features: ['feature_toggles.manage'], tenantWide: true }` | Verified `acl.ts` feature name; tenant-wide record |
| `configs.date_locale.update` (1) | `{ features: ['configs.date_locale.manage'], tenantWide: true }` | Verified `dateLocale.ts` / `api/date-locale/route.ts`; update `authorizeDateLocaleReplay` to tenant-wide |
| `branding_profiles.profile.{save,reset}` (2) | `{ features: ['branding_profiles.manage'], tenantWide: true }` | Update `authorizeBrandingReplay` (`profile.ts`) + `execute` to tenant-wide |
| `customers.settings.save_deal_status_vocabulary` (1) | `{ features: ['customers.deals.manage'], tenantWide: true }` | Verified `lib/dealStatusVocabularyAccess.ts` / `api/settings/deal-status-vocabulary/route.ts`; keeps `authorizeReplay` (`dealStatusVocabulary.ts`) |
| `customer_groups.groups.reorder` (1) | `{ features: ['customer_groups.groups.manage'], tenantWide: true }` | Tenant-wide record; consistent with `assertAllOrganizationsAccess` |
| `agent_orchestrator.{autoApprovalPolicy,otelExportSettings,webSearchSettings}.update` (3) | `{ features: ['agent_orchestrator.agents.manage'], canReplay }` | Verified `api/{auto-approval,otel-export,web-search}/settings/route.ts`; keeps `authorizeReplay` (`hasTenantWideFeatures`: unrestricted or all live orgs) and mirrors it in `canReplay` |
| `agent_orchestrator.traceCapturePolicy.update` (1) | `{ features: ['agent_orchestrator.agents.manage', 'agent_orchestrator.trace.view_content'], canReplay }` | Verified `api/trace-capture/settings/route.ts`; keeps `authorizeReplay` (`hasTenantWideFeatures`) and mirrors it in `canReplay` |
| `agent_orchestrator.pricing.overrides.{create,retire}` (2) | `{ features: ['agent_orchestrator.pricing.manage'], canReplay }` | Verified `api/pricing/overrides/route.ts`; keeps `authorizeReplay` (`hasTenantWideFeatures`) and mirrors it in `canReplay` |
| `agent_orchestrator.evalSets.import` (1) | `{ features: ['agent_orchestrator.eval.manage'] }` | Org-scoped (NOT `tenantWide`); verified `api/eval-sets/import/route.ts`; keeps `authorizeReplay` (`evalSets.ts`) |
| `content.legal_documents.{create,update,delete}` (3) | `{ features: ['content.legal_documents.manage'], tenantWide: true }` | Keeps `#14221` live-row/snapshot hook (`legal-documents.ts`) |
| `scheduler.jobs.{create,update,delete}` (3) | `{ features: ['scheduler.jobs.manage'], resolveScope, canReplay }` | Keeps `#14221` hook (`jobs.ts`); `resolveScope` checks live row + snapshots |
| `directory.organizations.{create,update,delete}` (3) | `{ features: ['directory.organizations.manage'], resolveScope, canReplay }` | `resolveScope` sets `includeDeletedOrganization: true` + `recordedParentOrganizationId` (root-org `create` sets `organizationId: null, tenantWide: true`; child `create` & any `update`/`delete` set `organizationId: targetOrgId`); **add** pre-claim `authorizeReplay` (`resolveLockedOrganizationActorScope` + `assertOrganizationReplayAccess`, `organizations.ts`) & read-only `canReplay`; audit layer uses unified `includeDeletedOrganization` rule |
| `devices.user_devices.{register,update,deactivate}` (3) | `{ features: [['devices.manage'], ['devices.admin']], canReplay }` | Extend `authorizeDeviceReplay` (`shared.ts`) + **add** `canReplay` requiring `devices.admin` for non-self targets + tenant-scoped `undo` |
| `messages.messages.compose` (1) | `{ features: ['messages.compose'], canReplay }` | **Add** `authorizeReplay` + `canReplay` enforcing `messages.email` when `sendViaEmail === true \|\| visibility === 'public'` (`api/route.ts`) + `ctx.auth.sub` sender + tenant/org on `undo` + `redo` |
| `messages.messages.{reply,forward}` (2) | `{ features: ['messages.compose'], canReplay }` | **Add** `authorizeReplay` + `canReplay` enforcing `messages.email` **only** when `sendViaEmail === true` (`api/[id]/{reply,forward}/route.ts`) + `ctx.auth.sub` sender + tenant/org on `undo` + `redo` |
| `messages.messages.update_draft` (1) | `{ features: ['messages.compose'], canReplay }` | **Add** `authorizeReplay` + `canReplay` enforcing `messages.email` **only** when sending/scheduling (`isDraft === false \|\| scheduledAt instanceof Date`) AND (`visibility === 'public' \|\| sendViaEmail === true \|\| Boolean(senderChannelId)`) (`api/[id]/route.ts`, `commands/messages.ts`) + `ctx.auth.sub` draft-owner + tenant/org on `undo` + `redo` |
| `messages.messages.resend_failed` (1) | `{ features: ['messages.compose', 'messages.email'], canReplay }` | Unconditional `messages.email` (`api/[id]/resend-failed/route.ts`); **add** `authorizeReplay` + `canReplay` (`senderUserId === ctx.auth.sub`) |
| `messages.messages.delete_for_actor` (1) | `{ features: ['messages.view'], canReplay }` | Matches `api/[id]/route.ts` `DELETE`; **add** `authorizeReplay` + `canReplay` (`sender`/`recipient === ctx.auth.sub`) |
| `messages.recipients.{mark_read,mark_unread,archive,unarchive}` (4) | `{ features: ['messages.view'], canReplay }` | **Add** `authorizeReplay` + `canReplay` (`recipientUserId === ctx.auth.sub` + scope) |
| `messages.attachments.{link_to_draft,unlink_from_draft}` (2) | `{ features: ['messages.attach_files'], canReplay }` | Matches `api/[id]/attachments/route.ts`; **add** `authorizeReplay` + `canReplay` (draft sender owner + scope) |
| `messages.actions.record_terminal`, `messages.confirmations.confirm` (2) | `{ features: ['messages.actions'], canReplay }` | Matches `api/[id]/actions/[actionId]/route.ts`; **add** `authorizeReplay` + `canReplay` (recipient/actor owner + scope) |
| `communication_channels.channel.{disconnect,delete}` (2) | `{ features: ['communication_channels.connect_user_channel'], resolveScope, canReplay }` | **Add** `authorizeReplay` + `canReplay` (`channel.userId === ctx.auth.sub`); `resolveScope` sets `personalNullOrgSelfReplay` only for own org-less calendar channels (I2) |
| `communication_channels.channel.admin_delete` (1) | `{ features: ['communication_channels.admin', 'communication_channels.manage'], resolveScope, canReplay }` | Matches `api/delete/admin/channels/[id]/route.ts`; **add** `authorizeReplay` + `canReplay` (`channel.userId == null` + scope) |
| `communication_channels.conversation.reassign` (1) | `{ features: ['communication_channels.assign'], canReplay }` | Matches `api/put/threads/[threadId]/assign/route.ts`; **add** `authorizeReplay` + `canReplay` calling `checkChannelAccess` (`reassign-conversation.ts`) + scope |
| `calendar_sync.{connection,event_link,promote,settings}` (4) | `calendar_sync.{connect,view,configure}` (+ `customers.interactions.manage` where required) + `canReplay` | **Add** `authorizeReplay` + `canReplay` enforcing `CalendarConnection.userId === ctx.auth.sub` / redaction + scope |
| `sales.{orders,quotes,invoices,credit_memos}.update` (4) + custom-number `create` (4) / `sales.quotes.convert_to_order` (1) | Base `{ features: ['sales.<kind>.manage'], canReplay }` (kept intact; `convert_to_order`: `['sales.quotes.manage', 'sales.orders.manage']`) | **Add** `authorizeReplay` (live transactional RBAC) + `canReplay` requiring `sales.documents.number.edit` whenever live and snapshot document numbers differ on `update` (`undo` + `redo`), or when `create`/`convert_to_order` `redo` replays a custom non-empty document number |
| `sales.notes.{create,update,delete}` (3) | `{ features: [['sales.orders.manage'], ['sales.quotes.manage'], ['sales.invoices.manage'], ['sales.credit_memos.manage']], canReplay }` | **Add** `authorizeReplay` + `canReplay` deriving `contextType` from live row + snapshots (fail closed) and enforcing matching `sales.<kind>.manage` in record's org on `undo` + `redo`; tenant/org-scoped lookups |
| `sales.document-addresses.{create,update,delete}` (3) | `{ features: [['sales.orders.manage'], ['sales.quotes.manage']], canReplay }` | **Add** `authorizeReplay` + `canReplay` deriving `documentKind` (and target kind on `update`) from live row + snapshots (fail closed) and enforcing `sales.{orders,quotes}.manage` in record's org on `undo` + `redo` |
| `customers.interactions.create` (1) | `{ features: [['customers.interactions.manage'], ['customers.activities.manage'], ['inbox_ops.replies.send']], canReplay }` | **Add** `authorizeReplay` + `canReplay`: `interactions.manage` always passes; `activities.manage` passes for `source === 'adapter:activity'` (`!isTaskInteractionType`) OR author-only own `source === 'inbox_ops'` (`!isTaskInteractionType`, `customers/inbox-actions.ts`); `inbox_ops.replies.send` passes only for author-only own `source === 'inbox_ops'` email (`interactionType === 'email'`, `inbox-actions.ts`); keeps `interactions.ts` |
| `customers.interactions.delete` (1) | `{ features: [['customers.interactions.manage'], ['customers.activities.manage']], canReplay }` | **Add** `authorizeReplay` + `canReplay`: `interactions.manage` always passes; `activities.manage` passes only when live row & snapshots have `source === 'adapter:activity'` & `!isTaskInteractionType` (never relies on `LEGACY_ACTIVITY_WRITE`); keeps `ensureInteractionMutationAccess`/`ensureInteractionRestoreAccess` (`interactions.ts`) |
| `customers.interactions.update` (1) | `{ features: [['customers.interactions.manage'], ['customers.activities.manage'], ['customers.email.compose']], canReplay }` | Same as `delete`, plus `email.compose` (non-API-key) passes only for email's author (`authorUserId === ctx.auth.sub`) across live row & snapshots when `visibility` is the sole field changed between `before` and `after`; keeps `interactions.ts` |
| `customers.activities.{create,update,delete}` (3, deprecated bridge) | `{ features: [['customers.interactions.manage'], ['customers.activities.manage']], canReplay }` | Route-less bridge (`commands/activities.ts`); **reuse** shared `customers.interactions.*` `authorizeReplay` + `canReplay` (`activities.manage` restricted to `source === 'adapter:activity'` & `!isTaskInteractionType`) so the bridge applies the same interaction checks |
| `customers.todos.{create,unlink}` (2, deprecated bridge) | `{ features: ['customers.interactions.manage'] }` | Route-less bridge (`commands/todos.ts`); enforces `customers.interactions.manage` (denying `activities.manage`-only callers on task/todo logs) before delegating to canonical `customers.interactions.*` |
| `customers.labels.create` (1) | `{ features: ['customers.people.manage'], canReplay }` | Matches `api/labels/route.ts`; **add** `authorizeReplay` + `canReplay` enforcing `userId === resolveActorUserId(ctx)` + scope; tenant/org-scoped lookups |
| `customers.labels.{assign,unassign}` (2) | `{ features: [['customers.companies.manage'], ['customers.people.manage']], canReplay }` | **Add** `authorizeReplay` + `canReplay` deriving `CustomerEntity.kind` from live `CustomerEntity` (fail closed), enforcing matching entity-kind feature + label `userId` ownership + scope on `undo` + `redo`; tenant/org-scoped lookups |
| `staff.team-members.create` (1) | `{ features: [['staff.manage_team'], ['staff.leave_requests.send']], canReplay }` | **Add** `authorizeReplay` + `canReplay` requiring `staff.manage_team` OR self-profile (`member.userId === ctx.auth.sub` + self-profile defaults) on `undo` + `redo` |
| `staff.leave-requests.{create,update,delete}` (3) | `{ features: [['staff.leave_requests.manage'], ['staff.leave_requests.send'], ['staff.my_leave_requests.send']], canReplay }` | **Add** `authorizeReplay` + `canReplay` requiring `staff.leave_requests.manage` OR own leave request (`memberId === callerMemberId`) in record's org on `undo` + `redo` |
| `staff.timesheets.time_entries.{create,update,delete,start_timer}` (4) | `{ features: [['staff.timesheets.manage_own'], ['staff.timesheets.manage_all']], canReplay }` | **Add** `authorizeReplay` + `canReplay` requiring `staff.timesheets.manage_all` OR (entry owner `staffMemberId` + `assertEntryProjectAccess`) on `undo` + `redo`; plus `staff.timesheets.rates.view` whenever the replay would write a different `rateOverrideAmount` |
| `staff.timesheets.time_entries.{stop_timer,start_timer_existing}` (2) | `{ features: ['staff.timesheets.manage_own'], canReplay }` | **Add** `authorizeReplay` + `canReplay` enforcing strict owner-only (`staffMemberId` in caller's own `StaffTeamMember` IDs, no `manage_all` exception, matching `timesheets-entries.ts`) on `undo` + `redo` |
| `staff.timesheets.tasks.{create,update,delete,status_change}` (4) | `{ features: ['staff.timesheets.tasks.manage'], canReplay }` | **Add** `authorizeReplay` + `canReplay` enforcing `assertTaskProjectWriteAccess` / `assertProjectAccess` (live task + `before`/`after` `timeProjectId`, fail closed if unresolved) on `undo` + `redo` |
| `staff.timesheets.tags.{assign_task,unassign_task,assign_entry,unassign_entry}` (4) | `{ features: ['staff.timesheets.tasks.manage'], canReplay }` | **Add** `authorizeReplay` + `canReplay` enforcing tenant/org scope + `requireAccessibleTask` (`assign_task`/`unassign_task`) or `requireAccessibleTimeEntry` (project access or personal-entry ownership when `timeProjectId == null`, for `assign_entry`/`unassign_entry`; fail closed if unresolved) on **both** `undo` + `redo` (keeping `assertEntryTagUndoAllowed`) |
| `staff.timesheets.tasks.{claim,release}` (2) | `{ features: ['staff.timesheets.tasks.view'], canReplay }` | **Add** `authorizeReplay` + `canReplay` enforcing `assertProjectAccess` + (unless `staff.timesheets.tasks.manage`: claimed assignee on `claim.undo`, `isActiveProjectAssigner` on `claim.redo`, released/current assignee on `release.{undo,redo}`) |
| `staff.timesheets.task_comments.{create,update,delete}` (3) | `{ features: ['staff.timesheets.tasks.manage'], canReplay }` | **Add** `authorizeReplay` + `canReplay` enforcing project access, `authorKind !== 'customer'`, and authorship (`authorUserId === ctx.auth.sub`) unless `staff.timesheets.manage_all` (matching `timesheets-task-comments.ts`) on `undo` + `redo` |
| **Split `create`/`delete` commands (`selfUndoFeatures`)**: `warranty_claims.claim.create` (`warranty_claims.claim.{create,delete}`), `warranty_claims.claim.create_sales_return` (`['warranty_claims.claim.manage', 'sales.returns.create']` / `['warranty_claims.claim.manage', 'sales.returns.manage']`), `checkout.{link,template}.create` (`checkout.{create,delete}`), `promotions.promotion.create` (`promotions.{create,delete}`), `sales.returns.create` (`sales.returns.create` / `sales.returns.manage`) | `{ selfUndoFeatures: [...<create>], undoFeatures: [...<delete\|manage>], redoFeatures: [...<create>] }` | Own create → `create` feature(s); other's create → `delete` (or `manage` for `sales.returns`) |
| **Strict `undo` (`delete`-required) `create` commands**: `auth.users.create` (`users.ts`, + `canReplay`), `documents.document.create` (`document-crud.ts`), `documents.document.{instantiate,duplicate}` (`documents.ts`, `duplicate.ts`) | `{ undoFeatures: [...<create+delete>], redoFeatures: [...<create>] }` (`instantiate`/`duplicate`: `redoFeatures: ['documents.create', 'documents.edit']`, matching their `POST` routes) | Existing `authorizeReplay` / `undo` unconditionally requires `delete` even for self-undo (`auth.users.create`: `undoFeatures: ['auth.users.delete']`; `documents.document.create`: `['documents.create', 'documents.delete']`; `instantiate`/`duplicate`: `['documents.create', 'documents.edit', 'documents.delete']`) |
| **Split `delete`/`create` commands**: `warranty_claims.claim.delete`, `auth.users.delete` (+ `canReplay`), `checkout.{link,template}.delete`, `promotions.promotion.delete`, `sales.returns.delete` (`undo: sales.returns.create`, `redo: sales.returns.manage`) | `{ undoFeatures: ['<create>'], redoFeatures: ['<delete\|manage>'] }` | Undo of delete restores a record → `create`; redo → `delete` (`documents.document.delete` has `isUndoable: false`, no `undo`) |
| **Split `update` commands**: `warranty_claims.claim.update` (`warranty_claims.claim.manage`), `checkout.{link,template}.update` (`checkout.edit`), `promotions.promotion.update` (`promotions.update`), `documents.document.update` (`documents.edit`) | `{ features: ['<edit\|update\|manage>'] }` | Matches `PUT` route `requireFeatures` |

#### B. Codebase-Verified Per-Command & Per-Module Mapping (All 39 Runtime-Undoable Built-in Modules)

> **Module Inventory (verified at `6854da4e2f5`):** **39** built-in modules have runtime-undoable commands (`isUndoable !== false && typeof undo === 'function'`): **22** in `packages/core/src/modules/` and **17** across other workspace packages + `apps/mercato/src/modules/example` (**40** locations counting the synced `packages/create-app/template/src/modules/example` mirror). `wms_sales` (only `isUndoable: false` `wms.sales-order.re-run-reservation`) and `enterprise/security` (3 `isUndoable: false` sudo commands receiving `{ deny: true }` defense-in-depth) have **0** runtime-undoable commands. Every feature ID below was verified directly against its module's `acl.ts` and source route.

##### B1. Per-Command Table (Multi-Feature & Custom-Route Modules)

| Module | Command ID(s) | Verified `acl.ts` Feature(s) | Source Route |
|---|---|---|---|
| `forms` | `forms.form.{create,rename,archive,restore}`, `forms.form_version.{fork_draft,update_draft,publish,archive}` | `['forms.design']` | `api/route.ts`, `api/[id]/route.ts`, `api/[id]/versions/{fork,[versionId],[versionId]/publish}/route.ts` (`forms.form.restore` & `forms.form_version.archive` are route-less, tracked in `ROUTELESS_COMMAND_INVENTORY`) |
| `forms` | `forms.distribution.{create,update,close}`, `forms.invitation.{create,send,revoke}` | `['forms.distribute']` | `api/[id]/distributions/route.ts`, `api/distributions/[distributionId]/{route,invitations/route,invitations/[invitationId]/route,invitations/[invitationId]/send/route}.ts` |
| `resources` | `resources.{resources,resourceTypes,resource-activities,resource-comments}.{create,update,delete}`, `resources.resourceTags.{assign,unassign}` | `['resources.manage_resources']` | `api/{resources,resource-types,activities,comments}.ts`, `api/resources/tags/{assign,unassign}/route.ts` |
| `availability` | `availability.policies.{create,update,delete}` | `['availability.policies.manage']` | `api/policies/route.ts` |
| `cart` | `cart.lines.{add,remove,bulkAdd}`, `cart.merge` | `['cart.carts.manage']` | Storefront `api/current/{lines,lines/[lineId],lines/bulk,merge}/route.ts` (`requireAuth: false`, X-Cart-Token); backoffice replay gated by `cart.carts.manage` |
| `catalog` | `catalog.category_suggestions.accept` | `['catalog.ai_categorization.use', 'catalog.products.manage']` | `api/category-suggestions/[id]/accept/route.ts` |
| `catalog` | `catalog.category_suggestions.reject` | `['catalog.ai_categorization.use']` | `api/category-suggestions/[id]/reject/route.ts` |
| `catalog` | `catalog.offers.{create,update,delete}` | `['sales.channels.manage']` (declared in `catalog/acl.ts`) | `api/offers/route.ts` |
| `customers` | `customers.deals.reopen` | `['customers.deals.manage', 'sales.reopen']` (`deals.ts`) | `api/deals/reopen/route.ts` |
| `customers` | `customers.interactions.{create,update,delete}` | `[['customers.interactions.manage'], ['customers.activities.manage']]` (+ `['inbox_ops.replies.send']` on `create`, + `['customers.email.compose']` on `update`; **add** `authorizeReplay` + `canReplay`, see §A) | `api/interactions/route.ts`, `api/todos/route.ts`, `api/activities/route.ts`, `api/interactions/[id]/visibility/route.ts` (`update`), `sales/api/order-follow-ups/route.ts` (`create`), non-route `customers/inbox-actions.ts` (`create`) |
| `customers` | `customers.interactions.{complete,cancel}` | `['customers.interactions.manage']` | `api/interactions/{complete,cancel}/route.ts` |
| `customers` | `customers.activities.{create,update,delete}` (deprecated bridge) | `[['customers.interactions.manage'], ['customers.activities.manage']]` (**reuse** interactions `authorizeReplay` + `canReplay`, see §A) | Route-less bridge (`commands/activities.ts`; tracked in `ROUTELESS_COMMAND_INVENTORY`) |
| `customers` | `customers.todos.{create,unlink}` (deprecated bridge) | `['customers.interactions.manage']` (see §A) | Route-less bridge (`commands/todos.ts`; tracked in `ROUTELESS_COMMAND_INVENTORY`) |
| `customer_groups` | `customer_groups.groups.{create,update,delete}` | `['customer_groups.groups.manage']` | `api/customer-groups/crud.ts` |
| `customer_groups` | `customer_groups.groups.reorder` | `['customer_groups.groups.manage']` + `tenantWide: true` (see §A) | `api/customer-groups/reorder/route.ts` |
| `customer_groups` | `customer_group.memberships.{create,update,delete}` | `['customer_groups.memberships.manage']` | `api/customer-groups/memberships/crud.ts` |
| `customer_groups` | `customer_groups.terms.upsert` | `['customer_groups.terms.manage']` | `api/customer-groups/[id]/terms/route.ts` |
| `customer_groups` | `customer_groups.credit_account.update` | `['customer_groups.credit.manage']` | `api/customer-groups/credit-accounts/crud.ts` |
| `customer_groups` | `customer_groups.credit.adjust` | `['customer_groups.credit.adjust']` | `api/customer-groups/credit-accounts/[id]/adjust/route.ts` |
| `documents` | `documents.comment.{create,resolve}` | `['documents.view']` | `api/[id]/comments/route.ts` |
| `documents` | `documents.document.{update,archive,unarchive}`, `documents.folder.{create,update,delete}`, `documents.link.{create,delete}` | `['documents.edit']` | `api/[id]/{route,archive/route,unarchive/route,links/route,links/[linkId]/route}.ts`, `api/folders/route.ts` |
| `documents` | `documents.share.{create,update,delete}` | `['documents.share']` | `api/[id]/shares/route.ts` |
| `documents` | `documents.template.{create,update,delete}` | `['documents.templates.manage']` | `api/templates/route.ts` |
| `ecommerce` | `ecommerce.stores.branding.update` | `['ecommerce.branding.manage']` | `api/stores/[id]/branding/route.ts` |
| `elevenlabs` | `elevenlabs.binding.{create,update,delete}` | `['elevenlabs.bindings.manage']` | `api/bindings/route.ts` |
| `example` | `example.todos.{create,update,delete}`, `example.qa_recovery.create` | `['example.todos.manage']` | `api/todos/route.ts`, `api/command-recovery-fixture/route.ts` (app + `create-app/template`) |
| `ledger` | `ledger.importDefaultChartOfAccounts` | `['ledger.accounts.manage']` | `api/accounts/import-default-chart-of-accounts/route.ts` |
| `phone_calls` | `phone_calls.transcript.record` | `['phone_calls.manage', 'phone_calls.transcript.view']` | Internal post-call recording (`elevenlabs/lib/postCall/finalize.ts`); matches transcript API routes (`api/calls/[id]/transcripts/route.ts`) |
| `product_configurator` | `product_configurator.models.{create,update,delete}` | `['product_configurator.models.manage']` | `api/models/route.ts` |
| `sales` | `sales.quotes.convert_to_order` | `['sales.quotes.manage', 'sales.orders.manage']` (+ conditional `sales.documents.number.edit` on custom-number `redo`, see §A; `documents.ts`) | `api/quotes/convert/route.ts` (public `api/quotes/accept/route.ts` is `requireAuth: false`) |
| `warranty_claims` | `warranty_claims.claim.create_credit_memo` | `['warranty_claims.claim.manage', 'sales.credit_memos.manage']` | `api/credit-memo/route.ts` |
| `warranty_claims` | `warranty_claims.claim.create_replacement_order` | `['warranty_claims.claim.manage', 'sales.orders.manage']` | `api/replacement-order/route.ts` |
| `staff` | `staff.{teams,team-roles,team-member-activities,team-member-addresses,team-member-comments,team-member-job-histories}.{create,update,delete}`, `staff.team-members.{update,delete}`, `staff.team-members.tags.{assign,unassign}` | `['staff.manage_team']` | `api/{teams,team-roles,activities,addresses,comments,job-histories,team-members}.ts`, `api/team-members/tags/{assign,unassign}/route.ts` |
| `staff` | `staff.team-members.create` | `[['staff.manage_team'], ['staff.leave_requests.send']]` (**add** `authorizeReplay` + `canReplay`, see §A) | `api/team-members.ts` (`staff.manage_team`) + `api/team-members/self/route.ts` (`staff.leave_requests.send`) |
| `staff` | `staff.leave-requests.{create,update,delete}` | `[['staff.leave_requests.manage'], ['staff.leave_requests.send'], ['staff.my_leave_requests.send']]` (**add** `authorizeReplay` + `canReplay`, see §A) | `api/leave-requests.ts` |
| `staff` | `staff.leave-requests.{accept,reject}` | `['staff.leave_requests.manage']` | `api/leave-requests/{accept,reject}/route.ts` |
| `staff` | `staff.support.routing_rules.{create,update,delete,create_fallback_project}` | `['staff.timesheets.settings.manage']` | `api/timesheets/support-routing-rules/{route,fallback-project/route}.ts` |
| `staff` | `staff.timesheets.time_entries.{create,update,delete,start_timer}` | `[['staff.timesheets.manage_own'], ['staff.timesheets.manage_all']]` (+ conditional `staff.timesheets.rates.view`; **add** `authorizeReplay` + `canReplay`, see §A) | `api/timesheets/time-entries/{route,start-timer/route}.ts` |
| `staff` | `staff.timesheets.time_entries.{stop_timer,start_timer_existing}` | `['staff.timesheets.manage_own']` (**add** strict owner-only `authorizeReplay` + `canReplay`, see §A) | `api/timesheets/time-entries/[id]/{timer-stop,timer-start}/route.ts` |
| `staff` | `staff.timesheets.time_projects.{create,update,delete,change_currency}`, `staff.timesheets.time_project_members.{assign,update,unassign}`, `staff.timesheets.task_statuses.{create,update,delete,reorder}` | `['staff.timesheets.projects.manage']` | `api/timesheets/{time-projects/route,time-projects/[id]/change-currency/route,time-projects/[id]/employees/route,task-statuses/route}.ts` (`task_statuses.reorder` is route-less, tracked in `ROUTELESS_COMMAND_INVENTORY`) |
| `staff` | `staff.timesheets.tags.{create,update,delete}` | `['staff.timesheets.tasks.manage']` | `api/timesheets/tags/route.ts` |
| `staff` | `staff.timesheets.tasks.{create,update,delete,status_change}`, `staff.timesheets.tags.{assign_task,unassign_task,assign_entry,unassign_entry}` | `['staff.timesheets.tasks.manage']` (**add** project/entry-access `authorizeReplay` + `canReplay`, see §A) | `api/timesheets/{tasks/route,tasks/[id]/status/route,tags/task-assignments/route,tags/entry-assignments/route}.ts` |
| `staff` | `staff.timesheets.task_comments.{create,update,delete}` | `['staff.timesheets.tasks.manage']` (**add** `authorizeReplay` + `canReplay`, see §A) | `api/timesheets/tasks/[id]/comments/route.ts` |
| `staff` | `staff.timesheets.tasks.{claim,release}` | `['staff.timesheets.tasks.view']` (**add** `authorizeReplay` + `canReplay`, see §A) | `api/timesheets/tasks/[id]/{claim,release}/route.ts` |
| `staff` | `staff.timesheets.reports.{create,update,delete}` | `['staff.timesheets.reports.manage']` | `api/timesheets/reports/route.ts` |

*(Note: `forms.submission.{start,submit,reopen,assign_actor,revoke_actor}` declare `isUndoable: true` with neither `undo()` nor `redo()`, so both `CommandBus.isUndoable` and the AST coverage predicate `isUndoable !== false && (hasUndo || hasRedo)` skip them.)*

##### B2. Remaining Uniform Built-in Modules

Every remaining runtime-undoable command declares declarative `features` matching its route `metadata.<METHOD>.requireFeatures` and composes with any existing `authorizeReplay` or post-claim `undo`/`execute` checks:
- **`packages/core` (remaining of 22 undoable modules; special-case & B1 modules above)**: `auth` (`roles.*` & `users.{create,update,delete}` in §A), `business_rules` (`writeHandlers` → `business_rules.manage` / `business_rules.manage_sets`, + `canReplay`), `catalog` (`catalog.{products,services,pricing,settings,categories,variants}.manage`; `category_suggestions.*` & `offers.*` in §B1; `priceKinds.*` in §A), `currencies` (`currencies.manage`, `currencies.rates.manage`), `customers` (`customers.{companies,people,deals,activities,pipelines,roles,settings}.manage` — existing post-claim checks in `deals.ts` (`ensureReopenAccess`) remain intact; `interactions.{create,update,delete}`, `activities.{create,update,delete}`, `todos.{create,unlink}`, `labels.*` & `dealStatusVocabulary` in §A; `interactions.{complete,cancel}` & `deals.reopen` in §B1), `dictionaries` (`dictionaries.entries.{create,update,delete}` via parameterized `dictionaries/commands/factory.ts` + `dictionaries/commands/entry-operations.ts` `reorder`/`set_default` → `dictionaries.manage`), `eudr` (`eudr.{mappings,submissions,statements,plots,risk}.manage`), `sales` (`sales.{orders,quotes,invoices,credit_memos,payments,returns,shipments,channels,settings}.manage` — `sales.channels.manage` is declared in `catalog/acl.ts`; `sales/commands/settings.ts` is the sole existing `authorizeReplay`, `statuses.ts` passes `['sales.settings.manage']` to `dictionaries/commands/factory.ts`; `sales.documents.number.edit` on `{orders,quotes,invoices,credit_memos}.{update,create}` & `quotes.convert_to_order`, `notes.*`, `document-addresses.*`, `returns.{create,delete}` in §A; `quotes.convert_to_order` in §B1), `translations` (`translations.manage`), `warranty_claims` (`warranty_claims.claim.{create,manage,delete}`, `warranty_claims.receiving.manage`; `claim.create_sales_return` in §A; `claim.{create_credit_memo,create_replacement_order}` in §B1), `wms` (`withRequiredFeatures` factory → `wms.manage_{asn,warehouses,zones,locations,inventory,putaway,reservations}`).
- **Other workspace packages & app (remaining of 17 undoable modules + template mirror; special-case & B1 modules above)**: `checkout` (`checkout.{create,edit,delete}` in §A), `documents` (base features in §A/§B1; per-document capability/owner/folder checks stay inside `withAtomicFlush` in `undo`/`execute` at `document-crud.ts`, `shares.ts`, `folders.ts`, `lifecycle.ts`, `comments.ts`, `links.ts`, `documents.ts`, `duplicate.ts`; declarative `replayAuthorization` adds pre-claim module-feature enforcement and UI hiding when module features are revoked, while per-document share/folder revocation for a caller who still holds the module feature remains enforced post-claim with `403` on submit — optional per-document `canReplay` via `documents/commands/shared.ts` is tracked as follow-up), `promotions` (`promotions.{create,update,delete}` in §A; `promotions.code.*` → `promotions.codes.manage`; `usage.*` has no undoable commands).

*Every feature string above is verified against the workspace `acl.ts` files and enforced mechanically by the CI guard test in Phase 3.*

### Commands & Events

- No new command IDs, event IDs, or cross-module subscriptions are introduced.

---

## Data Models

**No database schema changes or migrations are required.**

- `action_logs` (`packages/core/src/modules/audit_logs/data/entities.ts`) is unchanged.
- Live replay authorization policy is read from the registered `CommandHandler` via `commandRegistry.load(log.commandId)`, so all pre-deploy `action_logs` rows are protected immediately on deploy.
- No new PII or encrypted fields (`encryption.ts`, `privacy.ts`, `data-exit.ts` unchanged).

---

## API Contracts

No URL paths, HTTP methods, or request schemas change (`BACKWARD_COMPATIBILITY.md` §7 compliant).

### `GET /api/audit_logs/audit-logs/actions`
- **File**: `packages/core/src/modules/audit_logs/api/audit-logs/actions/route.ts`
- **Additive response fields** on `auditActionItemSchema`:
  - `canUndo?: boolean` — `true` iff the entry is the **latest undoable** (`executionState === 'done' && Boolean(undoToken) && !strippedAt`) entry for its `(resourceKind, resourceId)` key in the response (matching `AuditLogsActions.tsx` and covering `VersionHistoryPanel.tsx`) AND the caller passes audit-log scope checks (`audit_logs.undo_{self,tenant}`, actor/tenant/org, tenant-wide unrestricted / I1 / I2 / unified `includeDeletedOrganization` rule) AND the target command's `replayAuthorization` (plus optional `canReplay` when defined). Non-latest, stripped, or non-`'done'` entries immediately receive `canUndo: false` with **0 DB queries**.
  - `canRedo?: boolean` — `true` iff the entry is the **latest undone** (`executionState === 'undone' && !strippedAt`) entry for its `(resourceKind, resourceId)` key in the response, where "latest" means the highest `updatedAt` (not list order), the same ordering the UI uses (covering `AuditLogsActions.tsx` and `VersionHistoryPanel.tsx`) AND the caller passes audit-log scope checks (`audit_logs.redo_{self,tenant}`, actor/tenant/org, tenant-wide unrestricted / I1 / I2 / unified `includeDeletedOrganization` rule) AND the target command's `replayAuthorization` for `operation: 'redo'` (plus optional `canReplay` when defined). Non-latest or non-`'undone'` entries immediately receive `canRedo: false` with **0 DB queries**.
- **Evaluation, performance bounds & safety rules (I3, I4; `.ai/lessons/request-path-work-runs-per-call.md`)**:
  - **Raw entries after redaction filter**: evaluate `canUndo`/`canRedo` ONLY for entry IDs that **survived** `redactActionLogEntries` (`redactedItems`), reading the corresponding **raw** `ActionLog` entity from `list.items` by `id` so filtered entries are never evaluated/leaked while `resolveScope` and `canReplay` can inspect unredacted `commandPayload`/`snapshotBefore`/`snapshotAfter` (raw fields are never emitted in the JSON response).
  - **Single `container`/`em` & bounded SQL statements**: reuse the route's single `container` and `em` (zero `createRequestContainer()` or `em.fork()` calls inside loops). Memoize RBAC feature/ACL/`resolveFeatureOrganizationAccess` results per request keyed by `(tenantId, organizationId, featureSetKey, tenantWide)`. Expected statement count: **O(distinct feature sets)** (~2–5 SQL queries per request regardless of `limit` up to 1000 / `pageSize` up to 200) for pure declarative commands, plus **at most 1 batched-by-entity-type or single-PK lookup per distinct candidate resource** for `resolveScope` / `canReplay` commands (zero queries for older/superseded/stripped rows; verified via ORM query count assertion in tests).
  - **Never invoke `handler.authorizeReplay` from the list route**: existing hooks may require `ctx.transactionalEm` (`auth/commands/{users,roles}.ts`, `configs/commands/dateLocale.ts`), acquire `LockMode.PESSIMISTIC_WRITE` (`dateLocale.ts`), throw `409` on stale snapshots, or mutate module state (`catalog/commands/products.ts`). Instead, invoke ONLY declarative `replayAuthorization` + optional side-effect-free `canReplay` (implemented on `auth.users.{create,update,delete}`, `auth.roles.{create,update,delete}`, `directory.organizations.{create,update,delete}`, `planner.availability.*`, `messages.*`, `communication_channels.*`, `calendar_sync.*`, `devices.*`, `sales.{orders,quotes,invoices,credit_memos}.{update,create}`, `sales.quotes.convert_to_order`, `sales.{notes,document-addresses}.*`, `customers.{interactions.{create,update,delete},activities.{create,update,delete},labels.*}`, `staff.{team-members.create,leave-requests.*,timesheets.time_entries.*,timesheets.tasks.{create,update,delete,status_change,claim,release},timesheets.tags.{assign_task,unassign_task,assign_entry,unassign_entry},timesheets.task_comments.*}`, `business_rules.*`, `scheduler.jobs.*`, `ai_assistant.mcp_tool_policy.save`, and `agent_orchestrator.{autoApprovalPolicy,otelExportSettings,webSearchSettings,traceCapturePolicy}.update` + `agent_orchestrator.pricing.overrides.{create,retire}`; `{ custom: true }` commands lacking `canReplay` evaluate to `false`). *Documented UI nuance (`documents`)*: `GET /actions` hides Undo/Redo immediately when module-level `documents.*` features are revoked, whereas per-document share/folder revocation for a caller who still holds the module feature is rejected with `403` inside `undo`/`execute` (optional per-document `canReplay` via `documents/commands/shared.ts` tracked as follow-up).
  - **Fail-closed error handling**: wrap per-candidate evaluation in `try/catch`; any thrown error resolves to `false` (never failing the `GET` response), and unexpected non-`CrudHttpError` errors are reported via `reportError` + structured warn log.
- Backward-compatible: existing clients ignoring `canUndo`/`canRedo` are unaffected.

### `POST /api/audit_logs/audit-logs/actions/undo` & `POST /api/audit_logs/audit-logs/actions/redo`
- **Files**: `packages/core/src/modules/audit_logs/api/audit-logs/actions/{undo,redo}/route.ts`
- **Route metadata**: unchanged (`audit_logs.undo_self` / `audit_logs.redo_self`).
- **Behavior**:
  - Returns `403` (`{ "error": "Forbidden" }`, localized via `translateCrudErrorBody`) when the caller lacks the target command's `replayAuthorization` features / `isSuperAdmin` / `tenantWide` unrestricted access, when `policy.deny === true`, or when an undoable command lacks `replayAuthorization` (fail-closed).
  - Returns `400` (`audit_logs.error.undo_token_unavailable` / `Redo target not available`) when the target is tenant-wide (`organization_id = null` or `tenantWide: true`) and the caller lacks tenant-wide unrestricted audit-log replay access.
  - Refine existing OpenAPI `403` descriptions (`undo/route.ts`, `redo/route.ts`).

---

## Internationalization (i18n)

- Reuses existing `api.errors.forbidden` / `Forbidden` translation via `CrudHttpError` + `translateCrudErrorBody` and `audit_logs.error.undo_token_unavailable`.
- No new user-facing copy or locale keys are required.

---

## UI/UX

- **Version History panel (`packages/ui/src/backend/version-history/types.ts`, `VersionHistoryPanel.tsx`)**:
  - Add additive optional `canUndo?: boolean` and `canRedo?: boolean` to `VersionHistoryEntry`.
  - Hide the Undo button when `entry.canUndo === false` and hide the Redo button when `entry.canRedo === false` (composing with existing `canUndoRedo` prop, `canUndoEntry`/`canRedoEntry`, and `latestUndoableId`/`latestUndoneId` — never shifting the Undo button to an older entry when the latest entry is unauthorized).
- **Audit Logs Actions table (`packages/core/src/modules/audit_logs/components/AuditLogsActions.tsx`)**:
  - Add additive optional `canUndo?: boolean` and `canRedo?: boolean` to `ActionLogItem` and require `item.canUndo !== false` in `canUndoItem` and `item.canRedo !== false` in `showRedo` (covering both row actions and header undo button).
- **Out of scope:** `packages/ui/src/backend/operations/LastOperationBanner.tsx` keeps gating its Undo button on `audit_logs.undo_self` only and does not consume `canUndo`; an unauthorized click is still rejected by the server with `403`.
- No new pages, primitives, DS tokens, or `apps/mercato/src/app/**` changes.

---

## Migration & Backward Compatibility

### Contract Surface Analysis (`BACKWARD_COMPATIBILITY.md`)

1. **`CommandHandler` (`packages/shared/src/lib/commands/types.ts`, §2 STABLE):** Adding `replayAuthorization?: CommandReplayAuthorization` and new exported types is strictly additive and source-compatible.
2. **`auditActionItemSchema` & `VersionHistoryEntry` (§2 / §7):** Adding optional `canUndo?: boolean` and `canRedo?: boolean` is strictly additive.
3. **`actorSubject.ts` (`packages/core/src/modules/audit_logs/lib/actorSubject.ts`, §4):** Moving implementation to `@open-mercato/shared/lib/commands/actor-subject.ts` with a full re-export at `packages/core/src/modules/audit_logs/lib/actorSubject.ts` annotated with `@deprecated Import from '@open-mercato/shared/lib/commands/actor-subject' instead (earliest-removal=0.14.0)` (repository currently at `0.12.0`) preserves 100% backward compatibility and satisfies `BACKWARD_COMPATIBILITY.md` §4.
4. **Emergency Security Exception — Fail-Closed Replay & Tenant-Wide (`organization_id = null`) Tightening (§2/§3):**
   - *Surfaces covered (both listed in the exception record `surface` frontmatter)*:
     1. `CommandBus.undo()` / `CommandBus.execute(..., { redoLogEntry })` implicit allow-when-unannotated replay behavior.
     2. `isAuditReplayOrganizationAllowed` / `authorizeAuditReplayWithEntityManager` (`packages/core/src/modules/audit_logs/lib/replayAuthorization.ts`) tenant-wide access requirement for `organization_id = null` / tenant-wide rows (explicitly superseding `.ai/specs/2026-11-06-issue7370-descendant-replay-authorization.md`).
   - *Qualifying argument*: the implicit allow is itself the problem being fixed (`#10694`, `#13937`). A fail-open bridge, flag, or toggle would keep undo/redo without the command's permission available for the whole deprecation window.
   - *Minimal removal & who loses replay*: only implicit fail-open replay of unannotated undoable commands and organization-restricted replay of tenant-wide (including `auth.roles.*` and `tenantWide: true` settings) / non-exempt `organization_id = null` records are removed. `execute()`, non-undoable commands, `systemActor: true && !ctx.auth` invocations, annotated commands (including `employee` self-undo of own `adapter:activity` interactions, own `inbox_ops` interactions via `customers.activities.manage` / `inbox_ops.replies.send`, and own email visibility changes), unrestricted tenant admins with a selected organization (`#2398`), soft-deleted and out-of-selection `directory.organizations.*` replay (for unrestricted callers and in-scope org-restricted managers, preserving `TC-UNDO-001-organizations.spec.ts`), tenant-less global superadmins on `tenantId = null, organizationId = null` global rows (I1), and org-restricted owners self-replaying their own `organization_id = null` personal calendar channels (I2) continue working. *Note on custom non-default roles via indirect dispatchers*: custom roles lacking the underlying target command's feature (e.g. holding `customers.email.compose` or `communication_channels.manage` without `messages.compose` via `sendAsUser`, or split-permission custom roles triggering cross-command inbox actions such as `customers/inbox-actions.ts` `create_contact` → `customers.companies.create`, `sales/inbox-actions.ts` `create_order` → `sales.quotes.create`, or `catalog/inbox-actions.ts` `create_product` → `catalog.{variants,prices}.create`) lose self-undo of the underlying command; default `superadmin`/`admin`/`employee` roles are unaffected (documented in the upgrade note).
5. **Required Release Artifacts (shipped in the single implementation PR):**
   - `upgrade-notes/unreleased/2026-12-26-audit-replay-authorization.md` (documents both breaking security tightenings: (a) 1-line `replayAuthorization` migration for third-party undoable commands, and (b) who loses replay under the stricter `organization_id = null` / tenant-wide rule — users without unrestricted tenant-wide access on tenant-wide/null-org logs — vs who retains it).
   - `upgrade-notes/security-exceptions/2026-12-26-audit-replay-fail-closed.md` (YAML frontmatter `surface` covering **both** `CommandBus` missing-policy fail-closed and `replayAuthorization.ts` `organization_id = null` / tenant-wide tightening, `classification`, `spec`, `waiver_by`, `pr` per `BACKWARD_COMPATIBILITY.md`).
   - Named core-team member sign-off + `security` PR label per `BACKWARD_COMPATIBILITY.md`.
6. **Zero DB migration / zero downtime:** Old `action_logs` rows immediately inherit live `CommandHandler.replayAuthorization` policies on deploy.

---

## Implementation Plan

> **Delivery Structure**: Everything ships in **one regular public PR on `main`** (superseding PR `#10806`, with credit to its author). Phases below are ordered commits inside that single PR so each commit keeps undo working and passes tests, while **fail-closed `403` is active the moment `enforceReplayAuthorization` is wired into `CommandBus` (zero temporary allow-when-undeclared mode, flag, or toggle)**. Before annotating, the undoable-command inventory was compared with every dispatcher: HTTP routes, in-command permission checks, and non-route dispatchers (`inbox-actions.ts`, `send-as-user.ts`, workers).

### Phase 1: Contracts, `#13937` / Target-Dependent / Tenant-Wide Policies & Factory Wrappers
- **Depends on:** None (base `origin/main` `6854da4e2f5`; rebase before coding).
- **Tasks:**
  1. Add `CommandReplayAuthorization` types (including `personalNullOrgSelfReplay`, `recordedParentOrganizationId`, and optional `canReplay`) (`packages/shared/src/lib/commands/types.ts`, `index.ts`) and shared `actor-subject.ts` (re-exported with `@deprecated` `earliest-removal=0.14.0` from `audit_logs/lib/actorSubject.ts`).
  2. Implement pure evaluator `packages/shared/src/lib/commands/replay-authorization.ts` (not yet wired into `CommandBus` so unannotated modules in Phase 2 remain unbroken at this commit) + unit tests covering fail-closed, `features`, OR-of-ANDs, `selfUndoFeatures` vs `undoFeatures`, `requireSuperAdmin` (with and without features), tenant-less global superadmin on `tenantId = null, organizationId = null` rows (I1), `tenantWide` denial without unrestricted access, `personalNullOrgSelfReplay` (I2), `includeDeletedOrganization` / `recordedParentOrganizationId`, `resolveScope`, `canReplay`, `{ deny: true }`, `{ custom: true }`, `api_key:`, and `systemActor: true && !ctx.auth`.
  3. Apply all Special-Case, `#14221`, Tenant-Wide (incl. `auth.roles.*`, `customers.settings.save_deal_status_vocabulary` `customers.deals.manage`, and `customer_groups.groups.reorder`), `#13937`, `devices`, `directory` (incl. `directory/utils/organizationScope.ts` `isDeletedOrganizationTargetInScope` and `organizations.ts` `recordedParentOrganizationId` + `canReplay`), `sales.{documents,notes,document-addresses}` (incl. `sales.documents.number.edit` `authorizeReplay` + `canReplay`), `customers.{interactions.{create,update,delete},activities.{create,update,delete},todos.{create,unlink},labels}` (incl. `inbox_ops` self-undo on `create`), `staff.{team-members.create,leave-requests,timesheets-entries,timesheets-tasks,timesheets-tags,timesheets-task-assignment,timesheets-task-comments}`, `catalog/products`, `planner`, `auth.users.{create,update,delete}` (`canReplay`), `ledger_dimensions`, `wms/featureGuard.ts`, `dictionaries/commands/factory.ts`, and `business_rules/shared.ts` command updates defined in Architecture. (In Phases 1–2, test `authorizeReplay` hooks and pure `evaluateCommandReplayAuthorization` directly; bus-enforced `403` tests for declarative-only policies land in Phase 3.1 once `CommandBus` enforcement is wired.)
- **Exit gate:** `yarn workspace @open-mercato/shared test -- src/lib/commands/__tests__/replay-authorization.test.ts` and targeted unit tests for `devices`, `feature_toggles`, `scheduler`, `content`, `calendar-sync`, `messages`, `communication_channels`, `directory`, `configs`, `branding_profiles`, `customer_groups`, `sales`, `customers`, `staff`, `dictionaries`, `planner`, `wms`, `business_rules`.

### Phase 2: Annotate All Remaining Built-in Undoable Commands & Templates/Docs
- **Depends on:** Phase 1.
- **Tasks:**
  1. Annotate all remaining built-in undoable commands across all workspace packages and `apps/mercato/src/modules/example` (applying `selfUndoFeatures`/`undoFeatures`/`redoFeatures` on split `create`/`delete` commands and strict `undoFeatures` on `auth.users.create` and `documents.document.{create,instantiate,duplicate}` per §A/§B1/§B2, plus `replayAuthorization: { features: ['example.todos.manage'] }` on `apps/mercato/src/modules/example/api/command-recovery-fixture/route.ts`). Inventory entities using `recordAccess` on undoable routes for the follow-up.
  2. Mirror `apps/mercato/src/modules/example/commands/todos.ts` and `apps/mercato/src/modules/example/api/command-recovery-fixture/route.ts` into `packages/create-app/template/src/modules/example/` (`yarn template:sync:fix` per `packages/create-app/AGENTS.md`), update `packages/create-app/agentic/shared/ai/skills/om-module-scaffold/references/business-one-shot-blueprints.md`, and document `replayAuthorization` in `apps/docs/docs/framework/api/api-development-guide.mdx`. (Note companion coordination in `external/official-modules/` as a separate submodule PR — never `git add external/official-modules`.)
  3. Update `packages/ledger/src/modules/ledger_dimensions/__integration__/TC-JELD-001-set-undo-isolation.spec.ts` so `execute()` stays authenticated while the restore undo test passes `{ ...ctx, systemActor: true, auth: null }` (passes both before and after Phase 3; the authenticated/superadmin `403` assertion is added in Phase 3.1 once `CommandBus` enforcement is wired, keeping every commit green).
- **Exit gate:** `yarn build:packages` + `yarn template:sync` + targeted Jest tests for touched packages (`warranty_claims`, `sales`, `customers`, `catalog`, `promotions`, `checkout`, `documents`).

### Phase 3: Wire Fail-Closed `CommandBus`, `replayAuthorization.ts`, Version History UI, CI Guard & Release Artifacts
- **Depends on:** Phase 2 (all built-in undoable commands annotated).
- **Tasks:**
  1. Wire fail-closed `enforceReplayAuthorization()` into `CommandBus` (`command-bus.ts`: atomic undo/redo after interceptors, safe recovery, legacy undo/redo before `handler.authorizeReplay`) — active immediately with zero allow-when-undeclared mode/flag/toggle. Update existing unit tests in `packages/shared` (and any unit tests calling `commandBus.undo` with mock containers lacking `rbacService`/`auth`), add the authenticated/superadmin `403` assertion (rows unchanged) to `TC-JELD-001-set-undo-isolation.spec.ts`, add bus-level `403` tests for `directory.tenants.{create,delete}` and split `create`/`delete` (`warranty_claims.claim.create`), and add a test for the AI price rollback caller (`catalog/ai-tools/mutation-pack.ts`).
  2. Harden `packages/core/src/modules/audit_logs/lib/replayAuthorization.ts` and `undo/route.ts` / `redo/route.ts` (including handler lookup + `resolveScope` wiring per N2, unified `includeDeletedOrganization` / `recordedParentOrganizationId` + `isDeletedOrganizationTargetInScope` rule for `directory.organizations.*`, tenant-less global superadmin I1, and personal null-org calendar channel self-replay I2); update `replayAuthorization.test.ts` (covering tenant-wide access, `#2398`, I1, I2, and all 4 `directory.organizations.*` deleted/out-of-selection cases).
  3. Add server-computed `canUndo`/`canRedo` to `GET /api/audit_logs/audit-logs/actions` (`actions/route.ts` — candidate-only latest-per-resource, raw entries for post-redaction IDs, per-request ACL memoization, `canReplay` without invoking `authorizeReplay`, fail-closed `false` on error, plus SQL statement-count test) and hide unauthorized Undo/Redo buttons in `packages/ui/src/backend/version-history/{types.ts,VersionHistoryPanel.tsx}` and `packages/core/src/modules/audit_logs/components/AuditLogsActions.tsx` + unit tests (`packages/ui/src/backend/__tests__/VersionHistoryPanel.test.tsx`).
  4. Create TypeScript-AST CI guard `packages/core/src/__tests__/command-replay-authorization-coverage.test.ts` (scanning all `packages/` and `apps/mercato/src/` via `import ts from 'typescript-js'`, matching `declared-feature-guards.test.ts` and `read-scope-constructors.test.ts` since `typescript` 7.0.2 has no JS compiler API, with allowlists asserted via `scripts/lib/guard-allowlist.cjs` and avoiding `packages/core/jest.config.cjs` cross-package `moduleNameMapper` gaps):
     - **Coverage (`COVERAGE_CEILING = 0`)**: every undo/redo-capable `registerCommand(...)` (`isUndoable !== false && (hasUndo || hasRedo)` — **deliberately wider** than `CommandBus.isUndoable` at `command-bus.ts` which checks `typeof handler.undo === 'function'`, so redo-only handlers like `directory.tenants.create` are covered while `forms.submission.*` with neither `undo` nor `redo` are skipped; non-literal-`false` `isUndoable` variables like `command-recovery-fixture/route.ts` are treated as undoable) and factory-built command (`withRequiredFeatures`, `writeHandlers`, `dictionaries/commands/factory.ts`) declares a valid non-empty `replayAuthorization` (rejecting blank strings; verifying `authorizeReplay` exists when `{ custom: true }`). Pair with unit tests in `wms`, `business_rules`, and `dictionaries` asserting their factories stamp `replayAuthorization` (and that `sales/commands/statuses.ts` receives `sales.settings.manage`, not `dictionaries.manage`).
     - **ACL feature existence (`ACL_CEILING = 0`)**: every feature string referenced in any `replayAuthorization` exists in a module `acl.ts` across the workspace.
     - **Two-way `makeCrudRoute ↔ CommandHandler` parity (`PARITY_ALLOWLIST_CEILING = 14` in `core`, `0` outside `core`)**:
       - *Not overly strict*: `PUT` (`update`) `undo`/`redo` accept `metadata.PUT.requireFeatures`; `POST` (`create`) `redo` accepts `metadata.POST.requireFeatures` (and when `DELETE` differs from `POST`, `selfUndoFeatures` accepts `POST` and `undoFeatures` accepts `DELETE` — except strict-delete `create` commands in §A; when `DELETE` is absent/identical, `undo` accepts `POST`); `DELETE` (`delete`) `redo` accepts `DELETE` and `undo` accepts `POST` (if present, else `DELETE`). Stricter `requireSuperAdmin: true` passes automatically.
       - *Not overly permissive (rejects weaker OR alternatives)*: every accepted feature set in `replayAuthorization` MUST be a superset of (satisfy) the route's required feature set for that operation, **rejecting** any extra weaker OR alternative unless the command appears in an explicit, bounded **`MULTI_ROUTE_OR_ALLOWLIST`** whose entries are verified to declare an `authorizeReplay` hook enforcing the narrower per-record rule (`devices.user_devices.{register,update,deactivate}`, `customers.interactions.{create,update,delete}` — incl. `customers/inbox-actions.ts` `log_activity`/`draft_reply` on `create` — `customers.activities.{create,update,delete}`, `staff.team-members.create`, `staff.leave-requests.{create,update,delete}`, `staff.timesheets.time_entries.{create,update,delete,start_timer}`, `sales.notes.{create,update,delete}`, `sales.document-addresses.{create,update,delete}`, `customers.labels.{assign,unassign}`).
       - *Multi-route custom-route & route-less command inventories*:
         - **`CUSTOM_ROUTE_SOURCE_INVENTORY`**: every custom (non-`makeCrudRoute`) route or non-route dispatcher (`inbox-actions.ts`, `sendAsUser`, workers) dispatching an undoable command — including commands that ALSO have a `makeCrudRoute`, such as `customers.interactions.{create,update,delete}` (routes + `customers/inbox-actions.ts`) and `messages.messages.compose` (`messages/api/route.ts` + `communication_channels/lib/send-as-user.ts` via `customers/api/people/[id]/emails/route.ts` and `communication_channels/api/post/send-as-user/route.ts`) — MUST appear in a checked-in `commandId → readonly string[]` map (`sourcePath[]`, with optional HTTP method / dispatcher disambiguation). The guard parses each listed route's static `metadata.<METHOD>.requireFeatures` and compares it against the command's `replayAuthorization` under the same two-way parity + `MULTI_ROUTE_OR_ALLOWLIST` rules (exempting explicitly tagged public/storefront/portal `requireAuth: false` routes such as `cart`, `sales/api/quotes/accept/route.ts`, and `warranty_claims/api/portal/claims/**`, and explicitly tagged indirect dispatchers such as `sendAsUser` whose stricter underlying command feature is documented in the upgrade note).
         - **`ROUTELESS_COMMAND_INVENTORY`**: every undoable command with no in-repo HTTP route dispatcher (deprecated bridges and internal/backend-only commands — currently 10 commands: `customers.activities.{create,update,delete}`, `customers.todos.{create,unlink}`, `forms.form.restore`, `forms.form_version.archive`, `staff.timesheets.task_statuses.reorder`, `phone_calls.transcript.record`, `ledger_dimensions.dimensions.set`) MUST be explicitly listed with its expected `replayAuthorization` (and `requiresAuthorizeReplay: true` for bridge handlers like `customers.activities.*` that invoke another handler's `.undo()`/`.redo()` directly via `commandRegistry.get(...)`). Any new undoable command with neither a `makeCrudRoute` nor a `CUSTOM_ROUTE_SOURCE_INVENTORY` entry fails CI until classified.
       - **Enumerated `core` `makeCrudRoute` parity allowlist (14 entries, N1)**: 12 dynamic-auth `makeCrudRoute` commands whose route metadata sets `{ requireAuth: true }` without static `requireFeatures` (`planner.availability.{create,update,delete}` via `planner/api/availability.ts`; `sales.document-addresses.{create,update,delete}` via `sales/api/document-addresses/route.ts`; `sales.notes.{create,update,delete}` via `sales/api/notes/route.ts`; `staff.leave-requests.{create,update,delete}` via `staff/api/leave-requests.ts`), plus `auth.users.update` (`{ custom: true }` for self-profile vs `auth/api/users/route.ts` `PUT: ['auth.users.edit']`) and `sales/api/order-follow-ups/route.ts` → `customers.interactions.create` (route adds read features beyond `customers/api/interactions/route.ts`).
     - **Repo-wide registration (same commit that creates the guard)**: add `src/__tests__/command-replay-authorization-coverage.test.ts` with its `scans` description to the `@open-mercato/core` group of `REPO_WIDE_GUARDS` in `scripts/repo-wide-guards.mjs` (as `read-scope-constructors.test.ts` and `declared-feature-guards.test.ts` already are; see `.ai/lessons/repository-source-tests-must-register-as-cross-package-guards.md`). Without it, `scripts/__tests__/repo-wide-guards.test.mjs` fails and PRs touching only another package can skip the guard.
  5. Add `upgrade-notes/unreleased/2026-12-26-audit-replay-authorization.md` and `upgrade-notes/security-exceptions/2026-12-26-audit-replay-fail-closed.md` (covering both missing-policy fail-closed and `organization_id = null` / tenant-wide tightening).
- **Exit gate:** `yarn workspace @open-mercato/core test -- src/__tests__/command-replay-authorization-coverage.test.ts src/modules/audit_logs/ src/modules/directory/` + `yarn workspace @open-mercato/shared test -- src/lib/commands/` + `yarn workspace @open-mercato/ui test` + Playwright regression `packages/core/src/modules/directory/__integration__/TC-UNDO-001-organizations.spec.ts` + `yarn test:repo-wide-guards` + `node --test scripts/__tests__/repo-wide-guards.test.mjs`.

### Phase 4: Integration Tests & Validation Gate
- **Depends on:** Phase 3.
- **Tasks:**
  1. Create self-contained Playwright suite `packages/core/src/modules/audit_logs/__integration__/TC-AUDIT-REPLAY-AUTH.spec.ts` (using `@open-mercato/core/helpers/integration/*` fixtures with `finally` cleanup) covering all end-to-end scenarios in the Acceptance Matrix below.
  2. Run `TC-AUDIT-REPLAY-AUTH.spec.ts`, `TC-JELD-001-set-undo-isolation.spec.ts`, `TC-EXAMPLE-12999-command-recovery.spec.ts`, and existing regression suites (`TC-FT-016-operator-undo-redo-auth.spec.ts`, `TC-SCHED-015-operator-undo-redo-auth.spec.ts`, `TC-CONTENT-009-operator-undo-redo-auth.spec.ts`, `directory/__integration__/TC-UNDO-001-organizations.spec.ts`, `feature_toggles/__integration__/TC-UNDO-001-{global,global-create-soft-delete,overrides,override-redo-identity}.spec.ts`, `resources/__integration__/TC-UNDO-001-{resources,resource-types,activities,comments,tags}.spec.ts`, `TC-BR-11202.spec.ts`, `TC-CGRP-041-{order-credit-lifecycle,write-audit}.spec.ts`, `TC-WMS-13929-target-org-permission.spec.ts`).
  3. Run validation gates (`yarn generate`, `yarn build:packages`, `yarn typecheck`, `yarn lint`, targeted Jest tests, `yarn test:repo-wide-guards`, `node --test scripts/__tests__/repo-wide-guards.test.mjs`, `yarn build:app`).
- **Exit gate:** All unit, coverage/parity/ACL-existence, repo-wide guard, Playwright integration, typecheck, lint, and build checks pass.

### File Manifest

| File | Action | Purpose |
|------|--------|---------|
| `packages/shared/src/lib/commands/types.ts` & `index.ts` | Modify | Add & export `CommandReplayAuthorization` types and `CommandHandler.replayAuthorization?` |
| `packages/shared/src/lib/commands/actor-subject.ts` | Create | Shared canonical actor-subject helpers (`actionLogBelongsToAuth`, etc.) |
| `packages/shared/src/lib/commands/replay-authorization.ts` | Create | Shared fail-closed replay-authorization evaluator (used by `CommandBus` & `audit_logs` list route) |
| `packages/shared/src/lib/commands/command-bus.ts` | Modify | Wire `enforceReplayAuthorization()` into atomic, safe-recovery, and legacy undo/redo paths |
| `packages/core/src/modules/audit_logs/lib/actorSubject.ts` | Modify | Re-export canonical subject helpers from `@open-mercato/shared` with `@deprecated` (`earliest-removal=0.14.0`) |
| `packages/core/src/modules/audit_logs/lib/replayAuthorization.ts` | Modify | Enforce tenant-wide `resolveFeatureOrganizationAccessWithEntityManager(...).unrestricted` |
| `packages/core/src/modules/audit_logs/api/audit-logs/actions/{route,undo/route,redo/route}.ts` | Modify | Add `canUndo`/`canRedo` to actions list; enforce tenant-wide preflight & refine OpenAPI 403 docs |
| `packages/ui/src/backend/version-history/{types.ts,VersionHistoryPanel.tsx}` | Modify | Hide Undo/Redo buttons when `entry.canUndo === false` / `entry.canRedo === false` |
| `packages/core/src/modules/audit_logs/components/AuditLogsActions.tsx` | Modify | Respect `item.canUndo` / `item.canRedo` for row and header Undo/Redo controls |
| `packages/core/src/modules/feature_toggles/commands/{global,overrides}.ts` | Modify | Keep `#14221` hook; declare `feature_toggles.global.manage` / `feature_toggles.manage` + `tenantWide: true` |
| `packages/scheduler/src/modules/scheduler/commands/jobs.ts` | Modify | Keep `#14221` hook; add `scheduler.jobs.manage` + live-row/snapshot `resolveScope` |
| `packages/content/src/modules/content/commands/{legal-document-domains,legal-documents}.ts` | Modify | Keep `#14221` hooks; add `content.legal_documents.manage` + `tenantWide: true` |
| `packages/core/src/modules/directory/utils/organizationScope.ts` | Modify | Add `isDeletedOrganizationTargetInScope` helper for unified `includeDeletedOrganization` soft-deleted target validation (reused by `audit_logs` with zero new cross-module imports) |
| `packages/core/src/modules/directory/commands/{organizations,tenants}.ts` | Modify | Add `replayAuthorization`, live-row `resolveScope` (`includeDeletedOrganization`, `recordedParentOrganizationId`), pre-claim `authorizeReplay`, read-only `canReplay`, and `tenants.create` redo guard |
| `packages/core/src/modules/devices/commands/{shared,register,update,deactivate}.ts` | Modify | Add `[['devices.manage'], ['devices.admin']]`, enforce `devices.admin` for non-self targets, tenant-scope `undo` |
| `packages/core/src/modules/messages/commands/{messages,recipients,attachments,actions,confirmations}.ts` | Modify | `#13937`: add `replayAuthorization` + `authorizeReplay` + `canReplay` (incl. conditional `messages.email` & owner/recipient/draft-owner checks) on all 14 commands (`undo`+`redo`) |
| `packages/core/src/modules/communication_channels/commands/{disconnect-channel,delete-channel,admin-delete-channel,reassign-conversation}.ts` | Modify | `#13937`: add `replayAuthorization` (`admin_delete`: `admin`+`manage`, `reassign`: `assign`) + `authorizeReplay` + `canReplay` on all 4 commands (`undo`+`redo`) |
| `packages/calendar-sync/src/modules/calendar_sync/commands/{connection,event-link,promote,settings}.ts` | Modify | `#13937`: add `replayAuthorization` + `authorizeReplay` + `canReplay` owner/redaction/scope checks on all 4 commands (`undo`+`redo`) |
| `packages/core/src/modules/auth/commands/{users,roles}.ts` | Modify | `users`: `{ custom: true, canReplay }` on `update` + strict-delete `create` + `canReplay`; `roles`: `auth.roles.manage` + `tenantWide: true` + `resolveScope` (`organizationId: null`) + `canReplay` (keeping `roles.ts` `authorizeRoleReplay`) |
| `packages/core/src/modules/sales/commands/{notes,documentAddresses,documents}.ts` | Modify | Add `sales.documents.number.edit` live transactional `authorizeReplay` + `canReplay` on order/quote/invoice/credit-memo `update` (`undo`+`redo`) and custom-number `create`/`convert_to_order` (`redo`); add target-kind `replayAuthorization` + new `authorizeReplay` + `canReplay` (`undo`+`redo`) and tenant/org-scope `notes` undo lookups; annotate `sales.quotes.convert_to_order` with `['sales.quotes.manage', 'sales.orders.manage']` |
| `packages/core/src/modules/customers/commands/{interactions,activities,todos,labels,dealStatusVocabulary}.ts` | Modify | Add multi-route `replayAuthorization` + new `authorizeReplay` + `canReplay` on `interactions.{create,update,delete}` (`activities.manage` adapter-only, author-only `source === 'inbox_ops'` self-undo via `activities.manage`/`inbox_ops.replies.send` on `create`, and author-only `email.compose` visibility-only on `update`); reuse shared interaction `authorizeReplay` + `canReplay` on deprecated `activities.{create,update,delete}` bridges and enforce `customers.interactions.manage` on `todos.{create,unlink}`; add entity-kind & owner `replayAuthorization` + new `authorizeReplay` + `canReplay` + scoped `undo` on `labels.*`; declare `customers.deals.manage` + `tenantWide: true` on `dealStatusVocabulary` |
| `packages/core/src/modules/staff/commands/{team-members,leave-requests,timesheets-entries,timesheets-tasks,timesheets-tags,timesheets-task-assignment,timesheets-task-comments,support-tickets}.ts` | Modify | Add ownership/project/entry-access/assigner/self-profile `replayAuthorization` + new `authorizeReplay` + `canReplay` (`undo`+`redo`, incl. tasks & tag assignments); `{ deny: true }` on portal support-ticket commands |
| `packages/customer-groups/src/modules/customer_groups/commands/{reorderGroups,writeSupport,adjustCredit}.ts` | Modify | Add `tenantWide: true` on `reorder`; align cached/selected-org replay helpers with declarative `replayAuthorization` |
| `packages/core/src/modules/catalog/commands/{products,priceKinds}.ts` | Modify | Add `catalog.products.manage` (decoupling redo stash) & `catalog.settings.manage` + `tenantWide: true` |
| `packages/core/src/modules/configs/commands/dateLocale.ts` & `packages/enterprise/src/modules/branding_profiles/commands/profile.ts` | Modify | Add `tenantWide: true` & switch replay/execute guards to tenant-wide `unrestricted` |
| `packages/core/src/modules/planner/commands/{availability,availability-date-specific,availability-weekly,availability-rule-sets}.ts` | Modify | `{ custom: true, canReplay }` + `authorizeReplay` (`assertAvailabilityWriteAccess`) on 5 availability commands; `planner.manage_availability` on rule-sets |
| `packages/core/src/modules/wms/commands/{featureGuard,sales-order-assignment}.ts`, `dictionaries/commands/{factory,entry-operations}.ts`, & `business_rules/commands/shared.ts` | Modify | Stamp `replayAuthorization` (parameterized `requiredFeatures` in `dictionaries/factory.ts`, `extractReplayTargetScope` in WMS, remove stale cached `authorizeReplay`) and cover `redo` |
| `packages/ledger/src/modules/ledger_dimensions/commands/setJournalEntryLineDimension.ts` | Modify | Add `replayAuthorization: { deny: true }` |
| `packages/*/src/modules/*/commands/**/*.ts`, `apps/mercato/src/modules/example/commands/todos.ts`, & `apps/mercato/src/modules/example/api/command-recovery-fixture/route.ts` | Modify | Declare `replayAuthorization` on all remaining built-in undoable commands and the command-recovery fixture (`['example.todos.manage']`) |
| `packages/create-app/template/src/modules/example/{commands/todos.ts,api/command-recovery-fixture/route.ts}`, `om-module-scaffold` ref, `apps/docs/.../api-development-guide.mdx` | Modify | Mirror synced template files (`yarn template:sync:fix`) & document `replayAuthorization` |
| `packages/core/src/__tests__/command-replay-authorization-coverage.test.ts` | Create | TypeScript-AST (`typescript-js`) CI guard: `COVERAGE_CEILING = 0`, `acl.ts` existence, two-way `makeCrudRoute` parity + `CUSTOM_ROUTE_SOURCE_INVENTORY` + `ROUTELESS_COMMAND_INVENTORY` |
| `scripts/repo-wide-guards.mjs` | Modify | Register the new CI guard in the `@open-mercato/core` group of `REPO_WIDE_GUARDS` |
| `packages/shared/src/lib/commands/__tests__/{replay-authorization,command-bus*}.test.ts` | Create/Modify | Unit tests for evaluator, bus enforcement, AI price rollback (`mutation-pack.ts`), `api_key:`, `systemActor` |
| `packages/core/src/modules/audit_logs/lib/__tests__/replayAuthorization.test.ts`, `api/__tests__/actions.route.test.ts`, & `components/__tests__/` | Modify/Create | Tenant-wide access, `#2398`, tenant-less superadmin I1, personal null-org calendar I2, bounded `canUndo`/`canRedo` I3/I4, and UI hiding tests |
| `packages/ui/src/backend/__tests__/VersionHistoryPanel.test.tsx` | Modify | Unit tests hiding Undo/Redo buttons when `entry.canUndo === false` / `entry.canRedo === false` (**N5**) |
| `packages/core/src/modules/{devices,directory,messages,communication_channels,planner,warranty_claims,sales,customers,staff,dictionaries}/**/__tests__/*`, `packages/customer-groups/src/modules/customer_groups/commands/__tests__/*`, & `packages/calendar-sync/src/modules/calendar_sync/commands/__tests__/*` | Modify/Create | Behavioral `undo` + `redo` + `canReplay` unit tests per Acceptance Matrix |
| `packages/ledger/src/modules/ledger_dimensions/__integration__/TC-JELD-001-set-undo-isolation.spec.ts` | Modify | Undo with `{ systemActor: true, auth: null }`; add authenticated/superadmin `403` test |
| `packages/core/src/modules/audit_logs/__integration__/TC-AUDIT-REPLAY-AUTH.spec.ts` | Create | Self-contained Playwright API + UI integration suite |
| `upgrade-notes/unreleased/2026-12-26-audit-replay-authorization.md` & `upgrade-notes/security-exceptions/2026-12-26-audit-replay-fail-closed.md` | Create | Upgrade guide & Emergency Security Exception record |

### Acceptance & Testing Matrix

| Requirement | Phase | Verification / Test File |
|---|---|---|
| Central fail-closed evaluator, `api_key:`, `systemActor: true && !ctx.auth`, `requireSuperAdmin` (with/without features), `selfUndoFeatures`, `tenantWide`, `{ deny: true }`, `{ custom: true }` | 1, 3 | `packages/shared/src/lib/commands/__tests__/replay-authorization.test.ts`, `command-bus.atomic-replay.test.ts`, `command-bus.test.ts` |
| Second `commandBus.undo` caller (`catalog/ai-tools/mutation-pack.ts`) works with `catalog.pricing.manage` without `audit_logs.undo_self`, fails closed when revoked | 3 | `packages/core/src/modules/catalog/ai-tools/__tests__/mutation-pack.test.ts` (or dedicated rollback test) |
| Tenant-wide replay requires unrestricted access (incl. `customer_groups.groups.reorder` & `customers.settings.save_deal_status_vocabulary` with `customers.deals.manage`); `#2398` unrestricted tenant admin with selected org allowed; **I1** tenant-less global superadmin allowed on global (`tenantId = null, organizationId = null`) rows & denied on tenant rows (`#2685`); **I2** org-restricted owner allowed self-replay on own `organization_id = null` personal calendar channel while non-owner & non-calendar null-org denied | 1, 3, 4 | `packages/shared/src/lib/commands/__tests__/replay-authorization.test.ts`, `packages/core/src/modules/audit_logs/lib/__tests__/replayAuthorization.test.ts`, `packages/core/src/modules/communication_channels/commands/__tests__/replay-authorization.test.ts`, `packages/customer-groups/src/modules/customer_groups/commands/__tests__/reorderGroups.replay-auth.test.ts`, `TC-AUDIT-REPLAY-AUTH.spec.ts` |
| `devices` `devices.manage` (own) vs `devices.admin` (non-self) + tenant-scoped undo | 1 | `packages/core/src/modules/devices/__tests__/replay-superadmin-target.test.ts` |
| `directory.organizations` pre-claim `authorizeReplay` + live-row `resolveScope` + unified `includeDeletedOrganization` rule across preflight, transaction guard, `CommandBus`, and `canUndo`/`canRedo` — **4 required undo-delete & redo-create cases**: (1) superadmin with concrete org selected (`TC-UNDO-001`), (2) unrestricted tenant admin with unrelated org selected (`#2398`), (3) org-restricted manager allowed via recorded parent / direct grant, (4) org-restricted manager denied outside scope; plus `directory.tenants.{create,delete}` `requireSuperAdmin` on undo & redo | 1, 3, 4 | `packages/core/src/modules/directory/commands/__tests__/organizations.replay-auth.test.ts`, `tenants.replay-auth.test.ts`, `packages/core/src/modules/audit_logs/lib/__tests__/replayAuthorization.test.ts`, `packages/core/src/modules/audit_logs/api/__tests__/actions.route.test.ts`, `directory/__integration__/TC-UNDO-001-organizations.spec.ts` (Phase 3 & 4 gates) |
| `#13937` Private `messages` (14 commands: `messages.messages.*`, `recipients.*`, `attachments.*`, `actions.*`, `confirmations.confirm`) owner/recipient rule on `undo` & `redo`; per-command `messages.email` parity (compose `sendViaEmail \|\| public`, reply/forward `sendViaEmail` only — internal reply in public thread succeeds without `messages.email`, `update_draft` only when sending/scheduling with email/public/`senderChannelId` — unsent draft with `senderChannelId` succeeds without `messages.email`, `resend_failed` unconditional), `delete_for_actor` requires `messages.view`, + `canReplay` | 1, 3 | `packages/core/src/modules/messages/commands/__tests__/replay-authorization.test.ts` |
| `#13937` `communication_channels` disconnect/delete owner-only (+ personal null-org calendar self-replay I2), `admin_delete` (`admin` + `manage`), `reassign` (`assign` + `checkChannelAccess`, revoking `assign` blocks mailbox owner) on `undo` & `redo` + `canReplay` | 1, 3 | `packages/core/src/modules/communication_channels/commands/__tests__/replay-authorization.test.ts` |
| `#13937` `calendar_sync` connection/event-link/promote owner & redaction + settings feature on `undo` & `redo` + `canReplay` | 1, 3 | `packages/calendar-sync/src/modules/calendar_sync/commands/__tests__/replay-authorization.test.ts` |
| `sales.{orders,quotes,invoices,credit_memos}.update` (+ custom-number `create` & `sales.quotes.convert_to_order` `redo`): **one denied test per document kind** (`order`, `quote`, `invoice`, `credit_memo`) when live & snapshot document numbers differ on `undo` or `redo` without `sales.documents.number.edit`; allowed when numbers do not differ; custom-number `create`/`convert_to_order` `redo` denied without `sales.documents.number.edit`; + `canReplay` | 1, 3 | `packages/core/src/modules/sales/commands/__tests__/documents.number-edit.replay-auth.test.ts` |
| `sales.notes.*` & `sales.document-addresses.*`: target `contextType`/`documentKind` feature enforced on `undo` & `redo` (e.g. `sales.quotes.manage` denied on order/invoice note), scoped `notes.create.undo` lookup, + `canReplay` | 1, 3 | `packages/core/src/modules/sales/commands/__tests__/notes-and-addresses.replay-auth.test.ts` |
| `customers.interactions.{create,update,delete}` & deprecated bridges `customers.activities.{create,update,delete}`, `customers.todos.{create,unlink}`: default `employee` self-undo of own `adapter:activity` (`customers.activities.manage`), own `source === 'inbox_ops'` `log_activity` (`customers.activities.manage`), own `source === 'inbox_ops'` email `draft_reply` (`inbox_ops.replies.send`), and own email visibility-only change (`customers.email.compose`) allowed; non-author `inbox_ops`, non-email `inbox_ops` with only `inbox_ops.replies.send`, and canonical interaction or task with only `customers.activities.manage` (on `interactions.*` and via `activities.*`/`todos.*` bridge logs) denied; non-author or non-visibility-only email update denied with only `customers.email.compose`; `canReplay` UI preview verified | 1, 3, 4 | `packages/core/src/modules/customers/commands/__tests__/interactions.replay-auth.test.ts`, `TC-AUDIT-REPLAY-AUTH.spec.ts` |
| `customers.labels.{create,assign,unassign}`: live `CustomerEntity.kind` (`companies` vs `people`), fail-closed when unresolved, label `userId` ownership, tenant/org-scoped `undo`, on `undo` & `redo` + `canReplay` | 1, 3 | `packages/core/src/modules/customers/commands/__tests__/labels.replay-auth.test.ts` |
| `staff.team-members.create`, `staff.leave-requests.*`, `staff.timesheets.time_entries.*` (incl. strict owner-only `stop_timer`/`start_timer_existing`), `staff.timesheets.tasks.{create,update,delete,status_change,claim,release}`, `staff.timesheets.tags.{assign_task,unassign_task,assign_entry,unassign_entry}`, `staff.timesheets.task_comments.*`: ownership, project-access and time-entry `staff.timesheets.rates.view` rules enforced on `undo` & `redo` + `canReplay` | 1, 3 | `packages/core/src/modules/staff/commands/__tests__/replay-authorization.test.ts` |
| `auth.roles.{create,update,delete}` tenant-wide scope (`{ tenantId: targetTenantId, organizationId: null, tenantWide: true }`): org-restricted manager denied, unrestricted tenant admin allowed (even with concrete org selected), global superadmin allowed (same-tenant & cross-tenant `CommandBus` replay), + `canReplay` | 1, 3 | `packages/core/src/modules/auth/commands/__tests__/replay-authorization.test.ts` |
| `planner.availability.*` `{ custom: true, canReplay }` tested for **both** `undo` and `redo`; `auth.users.{create,update,delete}` (`create` requires `auth.users.delete` on undo + shared non-transactional `canReplay`) | 1, 3 | `packages/core/src/modules/planner/commands/__tests__/availability.replay-auth.test.ts`, `packages/core/src/modules/auth/commands/__tests__/replay-authorization.test.ts` |
| Split `create`/`delete` (`warranty_claims.claim.create`, `warranty_claims.claim.create_sales_return`): own create succeeds with `.create` (no `.delete`/`.manage`); other's create requires `.delete`/`.manage` (evaluator in Phase 1–2; bus-enforced `403` in Phase 3) | 2, 3, 4 | `packages/core/src/modules/warranty_claims/commands/__tests__/claims.replay-auth.test.ts`, `TC-AUDIT-REPLAY-AUTH.spec.ts` |
| `{ deny: true }` on `ledger_dimensions.dimensions.set`: `systemActor: true, auth: null` succeeds (Phase 2); authenticated & superadmin return `403` leaving rows unchanged (Phase 3–4) | 2, 3, 4 | `packages/ledger/src/modules/ledger_dimensions/__integration__/TC-JELD-001-set-undo-isolation.spec.ts` |
| `command-recovery-fixture` (`apps/mercato` + `create-app/template`) declares `['example.todos.manage']`; `TC-EXAMPLE-12999` redo recovery still returns `503` (not `403`) | 2, 4 | `apps/mercato/src/modules/example/__integration__/TC-EXAMPLE-12999-command-recovery.spec.ts` |
| `#14221` regression safety (`feature_toggles.global.*`, `scheduler.jobs.*`, `content.legal_*`) + new declarative feature checks | 1, 4 | Existing `global.test.ts`, `jobs.replay-auth.test.ts`, `content/.../replay-authorization.test.ts`, `TC-FT-016`, `TC-SCHED-015`, `TC-CONTENT-009` |
| Version History UI & Audit Logs Actions hide Undo/Redo (`canUndo: false` / `canRedo: false`); bounded SQL statement count, raw-vs-redacted evaluation, owner/target-kind `canReplay`, `auth.users` non-transactional preview, fail-closed `false` on error | 3, 4 | `packages/core/src/modules/audit_logs/api/__tests__/actions.route.test.ts`, `packages/ui/src/backend/__tests__/VersionHistoryPanel.test.tsx`, `packages/core/src/modules/audit_logs/__integration__/TC-AUDIT-REPLAY-AUTH.spec.ts` |
| Zero unannotated undo/redo commands (incl. variable `isUndoable`), all features exist in `acl.ts`, **two-way** `makeCrudRoute` parity (rejecting weaker OR alternatives outside `MULTI_ROUTE_OR_ALLOWLIST`), `CUSTOM_ROUTE_SOURCE_INVENTORY` (`sourceRoutePath[]`) static `requireFeatures` comparison, `ROUTELESS_COMMAND_INVENTORY` (all 10 route-less/bridge/internal commands + bridge `authorizeReplay` check), `dictionaries/factory.ts` parameterized features | 3 | `packages/core/src/__tests__/command-replay-authorization-coverage.test.ts`, `packages/core/src/modules/dictionaries/commands/__tests__/factory.test.ts` |
| End-to-end revoked feature (user + API key + functional role), bulk command replay (`sales.orders.lines.upsert_many`), tenant-wide access, split create undo, Audit Logs and Version History UI | 4 | `packages/core/src/modules/audit_logs/__integration__/TC-AUDIT-REPLAY-AUTH.spec.ts` |

---

## Risks & Impact Review

### Risk Register

#### Organization restore / soft-deleted organization replay (`directory.organizations.*`) breaks under concrete org selection
- **Scenario**: `loadOrgDescendantMap` excludes soft-deleted organizations (`deletedAt: null`), so checking a deleted or out-of-selection organization target against `scope.filterIds` would return `400` on undo-delete or redo-create even for superadmins and unrestricted tenant admins (`#2398`, `TC-UNDO-001-organizations.spec.ts`) or block org-restricted managers restoring a deleted child under their granted parent.
- **Severity**: High
- **Affected area**: `directory.organizations.{create,update,delete}` replay (`audit_logs` preflight, `authorizeAuditReplayWithEntityManager`, `CommandBus`, `GET /actions` `canUndo`/`canRedo`).
- **Mitigation**: Keep `isAuditReplayOrganizationAllowed` strict for all standard commands, apply one unified `includeDeletedOrganization` rule for `directory.organizations.*` across all 3 layers (unrestricted callers verified via transaction-bound `resolveFeatureOrganizationAccessWithEntityManager(...).unrestricted` pass regardless of `selectedOrganizationId`; org-restricted callers validate soft-deleted targets via `isDeletedOrganizationTargetInScope` checking recorded parent or direct/ancestor grant, with zero new cross-module imports), test all 4 caller cases in unit tests, and run `TC-UNDO-001-organizations.spec.ts` at both the Phase 3 and Phase 4 exit gates.
- **Residual risk**: Low; verified end-to-end by `TC-UNDO-001-organizations.spec.ts` and unit tests before Phase 3 completion.

#### Third-party undoable commands fail closed (`403`) on upgrade
- **Scenario**: A standalone app or third-party module defines an undoable `CommandHandler` without `replayAuthorization`; clicking Undo returns `403`.
- **Severity**: High
- **Affected area**: Custom third-party / standalone-app undoable commands.
- **Mitigation**: Ship `upgrade-notes/unreleased/2026-12-26-audit-replay-authorization.md`, record `upgrade-notes/security-exceptions/2026-12-26-audit-replay-fail-closed.md`, update `create-app` template/scaffolding docs, and emit a structured warning log naming `commandId` and `operation` (no PII/secrets).
- **Residual risk**: Custom modules require a 1-line `replayAuthorization` addition; acceptable because a fail-open bridge would leave `#10694` unresolved.

#### Wrong or drifted feature declaration on one of the built-in commands
- **Scenario**: A command declares a nonexistent, too-weak (e.g. extra OR alternative), or overly-strict feature compared to its HTTP route (or breaks self-undo for split `create`/`delete` ACLs).
- **Severity**: Medium
- **Affected area**: Any migrated or newly added undoable command.
- **Mitigation**: Automated TypeScript-AST (`typescript-js`) CI guard verifies `COVERAGE_CEILING = 0`, `acl.ts` feature existence (`ACL_CEILING = 0`), **two-way** `makeCrudRoute ↔ CommandHandler` semantic parity (rejecting weaker OR alternatives outside the `authorizeReplay`-backed `MULTI_ROUTE_OR_ALLOWLIST`; `PARITY_ALLOWLIST_CEILING = 14` in `core`, `0` outside `core`), `CUSTOM_ROUTE_SOURCE_INVENTORY` (`commandId → sourceRoutePath[]`), and `ROUTELESS_COMMAND_INVENTORY` (all route-less/bridge/internal commands).
- **Residual risk**: Routes using dynamic runtime permission checks (no static `requireFeatures`), in-command permission checks (e.g. `sales.documents.number.edit`), and non-route dispatchers (`inbox-actions.ts`, `sendAsUser`, workers) are outside static route-metadata parity and rely on the pre-Phase-1 scan, `authorizeReplay`, and behavioral tests in the Acceptance Matrix.

#### Row-level rules (`recordAccess`) and replay
- **Scenario**: An entity adds row-level `recordAccess` rules on its routes; its commands need the matching rule on replay.
- **Severity**: Medium
- **Affected area**: Undoable entities using `recordAccess`.
- **Mitigation**: Declarative `replayAuthorization` composes with `handler.authorizeReplay`, where commands enforce record-level rules; personal, scoped and target-dependent modules do so in this change.
- **Residual risk**: Reviewing `recordAccess` entities is a separate follow-up.

#### Existing unit-test churn when enabling fail-closed enforcement
- **Scenario**: ~36 existing unit test files invoke `commandBus.undo(...)` with minimal mock containers lacking `rbacService` or `auth`.
- **Severity**: Medium
- **Affected area**: Unit test suites across workspace packages.
- **Mitigation**: Budgeted in Phase 3 (update mocks to pass `systemActor: true, auth: null` or a mocked `rbacService` + `auth`); `TC-JELD-001` restore undo is updated in Phase 2 and its authenticated `403` assertion added in Phase 3.
- **Residual risk**: Low; verified before PR completion.

#### Legacy non-atomic command TOCTOU race during concurrent revocation
- **Scenario**: A feature is revoked in the millisecond between a legacy (non-atomic) command's pre-claim forked-EM RBAC check and its domain write commit.
- **Severity**: Low
- **Affected area**: Undoable commands not yet using `atomicReplay: true`.
- **Mitigation**: Forked-EM live RBAC reads eliminate RBAC-cache staleness; high-privilege auth/directory/settings commands already use `atomicReplay: true` + `stabilizeReplay`.
- **Residual risk**: Narrow millisecond window until remaining commands adopt `atomicReplay: true` (follow-up).

---

## Final Compliance Report — 2026-12-27

### AGENTS.md Files Reviewed
- `AGENTS.md` (root), `.ai/specs/AGENTS.md`, `.ai/qa/AGENTS.md`, `BACKWARD_COMPATIBILITY.md`
- `packages/shared/AGENTS.md`, `packages/core/AGENTS.md`, `packages/ui/AGENTS.md`, `packages/ui/src/backend/AGENTS.md`, `packages/create-app/AGENTS.md`
- Touched module guides: `auth`, `catalog`, `customers`, `devices`, `sales`, `staff`, `warranty_claims`, `calendar-sync`, `content`, `scheduler`, `enterprise`, `ledger`, `promotions`, `checkout`, `cart`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | Check `.ai/specs/` and `.ai/specs/enterprise/` before modifying a module | Compliant | Cross-checked `SPEC-017`, `2026-07-28-protected-roles-and-audit-seam`, `2026-08-07-auth-acl-change-audit-logging`, `2026-05-18-date-locale-settings`, `2026-10-19-*-undo-*`, and **`2026-11-06-issue7370-descendant-replay-authorization.md`** (null-organization rule explicitly superseded) |
| root `AGENTS.md` | Follow `BACKWARD_COMPATIBILITY.md` before touching any contract surface | Compliant | Additive types/fields (§2/§7), `@deprecated` re-export of `actorSubject.ts` (`earliest-removal=0.14.0`, §4), and Emergency Security Exception package covering both missing-policy fail-closed and `organization_id = null` / tenant-wide tightening (`upgrade-notes/unreleased/`, `upgrade-notes/security-exceptions/`, `security` label, named core-team sign-off) |
| root `AGENTS.md` | Never expose cross-tenant data or skip tenant/organization scoping | Compliant | Live-row/snapshot `resolveScope` + `tenantWide: true` + `resolveFeatureOrganizationAccessWithEntityManager(...).unrestricted` require tenant-wide access for tenant-wide records while preserving I1 (tenant-less global superadmin on global logs) and I2 (own personal null-org calendar channels) |
| root `AGENTS.md` / `.ai/lessons/request-path-work-runs-per-call.md` | Bound request-path DB queries; reuse owning `em`/`container`; verify statement counts | Compliant | `GET /api/audit_logs/audit-logs/actions` evaluates `canUndo`/`canRedo` on latest-per-resource candidates only, reuses single `container`/`em`, memoizes RBAC per request, never calls transactional `authorizeReplay`, and asserts SQL statement counts in tests |
| root `AGENTS.md` | Integration tests MUST ship in the same change and be self-contained | Compliant | `TC-AUDIT-REPLAY-AUTH.spec.ts` + updated `TC-JELD-001` + `TC-EXAMPLE-12999` + existing `#14221` regression suites |
| root `AGENTS.md` | Structured logging (`createLogger`), never log credentials/PII | Compliant | Missing-policy warning logs only `commandId` and `operation` via `createLogger('shared')` |
| `packages/shared/AGENTS.md` | Zero imports from `@open-mercato/core`; no raw feature-array matching; no `any` | Compliant | Structural `ReplayRbacService`; all checks route through `RbacService`; strict discriminated union |
| `packages/ui/AGENTS.md` | Reuse existing primitives/components; no raw `<button>` or hardcoded strings | Compliant | Hides existing Undo/Redo buttons in `VersionHistoryPanel` and `AuditLogsActions` via additive `canUndo`/`canRedo` booleans |
| `packages/create-app/AGENTS.md` | Mirror synced `apps/mercato` template files | Compliant | Phase 2 mirrors `example/commands/todos.ts` and `example/api/command-recovery-fixture/route.ts` into `packages/create-app/template/` and checks `yarn template:sync` |
| `packages/core/src/modules/staff/AGENTS.md` | Keep `planner` decoupled from `staff` | Compliant | `planner.availability.*` uses `{ custom: true }` + `assertAvailabilityWriteAccess` (zero `staff.*` literals in `planner/`) |
| `.ai/specs/AGENTS.md` | Required sections, no stale assumptions, no `SPEC-*` prefix | Compliant | Re-baselined on `origin/main` (`6854da4e2f5`); all required sections present |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match API contracts | Pass | Zero DB schema/migration changes (`action_logs` unchanged); additive `canUndo`/`canRedo` booleans on `GET /api/audit_logs/audit-logs/actions` are computed at request time from live `CommandHandler.replayAuthorization` |
| API contracts match UI/UX section | Pass | `GET /api/audit_logs/audit-logs/actions` returns `canUndo`/`canRedo` on latest-per-resource candidates; `VersionHistoryPanel` and `AuditLogsActions` consume `entry.canUndo === false` / `entry.canRedo === false` to hide unauthorized controls |
| Risks cover all write operations | Pass | Risk Register covers organization restore / soft-deleted org replay, third-party undoable command 403s, feature drift (two-way parity + custom-route/non-route dispatcher inventory + in-command checks), `recordAccess` row-level rules, unit-test churn, and legacy non-atomic TOCTOU; no new write endpoints or DB mutations added |
| Commands defined for all mutations | Pass | No new command IDs or mutations introduced; all special-case, multi-route, in-command-gated, dynamic-auth, and route-less/bridge commands are explicitly mapped in §A/§B1, remaining uniform modules are grouped by verified `acl.ts` features in §B2, and full per-command route/dispatcher parity across all 39 undoable modules (40 locations w/ template mirror + `command-recovery-fixture`) is enforced mechanically by the pre-Phase-1 AST/route/in-command/dispatcher inventory and Phase 3 CI guard (`CUSTOM_ROUTE_SOURCE_INVENTORY` + `ROUTELESS_COMMAND_INVENTORY`) |
| Cache strategy covers all read APIs | Pass | `GET /api/audit_logs/audit-logs/actions` uses request-scoped RBAC memoization + candidate-only evaluation with bounded SQL statement counts; replay enforcement intentionally bypasses RBAC caches via transaction/forked-EM live reads |

### Non-Compliant Items
None. The maintainer confirmed public delivery, superseding PR `#10806` and publishing this spec in trimmed form, and signed the Emergency Security Exception (@kmrosiek) on 2026-12-28.

### Verdict
- **Fully compliant**: Approved — ready for implementation inside one regular public PR on `main`.

---

## Changelog
### 2026-12-28
- Merged current `origin/main`; time-entry replay follows the new `staff.timesheets.rates.view` rule, and foreign-tenant targets answer `404` like the direct commands.
- Added read-only `canReplay` to `calendar_sync.settings.update`, `business_rules.*` and `scheduler.jobs.*`; extended `TC-AUDIT-REPLAY-AUTH` with bulk replay and Version History.
- Recorded the maintainer's delivery decisions and the exception waiver; trimmed the document for publication.

### 2026-12-27
- Re-baselined on `origin/main` after `#14221` and `#14303`, and set the delivery rules: one PR superseding `#10806`, fail-closed from day one, no route-file constants refactor.
- Defined the tenant-wide / `organization_id = null` rule (superseding `2026-11-06-issue7370-descendant-replay-authorization.md`) with its exemptions, and the unified `includeDeletedOrganization` rule for `directory.organizations.*`.
- Mapped special-case, multi-route, in-command-gated, dynamic-auth and route-less commands (§A/§B1) and the uniform module families (§B2).
- Specified `canUndo`/`canRedo`, the CI guard with two-way route parity, and the release artifacts.

### 2026-12-26
- Initial specification (declarative `CommandHandler.replayAuthorization`, fail-closed enforcement, tenant-wide rule, zero DB migration).

---

## Implementation Status

| Phase | Status | Date | Notes |
|---|---|---|---|
| Phase 1 — Contracts, special-case and tenant-wide policies, factory wrappers | Done | 2026-12-27 | Shared contracts, fail-closed evaluator, record-level hooks and `canReplay` previews with unit tests |
| Phase 2 — Remaining built-in commands, templates, docs | Done | 2026-12-27 | No unannotated undo/redo command remains. Follow-up: review of entities using `recordAccess` |
| Phase 3 — `CommandBus`, `audit_logs`, UI, CI guard, release artifacts | Done | 2026-12-27 | Enforced on atomic, safe-recovery and legacy paths; coverage guard registered in `REPO_WIDE_GUARDS` |
| Phase 4 — Integration tests and validation | Done, re-run pending | 2026-12-28 | `TC-AUDIT-REPLAY-AUTH` was extended with bulk replay and Version History after the last live run; those two scenarios have not been executed yet |
