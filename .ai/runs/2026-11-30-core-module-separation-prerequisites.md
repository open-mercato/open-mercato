# Core business module separation prerequisites

## Goal

Advance the four prerequisites in #10144 in one PR: dependency integrity (#8784), a current ownership inventory with work by owner (#6733), Sales document dependency removal (#2113), and optional Upgrade Actions packaging (#2071). Record the merge order and the open Business Rules decision in #9217.

Source doc: .ai/specs/2026-11-05-issue-8784-module-dependency-integrity.md

Related design: #9678 and .ai/specs/2026-11-23-module-owned-upgrade-actions.md.

## Implementation plan

1. Verify the existing PRs and plan from current main. Work in isolated branches and consolidate into this PR.
2. Implement the optional dependency contract, dependency diagnostics, and a packed kernel-only validation target using the existing generator, module facts, and standalone tooling.
3. Refresh the candidate ownership inventory, verify the original findings against current code, and assign the remaining work to module owners.
4. Use owner-provided Catalog and Customers operations from Sales. Preserve current scope, locks, snapshots, and command undo behavior.
5. Specify and implement the opt-in Upgrade Actions package, preserving legacy behavior through the repository's compatibility rules. Keep the existing API functional and deprecated for the compatibility window. #10475 continues to track the distinct operator CLI and module-owned action catalog.
6. Review #9217 against the code that already landed and the current extraction design, then document the merge implications.
7. Combine the worker changes, run focused tests and the configured ordered validation, and independently review the integrated diff.

## Risks

- The existing published package exports, API and ACL identifiers, and database history need compatibility coverage.
- A kernel boot where business modules are disabled does not prove a packed app starts with those packages physically absent.
- The ownership audit's candidates are structural leads that need review before any remediation.
- The Sales boundary must use the active transaction for foreign reads and preserve row lock and undo semantics.
- #9678 keeps Business Rules required. Treat #9217 item 8 as a maintainer decision and preserve the existing requirement in this run.

## Progress

PR: #11257

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Prerequisites

- [x] 1.1 Implement optional dependency verification and module diagnostics — ca6c0ff026
- [x] 1.2 Add the packed kernel-only validation target — ca6c0ff026
- [x] 1.3 Refresh the ownership inventory and assign remaining work by owner — 0764117f3c
- [x] 1.4 Move Sales document entity access behind owner contracts — 05ef9180e4
- [x] 1.5 Document the optional Upgrade Actions package and migration path — 770be8ce09
- [x] 1.6 Move Upgrade Actions behind explicit activation — b09003fd73

### Phase 2: Verification and handoff

- [x] 2.1 Verify the Workflows merge sequence — 0764117f3c
- [x] 2.2 Combine changes and run targeted and repository validation — e02038ea9a
- [x] 2.3 Complete independent review and publish the verification evidence — 545d40c109


## Verification

- Local Node 24.22.3 passed the full configured gate, including all 52 workspace test tasks and the production app build at `e02038ea9a`. The subsequent source diff only documents the deprecation version.
- The integrated revision passed the packed kernel CI smoke with production build and startup, a disposable database and HTTP 200 from the authenticated profile endpoint. The smoke verifies the exact 12-module registration and absence of separate business packages. Core still bundles its business source during this preparation stage.
- The peer dependency and coupling guards passed. Independent review confirmed the scoped owner reads, data-only Workflows discovery, and functional deprecated API bridge.
- The banner is opt-in now. Transfer the deprecated Upgrade Actions endpoint after the compatibility window. The historical remediation and preset browser/visibility work in #8784 remain tracked.
