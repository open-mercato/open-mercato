---
name: om-auto-sec-report-pr
description: Open Mercato repo-local extension of the shared `om-auto-sec-report-pr` skill (installed from open-mercato/skills into .agents/skills/). Enforces the PR-head trust preflight before checkout/audit execution and adds Open Mercato's security hotspot checklist, review baseline, severity mapping, and spec-target cross-checks.
---

# Auto Security Report PR — Open Mercato extension

This file extends the shared `om-auto-sec-report-pr` skill from [open-mercato/skills](https://github.com/open-mercato/skills). Every shared rule, gate, and safety rule still applies.

## Establish trust before checkout or local execution

Before fetching `pull/{n}/head`, creating a worktree, restoring dependencies, or running local audit commands on a pull request, run [the repository's PR-head trust preflight](../om-auto-review-pr/SKILL.md#establish-trust-before-checkout-or-validation) by invoking `node "$TRUSTED_BASE_CHECKOUT/scripts/check-pr-skill-trust.mjs" pr` from the **trusted primary/base checkout** (never from a PR worktree) against `origin/$BASE_BRANCH`.

- When the PR head belongs to a fork (`headRepo !== baseRepo`), the author association is excluded (`automerge.eligibility.excludeAuthorAssociations`), or any trust input is unavailable, **STOP before checkout, install, build, test, or local script execution** and keep analysis strictly static via GitHub diffs/APIs.
- `human-triage-accepted` accepts PR scope, not code, and NEVER waives this gate.

## Step 3 — repository security knowledge (add)

- `securityChecklist` in `.ai/agentic.config.json` points at `.ai/security-checklist.md` — Open Mercato's hotspots (scope keys `organization_id` + `tenant_id`, `findWithDecryption`, `requireFeatures` / `acl.ts`, feature wildcards and organization-scope `__all__`, `clientBroadcast` / `portalBroadcast`, encryption maps, quote/shipment/return/payment races, `openApi` / `.strict()` / `pageSize` rules, `@open-mercato/*` shadowing). Apply it in Pass A and Pass B on top of the built-in checklist.
- Apply `.ai/review-checklist.md` only to the surfaces the unit touched, alongside the repo-specific security hotspots in Pass A and Pass B.

## Step 4 — Pass A severity (add)

When a finding comes from `.ai/review-checklist.md`, map that file's Critical / High / Medium / Low to blocker / major / minor / nit, as the repo's `om-code-review` extension does.

## Steps 4–5 — spec targets (add)

- A spec target is any `.md` under `.ai/specs/`, including `.ai/specs/enterprise/`.
- Also apply section 3 "Data Integrity & Security" of `.ai/skills/om-spec-writing/references/spec-checklist.md` and the compliance matrix in `.ai/skills/om-spec-writing/references/compliance-review.md`.
- Cross-check backward-compatibility risk against the contract surface categories in `BACKWARD_COMPATIBILITY.md` the way `om-pre-implement-spec` does, when the spec is about to be implemented.
