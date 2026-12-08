# Scope Cookie Constants Hoist

## TL;DR

The organization-selection cookie names (`om_selected_org`, `om_selected_tenant`), the
all-organizations sentinel (`__all__`) and the parsing of those cookies move into
`@open-mercato/shared/lib/scope/cookies`. `@open-mercato/core`'s
`modules/directory/constants` and `modules/directory/utils/scopeCookies` become
re-export bridges, so **no existing import path, export name or value changes**. Nothing
observable changes at runtime; the point is that four independent copies of these values
become one, and the two independently written parsers become one implementation with a
written-down blank-value semantic.

Follow-up to [#5690](https://github.com/open-mercato/open-mercato/pull/5690), raised in
its review and filed as [#5713](https://github.com/open-mercato/open-mercato/issues/5713).
It is a separate PR at the maintainer's request, because it touches a surface listed in
[`BACKWARD_COMPATIBILITY.md`](../../BACKWARD_COMPATIBILITY.md) §4 (Import Paths).

## Overview

- **Added**: `packages/shared/src/lib/scope/cookies.ts`
- **Bridged (re-export only)**: `packages/core/src/modules/directory/constants.ts`,
  `packages/core/src/modules/directory/utils/scopeCookies.ts`
- **Copies removed**: `packages/shared/src/lib/auth/server.ts` (all three values, plus its
  private `readCookieFromHeader` / `decodeCookieValue`; the `auth_token` decode that #7413
  routed through the latter now calls `decodeScopeCookieValue`, the same decode-or-raw
  fallback),
  `packages/shared/src/lib/crud/factory.ts` (`SELECTED_ORG_COOKIE`),
  `packages/core/src/modules/directory/utils/organizationScope.ts` (two inlined cookie-name
  literals), `apps/mercato/src/app/(backend)/backend/[...slug]/page.tsx` and its byte-identical
  `create-app` template mirror (one `om_selected_org` literal read from the Next.js cookie
  store; mirrored per the root `AGENTS.md` template-sync rule),
  `packages/ui/src/backend/injection/eventBridge.ts` (`SCOPE_COOKIE_NAMES`, a copy of both
  names that arrived on `develop` with #6932 while this change was open; the tuple keeps its
  exact type, `readonly ['om_selected_org', 'om_selected_tenant']`), and two copies that
  arrived on `main` later still: `packages/shared/src/lib/frontend/organizationEvents.ts`
  (`readPersistedScope()` from #7484, which reads a blank cookie as no selection, so it now
  calls the selection parsers) and `packages/core/src/modules/auth/api/logout.ts` (the two
  names #7516 expires on logout); and five that `main` gained by 2026-12-08: the selection
  check #11836 added to `lib/crud/factory.ts` (it named the removed `SELECTED_ORG_COOKIE`
  and now calls `parseSelectedOrganizationCookie`), `readRequestOrganizationScope()` from
  #8531 in `lib/frontend/organizationEvents.ts` (a presence test, so it uses
  `readScopeCookieRaw`; see *The callers that must still tell blank from absent*), the two
  names #10490 expires in `packages/core/src/modules/auth/api/login.ts` and in
  `packages/onboarding/src/modules/onboarding/lib/verify-redirects.ts`, and the expiry header
  #10996 sends from `packages/core/src/modules/availability/lib/organizationScope.ts`
- **Not touched**: `resolveOrganizationScopeForRequest` and everything downstream of it,
  `applySuperAdminScope`'s decision table, both `OrganizationSwitcher` components and the
  enterprise SSO callback (see *Deliberately out of scope*), every consumer's import path

## Problem Statement

`@open-mercato/shared` must not depend on `@open-mercato/core`, and the cookie names and
sentinel lived in `core`'s `modules/directory/constants`. So `shared` inlined them: all
three in `lib/auth/server.ts`, and `SELECTED_ORG_COOKIE` again in `lib/crud/factory.ts`.
`core`'s own `modules/directory/utils/organizationScope.ts` inlined the two names a third
time rather than importing its sibling constants. #5690 was about to add a fourth copy in
`lib/frontend/organizationEvents.ts`.

Reading them had diverged too, and that is the part with teeth. `parseSelectedOrganizationCookie`
maps a blank cookie value to `null` — "no selection" — while `readScopeCookie` in #5690's
`organizationEvents.ts` returns `''`, which its seed maps to `organizationId: null` — "all
organizations". The resolver treats those differently: "no selection" falls back to the
caller's own organization, "all organizations" does not.

No wrong result is reachable today. The switcher writes the `__all__` sentinel rather than
a blank organization cookie, and `applySuperAdminScope` reads blank as all-organizations
too, so the client seed and the server agree in practice. The defect being fixed is the
shape, not an outcome: four copies of a wire format, and two readings of it that nothing
forces to agree.

## The Contract

```typescript
export const SELECTED_ORGANIZATION_COOKIE = 'om_selected_org'
export const SELECTED_TENANT_COOKIE = 'om_selected_tenant'
export const ALL_ORGANIZATIONS_COOKIE_VALUE = '__all__'

export type ScopeCookieName =
  | typeof SELECTED_ORGANIZATION_COOKIE
  | typeof SELECTED_TENANT_COOKIE

export function isAllOrganizationsSelection(value: string | null | undefined): boolean

// Lossless: `undefined` for an absent cookie, `''` for a present blank one.
export function readScopeCookieRaw(header: string | null | undefined, name: ScopeCookieName): string | undefined
export function decodeScopeCookieValue(raw: string | undefined): string | null

// The documented selection semantic.
export function parseScopeSelectionCookie(header: string | null | undefined, name: ScopeCookieName): string | null
export function parseSelectedOrganizationCookie(header: string | null | undefined): string | null
export function parseSelectedTenantCookie(header: string | null | undefined): string | null
```

`lib/scope/cookies.ts` is pure string handling with no imports, so it is safe in a browser
bundle, in a server component and in a worker alike. `packages/shared/package.json` gives
`./lib/scope/cookies` an explicit `exports` entry, as
`.ai/lessons/new-shared-deep-import-paths-should-get-explicit-export.md` requires for a new
cross-package subpath. Node already resolves it through the `./*/*/*` wildcard; the entry is
for the workspace tools that do not treat broad wildcards the same way.

### The blank-value semantic, chosen deliberately

**A selection cookie that is present but blank means "no selection", exactly as if it were
absent.** `parseScopeSelectionCookie` and its two wrappers return `null` for both.

Why this one rather than "all organizations":

- The all-organizations *choice* has its own sentinel. Nothing writes a blank value to
  express it, so a blank cookie is the residue of a selection being cleared, not a
  statement about scope.
- Reading it as "all organizations" lets a cleared cookie silently widen scope. Reading it
  as "no selection" falls back to the caller's own organization — the conservative
  direction, and what the server-side resolver has always done.
- It is the semantic the two functions being merged into this module already had, so
  adopting it changes no behaviour.

### The callers that must still tell blank from absent

`applySuperAdminScope` in `lib/auth/server.ts` reports a blank organization cookie as an
**applied** override meaning "all organizations", and a **missing** cookie as no override
at all. Those produce different auth contexts, so the distinction is real and is kept
available through `readScopeCookieRaw` rather than hidden. This is not a second semantic
competing with the one above: it is the raw read, from which the selection semantic is
derived, and the module says so at the top of the file and at that call site.

The second, `readRequestOrganizationScope()` in `lib/frontend/organizationEvents.ts`, arrived
on `main` with #8531. It returns `null` only while no organization cookie exists, because the
server then picks the organization itself; a blank or all-organizations cookie is a selection
the browser made, and its JSDoc says so. It tests presence with
`readScopeCookieRaw(...) !== undefined` and reads the values through the selection parsers.
`organizationEvents.initialScope.test.ts` already pins the blank case, so swapping the
presence test for the parser fails it.

Prior to this change nothing tested that difference — the mutation "make the reader return
`undefined` for a blank cookie" left the whole existing `lib/auth/__tests__/server.test.ts`
green. Two cases were added there to close it.

## Migration & Backward Compatibility

**Nothing to migrate.** No import path, export name, export value, function signature or
runtime behaviour changes for any consumer, inside the monorepo or out.

- `@open-mercato/core/modules/directory/constants` keeps exporting
  `ALL_ORGANIZATIONS_COOKIE_VALUE` and `isAllOrganizationsSelection` — now as re-exports of
  the same bindings, additionally exporting `SELECTED_ORGANIZATION_COOKIE` and
  `SELECTED_TENANT_COOKIE`, which had no canonical home before. Additive; no removal.
- `@open-mercato/core/modules/directory/utils/scopeCookies` keeps exporting
  `parseSelectedOrganizationCookie` and `parseSelectedTenantCookie`, and
  `modules/directory/utils/organizationScope` keeps re-exporting both.
- No `@deprecated` annotation is applied to those paths. They remain the documented way for
  a domain module to reach these values; the bridge is not a staging step towards removing
  them, and BACKWARD_COMPATIBILITY.md §4's re-export requirement is satisfied permanently
  rather than for one minor version. If they are ever to be retired, that is a separate
  change following the deprecation protocol in full.
- Three test files `jest.mock(...)` the `constants` path wholesale. A pure re-export module
  mocks identically; they were run unchanged.
- No `UPGRADE_NOTES.md` entry: nothing is deprecated and nothing is removed.

## Deliberately out of scope

- **`apps/mercato/src/components/OrganizationSwitcher.tsx` and its byte-identical
  `packages/create-app/template/src/components/OrganizationSwitcher.tsx` mirror** still have
  their own `readSelectedOrganizationCookie` / `readSelectedTenantCookie`. Both files inline
  the two cookie names across seven lines — `om_selected_org` at 77, 78 and 186,
  `om_selected_tenant` at 107, 108, 157 and 167 — and they import
  `ALL_ORGANIZATIONS_COOKIE_VALUE` from `core`, so the *sentinel* is not duplicated, but both
  *names* are, in the one component that **writes** the wire format everything else reads.
  Collapsing them is deferred not because there is nothing to collapse but because the readers
  return a richer `{ value, hasCookie, raw }` shape with its own `__all__` folding: replacing
  them is a behaviour-preserving rewrite of a client component with its own tests, a different
  review from a contract-surface bridge, and it is the highest-value remaining follow-up.
- **`packages/enterprise/src/modules/sso/api/callback/oidc/route.ts`** expires both cookies by
  literal name (lines 100 and 101), added on `main` by #11536 for the reason #10490 expires
  them on login. `CONTRIBUTING.md` (*Enterprise Module Contributions*) does not accept external
  changes under `packages/enterprise/`, so this change leaves it; converting it is the same
  two-line edit as `login.ts`, for a maintainer to make.
- **`shared`'s remaining dependency on `core`.** `lib/crud/factory.ts` imports
  `resolveOrganizationScopeForRequest` from `@open-mercato/core/modules/directory/utils/organizationScope`,
  so the "shared must not depend on core" rule is already bent for behaviour. This change
  does not resolve that; it only stops the *leaf values* from being copied because of it.

## Testing

- `packages/shared/src/lib/scope/__tests__/cookies.test.ts` — 17 cases: the wire values,
  absent vs blank in the raw reader, the sentinel passing through the parser untouched, the
  documented blank semantic, no trimming, malformed-encoding fallback, and a case asserting
  the raw reader and the parser are related but not interchangeable.
- `packages/core/src/modules/directory/utils/__tests__/scopeCookies.test.ts` — 17 cases
  pinning the bridge from the consumer's side: same values, identical bindings (not second
  copies), the `organizationScope` re-export, and the parsers' full pre-move behaviour table.
- `packages/shared/src/lib/auth/__tests__/server.test.ts` — two added cases for the blank
  vs missing organization cookie.
- Non-vacuous: undoing the bridge fails 1 core case; flipping the blank semantic fails 3
  shared and 2 core cases; collapsing absent/blank in the raw reader fails 2 shared cases
  and 1 of the new `server.test.ts` cases.
- `packages/shared/src/lib/crud/__tests__/crud-factory.superadmin-create-home-org.test.ts` —
  one added case (2026-12-08): a blank organization cookie is no selection, so a superadmin
  create still lands in the home organization, as #11836 intended.
- Non-vacuous for the 2026-12-08 conversions: reading #11836's check through
  `readScopeCookieRaw` fails the added home-organization case, and reading
  `readRequestOrganizationScope()`'s presence test through the parser fails its blank case
  in `organizationEvents.initialScope.test.ts`.

## Risks & Impact Review

### Data Integrity / Cascading / Tenant / Migration / Operational

- **No runtime behaviour changes.** Every moved function reproduces its predecessor term for
  term; the bridges re-export the same bindings. No entity, migration, API route, response
  shape, event name or DI key is touched.
- **Blast radius if the new module were wrong:** wide but shallow — organization/tenant scope
  resolution runs on every authenticated backend request. That is precisely why the change is
  a mechanical move plus tests that pin the wire values, and why the two semantics are written
  down at the module rather than left implicit.
- **No migration, no config, no ops step.** The one packaging change is the explicit
  `./lib/scope/cookies` entry in `packages/shared/package.json`'s `exports`, which ships with
  the package; nothing to add to a deploy.

### Risk Register

#### A caller reaches for the selection parser where the lossless pair is required

- **Scenario**: `applySuperAdminScope` needs `om_selected_org=` (present and blank) to stay
  distinct from an absent cookie — blank is an *applied* "all organizations" override, absent
  is *no override at all*. `parseScopeSelectionCookie` deliberately collapses blank into
  `null`. A future contributor tidying up "two functions that look the same" onto the parser
  would silently turn an applied all-organizations override into no override, widening or
  narrowing the effective scope of a superadmin request.
- **Severity**: High if it happened; Low likelihood.
- **Affected area**: `packages/shared/src/lib/auth/server.ts` → `applySuperAdminScope`,
  `readRequestOrganizationScope()` in `lib/frontend/organizationEvents.ts` (#8531), and any
  future caller of the raw pair. (#5690's `organizationEvents.ts` seed would have been one
  more; the `readPersistedScope()` that landed with #7484 reads blank as no selection and
  uses the parsers.)
- **Mitigation**: the asymmetry is documented in three places — the module header (which names
  both legitimate callers and tells everyone else to prefer the
  parsers), this spec, and a comment in the guarding test naming `applySuperAdminScope`;
  `cookies.test.ts` closes with a case asserting the raw reader and the selection parser agree
  on a real value and diverge only on a blank one, so the tidy-up fails a test that explains
  itself; two cases were added to
  `lib/auth/__tests__/server.test.ts`, which was green before this change even when the reader
  was mutated to collapse blank into absent.
- **Residual risk**: Low — a contributor who deletes the guarding test as "redundant" defeats
  it, which is the normal residual risk of any test-enforced invariant.

#### Something starts writing a blank organization cookie

- **Scenario**: the spec's claim that "no wrong result is reachable today" rests on the fact
  that `OrganizationSwitcher` writes the `__all__` sentinel, never a blank organization
  cookie. If any future writer emits `om_selected_org=`, the client seed (blank → "all
  organizations") and the selection parser (blank → "no selection", falling back to the
  caller's own organization) disagree, and a user could see a scope they did not select.
- **Severity**: Medium.
- **Affected area**: both `OrganizationSwitcher` components (the only writers), the client seed
  arriving with #5690, and `resolveOrganizationScopeForRequest` downstream.
- **Mitigation**: the blank-value semantic is now written down once and tested, instead of
  being an accident of two independent implementations; the writers are named in
  *Deliberately out of scope* so the next person can find them.
- **Residual risk**: Medium and pre-existing — this change makes the divergence legible and
  testable but does not remove it. Removing it means collapsing the two `OrganizationSwitcher`
  readers onto the shared module, which is the deferred follow-up named above.

#### `shared` still depends on `core` for behaviour

- **Scenario**: `packages/shared/src/lib/crud/factory.ts` imports
  `resolveOrganizationScopeForRequest` from `@open-mercato/core/modules/directory/utils/organizationScope`,
  so the "shared must not depend on core" rule stays bent. A reader could take this spec's
  framing — *the leaf values now live in `shared`* — as a claim that the dependency is gone.
- **Severity**: Low (documentation/expectation, not runtime).
- **Affected area**: `packages/shared/src/lib/crud/factory.ts`.
- **Mitigation**: stated explicitly in *Deliberately out of scope*; this change removes the
  *value* duplication that the dependency caused, not the dependency.
- **Residual risk**: Low and unchanged from before this PR.

#### Partial `jest.mock` factories on the bridged path

- **Scenario**: three `auth/lib/__tests__/backendChrome.*.test.ts` files `jest.mock` the
  `directory/constants` path with a factory supplying only `isAllOrganizationsSelection`.
  Because `organizationScope.ts` now imports the two cookie names from that same mocked path,
  those constants read as `undefined` inside those suites.
- **Severity**: Low — latent, not active.
- **Affected area**: the three `backendChrome` suites.
- **Mitigation**: harmless today because all three also mock `organizationScope` wholesale, so
  the getters never run; core's suite is green.
- **Residual risk**: Low — a trap for whoever removes the `organizationScope` mock. Widening
  those factories is a Boy-Scout fix for whenever those files are next touched.

## Final Compliance Report — 2026-08-28

### AGENTS.md Files Reviewed

- Root `AGENTS.md` (contract surfaces, template-sync rule, code-quality rules)
- `packages/shared/AGENTS.md` (library directory, import strategy)
- `packages/core/AGENTS.md` (module boundaries)
- `.ai/specs/AGENTS.md` (spec content checklist)
- `BACKWARD_COMPATIBILITY.md` §4 (Import Paths)
- `.ai/lessons/new-shared-deep-import-paths-should-get-explicit-export.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | No direct ORM relationships between modules | N/A | No entities touched |
| root AGENTS.md | Never edit generated files by hand | Compliant | None touched |
| root AGENTS.md | Editing `apps/mercato/src/app/**` MUST mirror into the create-app template in the same task | Compliant | `[...slug]/page.tsx` and its template mirror changed together; files verified byte-identical |
| root AGENTS.md | No `any`, no one-letter names, no inline comments on untouched code | Compliant | One import plus one identifier substituted |
| root AGENTS.md | Prefer package-level imports over deep relative paths | Compliant | `@open-mercato/shared/lib/scope/cookies` everywhere |
| packages/shared/AGENTS.md | Library directory documents the routing surface | Compliant | `scope/` row added |
| .ai/lessons | A new cross-package `@open-mercato/shared` subpath gets an explicit `exports` entry | Compliant | `./lib/scope/cookies` added to `packages/shared/package.json` (2026-10-20) |
| BACKWARD_COMPATIBILITY.md §4 | A moved implementation keeps its old import path working | Compliant | Both `core` paths are permanent re-export bridges; no export removed or renamed |
| BACKWARD_COMPATIBILITY.md §4 | `@deprecated` on a re-exported old path | Deviation, declared | See *Migration & Backward Compatibility*: these paths are not being retired, so the annotation would be false. Matches existing practice (`inbox_ops/lib/htmlToPlainText.ts`, `planner/api/helpers.ts`, `registry.ts`'s `resolvePageRouteMetadata`). Raised for the record at the maintainer's request |
| .ai/specs/AGENTS.md | Risks & Impact Review, Final Compliance Report, Changelog | Compliant | Added in this revision |

### Internal Consistency Check

| Check | Status | Notes |
|-------|--------|-------|
| Every remaining copy of the wire format is named | Pass | Repository-wide sweep for both literals outside tests and fixtures, against `main` as of 2026-12-08 (`639c65c49a`), leaves only the two `OrganizationSwitcher` files and the enterprise SSO callback, all named in *Deliberately out of scope*, and the cookie names quoted in prose (comments and the OpenAPI descriptions of `login.ts` and `logout.ts`) |
| Spec claims match the code | Pass | The "carries no constant duplication" claim about the template switcher was inaccurate and is corrected |
| Risks cover all write operations | Pass | No writes; the write *of the cookie itself* is covered by the blank-cookie risk |
| Tests are non-vacuous | Pass | Mutation claims listed under *Testing* |

### Non-Compliant Items

None. One declared deviation (`@deprecated`), reasoned above and awaiting a maintainer's
note on the record.

## Changelog

### 2026-12-08

- Merged `main` again (`639c65c49a`). The textual conflicts were import blocks in
  `lib/auth/server.ts` (`main` added encryption helpers, `parseBooleanWithDefault` and the
  `isSuperAdminAuth` re-export) and `ui/src/backend/injection/eventBridge.ts` (`main` now
  imports `BRIDGE_RECONNECTED_EVENT_ID`).
- The merged tree did not compile: #11836 added a selection check to `lib/crud/factory.ts`
  that named the `SELECTED_ORG_COOKIE` this change removes. It now calls
  `parseSelectedOrganizationCookie`, which gives the same answer for every cookie header
  (a blank value already meant no selection there); a new test case pins the blank case.
- Re-swept for the literals: `main` gained copies in `lib/frontend/organizationEvents.ts`
  (#8531), `auth/api/login.ts` and onboarding's `verify-redirects.ts` (#10490) and
  `availability/lib/organizationScope.ts` (#10996). All four now use this module.
  `readRequestOrganizationScope()` from #8531 is the second caller that must tell blank from
  absent, so the module header and *The callers that must still tell blank from absent* now
  name it. The enterprise SSO callback (#11536) is added to *Deliberately out of scope*, and
  the `OrganizationSwitcher` line numbers there are updated.
- `packages/shared/AGENTS.md`: the `scope/` row is shorter (335 → 256 bytes) and also covers
  expiring the cookies. `main` began ratcheting the `packages/shared` chain on 2026-12-05
  (#11616), after this row was written, so the chain's baseline is re-recorded for the row's
  remaining 214 bytes, as `.ai/docs/agent-instructions.md` prescribes.

### 2026-11-10

- The PR was retargeted from `develop` to `main` (2026-10-21), and `main` had moved 496
  commits. Merged `main`. The three conflicts were import blocks only: `lib/auth/server.ts`
  (`main` added `findOneWithDecryption`), `directory/utils/organizationScope.ts` (`main`
  added the API-key session imports) and the Library Directory table in
  `packages/shared/AGENTS.md` (`main` rewrote the `search/` row).
- Re-swept for the literals: `main` gained two copies, `readPersistedScope()` in
  `lib/frontend/organizationEvents.ts` (#7484) and the logout cookie expiry in
  `auth/api/logout.ts` (#7516). Both now use this module. `readPersistedScope()` reads a
  blank cookie as no selection, which is the selection parsers' semantic, so the
  replacement is behaviour-identical. Removed the obsolete *Deliberately out of scope* entry
  for `organizationEvents.ts`.

### 2026-10-20

- Added an explicit `./lib/scope/cookies` entry to `packages/shared/package.json`'s
  `exports`, per `.ai/lessons/new-shared-deep-import-paths-should-get-explicit-export.md`
  (review on #5715). Corrected the two statements that said the wildcard made a
  `package.json` change unnecessary, and added the lesson to the Compliance Matrix.
- Merged `develop`. The textual merge was clean but did not compile: #7413 made the
  dispatcher's `auth_token` decode in `lib/auth/server.ts` call the private
  `decodeCookieValue`, which this change removes. It now calls `decodeScopeCookieValue`,
  which behaves identically (percent-decode, raw text on a malformed escape, so `verifyJwt`
  rejects the token instead of the request throwing).

### 2026-10-11

- Merged `develop` (now possible: the fork's push token gained the `workflow` scope that
  `develop`'s workflow-file changes require). Clean merge.
- Collapsed `SCOPE_COOKIE_NAMES` in `packages/ui/src/backend/injection/eventBridge.ts` onto
  `SELECTED_ORGANIZATION_COOKIE` / `SELECTED_TENANT_COOKIE`, as the 2026-10-09 entry deferred.
  Moved from *Deliberately out of scope* to *Overview*; the re-sweep against current `develop`
  finds no other copy.

### 2026-10-09

- `develop` had moved 434 commits and conflicted on one line of `lib/crud/factory.ts`, where
  `develop` added `import { resolveTranslations }` at the same spot as this branch's
  `SELECTED_ORGANIZATION_COOKIE` import. Moved this branch's import up beside the
  `lib/auth/server` import, which it groups with anyway; the branch now merges into current
  `develop` cleanly. No behaviour change.
- Re-swept for the literals: `develop` gained a new copy in
  `packages/ui/src/backend/injection/eventBridge.ts` (#6932). Named under *Deliberately out
  of scope* and in the Internal Consistency Check so the sweep claim stays true.

### 2026-08-28

- Addressed review feedback on [#5715](https://github.com/open-mercato/open-mercato/pull/5715).
- Collapsed the remaining plain `om_selected_org` literal in
  `apps/mercato/src/app/(backend)/backend/[...slug]/page.tsx` onto
  `SELECTED_ORGANIZATION_COOKIE`, and mirrored it into the `create-app` template as the root
  `AGENTS.md` template-sync rule requires.
- Corrected *Deliberately out of scope*: it now names both `OrganizationSwitcher` files rather
  than only the template one, and no longer claims they carry no constant duplication — they
  inline the two cookie names across seven lines; only the sentinel is imported.
- Added the Risks & Impact Review, Final Compliance Report and Changelog sections required by
  `.ai/specs/AGENTS.md`.
- Added a `scope/` row to the Library Directory table in `packages/shared/AGENTS.md`.

### 2026-08-27

- Initial implementation: `packages/shared/src/lib/scope/cookies.ts` added; `core`'s
  `modules/directory/constants` and `modules/directory/utils/scopeCookies` turned into
  re-export bridges; inlined copies removed from `lib/auth/server.ts`, `lib/crud/factory.ts`
  and `organizationScope.ts`; three test files added or extended.
