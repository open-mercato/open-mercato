---
name: om-auto-qa-pr
description: Open Mercato repo-local extension of the shared `om-auto-qa-pr` skill (installed from open-mercato/skills into .agents/skills/). Adds this product's locales, risk checklist and environment facts. Applied automatically by the shared skill.
---

# Auto QA PR — Open Mercato extension

This file extends the shared `om-auto-qa-pr` skill from [open-mercato/skills](https://github.com/open-mercato/skills). It only adds product facts; every shared rule, gate and safety rule still applies.

## In every run

- Read [`.ai/docs/qa-risk-checklist.md`](../../docs/qa-risk-checklist.md) before writing the scenario, and use the sections for the modules the PR touches. Its "False alarms" section lists environment effects that are not bugs.
- A 500 seen on a dev server fails its step until the same step passes on a production build, because dev mode adds its own failures. Report both observations either way.
- Record and account for every unexpected error as described below.

## Unexpected errors

In #12365 the skill got a `400` when saving a process, switched the fixture to another mode and reported PASS. Human QA found the same `400` later (#12734). These rules stop that.

1. **Freeze the plan.** Before the first run write `$ARTIFACTS_DIR/plan.json`: `{"steps":[{"id":1,"action":"…","fixture":"…","expected":"…","expectedErrors":["DELETE /api/customers/people/:id 403","PUT /api/sales/orders 400"],"refusals":{"PUT /api/sales/orders 400":{"onBase":"worked","evidence":"…","announcedIn":"…","existingTests":[{"file":"…","expects":"success"}]}}}]}`. List every 4xx a negative step should get, including every refusal you will check with `qaApi()` and a `429` on a step that hits a rate limit. Later only add steps; never edit or drop one.

   **Every expected error other than a 401 or 403 needs a note in `refusals`**, keyed by the same text: `onBase` (`refused` or `worked`) and `evidence` (the base code, test or run that shows it). `worked` means the PR adds the refusal, so it also needs `announcedIn` (a quote from the PR or its spec that names exactly this refusal, not just the area) and `existingTests` (every test that sends this request in the shape the PR now refuses, for example the same field change or body size, opened and read, each `{"file","expects":"success"|"refusal"}`; an empty list only when a search found none). The harness refuses a plan without these notes. When an existing test expects success, the checker does not treat the refusal as expected: it is a behavior change the PR breaks, so record it as `FAIL`. An announced refusal also goes into `deviations` as a behavior change.
2. **Record errors.** Attach `.ai/qa/harness/network-log.mjs` to every browser context in every run, call `step(id)` before each step, and send direct API calls through `qaApi()`. Usage: `.ai/browsers/playwright.md`. Use one `$ARTIFACTS_DIR` for the whole QA session, and never delete or edit `network.jsonl`.
3. **Give every unexpected error one outcome** in `unexpectedErrors` in `report.json`:

   | Outcome | When |
   |---|---|
   | `FAIL` | The default. The step fails. |
   | `PRE_EXISTING` | The same error is reproduced on the base branch, the PR does not claim to fix it, and an issue is linked. Needs `baseSha`, `baseReproduction` and `issue`. The step leaves the verdict, so it does not fail this PR, but neither does what it checked count: repeat that check as its own step with `"repeats": "<step id>"` that avoids the error. Without a passing repeat the verdict cannot be PASS. Setup needs no repeat. |
   | `SCRIPT_ERROR` | Your own `qaApi()` call was malformed (a 400, 404, 405, 415 or 422), or your script opened a wrong address with `page.goto()` and got a 400 or 404 there. Needs `wrong` and `corrected`: the malformed part and its fix, or the two addresses as paths. For a wrong address, run the same step again at the right one. Never for a well-formed request the app refused, even when the refusal looks right, and never for a request the app sent on its own. |
   | `ENVIRONMENT` | A 502 or 503 caused by your environment, such as a missing mail setting. Needs `wrong` (the missing or broken setting) and `corrected` (what you set). Fix it and run the same step again; it counts only once the same request succeeds there. Never for a 4xx or a 500. |
   | `EXPECTED` | A 401 or 403 on a step that checks a refusal, which the plan forgot to list. |
   | `noise` | Only dev shows it and the same step passed on a production build (`productionEvidence`). Background noise from `.ai/qa/harness/network-allowlist.json` needs no entry. |

4. **A workaround is a new step.** Another fixture, mode, role or route gets its own step (`2b`) and an entry in `deviations`. The original step keeps its result. Never loosen an expected outcome after it failed; fixing your own wrong locator is fine when `deviations` says so and shows the page was right.
5. **Run the check before the verdict:** `node .ai/qa/harness/check-network-log.mjs "$ARTIFACTS_DIR"`. Classify every specific error it flags in `unexpectedErrors` (default `FAIL`). While it exits non-zero the verdict cannot be PASS (and an existing `FAIL` is never downgraded to `PARTIAL`). Exit 0 only means that nothing was left out.

**Environment.** Set it up so that your own setup produces no errors:

- One browser context per user. To switch users, sign out in the UI or open a new context; never call `clearCookies()` while an app page is open, because its background requests then get 401s.
- For flows that send mail, start the app with `OM_TEST_MODE=1`, `OM_TEST_EMAIL_CAPTURE_PATH="$ARTIFACTS_DIR/emails.jsonl"` and `EMAIL_FROM`; mail is written to that file instead of being sent, with its links in `links`. Some mail goes through the queue and arrives several seconds later. Say in the report that test mode was on.
- With `SELF_SERVICE_ONBOARDING_ENABLED=true`, `yarn initialize` deactivates the seeded demo users (`admin@acme.com` and others). Sign in with a user you created; a 401 for a demo user is your setup, not a refusal to record as `EXPECTED`. Set `PLATFORM_PORTAL_BASE_URL` to the app's address for portal links.
- Create fixtures through the product UI or API, not with SQL, which skips defaults and side effects. Use SQL only to read.
- A production build needs a bigger heap: `OM_BUILD_NODE_OPTIONS=--max-old-space-size=12288`.

For `PRE_EXISTING`, reproduce on the base SHA in a **separate temporary worktree and environment** (cleaned up afterwards) — never switch, stash, or mutate the PR or local worktree; when a separate base environment cannot be provisioned, keep the step `FAIL`. Look for an open issue first (`search-issues`) and, when there is none (including under `--orchestrated`), file one through `om-prepare-issue` non-interactively without asking the user — make the recommended, most-reversible choice yourself and document it in the comment (reuse a credible open duplicate by commenting the new reproduction detail; file fresh linking a closed duplicate). A file missing from the diff is a reason to check the base branch, not proof. Never describe a suspected vulnerability in a public issue or comment: follow `SECURITY.md`, name only the affected step, and keep it `FAIL`. Never create a GitHub Security Advisory without a maintainer's approval.

**Report.** Every report has a `### ⚠️ Deviations and unexpected errors` section: a table with step, what was planned, the error or change, what ran instead, and the outcome. When there is nothing to list, write `None. Every step ran as planned and no unexpected error was observed.` `report.json` always has `unexpectedErrors` (`step`, `error`, `outcome`, `why`) and `deviations` (`step`, `planned`, `ranInstead`, `recordedAs`, `why`), empty or not.

**`NOT_EXECUTED`.** When no step ran at all, for example because no browser is available or the app does not start, the verdict is `NOT_EXECUTED`, not PARTIAL. Post the report anyway, with the blocker and what was tried. In orchestrated mode it is `outcome=blocked`.

**Machine-read result.** End every PR report with this block. `om-qa-batch` uses it to put PRs whose automatic QA failed or never ran into the must-test list:

```markdown
<!-- qa-result v1
{"head":"<full head SHA>","verdict":"PASS | FAIL | PARTIAL | NOT_EXECUTED"}
-->
```

**Temporary bridge:** once `.ai/skills/tiers.json` bumps `external.ref` past `open-mercato/skills#224`, the shared skill carries the general rule. Then keep only the paths to the harness, the plan format and the checker command here.

## Complex depth (default)

`om-auto-qa-pr` uses complex depth by default, and `om-auto-merge-buddy` requests it for every QA invocation (`automerge.complexQa: "always"`). `--complex` remains an explicit alias; `--basic` opts into scoped QA. Use these facts for the complex rules:

- **Languages:** the supported locales are `en`, `pl`, `es`, `de` and `ko`. The product default is English (`packages/shared/src/lib/i18n/config.ts`); a saved browser/runtime preference may choose another language. Switch explicitly to Polish for decimal-comma checks and record the selected locale. Check new texts in every locale file of the touched module and in `apps/mercato/src/i18n`.
- **Decimal comma:** use the Polish locale for amount fields.
- **Test data:** seeded `employee` has sales manage features, so it is not a no-permission role for sales. Build a narrow role. `superadmin@acme.com` is global/cross-tenant and is not a valid tenant-bound negative-test actor. Create narrow tenant-scoped users for permission and isolation checks.
- **Prices:** some seeded prices have net equal to gross at 23% tax. Create a price with correct net and gross before judging a total.
- **Toggles:** some features sit behind a tenant feature toggle that is off by default. Check the PR and the module for one, and switch it on in the UI.

## Follow-up integration test gate (Step 12)

Map the upstream step-12 coverage-gap gate (`skip` | `extend-existing` | `api-only` | `browser-ui`) to Open Mercato's test layout:

- **Existing backend coverage:** real-PostgreSQL Jest suites (`*.pg.test.ts`), route/unit suites, and existing module `__integration__/TC-*.spec.ts` specs verified during QA all count as coverage for backend behavior.
- **Outcome mappings:**
  - `skip` — backend-only change already covered by `*.pg.test.ts` / route tests and existing `TC-*.spec.ts`, or a refactor/config/docs change with no new integration/UI regression surface.
  - `extend-existing` — a small uncovered edge case fits as one extra assertion in an existing `TC-*.spec.ts`; name that file and the exact assertion instead of proposing a new spec.
  - `api-only` — the uncovered gap is runtime Next.js/DI/registry/ACL/org-scope wiring with no UI change; propose a lightweight Playwright `request`-only spec (no browser launch or UI login).
  - `browser-ui` — only when the PR changed UI components/pages/client state or fixed a browser-only regression not covered by existing specs.
- **Placement:** name the owning module's `packages/<pkg>/src/modules/<module>/__integration__/` path (or the owning package/app `__integration__/` path such as `packages/ui/__integration__/` or `apps/mercato/src/modules/<module>/__integration__/`) so CI's `OM_INTEGRATION_MODULES` scope runs it on the right PRs.
- **Temporary bridge (remove once `.ai/skills/tiers.json` bumps `external.ref` past `open-mercato/skills#218`):** when running against an older pinned upstream copy with an unconditional step-12 comment rule, apply the gate above when `HAS_UI_TEST` is `false`. On `skip`, post **no** new PR comment, append the one-line skip reason to `report.json` `notes`, and update any superseded `## 🧪 Follow-up:` comment in place when the tracker supports comment updates (otherwise leave it untouched). Otherwise, post one PR comment — or update an existing comment matching the stable `## 🧪 Follow-up:` prefix in place when supported (or append to `report.md` in local mode) — with `**Layer:**` and a one-sentence `**Uncovered gap:**`, scoped strictly to the uncovered PR delta (never bundling unrelated walkthrough checks such as generic narrow-role `403` or mobile-viewport checks).

## Feeding the checklist

When a human finds a bug this skill missed, add one line to the matching section of the checklist in the same PR as the fix, or in a QA follow-up.
