# Execution plan: catalog-decimal-price-typing

## Goal

Stop the product-create variant price inputs from losing characters while typing (`12,50` -> `12,0`, `1250`, `2,50`), which fails `TC-CAT-PRICES-002` ("preserves Polish decimal-comma price magnitudes") on every main-based branch.

## Scope

- Root-cause the lost keystrokes on `/backend/catalog/products/create` (product create page, `CrudForm`, shared inputs).
- Fix the product, not the integration test.
- Keep the #8574 mobile containment and the #9506/#9973 decimal-comma behavior.
- Add a unit test that reproduces the lost-character typing.

## Non-goals

- No change to price validation or the API price contract.
- No change to the `TC-CAT-PRICES-002` assertions.

## Implementation Plan

### Phase 1: Root cause and fix

- 1.1 Reproduce locally and identify the regressing commit.
- 1.2 Fix the product so every keystroke builds on the latest variant state, with a unit test.

### Phase 2: Verification

- 2.1 Run `TC-CAT-PRICES-002` against an ephemeral environment and the validation gate.

## Risks

- `CrudForm` is shared by every backend form; a fix there needs broad unit coverage.

## Investigation findings (2026-12-01, run blocked)

- **Not caused by ffbcdae276 (#8754).** Main's own CI already failed the first attempt of `preserves Polish decimal-comma price magnitudes` before #8754 merged: run 46665539102 (bcc0181e19), 46633552312 (f0ecd16b93, also failed `rejects negative and malformed prices`), 46609103958 (aa6a33e724) and 46604561234 (abc08b63e3, 08:10Z). Runs on near-identical code pass (07:22Z, 22:01Z), so the test is intermittent (roughly half of recent main runs). Main passes only through the retry; PR runs fail when both attempts lose. #8754's own branch failed before and after its test edit.
- **Mechanism, from the CI trace** (run 46681212906, artifact `integration-test-results-4`, `...imal-comma-price-magnitudes-retry1/trace.zip`): the DOM snapshot taken right after `pressSequentially('12,50')` returns shows the input at `12,`; about 90 ms later it shows `12,0`. So keystroke state updates were not committed before the next key event. React restored the controlled input to the last committed value (dropping `5`), and the late commit applied the value built from the restored DOM (`12,` + `0`). The failures `1250`, `2,50`, `,50` and the lost `fill('abc')` in the malformed-price test fit the same pattern.
- **Not reproduced locally** (macOS, headless Chromium, ephemeral env): 30+ runs across these setups all passed: the plain file, CPU throttling up to 8x, 6 to 30 extra price kinds, a default tax rate, `feature-check` delayed by 1.5 s, `/_next/static/chunks/` delayed by 0.9 s, and CI's enterprise flags with `OM_OPTIMISTIC_LOCK=all` (18/18).
- **Ruled out by code reading:** ProductBuilder effects; the CrudForm initial-values merge, custom-field defaults and onFieldChange dispatcher (revision guards hold); `setInjectedFormValue` and `onDataChange` callers (no widget on `crud-form:catalog.product` or `crud-form:*` writes values); the record_locks widget; the lazy AI chat (has its own Suspense boundary); the `Input` primitive (plain passthrough).
- **Next step:** find what keeps a discrete-input render from committing synchronously on CI's Linux runners. Candidates: a component suspending during the keystroke re-render, or a parent re-render racing ProductBuilder's closure-based `setVariantPrice`/`setVariantField`. A Linux Playwright container against the ephemeral app, or React Profiler/console instrumentation in a CI-only debug build, is the most direct way to capture it.

## Resume findings (2026-12-02)

- The earliest failing main run found in this pass was November 30 at `6357054d1a`. The two nearest sampled earlier runs passed, and the next retry on the failing run passed. This bounds the observed onset without identifying a causal commit. [Failing main job](https://github.com/open-mercato/open-mercato/actions/runs/46437942368/job/141928243540)
- The original CI retry's snapshot shows `12,` after typing returned and `12,0` 41 ms later. A later workflow attempt lost a different character on the first attempt and passed on retry. The trace has no native input-event or React commit sequence for the lost character. [Original trace artifact](https://github.com/open-mercato/open-mercato/actions/runs/46681212906/artifacts/15508807910)
- The unchanged `TC-CAT-PRICES-002` suite passed all six cases against an ephemeral production build using Linux Chromium. An instrumented copy of the decimal-comma scenario passed 12 times with Linux x86-64 Chromium, 6× CPU throttling, and three workers. The browser produced all 108 expected input events, and the DOM value matched the committed React prop after each event.
- Step 1.1 stays open. Capture native `keydown`, `beforeinput`, and `input` events and the committed input value on the hosted shard when the existing assertion fails. Use that evidence to identify which layer lost the character before changing the product.
- Hosted catalog-scoped CI passed 354 cases across two shards. The probe ran eighth on shard 2 and recorded all nine expected input events and matching committed values. Earlier failures occurred roughly 200 cases into a full shard, so repeat the probe in the full matrix. [Catalog-scoped probe](https://github.com/open-mercato/open-mercato/actions/runs/46864237932/job/143404982899)

- Full-matrix CI passed all 319 tests on the catalog shard. The decimal-comma scenario ran 200th, matching the earlier failing runs. All nine expected events reached the focused inputs and the committed React values matched the DOM after each event. No failing event was captured. The temporary probe was removed. Step 1.1 remains open pending new evidence from a failing run. [Full-matrix probe](https://github.com/open-mercato/open-mercato/actions/runs/46867317866/job/143416922403)

## Root cause and fix (2026-12-02)

- The full-shard rerun reproduced `12,50` becoming `2,50`. The failed trace recorded every native key, beforeinput, and input event. React restored the first typed character to the empty committed value before the input event reached the window bubble listener. The second event started from that empty value. Subsequent keys committed normally. [Failing probe](https://github.com/open-mercato/open-mercato/actions/runs/46867317866/job/143432147772)
- The controlled price binding was introduced by `bbdfae10bb`. The narrower CI timing trigger remains unknown. The regression test reproduces the observed failure by withholding form commits during typing. It fails with the original controlled binding and passes when the input owns its draft.
- The price field publishes each edit to CrudForm and keeps the browser draft while form state catches up. The form still validates and persists the raw edit through the existing flow, including decimal commas and clearing a price. Negative drafts are rejected immediately.
- Local Node 24 validation passed package builds, generation, both translation checks, typecheck, all 55 Turbo test tasks, and the production app build. All six unchanged `TC-CAT-PRICES-002` cases passed locally. The first local test attempts hit a temporary socket path limit and timeouts in unrelated suites. The retries passed. [Browser evidence](https://github.com/open-mercato/open-mercato/pull/11445#issuecomment-7351886783)

- A later hosted run passed decimal commas and exposed a related save race. The browser displayed both whole-number edits, but one was missing at save. The create page now accumulates edits by variant and price kind, projects them into the form, and applies them before existing submission validation. A page-level test reproduces the stale form snapshot and verifies both API writes, including zero. [Whole-number failure](https://github.com/open-mercato/open-mercato/actions/runs/46925789414/job/143623577561)

- At final source head `572f2eb089`, package build and typecheck passed. All six unchanged catalog browser cases passed twice, once through the standard ephemeral runner and once with a focused Playwright config without retries. The local full test gate passed before the final single-module follow-up, and all 33 focused tests passed after it.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Root cause and fix

- [x] 1.1 Reproduce locally and identify the regressing commit — d36e2db577
- [x] 1.2 Fix the product so every keystroke builds on the latest variant state, with a unit test — d36e2db577

- [x] Post-review fix: keep a cleared draft across a delayed non-empty commit — 24e236fb57

- [x] Post-review fix: keep multiple price edits through form lag and submission — 69cd0c515d

### Phase 2: Verification

- [x] 2.1 Run TC-CAT-PRICES-002 against an ephemeral environment and the validation gate — 572f2eb089
