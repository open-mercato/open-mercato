---
name: om-auto-qa-pr
description: Open Mercato repo-local extension of the shared `om-auto-qa-pr` skill (installed from open-mercato/skills into .agents/skills/). Adds this product's locales, risk checklist and environment facts. Applied automatically by the shared skill.
---

# Auto QA PR — Open Mercato extension

This file extends the shared `om-auto-qa-pr` skill from [open-mercato/skills](https://github.com/open-mercato/skills). It only adds product facts; every shared rule, gate and safety rule still applies.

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

Before posting a follow-up integration-test comment when `HAS_UI_TEST` is `false` (this overrides any unconditional step-12 comment rule in an older pinned upstream copy), check whether an uncovered regression gap remains after the PR's own tests and existing integration specs:

- **Count existing coverage:** real-PostgreSQL Jest suites (`*.pg.test.ts`), route/unit suites, and existing module `__integration__/TC-*.spec.ts` specs verified during QA all count as coverage for backend behavior.
- **Pick the cheapest effective outcome:**
  - `skip` — backend-only change already covered by `*.pg.test.ts` / route tests and existing `TC-*.spec.ts`, or a refactor/config/docs change with no new integration/UI regression surface. Post **no** second PR comment; record the one-line skip reason in `report.json` `notes`.
  - `extend-existing` — a small uncovered edge case fits as one extra assertion in an existing `TC-*.spec.ts`; name that file instead of proposing a new spec.
  - `api-only` — the uncovered gap is runtime Next.js/DI/registry/ACL/org-scope wiring with no UI change; propose a lightweight Playwright `request`-only spec (no browser launch or UI login).
  - `browser-ui` — only when the PR changed UI components/pages/client state or fixed a browser-only regression not covered by existing specs.
- **Scope & placement:** propose only the uncovered PR delta (never bundle unrelated walkthrough checks such as generic narrow-role `403` or mobile-viewport checks), state the concrete uncovered gap in one sentence, and name the owning module's `packages/<pkg>/src/modules/<module>/__integration__/` path so CI's `OM_INTEGRATION_MODULES` scope runs it on the right PRs.

## Feeding the checklist

When a human finds a bug this skill missed, add one line to the matching section of the checklist in the same PR as the fix, or in a QA follow-up.
