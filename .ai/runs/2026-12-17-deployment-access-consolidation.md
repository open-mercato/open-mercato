# Deployment access design consolidation

Status: complete
Engine: om-auto-create-pr (steps: 6, --loop: no; threshold: 20)
Source doc: .ai/specs/enterprise/2026-11-24-cloudflare-zero-trust-access.md
Source PR: #10536 at 35bac0b5b592a244e8e907cf537ab2c3a39601b0
Fresh configured origin/main: 9fc524a3b7bff2db8a359d0f629793d9a4190f1c
Claim-Run: dbff6099-8508-4a6c-afb1-2b08fb0c07aa
Source claim: refs/om-locks/pr-10536 at 4d436be795a22cf8141556f1973f630edb124f73

## Goal and scope

Replace #10536 with a credited, coherent design/prototype PR; resolve inherited review 6363600889 against current SSO/Security admission. Preserve all 23 source paths and 12 source screenshots, human/bot authorship, author dates, coauthors and merge-resolution edits. Use isolated assigned worktree and a new branch from fresh configured main.

## Non-goals and limits

No runtime, provider, CI, dependencies, governance, readable forms, privacy or CSV changes. No app boot, database, broad tests/builds/types. Three specification review/autofix and three actual documentary/static prototype QA passes establish design evidence only. Human design acceptance, independent native approval and live provider pilots remain future gates. Existing source human assignee haxiorz stays assigned. Source branch is retained on closure.

## Implementation plan

1. Carry meaningful source commits with exact author/date and -x provenance; reconcile final source snapshot including merge content.
2. Reconcile existing provisional SSO sessions, Security admission, configured IdP assurance and pending-factor authority changes; preserve fail-closed ingress design.
3. Run three substantive specification reviews using all five lenses and autofix each actionable design issue. Inspect exact-head GitHub checks, not broad local gates.
4. Run three actual documentary/prototype QA rounds: Markdown AST, local refs, native JS syntax, current contract grounding, headless interactions and screenshots.
5. Reconcile every source path/blob/author/acceptance case, publish evidence, normalize labels and mark ready. Close source only when replacement is complete, retaining source branch.
6. Report exact heads, credits, three review/QA links, CI limits, closure and cleanup to parent Assets; release only owned claims with compare-delete last.

## Risks

Static prototype is illustrative and cannot establish security correctness or provider delivery. No agent review counts as native independent approval or human acceptance. Stale source SSO assumptions must be corrected against the fresh base. Any new owner/ref/reset or source update stops mutation; uncertain foreign atomic claims are never recovered by age.

## Progress

PR: #12992

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Preserve and reconcile

- [x] 1.1 Preserve credited source and merge snapshot — 1262facb3c, b4d834993b, 404dc51045, b7b18d556f, 1e362a65ea, 861cc55aa4
- [x] 1.2 Reconcile SSO admission and acceptance — 00adbce47d

### Phase 2: Review and QA

- [x] 2.1 Complete three specification review/autofix passes — 00adbce47d, f63d618207, 554952979c, fbf51b72b9
- [x] 2.2 Complete three documentary/prototype QA rounds — QA1 found documentary defects, repaired; QA2 and QA3 PASS

### Phase 3: Deliver and clean up

- [x] 3.1 Publish ready replacement and reconcile source closure — #12992 ready; #10536 closed 2026-12-17T13:57:54Z, source branch/haxiorz retained
- [x] 3.2 Report evidence and release owned claims — parent Assets deployment-access-autonomous-final.md/json; source claim released; replacement compare-delete is the final publication transaction and its result is verified in those reports

## Source reconciliation

| Source SHA | Exact original author | Original author date | Replacement SHA |
|---|---|---|---|
| 14d2410305b5b4a37a214b1469ed54b02ff573d1 | open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com> | 2026-11-24T15:26:05+01:00 | 1262facb3c |
| 9c74969f2d6d8410ed8ebe494081dcf1eb8f9951 | Piotr Karwatka <piotr@catchthetornado.com> | 2026-12-02T12:13:48+01:00 | b4d834993b |
| d2a0b7d0c7355ad6f30d8eca6661f943818f633a | Piotr Karwatka <piotr@catchthetornado.com> | 2026-12-02T17:29:15+01:00 | 404dc51045 |
| e889fcd84777659f3a0c9dbb50bed7b3be9026ad | Piotr Karwatka <piotr@catchthetornado.com> | 2026-12-02T17:41:59+01:00 | b7b18d556f |
| ebdaf33555f4da549bbb4e9d49df0480b51a687d | Piotr Karwatka <piotr@catchthetornado.com> | 2026-12-02T18:22:49+01:00 | 1e362a65ea |
| 35bac0b5b592a244e8e907cf537ab2c3a39601b0 | open-mercato-maintenance[bot] <352800588+open-mercato-maintenance[bot]@users.noreply.github.com> | 2026-12-15T18:43:04+01:00 | 861cc55aa4 |

Five meaningful source commits use `cherry-pick -x`, preserving author/date and full messages. No source commit has a Co-authored-by trailer. The merge has zero additional delta in the 23 scoped paths: all final blobs were compared exactly before reconciliation. Its credited empty provenance commit retains the source author and instant; no unrelated old main history is imported. The removed discovery wireframes remain in credited history; final tree contains the source's nine prototype files, two specs and twelve screenshots. Original screenshots remain historical source evidence; fresh QA screenshots are published separately.

## Review and QA evidence

| Round | Specification review/autofix | Actual documentary/static prototype QA |
|---|---|---|
| 1 | [Review 6392489506](https://github.com/open-mercato/open-mercato/pull/12992#pullrequestreview-6392489506): inherited SSO admission blocker, fixed in 00adbce47d | [QA 7808052396](https://github.com/open-mercato/open-mercato/pull/12992#issuecomment-7808052396): documentary FAIL / 10 browser groups PASS; broken KMS ref and stale pilot/cookie copy fixed |
| 2 | [Review 6392552615](https://github.com/open-mercato/open-mercato/pull/12992#pullrequestreview-6392552615): prototype/reference findings, fixed in f63d618207 | [QA 7808118001](https://github.com/open-mercato/open-mercato/pull/12992#issuecomment-7808118001): 12 groups PASS after token-sync correction and rerun, head 554952979c |
| 3 | [Review 6392674686](https://github.com/open-mercato/open-mercato/pull/12992#pullrequestreview-6392674686): provider package plan/current tokens/mobile state control reconciliation, fixed in 554952979c and fbf51b72b9 | [QA 7808227492](https://github.com/open-mercato/open-mercato/pull/12992#issuecomment-7808227492): 13 groups PASS, 13 screenshots, head fbf51b72b9 |

All three reviews are native COMMENT events on the author's own PR, with specification findings/recommendations; none counts as independent native approval. All eight screens and sixteen provider/protection combinations exercised headlessly; rounds 2/3 assert admission-unavailable and changed-authority completion disabled. Round 3 includes settings lifecycle/secret cancel/keyboard theme and narrow-screen authority-state reachability. Zero console/page errors, external requests or document overflow. Markdown/GFM AST, local refs, JS syntax, generated token sync and exact source/asset/credit assertions pass. No app, database, runtime provider tests or broad gates run. Draft CI deliberately fails a draft assertion; final hosted status is reported separately after ready, never waived.

Only source design changes after the exact snapshot: SSO admission reconciliation, KMS reference repair, planned provider package locations aligned to current rules, explicit simulated/pending acceptance copy, two illustrative denial states and mobile wrapping, and generated prototype token refresh. Every other source edit and all twelve PNGs remain intact. Human acceptance and live pilots remain future implementation gates. Infrastructure provisioning stays separate in open-mercato/terraform-modules#5, as noted by the source maintainer; no infrastructure delivery is claimed.

## Final handback

Source #10536 is closed as superseded, never merged; source branch and human assignee retained. Replacement #12992 is ready for independent review. It remains in `review`, not an invented approving/merge state. Three native COMMENT reviews and documentary QA evidence do not supply native independent approval or human acceptance. Current hosted checks and final ownership-aware cleanup results are recorded in parent Assets `deployment-access-autonomous-final.md/json`; no CI gate is waived. Local static server and every browser started here are stopped; the assigned Cez worktree is reused and retained. Final pushes affect this task branch only. Exact-SHA owned-lock release follows the final plan push, with no later project mutations.
