# Complete module dependency integrity

Source doc: .ai/specs/2026-11-05-issue-8784-module-dependency-integrity.md

## Goal

Exercise each reduced starter preset in CI and show inactive optional capabilities in the CLI, scaffolder, and authenticated settings.

## Implementation plan

1. Reuse the dependency scan, module index, CLI diagnostics, and packed kernel build in #11257. Complete deployment guards and validate preset dependency and provider closure.
2. Exercise the reduced presets through the standalone integration runner and its CI workflow.
3. Generate the scaffolder capability inventory from module metadata and expose the authenticated Modules page.
4. Run the ordered validation gate and review the combined change.

## Risks

The existing PR has an active claim. Changes can be prepared locally from its head and integrated after ownership is available. The packed kernel is a separate runtime check from the reduced starter preset matrix. The stock CRM preset now enables Scheduler, so missing-Scheduler assertions need a custom module set.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Preset and module diagnostics

- [ ] 1.1 Complete deployment guards and preset dependency checks
- [ ] 1.2 Add the standalone preset browser suite and CI matrix
- [ ] 1.3 Resolve the remaining preset dependency findings
- [ ] 1.4 Expose inactive optional capabilities in scaffolding and settings

### Phase 2: Verification

- [ ] 2.1 Run ordered validation and review the combined change
