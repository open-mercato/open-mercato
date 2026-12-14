# Structured Catalog Module Installation

- **Status:** Consumer implemented in `packages/create-app` (searchable terminal picker, validated `installationByLine` recipes with exact legacy parity gate, local disabled-core advice). External catalog publisher dual-publication rollout remains follow-up.
- **Date:** 2026-11-05. Revisited 2026-12-01.
- **Scope:** OSS, create-mercato-app and coordinated catalog publication.
- **Requested architectural reviewer:** @wojciechszyjka

## TLDR

Keep the existing catalog feed, eligibility rules, dependency resolution, and manual scaffolding plan. Add a searchable terminal picker over the eligible rows. Introduce typed installation recipes only where they can reproduce the instructions accepted today, reusing the existing local command renderer.

## Problem Statement

The terminal picker prints a numbered list and asks for a comma-separated selection. Finding a module in a long list means scanning it by eye. Shared module IDs make it important to retain the selected package as the list narrows.

After [PR #8777](https://github.com/open-mercato/open-mercato/pull/8777), create-app already parses legacy command strings into typed steps, checks those steps against the catalog entry, and renders local instructions. The remaining design work is to accept typed inputs without narrowing the combinations the published catalog uses. Disabled-core advice still takes a separate path in `reportSelection`, outside the renderer.

## Overview

| Existing owner | Contract this proposal preserves |
| --- | --- |
| [Catalog loader and eligibility](../../packages/create-app/src/lib/catalog/fetch-catalog.ts) | Same `picker.json` URL and `OM_MODULES_PICKER_URL` override, schema v1, retries and timeouts, supported release-line selection, catalog row order, non-core and verified-line filters, and per-line command validation. |
| [Catalog step](../../packages/create-app/src/lib/catalog/catalog-step.ts) | Same preset exclusion, notices, license and source metadata, package disambiguation, route warnings, and offline behavior. The searchable prompt receives the exact same eligible rows. |
| [Dependency resolver](../../packages/create-app/src/lib/catalog/selection.ts) | Same package + module identity, transitive `requires` ordering, preset satisfaction, ambiguity and missing-requirement diagnostics, and manual plan contents. |
| [Scaffolder output](../../packages/create-app/src/index.ts) and [preset inventory](../../packages/create-app/scripts/preset-inventory.mjs) | Same success and next-step lines, output indentation, plan path, and separate `Inactive optional capabilities` report derived from `optionalRequires`. |
| [CLI installer](../../packages/cli/src/lib/module-install.ts) | Same add and enable operations, module validation, third-party opt-in and generation behavior. |

## Proposed Solution

### Searchable terminal picker

As a scaffolder user, I can filter eligible catalog modules by title, module ID or npm package, select several entries, and clear the filter without losing my picks. As a user reviewing the result, I can see the same required rows, warnings, optional-capability advice, and manual commands I would get today from equivalent selections.

[Open the interactive terminal comparison](../prototypes/discovery/cli-module-picker/revision-001/index.html). Its two prompts use the same fixture rows. The proposed prompt adds search, keyboard toggles and a selection count. The current prompt accepts numbers and demonstrates the same plan for comparison.

- Keep the existing terminal heading, indentation, row order, source and license text, warnings, and package names for shared IDs. Search matches case-insensitively across the complete eligible list. A blank query restores all eligible rows in source order. The filter keeps each row's original identity and number even if only one of several same-ID rows is visible.
- Keep selections by package + module across query changes. Up and Down move among matches, Space toggles a focused row, and Enter confirms the current picks, including none. A focused search input accepts spaces in its query. Clearing an empty result restores the list and keeps selection. Preserve Ctrl+C cancellation and the numbered prompt for terminals without the capabilities the searchable prompt needs.
- Fit the searchable frame to the terminal's physical rows, including wrapped content and warnings. On cancellation, both picker modes exit 130 and show where the scaffold was kept.
- Resolve picks against the complete original eligible list, even if a required module is hidden by the active query. Existing `required by another pick` annotations, missing and ambiguous requirement warnings, route warnings, and dependency-first command order still come from the current resolver. A missing requirement retains the current warning and whatever manual plan the current resolver produces.
- Keep the preset's optional capabilities in its own report, with the original two-space indentation and manual enable advice. They never enter search results or get auto-selected as catalog requirements. Keep core toggles outside this proposal.
- After confirmation, preserve `Success! Created …`, the existing next steps and the catalog plan output, including warning/comment/command indentation and `.mercato/catalog-selection.json`. Blank selection produces no catalog plan. `--modules`, `--no-module-picker`, noninteractive and imported-app behavior stay on their existing paths.

### Structured recipes and disabled-core advice

Keep one parser-to-renderer path. An additive recipe field supplies the same ordered step representation the existing parser builds. The legacy command continues to determine eligibility during adoption. Use a typed recipe for an already eligible entry only after validating it and proving that it renders exactly the same line-specific instruction. A missing, invalid or mismatched recipe uses the current validated instruction and records a publisher-facing parity failure. For lines with no published legacy command, the audit only reports invalid recipes. Advising how to enable disabled core modules should use the locally known core package and validated module ID. Core advice stays outside the picker and its saved plan.

## Architecture

```text
existing catalog fetch and eligibility → full ordered eligible rows
                                          ├─ existing numbered prompt
                                          └─ searchable terminal prompt
                                                    ↓
                                      existing resolver and plan output

verified legacy steps ────────────────────→ existing step renderer
optional typed steps → validate and compare ─┘
```

The two workstreams can ship independently after review. Search depends on the existing prompt inputs and resolver, so it can ship against a legacy-only catalog. Keep rendering and structured normalization private to create-app. Reuse its internal step types, validation and renderer before considering a shared package or new dependency.

## Data Models

Add an optional `installationByLine` map to each schema-v1 entry. A recipe holds a bounded ordered list of steps. Refer to the entry's existing `from`, `id`, `locator` and `verifiedOn` for context. The step vocabulary must cover the existing allowlist:

| Step | Typed values |
| --- | --- |
| Module add | Exact npm package and version, optional module ID. Derive and validate third-party opt-in under the existing package-scope rule. |
| Module enable | npm package and explicit module ID. |
| Package add | One or more exact npm package/version pairs. |
| Environment flag | Validated enable-flag key. Value, target file, and spelling come from the fixed renderer. |
| Generate | No arguments. Use the fixed generation instruction. |

A two-case npm/installed model would omit current recipes. The [checked-in published catalog snapshot](../../packages/create-app/src/lib/catalog/__fixtures__/picker-live-2026-11-05.json) includes a package add followed by an enable flag and generation, and enterprise recipes that only enable flags and generate. Cover compound instructions and multi-package recipes in the same model. Keep the existing schema-v1 plan fields, including `modules[].install`, `commands` and selection reason. A typed copy in the saved plan can wait until it has a consumer.

## API Contracts and Validation

- For each eligible entry, validate a structured recipe only for the selected, verified line. Apply the existing grammar limits and entry-level package, consent and enterprise-flag checks to raw typed input. Reject unknown step kinds or keys and raw executable text. The local renderer supplies the command form and ordering.
- Compare the full rendered recipe with the existing validated command before using it. Preserve packages, selectors, module IDs, flags and order. The current legacy parser therefore remains the compatibility authority during dual publication, even for custom-catalog edge cases. Keep per-line legacy lookup and latest-line fallback exactly as implemented.
- Keep the existing parser and renderer as the limit of accepted forms during rollout. Strict identity or raw-input changes that would alter which entries qualify need separate compatibility review and a publisher audit. No structured recipe can introduce an eligible row or turn an ineligible entry into a plan.
- Generate disabled-core advice from the known core package and the same module-ID validator used by the command renderer. If the ID is invalid, show a diagnostic without an instruction. Continued use of `--modules` remains manual and plan-only.
- No install or command execution is introduced. Existing CLI operations and saved plan paths remain stable. New installation actions and custom installer behavior require separate review.

## UI/UX and Failure Scenarios

| Trigger | Required result |
| --- | --- |
| Search has no matches | Show the empty result and a way to clear the filter. Retain all picks and allow confirmation. |
| Search narrows a shared module ID to one package | Keep the package name visible and retain the correct package identity on confirm. |
| Required dependency is hidden, already in the preset, or unavailable | Resolve against the full eligible list and preset. Preserve current ordering, selected reason and warnings. |
| Preset declares an inactive optional capability | Print existing optional enable advice in the preset output. Keep it outside the catalog plan. |
| Catalog is unavailable or line is unsupported | Preserve the existing notice and continue with the chosen preset. |
| Structured recipe is absent, invalid or differs from its legacy projection | Keep the existing eligible rows and their current locally rendered instructions. Report the mismatch through publisher validation. |
| User confirms without picks | Keep the normal scaffold result and omit the catalog plan and manual catalog commands. |

## Migration & Backward Compatibility

1. Keep schema v1, existing endpoints, saved plans, exported helpers, CLI flags and output layout stable under [Backward Compatibility](../../BACKWARD_COMPATIBILITY.md). Search adds presentation only. The existing numbered prompt remains the compatibility path.
2. Ship consumer support with legacy behavior as the eligibility authority. Old and custom catalogs can continue publishing only `install` and `installByLine`. Users see identical locally rendered manual instructions for equivalent selections.
3. Identify the catalog publisher and owner before dual publication. The publisher builds typed recipes and emits both representations, then runs per-entry, per-line parity checks with old- and new-consumer fixtures. Its repository and deployment have yet to be verified.
4. Rolling back structured publication restores legacy-only input. Retain the bridge for at least one minor release from dual publication. Any later change to legacy fields, eligibility or the saved format requires its own migration and compatibility decision.

## Risks & Impact Review

| Risk | Severity / area | Mitigation | Residual risk |
| --- | --- | --- | --- |
| Search changes identity or dependency resolution as rows disappear | High / selection | Key picks by package + module. Resolve with the full eligible list and test filtered and unfiltered plans for equality. | Duplicate-ID and ambiguous requirement fixtures remain essential. |
| Typed recipes lose currently accepted compound instructions | High / compatibility | Reuse the full step vocabulary and require exact output parity against published and custom fixtures. | The publisher needs parity checks before every rollout. |
| Typed inputs expand accepted actions | High / trust | Share the existing allowlist and renderer, and require a matching validated legacy command. | Package trust and manual consent remain the user's responsibility. |
| Optional advice is mistaken for required dependencies | Medium / usability | Keep the preset output and planner rows separate, with explicit dependency reasons. | Long terminal output still needs readable narrow-terminal wrapping. |
| Search breaks cursor interaction on a limited terminal | Medium / usability | Keep the numbered prompt fallback and assert cancellation and empty selection in the CLI harness. | Terminal capability detection needs verification on supported platforms. |

## Acceptance Criteria and Test Coverage

- **Catalog boundary:** Keep fixture-based HTTP, line selection, retry, offline and explicit URL override tests. Compare eligible ordered identities, excluded rows and printed commands across legacy-only, parity-matched typed recipes and invalid/mismatched typed recipes. Cover all current step forms, bounded input validation and present-invalid legacy line behavior.
- **CLI journey:** Extend the [existing scaffolder harness](../../packages/create-app/src/lib/catalog/catalog-cli.test.ts) with a PTY-driven searchable prompt exercised against a local fixture. Cover changing and clearing a query, zero results, spaces, keyboard multi-select, same-ID package disambiguation, stable picks, empty selection, Ctrl+C and the numbered fallback. Compare both prompts' output and saved plans for the same picks, including the two-, three- and four-space indentation where the existing output uses it.
- **Dependencies and plan:** Preserve tests for transitive requirements hidden by search, missing/ambiguous requirements, satisfied preset peers, unavailable and installed catalog rows, version-specific instructions and route warnings. Assert the existing plan path and schema, no package or module installation, and optional capability output/marker parity using the existing preset inventory tests.
- **Core advice and CLI parity:** Add fixture tests for locally generated disabled-core advice and an invalid core ID. Verify generated add/enable arguments against the existing installer tests. Run create-app tests and the standalone smoke checks for the implementing change.
- **Publisher:** Check old-client fixtures, exact rendered parity and verified-line coverage before dual publication. Use committed catalogs and loopback fixtures so consumer validation needs no live catalog, credentials or demo data.

The affected paths are `GET picker.json` through the existing fetcher, the terminal prompt and notices, and the local plan file. Production CLI behavior will be verified through its own harness. Browser verification here covers the prototype only.

## Implementation Plan

1. **Prompt presentation:** Build the searchable prompt over the existing eligible list, preserve the numbered fallback and use the same resolver and printer. Add CLI parity tests in the same change.
2. **Structured recipes:** Reuse the typed steps already in the parser, add the validated recipe reader and exact parity gate, and locally render disabled-core advice. Add contract fixtures and compatibility tests.
3. **Publisher follow-up:** Confirm ownership, implement dual publishing and run parity checks with legacy and new scaffolders. Record the bridge's release window.

## Final Compliance Report

The updated draft covers the existing catalog and CLI contracts, carries forward the installed module and dependency rules, and specifies a fixture-based compatibility gate. The interactive prototype documents the terminal proposal. Maintainer approval, the production implementation and publisher verification remain future work.

## Changelog

- **2026-11-05:** Proposed per-line structured installation data, local rendering and a compatibility bridge.
- **2026-12-01:** Aligned the spec with #8777, preserved compound recipes and catalog eligibility, and added the searchable terminal prototype with required and optional dependency handling.
- **2026-12-01 (implementation):** Implemented the searchable terminal picker with numbered-prompt fallback, validated typed `installationByLine` recipes with exact legacy parity gating and publisher parity checker, locally rendered disabled-core advice, and PTY/unit/CLI-parity test coverage in `packages/create-app`. External catalog publisher dual-publication remains a follow-up.
- **2026-12-02:** Budgeted the picker by physical terminal rows, reported the retained scaffold on cancellation, and skipped comparisons for catalog lines without a published legacy command.
