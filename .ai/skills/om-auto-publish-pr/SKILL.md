---
name: om-auto-publish-pr
description: Publish pkg.pr.new package previews for a same-repository Open Mercato PR by dispatching the Package Previews GitHub Actions workflow with gh. Use when a maintainer asks to publish, republish, or trigger a PR package preview. Does not publish npm snapshots.
---

# Auto Publish PR Preview

Dispatch the `Package Previews` workflow for a PR. This publishes pkg.pr.new previews only; do not invoke `NPM Snapshot Preview` from this skill.

## Arguments

- `{pr_number}` (required) - Pull request number to publish previews for.
- `--repo <owner/name>` (optional) - Defaults to the current repository.
- `--ref <branch>` (optional) - Workflow ref to dispatch. Must match the PR's head branch (`headRefName`); defaults to `headRefName` and never the repository default branch (`main`).

## Procedure

1. Resolve inputs and confirm the PR exists:

```bash
REPO="${REPO:-$(gh repo view --json nameWithOwner --jq .nameWithOwner)}"
DEFAULT_BRANCH="$(gh repo view "$REPO" --json defaultBranchRef --jq .defaultBranchRef.name)"
PR_NUMBER="{pr_number}"

PR_JSON=$(gh pr view "$PR_NUMBER" --repo "$REPO" \
  --json number,title,headRepositoryOwner,headRefName,headRefOid,isCrossRepository)
printf '%s\n' "$PR_JSON"
HEAD_REF="$(printf '%s' "$PR_JSON" | jq -r '.headRefName')"
WORKFLOW_REF="${WORKFLOW_REF:-$HEAD_REF}"
```

2. Stop if `isCrossRepository` is `true`, if `WORKFLOW_REF` differs from `HEAD_REF`, or if `WORKFLOW_REF` equals `DEFAULT_BRANCH`. `package-previews.yml` enforces all three checks so PR builds stay isolated to the PR's own Actions cache scope.

3. Dispatch the preview workflow:

```bash
gh workflow run package-previews.yml \
  --repo "$REPO" \
  --ref "$WORKFLOW_REF" \
  -f "pr_number=$PR_NUMBER"
```

4. Find the newest run for the workflow and report it:

```bash
sleep 3
gh run list \
  --repo "$REPO" \
  --workflow package-previews.yml \
  --limit 5
```

5. Final response must include:

- PR number and title.
- The workflow ref used.
- The dispatch command result.
- The newest relevant run URL when available.

## Guardrails

- Do not commit, push, label, or merge anything.
- Do not dispatch `npm-snapshot-preview.yml`; that is intentionally a separate manual path.
- If the workflow is not found on the PR branch, merge or rebase the PR branch onto `main` first so it carries `.github/workflows/package-previews.yml`. Do not dispatch against `main`.
