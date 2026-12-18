# `ledger` BDD scenarios

Given/When/Then scenarios for the `ledger` module, run with
[`@cucumber/cucumber`](https://github.com/cucumber/cucumber-js) via
`npm run test:bdd` (config: `.ai/qa/tests/cucumber.config.cjs`). This is
the module's first BDD infrastructure — before this task the repo had no
`.feature` files and no Cucumber dependency anywhere.

Ordering: these scenarios were written before the unit and integration
tests, deliberately — they read as a business-facing contract derived
from the spec, which the unit/integration tests then implement against.

## Why Cucumber, why `ts-node` was rejected (and `tsx/cjs` later replaced too)

**Update:** the require hook this section originally settled on,
`tsx/cjs`, is no longer what actually runs —
see "Verification status" below for why it was swapped for
`cucumber-ts-register.cjs`. The `ts-node` findings right below are
still accurate and are why `ts-node` was never an option either way.

Validated with an isolated npm spike (outside this repo, in a scratch
directory using the exact `typescript`/`tsx` versions this repo's root
`package.json` pins) before writing anything here:

- `ts-node@10.9.2` with `requireModule: ['ts-node/register']` throws
  `TypeError: Cannot read properties of undefined (reading 'fileExists')`
  inside `ts-node/dist/configuration.js` when paired with
  `typescript@7.0.2` — the exact version this repo's root `package.json`
  pins. Reproduced directly, not assumed.
- Switching the require hook to `tsx/cjs` (this repo already has `tsx`
  as a devDependency, `^4.23.12`) fixed this immediately; a real Cucumber
  suite ran and passed with it in the spike.
- `cucumber-js`'s `paths` glob array does not support `!`-prefixed
  negation for exclusions (tested directly). That is why
  `.ai/qa/tests/cucumber.config.cjs`'s `paths`/`require` entries are a
  single literal, non-wildcard-prefixed path
  (`packages/ledger/src/modules/ledger/__bdd__/...`) instead of a
  repo-root glob — it structurally avoids matching stale nested
  worktree copies (the same hazard `playwright.config.ts` documents
  handling for `.ai/tmp/`/`.ai/cezar/worktrees/`) without needing
  exclusion syntax at all.

## Scenario source

Derived from `.ai/specs/2026-08-18-general-ledger-core-engine.md`'s own
**User Stories**, **Invariants**, and **Edge Cases & Failure Scenarios**
sections, plus the domain events declared in `../events.ts` — not from
the original Event Storming brief, which was confirmed not committed to
this repo and so is unavailable here.

## Step definitions call real command handlers, not reimplementations

Every wired-up step definition imports the actual command module (e.g.
`../commands/postJournalEntry`), which registers the real handler with
`commandRegistry` exactly like a real route handler loading it would.
The step then calls `commandRegistry.get(id)!.execute(input, ctx)` — see
`support/world.ts`. The goal is for these scenarios to exercise
production code, not to duplicate its logic in a fake, mirroring the
concern `currencies/commands/__tests__/scope.test.ts` raises for its own
Jest tests (mocking too much of the command under test defeats the
point of testing it).

`support/world.ts`'s `FakeEntityManager` is a hand-written, in-memory
stand-in for MikroORM's `EntityManager` — modeled directly on
`scope.test.ts`'s own `buildEm()` helper (same intent: fake the
persistence layer, not the command), but built from plain closures over
a `Map` instead of `jest.fn()` mocks, since Cucumber has no bundled
mocking library. It implements only the calls the commands under test
actually make (`find`/`findOne`/`count`/`create`/`persist`/`flush`/
`fork`/`begin`/`commit`/`rollback`, plus the one raw-SQL escape hatch
`postJournalEntry.ts` uses for `journal_entry_sequence`) — read it before
extending these scenarios to a command that needs a call it doesn't yet
support.

## Verification status — please read before trusting this suite blindly

**Update:** part of the original version of this section was wrong, and
it's worth saying so plainly rather than leaving a stale caveat in place.
Writing this module's Jest unit tests uncovered that the main checkout
this worktree branches from already has a full, real `yarn install` —
1582 packages, including `jest`, `ts-jest`, `typescript-js` (the JS-based
TypeScript 6.0.3 alias `scripts/jest-mikroorm-transformer.cjs` redirects
to), `@mikro-orm/core`, `@mikro-orm/decorators`, and `tsx`. Node's own
directory walk-up for module resolution reaches that install from
*inside* this linked worktree (worktrees don't get their own
`node_modules`, but they don't need one when an ancestor directory
already has a real one) — which is exactly how
`postJournalEntry.test.ts` / `reverseJournalEntry.test.ts` /
`fiscalPeriods.test.ts` were actually run and confirmed green, not just
designed. "No yarn install was possible here" was too pessimistic; the
accurate statement is "this worktree's own `node_modules`/`dist` are
empty, but an ancestor directory's real install covers it."

Re-running `cucumber-js` for real with this corrected understanding
found two genuine bugs in what shipped originally, both now fixed:

- `cucumber-module-aliases.cjs`'s `ROOT` computation was off by one
  directory level (`.ai/qa/tests` → `..`/`..` lands on `.ai`, not the
  repo root) — every aliased `require()` was resolving one level too
  shallow. Fixed to `..`/`..`/`..`.
- The alias table only covered `@open-mercato/shared/*` and
  `#generated/*`. Running for real showed `resolveTranslations()`'s own
  import chain reaches `@open-mercato/cache` too (and, by the same
  logic, potentially `@open-mercato/core`, `@open-mercato/queue`,
  `@open-mercato/search`, etc., depending on what a given command pulls
  in). The table now mirrors `jest.config.cjs`'s `moduleNameMapper` in
  full, matching this file's own stated design intent, rather than a
  guessed subset.

With both fixes in place, `cucumber-js` gets meaningfully further —
past module resolution entirely — and then hits a real, more precise
blocker than "environment couldn't be verified":

- **`tsx/cjs`'s (esbuild-based) decorator transform is not compatible
  with `@mikro-orm/decorators`' runtime expectations**, at least for
  some entity files reached transitively (observed on
  `packages/core/src/modules/entities/data/entities.ts`, pulled in via
  `resolveTranslations()`'s module-registry traversal — not one of the
  `ledger` module's own entity files, which never got far enough to be
  reached in this run). The failure is
  `TypeError: Cannot read properties of undefined (reading 'constructor')`
  inside `@mikro-orm/decorators/legacy/PrimaryKey.js`, thrown from
  TypeScript's generated decorator-application helper. This module's
  Jest suite loads ledger's own decorator-based `data/entities.ts` successfully
  in the same environment — via `ts-jest`, which transforms with the
  real TypeScript compiler (aliased to `typescript-js`, TS 6.0.3),
  not esbuild. That is the concrete difference: **ts-jest's decorator
  output works with `@mikro-orm/decorators`; `tsx`'s esbuild-based one,
  at least as configured here, does not.**
- A first attempt at swapping the require hook from `tsx/cjs` to
  `ts-node/register` (with the same `typescript`→`typescript-js`
  `Module._resolveFilename` redirect `jest-mikroorm-transformer.cjs`
  uses) did not immediately resolve this in a quick trial — `tsx/cjs`'s
  own `.ts` extension handler was still taking precedence because it
  was left registered in `cucumber.config.cjs`'s `requireModule` list
  alongside it, not replaced. This needs the config's `requireModule`
  actually swapped (not appended to) and re-tested — a concrete,
  scoped next step, not a re-opened mystery.
- `postJournalEntryCommand.execute()` and
  `reverseJournalEntryCommand.execute()` both call the real, unmocked
  `resolveTranslations()` directly (Cucumber has no `jest.mock()`
  equivalent) — this run confirms that call chain is what pulls in the
  broader module registry (and hence the unrelated `entities` module's
  decorator-based entities) in the first place. Whether
  `resolveTranslations()` itself resolves cleanly once the decorator
  issue is fixed is still unconfirmed.

**Bottom line:** the three feature files wired to real command execution
(`fiscal_period_locking`, `journal_entry_balance`,
`journal_entry_reversal`) are derived from the spec and call the real
command handlers against a from-first-principles fake persistence
layer — and are now confirmed to get past config/module-resolution for
real, with a specific, fixable decorator-transform issue as the
remaining blocker, rather than an unverified "should work in theory."
That is meaningfully more verified than the original version of this
section claimed, but still short of a green run — please don't read
this as "confirmed passing" until that last issue is resolved and the
suite has actually finished a run.

**Update (2026-09-23):** that issue is resolved, and this suite has
finished a run — `npm run test:bdd` now passes end to end (19
scenarios at the time, 0 pending; see the account-type/account-scenarios
subsection below for a second gap that was still open at the time this
paragraph was written, since also resolved). The fix was to actually
swap `cucumber.config.cjs`'s `requireModule` from `tsx/cjs` to a
hand-written TypeScript-compiler-based require hook
(`cucumber-ts-register.cjs`, using `ts.transpileModule` via the
`typescript-js` alias — the same approach
`scripts/jest-mikroorm-transformer.cjs` already uses for this module's
Jest suite) rather than appending it alongside `tsx/cjs`, which is as far as
the abandoned first attempt described two paragraphs up got.

### Verification status: account-type / account scenarios

**Update (2026-09-23):** resolved.
`packages/core/generated/entities.ids.generated.ts` exists in this
checkout (confirmed by listing `packages/core/generated/`), so
`commands/ledgerAccounts.ts`/`commands/ledgerAccountTypes.ts` load
without error, and `account_type_immutability.steps.ts`/
`delete_blocking.steps.ts` are now wired to the real
`ledger.updateLedgerAccountType` / `ledger.updateLedgerAccount` /
`ledger.deleteLedgerAccount` / `ledger.deleteLedgerAccountType`
commands, the same way the other five feature files' step definitions
call their real commands. All 19 scenarios across all 7 feature files
now pass; none are `pending` any more.

**Update (2026-10-23):** `journal_entry_line_currency.feature` (8 scenarios:
mixed-currency entry, header defaults, missing original amount, missing rate,
inconsistent amount, exchange-difference line, account-currency mismatch,
reversal keeping currency/rate/original amount) and
`ledger_account_currency.feature` (3 scenarios) cover the currency, rate and
original amount stored on every line and the immutable account currency.
All 30 scenarios across 9 feature files pass.

(Kept below for the record — this was accurate when these two feature
files were first written, before `#generated/entities.ids.generated`
existed in this checkout.)

`account_type_immutability.feature` and `delete_blocking.feature` originally
went further: their step definitions were all deliberately `'pending'` (no
logic at all), because `commands/ledgerAccounts.ts` and
`commands/ledgerAccountTypes.ts` both import
`#generated/entities.ids.generated` at module top level (for
`CrudIndexerConfig.entityType`), and — concretely confirmed by listing
`packages/core/generated/` in this checkout at the time — that generated
file did not exist. `require`-ing either command module as-is would have
thrown before any step even ran.

### Update (2026-10-13, PR #6340 review)

`npm run test:bdd` passes end to end: 35 scenarios in 11 feature files, none
pending. The review of PR #6340 added the scenarios for the numbering rule
(`account_numbering.feature`), the frozen type and account numbers
(`account_type_immutability.feature`), the reversal date
(`journal_entry_reversal.feature`), overlapping periods and generating twelve
consecutive monthly periods (`fiscal_period_definition.feature`), unlocking a
period (`fiscal_period_locking.feature`), the append-only entry
(`posted_entry_immutability.feature`) and the document type and number on an
entry (`journal_entry_document.feature`). The scenario about an account type's
parent in `delete_blocking.feature` is gone together with the parent columns.

`posted_entry_immutability.feature` checks that no command or API route edits
or deletes a posted entry. The database trigger behind it
(`journal_entries` blocks UPDATE and DELETE) cannot run in the in-memory fake,
so it is covered by `TC-GL-006` in `__integration__/`, which runs against a
real database.

### What this doesn't verify

`npm run test:bdd` exercises every command against the hand-written
`FakeEntityManager` in `support/world.ts`, not a real Postgres database —
see "Step definitions call real command handlers, not reimplementations"
above for what that does and does not cover. A real
`yarn install && yarn generate && yarn build` followed by an
integration-test run against actual Postgres is still the
stronger verification, and worth doing before this BDD pattern is
extended to another module; this suite passing green is not a
substitute for that.


## Default Chart of Accounts (OM-16–OM-20) — added after the initial 7 feature files

`features/default_chart_of_accounts_import.feature` /
`step_definitions/default_chart_of_accounts_import.steps.ts` cover the
`ledger.importDefaultChartOfAccounts` command (see
`.ai/specs/2026-09-15-default-chart-of-accounts.md`, PR #6137), wired the
same way as every other feature file above: real command execution via
`commandRegistry`/`executeCommand`/`buildCommandContext` against
`support/world.ts`'s fake persistence layer, no reimplementation of the
command's own logic.

**Scenario source, this feature specifically:** this spec doesn't carry
separate "User Stories"/"Edge Cases & Failure Scenarios" headings the way
`2026-08-18-general-ledger-core-engine.md` does — these six scenarios are
derived instead from its **Problem Statement** (the "faster starting
point than building from zero" business need), **Design Decisions** (the
empty-chart-of-accounts precondition, soft-deleted rows never blocking a
re-import, imported rows being ordinary/editable afterward, imported rows being announced for search
and subscribers), and
**Testing Strategy** sections, matching the same scope
already covered by the Jest unit suite
(`commands/__tests__/importDefaultChartOfAccounts.test.ts`).

**Permission enforcement is intentionally not a scenario here**, for the
identical reason the Jest suite's own header comment documents: every
command in this module (`ledgerAccountTypes.ts`/`ledgerAccounts.ts`
included) enforces permissions exclusively at the HTTP route layer, never
inside `execute()` — there is nothing for a command-level scenario
(Cucumber or Jest) to observe.

**Verification status:** confirmed. The sandboxed environment these
five scenarios were originally written in had no `@cucumber/cucumber`
package reachable from its `node_modules` at all (the same category of
gap `OM-20` hit for `yarn generate`), so wiring was first checked only by
hand — every `Given`/`When`/`Then`/`And` line in the `.feature` file
matched exactly one registered step pattern in the `.steps.ts` file,
confirmed by extracting both lists programmatically and comparing them
1:1. `npm run test:bdd` was then actually run from the worktree root (not
`apps/mercato` — the script lives in the root `package.json`, and the
config path it passes is relative to the repo root) in an environment
with this branch's real dependencies installed: **24 scenarios (24
passed), 99 steps (99 passed)** — the prior 19/19 plus these 5, no
failures, no pending steps.
