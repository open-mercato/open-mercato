# Searchable terminal module picker

Open [index.html](index.html) locally to try both prompts. The comparison uses synthetic catalog rows and an excerpt of the CRM starter transcript. Reset restores the initial searchable prompt and clears picks, search and scenario. No packages are installed and no real scaffold is written.

- **Source and flow.** [Structured Catalog Module Installation](../../../../specs/2026-11-05-structured-catalog-module-installation.md) and [Per-Module Picker](../../../../specs/2026-06-09-create-app-module-picker.md). A developer creating a CRM app starts at the catalog prompt, makes zero or more picks, and reads the resulting manual plan.
- **R1 — Catalog.** Both prompts receive the same eligible rows in the same order. The fixtures include a preset-installed package and a line without an install instruction to exercise existing exclusion messages.
- **R2 — Required dependencies.** Pick by package and module. The hidden worker required by Durable Data Sync is planned first. A selected module can reuse an existing preset dependency. Missing required modules retain the existing warning and manual plan behavior.
- **R3 — Optional capabilities.** The two sample CRM advice lines follow the current preset inventory layout and labels. They remain outside search and the install plan.
- **R4 — Terminal output.** Match existing numbered and padded rows, license and trust copy, two-space plan/command indentation, the four-space plan warning, and the saved-plan path. The searchable prompt adds filtering, keyboard toggles and a count.
- **A1 [ASSUMPTION].** The proposed key bindings are Enter to confirm and Up/Down plus Space to choose. Browser buttons support mouse access and repeatable design review. The production implementation must verify behavior in a real PTY, including Ctrl+C, terminal fallbacks and cursor behavior. There are no fragment routes in the artifact. The in-artifact Back button reopens the picker.
- **A2 [ASSUMPTION].** The simulated list and partial next-step transcript are representative. The module fixtures do not establish registry availability or a complete preset inventory. There was no synthetic panel.

## Review checklist

| Walkthrough | Observed result | Evidence |
| --- | --- | --- |
| Open proposed search and look at the optional block | Existing terminal heading and two optional enable lines appear. Optional capability names stay outside catalog choices. | [Entry](evidence/01-search-entry.png) |
| Search for `DuRaBlE Data`; use Down and Space | One match. Focus is visible and the row toggles as expected. | [Filtered selection](evidence/02-filtered-selection.png) |
| Search for an absent module, then clear | The empty state retains the selection count. Clear restores the full list and focus. | [Empty search](evidence/03-no-matches.png) |
| Select `@northstar-demo/records-export` and confirm | The selected package stays distinct. The hidden worker precedes Data Sync, the collision warning is indented and repeated next to its command, and optional advice stays outside the plan. | [Manual plan](evidence/04-manual-plan.png) |
| Select `2,6` in the current numbered prompt | Invalid input can be corrected. Numbered rows and resulting plan text match the current CLI for the fixture, including whitespace. | [Current prompt](evidence/05-current-numbered-list.png) |
| Confirm a missing requirement, a compound recipe, and an empty selection | Missing core advice and the existing plan appear together. The compound command matches the CLI. Empty selection produces no catalog plan. | Chromium assertions |
| Select offline or unsupported version | Existing notice appears and continuing proceeds with the preset. | Chromium assertions |
| Return to the picker and reset | Back restores focus and selections. Reset clears them. | Chromium assertions |
| Open at 390 px in light theme, then confirm S3 storage | Rows and long commands wrap without horizontal overflow. | [Narrow picker](evidence/06-narrow-light.png), [narrow plan](evidence/07-narrow-plan.png) |

Verification passed in Chromium with the repository's Playwright provider. The comparison used the current `runCatalogStep` and `printCatalogNextSteps` against the same controlled catalog, with byte-for-byte assertions on numbered rows and plan excerpts. It exercised the prototype in both themes and recorded no page errors. The comparison is a browser demonstration of the proposed terminal behavior. It cannot verify a production searchable prompt or publisher rollout.
