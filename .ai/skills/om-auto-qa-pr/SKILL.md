---
name: om-auto-qa-pr
description: Open Mercato repo-local extension of the shared `om-auto-qa-pr` skill (installed from open-mercato/skills into .agents/skills/). Adds this product's locales, risk checklist and environment facts. Applied automatically by the shared skill.
---

# Auto QA PR — Open Mercato extension

This file extends the shared `om-auto-qa-pr` skill from [open-mercato/skills](https://github.com/open-mercato/skills). It only adds product facts and repository security guards; every shared rule, gate and safety rule still applies.

## Establish trust before checkout, install, or boot

Before fetching `pull/{n}/head`, creating a worktree, restoring dependencies, invoking `om-prepare-test-env`, or sourcing any credentials file, run [the repository's PR-head trust preflight](../om-auto-review-pr/SKILL.md#establish-trust-before-checkout-or-validation) by invoking `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" pr` from the **trusted primary/base checkout** (never from a PR worktree) against `origin/$BASE_BRANCH`.

- If the PR head belongs to a fork (`headRepo !== baseRepo`), the author association is in `automerge.eligibility.excludeAuthorAssociations` (`first-time-contributor`, `outside-collaborator`, `none`), or any trust input is unavailable, **STOP before checkout, install, build, test, or boot**. Report that automated browser QA cannot execute untrusted PR code on the maintainer machine and release any held lock cleanly. A maintainer may commission a separate isolated QA run for the exact SHA.
- `human-triage-accepted` accepts PR scope, not code, and NEVER waives this gate.
- Before reading `.ai/qa/test-env.json` or sourcing `credentialsFile` (`references/boot-env.md`), run `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" test-env --repo-root "$WORKTREE_DIR" --base-ref "origin/$BASE_BRANCH"` from the trusted base checkout. Refuse to read or source any descriptor or `credentialsFile` that `git ls-files` reports as tracked, that is a symlink, or that escapes the trusted base branch's `paths.qa` directory.

## In every run

- Read [`.ai/docs/qa-risk-checklist.md`](../../docs/qa-risk-checklist.md) before writing the scenario, and use the sections for the modules the PR touches. Its "False alarms" section lists environment effects that are not bugs.
- Check a 500 on a production build before reporting it, because dev mode adds its own failures.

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
