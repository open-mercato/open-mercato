# npm publishing jobs run mutable-tag actions with the npm token and OIDC identity

## Reproduction
Test `scripts/__tests__/publishing-job-action-pins.test.mjs` parses the workflow YAML and asserts every `uses:` in the publishing jobs is pinned to a 40-character commit SHA.
Recorded with `node .ai/sdd/sdd.mjs repro --command "node --test scripts/__tests__/publishing-job-action-pins.test.mjs"`: it fails on origin/main because the jobs reference `actions/github-script@v9`, `actions/checkout@v7`, `actions/setup-node@v7` and `actions/upload-artifact@v4` by mutable tag. A retargeted tag would run with `NPM_PREVIEW_TOKEN` / the release npm credentials and `id-token: write` (npm provenance identity).

## Root cause
`.github/workflows/npm-snapshot-preview.yml` job `snapshot` (lines 97, 129, 135, 214) references actions by mutable major tag while holding `secrets.NPM_PREVIEW_TOKEN` at job level and `id-token: write`. The repository already pins actions that receive a write token to full SHAs with a `# vX.Y.Z` comment (`merge-queue-guard.yml`, `backport.yml`, `release.yml`), and Dependabot (`github-actions` ecosystem, `.github/dependabot.yml`) keeps such pins current, but the publishing jobs were never moved to that convention.

## Blast radius
Searched every job in `.github/workflows/*.yml` whose `permissions.id-token` is `write` or that references an `NPM_*TOKEN` / `npm publish` / `publish-packages`, and listed its `uses:` refs not matching `@[0-9a-f]{40}$` (node + `yaml` scan).
- `npm-snapshot-preview.yml#snapshot`: affected (the finding).
- `snapshot.yml#snapshot` (`id-token: write`, publishes snapshots; `checkout@v7`, `setup-node@v7`): affected, same fix.
- `release-publish.yml#publish` (`id-token: write`, publishes releases; `checkout@v7`, `setup-node@v7`, `upload-artifact@v4`): affected, same fix.
- Other jobs in those files (`resolve-pr`, `standalone-integration`) and other workflows: hold no npm token or OIDC write permission; not affected by this cause. Repo-wide pinning of the remaining mutable refs is a follow-up.

SHAs resolved with `gh api repos/<owner>/<repo>/git/ref/tags/<tag>` (annotated tags dereferenced) on 2026-12-18: github-script v9 = v9.0.0 `3a2844b7e9c422d3c10d287c895573f7108da1b3` (same pin as merge-queue-guard.yml), checkout v7 = v7.0.1 `3d3c42e5aac5ba805825da76410c181273ba90b1`, setup-node v7 = v7.2.0 `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce`, upload-artifact v4 = v4.6.2 `ea165f8d65b6e75b540449e92b4886f43607fa02`. The pinned code is exactly what each tag resolves to today; nothing else in the workflows changes.

##### AC-1: Publishing jobs pin every action to a full commit SHA
- WHEN `npm-snapshot-preview.yml#snapshot`, `snapshot.yml#snapshot` or `release-publish.yml#publish` runs
- THEN every `uses:` in the job is `owner/repo@<40-char sha> # vX.Y.Z`

##### AC-2: New publishing jobs are caught by the guard
- WHEN a workflow job holds `id-token: write` or an `NPM_*TOKEN`
- THEN the pin guard test lists it, so it cannot silently use mutable tags

## Follow-ups
- Pin the remaining mutable action refs in jobs that hold no publishing credentials (repo-wide convention): https://github.com/open-mercato/open-mercato/issues/13203
