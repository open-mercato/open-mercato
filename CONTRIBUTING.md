# Contributing to Open Mercato

We’re excited to collaborate with folks building on top of Open Mercato. This guide explains how we organize releases, structure branches, and prepare pull requests so changes land smoothly.

## Branch Model

- `main` – the trunk and always the next minor release. Every PR targets `main`; each push publishes a nightly snapshot.
- `release/vX.Y.x` – one branch per released minor, taking fixes only through backports. See [Releasing](#releasing).
- Topic branches – create a dedicated branch per change using the format `feat/<concise-feature-name>` (for example `feat/customer-export`). Use other prefixes when appropriate (`fix/`, `chore/`, `docs/`).

## Development Setup

These steps set up this monorepo, which is what you need to change Open Mercato itself. To build your own app on Open Mercato, use `npx create-mercato-app` instead (see the [README](README.md#get-started)).

### Quick start

From an existing clone, run `yarn setup` at the repository root. If this clone has never had its dependencies installed, run the same starter directly:

```bash
node packages/starter/bin/om-start.mjs
```

Starting without a clone? With [Node.js](https://nodejs.org/en/download) installed, the starter can clone the repository for you:

```bash
npx @open-mercato/starter
```

The starter checks for Node 24, handles corporate proxies and TLS interception, creates missing environment files and secrets, installs dependencies, builds workspace packages and generates registries. It applies pending migrations, initializes demo data when needed, and starts the dev runtime. Open `http://localhost:3000/backend` and use the credentials printed on first setup.

By default, setup reuses verified PostgreSQL, Redis and Meilisearch services, starts Compose on free configured ports, or starts an isolated Compose stack on free ports when the configured ones are occupied. Use `--ephemeral` for disposable Testcontainers services, `--random-ports` for persistent isolated services, `--infra` for Compose on configured ports, or `--no-infra` to reuse your configured services without Docker. Ephemeral services and temporary settings are cleaned up at the end of the session. If setup fails, it prints the manual commands. See the [starter reference](packages/starter/README.md) and [Without Docker](README.md#without-docker).

For a machine without Node, use the no-admin bootstraps in [`packages/starter/platform/`](packages/starter/platform/) (`start.cmd` on Windows, `start.sh` on macOS and Linux). The first run needs about 20 GB of free disk. See also [Developing on Windows](#developing-on-windows).

### Clone and set up with Yarn

```bash
brew install node@24   # or: nvm install 24 && nvm use 24
corepack enable        # uses the Yarn version pinned in package.json

git clone https://github.com/open-mercato/open-mercato.git
cd open-mercato
yarn install
yarn setup
```

### Resume or reinstall a local environment

Run `yarn setup` to resume an interrupted setup, set up a re-cloned checkout, or refresh your environment after pulling updates. It keeps initialized data in the selected database and seeds an empty database. Use `yarn dev` for day-to-day starts once the environment is set up.

On a fresh development database using fallback encryption, setup fills an empty `TENANT_DATA_ENCRYPTION_FALLBACK_KEY=` in `apps/mercato/.env`. Keep the generated key. If you reuse an existing data volume, restore its matching connection settings and original encryption keys so the app can read encrypted data.

To deliberately wipe and reseed an existing monorepo database, stop the app, confirm that `DATABASE_URL` points to the intended disposable local database, and run `yarn reinstall` while its services are running. Then run `yarn setup` to bring the environment back up. The generated standalone app's reset command is `yarn setup --reinstall`.

### Seed data

`yarn initialize` runs `mercato init`. Add `--no-examples` to skip the demo CRM content, `--stresstest` for thousands of synthetic contacts, companies, deals and timeline interactions, or `--stresstest --lite` for high-volume contacts without the heavier extras (pass flags after `--`, for example `yarn initialize -- --no-examples`). See the [init reference](https://docs.openmercato.com/cli/init).

### Agent skills

Working with an AI coding agent in this repository? Run `yarn install-skills` after cloning. It installs this repo's committed local-tier skills together with the shared collection from [open-mercato/skills](https://github.com/open-mercato/skills) into the gitignored `.agents/skills/` directory. See [`.ai/skills/README.md`](.ai/skills/README.md) for the tier system.

### Running multiple persistent local instances

For initial setup, create a database for each instance and set its `DATABASE_URL` in `apps/mercato/.env` before running `yarn setup --no-infra` against your running services. To switch databases on later starts, pass an optional database-name override to `yarn dev`:

```bash
yarn dev --database-name=my_db                # explicit name; a .env update is offered (default yes)
yarn dev --database-name                      # derive the name from the current directory
yarn dev --database-name=review_1720 --no-update-env   # one-off run that does not touch .env
```

Without the flag nothing changes. See the [monorepo installation guide](https://docs.openmercato.com/installation/monorepo).

### Reducing dev-mode memory usage

`yarn dev` watches every workspace package by default. On smaller machines, narrow the watch scope:

```bash
yarn dev --watch=auto-optimized                          # packages touched in git
OM_WATCH_SCOPE=env OM_WATCH_PACKAGES=core,ui yarn dev    # an explicit set
yarn dev --watch=popular                                 # the most frequently changed (default cap 6)
```

`OM_WATCH_SCOPE=all` restores the default. See [Choosing which packages the watcher tracks](https://docs.openmercato.com/appendix/troubleshooting).

## Working on Features

- Branch from `main`, keeping it up to date via `git pull --rebase origin main`.
- Keep commits scoped and descriptive. Squash locally if it clarifies the story.
- Follow module conventions from [`AGENTS.md`](AGENTS.md) and prefer the `packages/` workspace for new code.
- Document user-facing copy in the locale dictionaries and keep translations in sync.

### Spec Driven Development

Before implementing new features or making significant changes, check for an existing spec in `.ai/specs/`:

1. **Check for a spec**: Look for specs named `{YYYY-MM-DD}-{title}.md` related to your feature
2. **Create or update**: If no spec exists, create one following the naming convention `{YYYY-MM-DD}-{title}.md`; if it does, update it with your changes
3. **Maintain the changelog**: Add a dated entry summarizing your changes
4. **Update the directory**: Add new specs to the table in [`.ai/specs/README.md`](.ai/specs/README.md)

This ensures design decisions are documented and the codebase remains well-understood by both humans and AI agents. See [`.ai/specs/README.md`](.ai/specs/README.md) for the full specification directory and [`.ai/specs/AGENTS.md`](.ai/specs/AGENTS.md) for detailed guidelines.

## Pull Requests

- Open PRs against `main`. If users of a released line need the fix, add the `backport release/vX.Y.x` label (see [Releasing](#releasing)).
- Give every PR a category label (`feature`, `bug`, `security`, …) — it decides the PR's section in generated release notes.
- Describe the user impact, architectural notes, and testing performed (lint, unit, integration, CLI).
- Ensure the branch merges cleanly and CI is green before requesting review.
- Reference related issues or discussions; add screenshots or recordings for UI tweaks.
- Tag maintainers early if you need design or architectural guidance.
- External PRs (authors not listed in `.github/core-team.json`) are automatically labelled `needs-triage` when opened, reopened, or marked ready for review. Review starts once current-head triage (`triaged`) is complete and a maintainer records acceptance with `human-triage-accepted` (see [`.ai/docs/pr-workflow.md`](.ai/docs/pr-workflow.md)).

### Stabilization CI

**Ordinary draft PRs get no CI; same-repository `stabilize/*` drafts run the full suite.** Stabilization work can validate fixes on a draft before requesting review. On every other draft PR only the cheap guards run: `audit-scope` (it detects the draft), the enterprise contribution guard and the mutation-testing `scope` check. Every other `ci.yml` job skips, except the required `test` check, which **fails by design** with "Draft pull request". That red `test` is expected: mark the PR ready for review to start validation, which replaces it with the real result. The draft state is read live, so re-running an old draft run after the PR is ready also does the real work. Fork drafts keep the ordinary gate even with a `stabilize/*` head. Mutation testing still waits for ready-for-review on every draft. Pushes to `main` and release lines are unaffected.

A failed or cancelled dependency audit (`audit`, not itself a required check) makes the required `test` and `documents-multi-instance` checks fail with "Audit failed" instead of skipping, because a skipped required check reads as passing.

`core-timezone` and `documents-multi-instance` are package-scoped (`packageScopedJobs` in `.github/ci-scope.json`). On a PR a job does real work only when a non-docs, non-integration-spec file changed directly inside one of its packages (`@open-mercato/core` for `core-timezone`; documents plus the packages whose real-Postgres/Redis suites it hosts, `shared`, `core`, `channel-discord`, `checkout`, `webhooks` and `queue`, for `documents-multi-instance`), a `ci-area:*` label covers one of those packages, or a changed path matches one of its listed files. Dependents of a changed package do not count. `modules` narrows a package to the modules its suite covers: a core change counts for `documents-multi-instance` only in a module the core Postgres suite tests, or outside `src/modules/`. Inside the job only the matched packages' suites run, and `core-timezone` runs just the core tests closest to the change at `TZ=Pacific/Auckland` (the full core suite when a listed root file changed). Otherwise the job still runs, finishes green and writes "out of scope" to its step summary, so the required check never shows as skipped. Pushes, `stabilize/*` PRs, the `ci-full` label, `ci.yml` and scope-file edits and shared-code changes always run both in full, and any uncertainty also runs them: a missing base commit, a turbo error, an older base resolver, or a `node_modules` cache miss (the install step ran PR code, so the scope inputs are not trusted). Root `package.json`, `turbo.json`, `.yarnrc.yml`, `yarn.lock` and the root jest config and helper scripts are in scope for both jobs. The audit gates above are unchanged. `docker-build` (not a required check) runs on PRs only when `apps/docs/**`, a `Dockerfile`, `docker/**`, `.dockerignore`, `package.json`, `yarn.lock` `.yarnrc.yml`, `turbo.json`, `tsconfig.json` or `tsconfig.base.json` change, or at the full level.

Use a same-repository branch under `stabilize/` (for example `stabilize/main-2026-11-05`) for a stabilization PR; a QA batch uses the reserved name `stabilize/qa-<YYYY-MM-DD>` (see the runbook below), so a CI-fix branch such as the maintenance bot's never looks like a batch. CI automatically runs full typechecking, the full unit suite, and all 15 integration shards when that PR opens, reopens, or receives a new commit. Ordinary PRs retain affected scope; shared-code and workflow edits can still require broader validation. Existing pushes to `main` and release lines retain full validation.

Label changes do not start or cancel CI. The `ci-full` label selects full typechecking, the full unit suite, and all 15 integration shards for same-repository PRs on their next opened, synchronize, or reopened event. Use the stabilization branch convention for new stabilization work so the initial run has full scope. Fork PRs retain normal scope, including when they have the label or branch prefix.

#### Batch: stabilizer runbook

On demand (not daily, not automatically) a maintainer cuts `main` into one batch, `stabilize/qa-<YYYY-MM-DD>` (a second batch the same day adds `-2`), and opens it as the batch PR into `main`. Other `stabilize/` branches, such as the maintenance bot's CI-fix PRs, are not batches. That maintainer, the stabilizer, owns it: cuts it, fixes blockers forward on the batch branch, tags it green and merges it back. PRs keep merging into `main` meanwhile; no PR ever merges into the batch. QA judges quality in one pass per batch; the stabilizer owns the branch. Why and how this fits the wider release process: [batch merge and green-tag spec](.ai/specs/2026-11-25-batch-merge-and-green-tag-release-process.md) (sections "The batch", "QA on the batch", "What happens to a green batch", "Merge-back conflicts"). This runbook is its Phase 0 trial.

1. **Cut (on demand, only if no batch is open).** Opening the batch PR into `main` is part of cutting the batch: `ci.yml` runs on push only for `main`, `release/v*` and `feat/wms`, and the Enterprise guard runs only on PRs, so the batch gets its full suite and the guard only through that PR, which is also where the QA verdict is recorded and what merges back. First check that no batch is open, then pick the range start: the previous `green/*` tag, or for the first batch (no `green/*` tag yet) the merge-base of `main` with the newest release line, unless you state another start commit.

   ```bash
   gh pr list --state open --json number,headRefName --jq '.[] | select(.headRefName | startswith("stabilize/qa-"))'
   git fetch origin --tags
   git describe --tags --abbrev=0 --match 'green/*' origin/main ||
     git merge-base origin/main "$(git for-each-ref --sort=-version:refname --format='%(refname:short)' 'refs/remotes/origin/release/v*' | head -1)"
   ```

   Then branch from the current `main` tip and open the batch PR at once:

   ```bash
   git fetch origin main
   git switch -c stabilize/qa-<YYYY-MM-DD> origin/main
   # GitHub refuses a PR with no commits: start the branch with its run notes
   mkdir -p .ai/runs
   printf '# QA batch <YYYY-MM-DD>\n\nStabilizer: @<login>\n\nRange: <start-sha>..<batch-head>\n\nQA sessions:\n\n- none yet\n\nOpen qa-blocker issues:\n\n- none\n' > .ai/runs/<YYYY-MM-DD>-qa-batch.md
   git add .ai/runs/<YYYY-MM-DD>-qa-batch.md && git commit -m "docs(runs): open batch <YYYY-MM-DD>"
   git push -u origin stabilize/qa-<YYYY-MM-DD>
   gh pr create --base main --head stabilize/qa-<YYYY-MM-DD> --title "chore(ci): QA batch <YYYY-MM-DD>"
   ```

   Open the batch PR ready for review, never as a draft: draft PRs get no CI (the required `test` check fails on a draft; see above). The `stabilize/` head forces the full suite (typecheck, unit, all 15 integration shards) on every push to the batch PR. Write the range start commit and any open `qa-blocker` issues in the PR description. Open it from an account in `ALLOWED_LOGINS` (`scripts/ci/enterprise-contribution-guard.ts`), because the enterprise guard runs on this PR too.
2. **QA deploy.** QA deploys the batch to a sandbox that lives for up to 7 days:

   ```bash
   gh workflow run preview-deploy.yml -f branch=stabilize/qa-<YYYY-MM-DD> -f auto_delete_after_hours=168
   ```

   A maintainer reads the address and sign-in details as described in [`.github/QA-DEPLOYMENT.md`](.github/QA-DEPLOYMENT.md). If the sandbox is not available, run the preview image locally as described there.

3. **QA pass.** The tester adds `qa-in-progress` to the batch PR and runs the smoke (`.ai/qa/batch-smoke.md`) plus the batch checklist from `om-qa-batch --range <start-sha>..<batch-head>` (PRs labelled `qa-batch-check`, PRs that reached `main` with `needs-human-qa` but no human `qa-approved`, visibly changed PRs with no human QA evidence). A `qa-approved` counts only when a human from `qaBatch.testers` or `.github/core-team.json` applied it with a `QA head: <sha>` evidence comment; one applied by an agent or automation account counts as not covered, so test that PR again. If the checklist is too long for one sitting, split it across QA sessions on this batch and list what each session covered under "QA sessions" in the record file; do not cut extra batches. While `qa-in-progress` is on, do not refresh the batch with newer `main` commits. Findings become issues: `bug` + `daily-qa` + `qa-blocker` for a blocker (a user cannot finish a main task, a migration fails, data is lost or leaks across tenants) plus a comment on the batch PR mentioning the stabilizer; `bug` + `daily-qa` for anything else. Cosmetics, translations and small UX issues never block.
4. **Verdict.** QA sets `qa-approved` (stable) or `qa-failed` (at least one open blocker) on the batch PR, with a comment carrying `QA verdict: STABLE|UNSTABLE`, `QA head: <sha>` and the commit range. A new head needs a new verdict; retests cover only the fixed area. Bots never give the verdict.
5. **Fix forward.** Only the stabilizer fixes red CI and QA blockers, with commits pushed directly onto `stabilize/qa-<YYYY-MM-DD>`; no fix PR targets the batch. Each push re-runs the full suite on the batch PR, and the fixes reach `main` through the merge-back. GitHub closes issues only on merges into `main`, so the `Fixes #N` lines you add to the batch PR description are for traceability only. After a passing retest of the fix, QA (or the stabilizer) closes the `qa-blocker` issue by hand; once no blocker is open, QA gives a new verdict on the new head. Revert a PR out of the batch only as a last resort and as the team's call.
6. **Green tag and merge back.** When the full suite is green on the batch PR head and that head has `qa-approved`, tag it, then squash-merge the batch PR:

   ```bash
   git fetch origin stabilize/qa-<YYYY-MM-DD> &&
   git tag green/<YYYY-MM-DD> <batch-head-sha> &&
   git push origin green/<YYYY-MM-DD> &&
   gh pr merge <batch-PR> --squash --match-head-commit <batch-head-sha>
   ```

   `--match-head-commit` refuses the merge if anything was pushed after the verdict; a push after the verdict needs a new verdict (the one exception is the merge-back conflict below). The tag never moves. If the merge back conflicts with newer `main`, tag first, then "Update branch" (merge `main` into the batch) and resolve; the full suite re-runs, but the batch is not re-tested: the stable verdict stays on the green-tagged commit, and the `main` PRs the fix brings in are tested in the next batch, whose range starts at the previous green tag; then pass the resolved head to `--match-head-commit` once its full suite is green. If resolving would take long, cherry-pick only the stabilization commits into a PR to `main` and close the batch PR.
7. **No tester available.** Do not cut a new batch while one is open. The open batch may be refreshed with `main` until a tester claims it with `qa-in-progress`; open `qa-blocker` issues stay listed. This delays the green tag, not merges into `main`.

### Enterprise Module Contributions

> [!IMPORTANT]
> **We cannot accept external contributions to the enterprise module.**

The `@open-mercato/enterprise` package (`packages/enterprise/`) and commercial Enterprise
provider/kit packages (`packages/enterprise-*/`, such as `enterprise-storage-*`,
`enterprise-backup-storage-*`, `enterprise-queue-*`, `enterprise-kms-*`, and
`enterprise-cache-*`) are commercial, proprietary software governed by their own
[license](packages/enterprise/LICENSE.md) — not the open-source terms that cover the rest
of this repository. Because of the licensing and intellectual-property / IP-transfer
constraints around those packages, **we are unable to review, accept, or merge pull
requests that modify anything under `packages/enterprise/` or `packages/enterprise-*/`**,
even when they are otherwise high quality.

What this means in practice:

- Do not open PRs that add to, modify, refactor, or reverse-engineer files under
  `packages/enterprise/` or `packages/enterprise-*/`. They will be closed without merge.
- The Contributor License Agreement (see [`apps/docs/cla.md`](apps/docs/cla.md)) governs
  contributions to the open-source projects only; it does not grant rights to the
  commercial enterprise codebase, so it cannot be used to upstream enterprise changes.
- If you have found a bug in an enterprise module or provider package, please report it
  through your commercial support channel or open an issue describing the problem (without
  proposing a code change to the package).
- If you want to build or extend enterprise functionality, reach out about the
  [Open Mercato Partnership Program](packages/enterprise/README.md) and commercial
  licensing instead.

Contributions to every other package and app in this repository are welcome — only the
`packages/enterprise/` and `packages/enterprise-*/` trees are off-limits.

### New Core Modules

Only core-team members (the `ALLOWED_LOGINS` list in
`scripts/ci/enterprise-contribution-guard.ts`) can add new files under
`packages/core/src/modules/`. Fixes to existing core files are welcome, including new
tests, migrations, migration snapshots and locale files they need, but new functionality
from other contributors belongs in its own npm workspace package under `packages/` (for
example `packages/<your-package>/src/modules/<your_module>/`, modeled on
[`packages/cart`](packages/cart)). The `Enterprise Contribution Guard` check enforces this
too and explains what to change in its job summary. If your fix to an existing core module
really needs a new file, ask a core-team member to take over the PR.

### Package Previews

PRs do not publish npm canary packages automatically. Maintainers can publish pkg.pr.new package previews for a PR by dispatching the `Package Previews` workflow manually against the PR's head branch with the PR number — run it from the Actions tab (selecting the PR branch as the workflow ref), with `gh workflow run package-previews.yml --ref <pr-branch> -f pr_number=<PR>`, or via the `om-auto-publish-pr` skill. Dispatching against `main` is rejected to keep PR builds isolated from the default-branch Actions cache scope. To publish a fresh preview after more commits, re-run the dispatch with the same PR number.

The legacy npm canary snapshot path is still available for comparison by dispatching the `NPM Snapshot Preview` workflow manually with the PR number on a trusted same-repository PR branch. That workflow publishes real npm canary packages and runs standalone app integration against the exact snapshot, so use it only when pkg.pr.new previews are not enough evidence. Both preview workflows are restricted to same-repository PR branches.

### Npm snapshot preview security setup

Before enabling npm snapshot previews, a repository administrator and npm package owner must configure and verify these controls together:

1. Create the **`npm-preview`** GitHub Environment in Settings → Environments. Require a maintainer reviewer, enable **Prevent self-review**, and disable **Allow administrators to bypass configured protection rules**. Under deployment branches and tags, select only the trusted `main` branch and allow no tags. Dispatch the workflow from `main`; the workflow checks out the separately resolved, pinned PR SHA after approval. Keep the `production` environment and its stable release approvals separate.
2. Register `npm-snapshot-preview.yml` with the `npm-preview` environment as an [npm Trusted Publisher](#one-time-setup-maintainers) for every public package under `packages/*/package.json` (`private != true`), including the unscoped `create-mercato-app`. Allow only `npm publish`. Finish step 1 first: the environment rules are what limits who can publish through this registration.
3. Store no npm token for this workflow. It authenticates with GitHub OIDC only and has no token fallback, so publishing fails for any package without the registration.
4. Record verification evidence on the security issue or fix PR: environment reviewers, self-review/bypass settings, allowed dispatch ref, and the registered workflow filename and environment per package (`npm trust list <package>`). Repository tests cannot establish these external settings.

Before any PR code is checked out, the workflow checks the run's deployment approval history and requires an approver other than the PR author, dispatcher, or rerun initiator. An absent approval, an approval for another environment, or an unavailable review API stops the job. Use a **new workflow dispatch** for retries or a newer commit; **Re-run jobs** is refused so an approval from an earlier attempt cannot authorize a different snapshot. The reviewer must inspect the pinned SHA from `Resolve PR`, including install hooks and release scripts, before approving. GitHub's [environment configuration guide](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) explains the required protection settings.

An npm Trusted Publisher does **not** isolate versions or dist-tags: an approved preview run can publish any version of these packages under any tag, including `latest`. Independent approval remains necessary. Before first use, maintainers must verify that unapproved and self-approved runs stop before checkout, then approve an intended same-repository SHA and confirm canary publication, provenance, and standalone integration. Only maintainers perform this live publishing acceptance check; local validation never publishes packages.

## Developing on Windows

The fastest way to a working dev environment on Windows is the starter: double-click `packages\starter\platform\start.cmd` (no admin needed — it installs a portable, checksum-verified Node 24 and hands off to the cross-platform CLI), or run `npx @open-mercato/starter` if you already have Node. The starter audits the machine, handles corporate proxies and TLS interception (CA capture + provisioning into host tooling, image builds, and the container engine), and starts the stack; WSL2 and Docker Desktop / Rancher Desktop are detected and *proposed* with exact instructions — including a "hand this to IT" sheet from `yarn om doctor` — never installed behind your back. Hardware floor: 16 GB RAM recommended (12 GB minimum), ~20 GB free disk. On machines where host Node workloads are not allowed, use `npx @open-mercato/starter up --mode docker` for the fully containerized stack. Printable EN/PL manuals with troubleshooting live in [`docs/manuals/windows/`](docs/manuals/windows/); the docs site covers the [Windows monorepo path](https://docs.openmercato.com/installation/monorepo#windows) and the [WSL2-native guide](https://docs.openmercato.com/installation/wsl2).

## Releasing

Open Mercato ships from **release lines**:

```
main             0.9.0 ──cut──▶ 0.10.0 (features) ──cut──▶ 0.11.0 …
                         │                          │
release/v0.9.x           └─ 0.9.0 ─ 0.9.1 ─ 0.9.2 (fixes only)
release/v0.10.x                                     └─ 0.10.0 ─ 0.10.1 …
```

- **`main` is always the next minor.** Features and fixes land there.
- **Each released minor lives on `release/vX.Y.x`** and takes fixes only, so a fix ships as a patch without whatever features `main` has gathered since.
- **Versions are never chosen by hand.** A cut moves `main` to the next minor; a release from a line ships its `x.y.0` once, then patches. Never edit a manifest version, or a released `CHANGELOG.md` entry, by hand.
- **Fixes flow `main` → line** through the `backport release/vX.Y.x` label. The rare hotfix made on a line first flows back through `backport main`.

Two channels ship packages to npm:

- **Snapshots** — every push to `main` runs `Main Snapshot Release`, publishing under the `develop` dist-tag (the name survives from the retired `develop` branch). Install them with `yarn add @open-mercato/core@develop` or `npx create-mercato-app@develop my-app`; all `@open-mercato/*` packages must use the same tag. Exact snapshot versions stay installable for debugging or rollback.
- **Stable releases** — the maintainer-run workflows below. Only maintainers run them; agents never do.

### The workflows

| Workflow | Started by | What it does |
|---|---|---|
| **Release cut** (`release-cut.yml`) | a maintainer, from `main` | With `main` at `X.Y.Z`: creates `release/vX.Y.x` at `main`'s tip — or, with the optional `green_tag` input, at that `green/YYYY-MM-DD` tag — ensures the `backport release/vX.Y.x` and `backport main` labels, hands `main`'s leading `# Unreleased` changelog section to the line (at a green tag, only the entries for PRs the tag contains), and opens `chore(release): open X.(Y+1).0 on main`. Publishes nothing. |
| **Release** (`release.yml`) | a maintainer, from a `release/vX.Y.x` branch | Picks the next version, stamps every public package, `apps/*`, the root manifest and `CHANGELOG.md`, commits that bump to the line and tags it `vX.Y.Z`. Publishes nothing — the tag starts Release publish. With `dry_run` it only rehearses the build and previews the release notes. |
| **Release publish** (`release-publish.yml`) | the `vX.Y.Z` tag (automatically) | Runs **at the tagged commit**, so npm provenance attests exactly the code it ships. Waits for the `production` approval, checks the tag, resolves the dist-tag, builds, publishes to npm, opens `docs(changelog): add the X.Y.Z entry` on `main`, then creates the GitHub Release. |
| **Backport** (`backport.yml`) | merging or labelling a PR | Cherry-picks a merged PR labelled `backport <branch>` into a PR on that branch. A conflict still opens a normal (non-draft) PR with the conflict committed, and instructions on the original PR; the conflict is fixed during maintenance. |

All four act as the **Open Mercato Assistant** GitHub App, so the PRs, commits and tags they create trigger CI and each other. Running a workflow by hand: Actions → pick it → *Run workflow* → *Use workflow from* = the branch → tick `dry_run` to rehearse → *Run workflow* (or `gh workflow run release.yml --ref release/v0.9.x -f dry_run=true`).

### Step by step: ship a patch

1. **Fix on `main`.** Open the fix PR against `main` with a category label (`bug`, `security`, …) and `backport release/v0.9.x`. Merge it.
2. **Merge the backport.** Backport opens the same change as a PR into `release/v0.9.x`, authored by Open Mercato Assistant. Wait for CI, check the fix still makes sense in the line's code, approve and merge. Repeat steps 1–2 for every fix that should ship.
3. **Rehearse.** Actions → **Release** → *Use workflow from* `release/v0.9.x` → tick `dry_run` → *Run workflow*. The summary shows the version (`0.9.1`), the dist-tag, and the changelog source; the log previews the GitHub Release text.
4. **Release.** Run **Release** again without `dry_run`. It commits `chore(release): 0.9.1` to the line and tags `v0.9.1`.
5. **Approve the publish.** The tag starts **Release publish** (Actions → Release publish → the `v0.9.1` run). Approve the `production` deployment; it builds, publishes `0.9.1` to npm, opens the changelog PR and creates the GitHub Release.
6. **Merge the changelog PR** `docs(changelog): add the 0.9.1 entry` on `main`.
7. **Check.** `npm view @open-mercato/core dist-tags` shows the new version under `latest` (or `latest-0.9` if a newer line exists), and the GitHub Release `v0.9.1` lists the published packages.

### Step by step: ship the next minor

1. **Prepare the upgrade companions (required) and the notes.** On `main`, before the cut (`om-auto-update-changelog` drafts all of it):
   - an `upgrade-notes/versions/0.9.0-to-0.10.0.md` window `## 0.9.0 → 0.10.0 (Unreleased)` assembled from `upgrade-notes/unreleased/` — it starts at the previous minor, never a patch; Release replaces the marker with the release date;
   - the companion skill `om-auto-upgrade-0.9.0-to-0.10.0` in `.ai/skills/` and, byte-identical, in `packages/create-app/agentic/shared/ai/skills/`, registered under `migration` in both `tiers.json` files;
   - optionally a leading `# Unreleased` section in `CHANGELOG.md`; the cut hands it to the new line. Without it, the minor ships with generated notes.

   Open the preparation PR to `main` from the same repository on `release/prepare-v<version>` using a login listed in `.github/core-team.json` on `main` or the trusted release automation. Update links to any consumed fragments in that PR so they point to the assembled archive.

   Release refuses to tag a minor without the window and both skill files. Anything added after the cut reaches the line through a backport.
2. **Rehearse the cut.** Actions → **Release cut** → from `main` → tick `dry_run`. The summary names the new line (`release/v0.10.x`) and the version `main` moves to (`0.11.0`).
3. **Cut.** Run **Release cut** without `dry_run`. It creates `release/v0.10.x` and opens `chore(release): open 0.11.0 on main`.

   **Optionally at a green tag.** Fill `green_tag` (for example `green/2026-11-20`) to start the line at the commit a batch passed the full suite and QA on, instead of the untested tip of `main` (both the rehearsal and the cut take it). Release cut refuses a tag that is not named `green/YYYY-MM-DD`, does not exist, carries another version than `main`, or is not in the history of a `stabilize/` batch PR merged into `main` — normally its head, or an earlier commit when `main` was merged into the batch after tagging; an open or closed-unmerged batch does not count. The batch is squash-merged, so the tagged commit is never on `main`; the merged PR is what ties them. `# Unreleased` is split by the PRs the tag contains: those entries go to the line (as a `docs(changelog)` commit on top of the tag), entries for PRs merged after the tag stay on `main` for the next minor, and an entry that names no PR stays on `main` and is listed in the log for you to move by hand. Leave `green_tag` empty to cut at `main`'s tip as before; it does not default to the newest tag yet.
4. **Merge the bump PR** `chore(release): open 0.11.0 on main`. Features keep landing on `main`; the line takes only backports from here.
5. **Stabilise** the line with backports, as in the patch steps 1–2.
6. **Release** from `release/v0.10.x` (dry run first), approve **Release publish**, merge the changelog PR — patch steps 3–7. `0.10.0` ships and moves `latest`.

### When something goes wrong

- **Release publish failed** (build, npm, the changelog PR or the GitHub Release): open that run and **Re-run jobs**. It rebuilds the same tagged commit, skips packages already on npm, points the dist-tag at them, and reuses existing PRs. Nothing is done twice.
- **Release reports "already tagged but has no GitHub Release"**: an earlier publish never finished. Re-run that Release publish run, or Actions → Release publish → *Use workflow from* the tag `vX.Y.Z` → *Run workflow*. Backports merged since ship in the next patch.
- **Never delete a release tag to start over.** A tagged version may already be partly on npm, and npm versions are immutable. Release refuses to re-ship an untagged version that already has packages on npm; restore the tag at its original commit and resume.
- **Release cut refuses to re-run** because `main` moved after the line was cut: merge the existing `chore/open-vX.Y.0` PR, or delete the new line to cut again from the current `main`. A cut at a green tag re-runs safely from the same tag even after `main` moved: the line must still sit at the tag or at its single changelog commit, which changes only `CHANGELOG.md` and has the expected contents. A line with code changes or different notes is refused, including when no new notes need carrying.
- **A backport conflicts, or the fix belongs elsewhere on the line**: the backport PR is an ordinary branch. Reset it to the line and write the fix where the code lives there (force-push, same PR), or close it and open a hand-written PR against the line. If the bug does not exist on the line, do not label the PR at all.
- **A hotfix cannot wait for `main`**: PR it directly against `release/vX.Y.x`, label it `backport main`, merge and release. Backport forward-ports it so later minors keep it.

### Repairing a merged backport

If a backport already merged and the release line still needs repair, give a release maintainer
the upstream PR, the merged backport, and the failure on the line. The maintainer confirms the
release route. Link that decision in the repair PR and include validation against the target
release line. The Backport workflow owns the `backport` label.

Record whether `main` needs a follow-up in the same PR. When `main` already contains the fix and
the repair only adapts it to the release line, cite the upstream merge and keep the repair on
that line. Use the urgent hotfix route above for a line-first fix that also needs to reach `main`.

### How Release picks the version and dist-tag

| State of the line | Result |
|---|---|
| Manifest `0.10.0`, no tag `v0.10.0` (fresh line) | ships `0.10.0` as committed |
| Manifest `0.9.0`, tag `v0.9.0` with its GitHub Release | bumps to `0.9.1` first, then ships |
| A run failed after its bump commit but before tagging (manifest `0.9.2`, no tag) | ships `0.9.2` from the line tip |
| Tag `v0.9.2` exists but has no GitHub Release | nothing new — finish `v0.9.2` by re-running its Release publish run |

A version is **done once its GitHub Release exists**; that Release is created last, after every package is published and the changelog PR is open. Between releases a line's manifests show the **last released** version.

Only the newest line moves npm `latest`, judged by the highest `latest` across every published package (so a half-finished publish of a newer line still counts). A patch to an older line publishes under `latest-X.Y` (`yarn add @open-mercato/core@latest-0.9`) and its GitHub Release is not marked latest. Release publish resolves this right before publishing, one publish at a time across all lines, and stops if npm cannot be read.

### Changelog

Release resolves the entry in this order:

1. an existing `# X.Y.Z` heading on the line — kept as written;
2. a leading `# Unreleased` on the line — renamed to `# X.Y.Z (date)` (Release cut moved it there from `main`, so curated notes for a minor survive and never ship twice);
3. otherwise **GitHub's generated release notes** since the previous tag on that line, grouped by category label via [`.github/release.yml`](.github/release.yml).

Patches usually ship with the generated notes, so **every PR needs a category label** (`feature`, `bug`, `security`, `enterprise`, `refactor`, `dependencies`, `documentation`) — it decides the PR's section. Bookkeeping PRs carry `skip-changelog`. Patch releases carry no `upgrade-notes/versions/` window or upgrade companion skill. A minor must have both (see *ship the next minor*, step 1); Release dates the window with the release date and carries that date back to `main` with the changelog entry.

### Rules for contributors and agents

- **Target `main` by default.** Never push to `release/v*`. See [When something goes wrong](#when-something-goes-wrong) for backport repairs and urgent hotfixes on a release line.
- **A fix users of a released line need** gets `backport release/vX.Y.x` (newest line: `git branch -r --list 'origin/release/v*'`). Default for high-priority bugs, security fixes and regressions that exist on that line; never for features or refactors.
- **Label the issue at triage and the PR when opening it** — only the PR's label triggers Backport. Agents copy it from issue to PR; label normalization never strips `backport …`.
- **Review backport PRs as real PRs**: CI green *and* the change still makes sense in the line's code — a clean cherry-pick into a different context is the dangerous case. `qa-approved` is not copied to a backport.
- **Never create or delete `v*` tags by hand** — Release creates them, and a tag starts a publish.

### One-time setup (maintainers)

1. **Release GitHub App** (required) — **Open Mercato Assistant**, owned by the `open-mercato` org and installed on this repository only, with repository permissions **Contents, Pull requests, Issues and Workflows: read & write** (webhook off). Store its **Client ID** and a generated **private key** only in 1Password, as `release-app/client-id` and `release-app/private-key` in the `open-mercato-release` vault, then copy them to the 1Password Environments (step 4) — never as a GitHub secret. The workflows mint a one-hour installation token so their PRs and tags trigger CI and the app can bypass the release-line ruleset.
2. **Ruleset `release lines`** (Settings → Rules → New branch ruleset), target `release/v*`: bypass list = the **Open Mercato Assistant** app (and admins), mode *Always*; Restrict creations ✅, Restrict deletions ✅, Block force pushes ✅, Restrict updates ❌; Require a pull request ✅ (1 approval); Require status checks ✅ with the CI jobs, "Do not require status checks on creation" ✅; Require signed commits ❌.
3. **Tag ruleset** (required; Settings → Rules → New tag ruleset), target `v*`: Restrict creations, updates and deletions ✅, bypass list = the **Open Mercato Assistant** app, mode *Always*. This protects the refs admitted to `production`.
4. **Deployment environments** (Settings → Environments). Set *Deployment branches and tags* to **Selected branches and tags** for each environment. Keep `main` and `release/v*` protected by their branch rulesets.

   | Environment | Allowed refs | Required reviewers | Environment secrets | Jobs |
   |---|---|---|---|---|
   | `release-automation` | Branches `main` and `release/v*` | None | `OP_INTEGRATION_KEY` | Release cut, Release, Backport, Merge queue guard |
   | `npm-snapshot` | Branch `main` | None | None | Main Snapshot Release |
   | `production` | Tags `v*` | Yes | `OP_INTEGRATION_KEY` | Release publish |
   | `npm-preview` | Branch `main` | Yes | None | NPM Snapshot Preview ([setup](#npm-snapshot-preview-security-setup)) |
   | `docs-production` | Branch `main` | None | `OP_INTEGRATION_KEY` | Docs Deploy |
   | `preview-sandbox` | Branch `main` | Optional | `OP_INTEGRATION_KEY` | Deploy Preview Environment |

   Disable **Allow administrators to bypass configured protection rules** on every environment. Where reviewers are required, also enable **Prevent self-review**. Environments marked *None* run unattended, so a reviewer would hold every backport, snapshot or docs deploy.

   The `if:` ref checks in the workflows only stop accidental runs from the wrong ref. A branch can carry an edited workflow without them, so the branch policy is what keeps the secrets and npm publishing out of its reach. GitHub creates a missing environment without any protection the first time a job names it, so configure the environment before merging a job that uses it. Check the live settings with:

   ```bash
   gh api repos/open-mercato/open-mercato/environments --jq '.environments[] | {name, can_admins_bypass, deployment_branch_policy, rules: [.protection_rules[] | {type, prevent_self_review}]}'
   gh api repos/open-mercato/open-mercato/environments/<name>/deployment-branch-policies --jq '.branch_policies[] | {type, name}'
   ```

   Credentials live in 1Password and reach the workflows through [Credential Broker](https://www.1password.dev/brokered-access.md) (public preview). A job asks GitHub for an identity token (`id-token: write`), 1Password checks its repository and GitHub environment, and `1password/load-secrets-action` returns the secrets of one **1Password Environment** as masked step outputs. GitHub stores no 1Password access token, so there is none to renew or leak.

   | GitHub environment | 1Password Environment | Secrets in it |
   |---|---|---|
   | `release-automation` | `open-mercato-release-automation` | `RELEASE_APP_CLIENT_ID`, `RELEASE_APP_PRIVATE_KEY` |
   | `production` | `open-mercato-production` | `RELEASE_APP_CLIENT_ID`, `RELEASE_APP_PRIVATE_KEY` |
   | `docs-production` | `open-mercato-docs-production` | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` |
   | `preview-sandbox` | `open-mercato-preview-sandbox` | `MERCATO_API_TOKEN` |

   The action loads **every** secret of its 1Password Environment, so never share one between GitHub environments: a workflow that runs without approval must not reach what `production` holds. To add one:

   1. Protect the GitHub environment (refs and reviewers) first.
   2. Create the 1Password Environment, limit it to the people who may see its secrets, and connect it to this repository **and** the GitHub environment. Without the GitHub environment, any workflow in the repository could load it.
   3. Store the values 1Password shows in the GitHub environment: the variables `OP_WORKLOAD_ID` and `OP_ENVIRONMENT_ID` and the secret `OP_INTEGRATION_KEY`. The key only decrypts; without a matching run it opens nothing. Never store it at repository or organization level.

   Credential Broker cannot read vaults. The vaults hold the originals that people maintain, and `scripts/ci/sync-1password-environments.mjs` lists where each one is copied to. To rotate a credential, change it in the vault, then copy it. Until you do, workflows keep using the old value:

   ```bash
   node scripts/ci/sync-1password-environments.mjs           # compare every copy with its vault
   node scripts/ci/sync-1password-environments.mjs --write   # copy what is missing or differs
   ```

   The Cloudflare and Mercato tokens expire, so whoever creates them sets a calendar reminder for the `@open-mercato/deploy-admins` team 10 days earlier. Dispatch Deploy Preview Environment from `main` and pick the branch to deploy with the `branch` input.

   Release publish needs approval for each tag. For two-person control across Release and Release publish, choose production reviewers who cannot dispatch Release. GitHub checks self-review against the publish run's initiator, which is the release app for automated tag pushes. Branch policies allow snapshots, backports, and merge-queue guard runs automatically from the allowed refs.

5. **[npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)**. For each public workspace package under `packages/`, including `create-mercato-app`, register these GitHub Actions publishers for `open-mercato/open-mercato` on npmjs.com. Restrict each environment to its allowed refs (step 4) first. Allow `npm publish` for all of them and allow `npm dist-tag` for `release-publish.yml` so it can reconcile tags after a partial release.

   | Workflow filename | Environment |
   |---|---|
   | `snapshot.yml` | `npm-snapshot` |
   | `release-publish.yml` | `production` |
   | `npm-snapshot-preview.yml` | `npm-preview` |

   The `npm trust` documentation shipped with npm 11.21 says the registry accepts one publisher per package. If npm refuses another registration, keep `release-publish.yml`; the other workflows cannot publish until npm accepts theirs. Never add a token to work around it.

   Time each registration for its first successful publish within two days. When adding a package, bootstrap it on npm and register its publishers before its first automated publish.

   Once each registration has published successfully, open every package's **Settings → Publishing access** on npmjs.com and select **Require two-factor authentication and disallow tokens**. Trusted publishers keep working; every npm token stops working.

### Migrating existing release credentials

1. Finish any in-flight stable publish before cutover. Configure the environments (`release-automation`, `npm-snapshot`, `production`) and store a new release-app key in the `open-mercato-release` vault, copied to the 1Password Environments of `release-automation` and `production`. Workflows on `release/v0.11.x` still load the key with `OP_SERVICE_ACCOUNT_TOKEN`: keep that secret in both environments until the line is ported and its next stable release has worked. Register the main snapshot publishers immediately before merging the workflow changes to `main` so that the merge can publish the snapshot.
2. Backport the workflow changes to every release line that can still publish before its next release. Register the production publishers just before the first planned stable publish with the updated workflow. Older tags keep their original workflow definition, so coordinate the cutover around any tagged release that still needs a retry.
3. During cutover, revoke the legacy `NPM_TOKEN` and any `NPM_PREVIEW_TOKEN` on npmjs.com, delete their repository, environment and organization secret entries, and remove the old `RELEASE_APP_PRIVATE_KEY` secret entries at both levels. Revoke the old private key in the GitHub App settings.
4. After Docs Deploy and Deploy Preview Environment have each succeeded with the 1Password credentials, delete the secrets they replaced at repository, environment and organization level: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `MERCATO_API_TOKEN`. Delete the secrets of the removed Dokploy workflows right away: `DOKPLOY_URL`, `DOKPLOY_API_KEY`, `DOKPLOY_API_KEY_DEV_DEPLOY`, `DOKPLOY_DEV_COMPOSE_ID`, `GHCR_USERNAME` and `GHCR_TOKEN`. Revoke every old token at its provider: a value that was stored at repository level was readable from any branch.

## Helpful Resources

- 📚 Documentation: [docs.openmercato.com](https://docs.openmercato.com/)
- 🧠 Agents & architecture guide: [`AGENTS.md`](AGENTS.md)
- 💬 Community discussions and issues: [GitHub issues](https://github.com/open-mercato/open-mercato/issues)

Thanks for helping us build a more extensible, AI-ready operations platform!
