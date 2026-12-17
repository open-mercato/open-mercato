# Deployment access design consolidation

Status: in-progress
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

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Preserve and reconcile

- [x] 1.1 Preserve credited source and merge snapshot — 1262facb3c, b4d834993b, 404dc51045, b7b18d556f, 1e362a65ea, 861cc55aa4
- [ ] 1.2 Reconcile SSO admission and acceptance

### Phase 2: Review and QA

- [ ] 2.1 Complete three specification review/autofix passes
- [ ] 2.2 Complete three documentary/prototype QA rounds

### Phase 3: Deliver and clean up

- [ ] 3.1 Publish ready replacement and reconcile source closure
- [ ] 3.2 Report evidence and release owned claims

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
