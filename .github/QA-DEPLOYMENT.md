# QA Deployment Guide

This guide explains how to deploy a branch to a QA environment and what to expect during the process.

---

## QA and merging

QA is not a merge gate for PRs into `main`. A PR merges when required CI is green on its current head, it has an approval, no outstanding changes requested, no conflicts, and the Enterprise guard passed; a `needs-qa` or `needs-human-qa` PR does **not** wait for `qa-approved`. `qa-failed`, `do-not-merge`, `blocked`, and a contradictory `needs-qa` + `skip-qa` pair still block the merge. QA happens on the batch: on demand a maintainer cuts `stabilize/qa-<date>` from `main`, QA deploys it to a slot (below), makes one pass and records `qa-approved` or `qa-failed` on the batch PR; the batch is then tagged `green/<date>` and squash-merged back to `main`. Blockers are fixed by the stabilizer directly on the batch branch. Runbook: `CONTRIBUTING.md` → "Batch: stabilizer runbook".

**Self-QA exception:** manual QA is normally done by the dedicated QA reviewers. When they have no capacity, any engineer may self-QA — but only by checking the PR out, running it locally, clicking through the affected flow, and attaching proof to the PR (a screenshot showing it working, or a written confirmation of what was exercised). Then add **both** `qa-approved` (the record that QA passed) and `qa-self-verified` (so the audit trail shows a non-QA engineer signed off via this exception). Those two labels need `triage` permission or higher: a contributor with `read` access (typical for fork-based PRs) can run the QA and post the evidence, but a maintainer has to apply the labels on top of it. `skip-qa` remains the opt-out for genuinely low-risk, non-customer-facing changes — never combine it with `needs-qa`, `needs-human-qa` or `qa-approved`. See `.ai/docs/pr-workflow.md` for the authoritative rules.

---

## Overview

There are three ways to get a QA environment:

1. **Dynamic preview deployments** — automatic, per-PR environments for core contributors (described below).
2. **On-demand sandbox previews** — disposable previews created by `.github/workflows/preview-deploy.yml` (described below).
3. **Slot-based deployments** — manual, shared `qa1`/`qa2`/`qa3`/`qa4` environments available to anyone (described further down).

---

## On-Demand Sandbox Previews (`preview-deploy.yml`)

The **Deploy Preview Environment** workflow creates a disposable sandbox from a selected branch. Its expiration defaults to 24 hours and is limited to **168 hours (7 days)**.

The run summary contains the sandbox ID and restricted preview URL, but never the superadmin email or password. Sign in with `preview@example.com`. The workflow generates a random password and keeps it only in the sandbox's `/workspace/apps/mercato/.env` file as `OM_INIT_SUPERADMIN_PASSWORD`.

### Retrieve the password privately

A reviewer who does not have sandbox API access should ask a trusted maintainer to retrieve the password and share it through the team's approved private credential-sharing channel. Never put it in a GitHub comment, issue, workflow log, or job summary.

The maintainer needs a locally provisioned `MERCATO_API_TOKEN` with `sandbox:read` and `sandbox:write` scopes, loaded from the approved secret store. Use the sandbox ID shown in the workflow summary:

```bash
: "${MERCATO_API_TOKEN:?Load a sandbox:read and sandbox:write token from the approved secret store first}"
SANDBOX_ID="<sandbox id from the workflow summary>"

npx --yes "mercato-sandbox@0.1.7" sandbox exec "$SANDBOX_ID" -- \
  bash -euo pipefail -c '
    password="$(sed -n "s/^OM_INIT_SUPERADMIN_PASSWORD=//p" /workspace/apps/mercato/.env)"
    test -n "$password"
    printf "%s\n" "$password"
  '
```

The CLI returns the password to the maintainer's local terminal. Send it to the reviewer only through the approved private channel.

---

## Dynamic Preview Deployments (Core Contributors)

For pull requests opened **directly from the repository** (i.e. by core contributors, not from forks), a dedicated preview environment is provisioned automatically in Dokploy when both conditions are met:

- The PR targets the **`main`** branch.
- The PR has the **`preview-env`** label.

### Preview URL

Each preview environment gets a unique URL of the form:

```
https://preview-{appName}-{uniqueId}.openmercato.com/backend
```

The URL is posted as a comment on the PR once the environment is ready.

### Lifecycle

- The environment is created (or updated) on every push to the PR branch while the `preview-env` label is present.
- The environment is torn down automatically when the PR is closed or merged.
- Removing the `preview-env` label stops further updates but does not immediately destroy the existing environment.

### Notes

- Preview environments use a fresh database seeded with demo data, identical to slot-based deployments.
- Every QA slot (`qa1`–`qa4`) and dynamic preview environment MUST configure unique per-environment secrets in Dokploy: `JWT_SECRET` (32+ high-entropy bytes), `OM_INIT_SUPERADMIN_PASSWORD`, `OM_INIT_ADMIN_PASSWORD`, and `OM_INIT_EMPLOYEE_PASSWORD` (each >= 12 characters with uppercase, lowercase, digit, and symbol; never published defaults). The preview container refuses to boot when any required secret is missing, weak, or equal to a repository constant (`NEXTAUTH_SECRET` alone is not sufficient).
- Rotate credentials across existing QA slots whenever migrating from older preview images, and do not enable `OM_WEBHOOKS_ALLOW_PRIVATE_URLS` on hosted QA or preview environments.
- Only PRs from the main repository qualify — forks do not trigger preview deployments. Use a slot-based deployment instead (see below).
- The preview compose file moved to `starters/docker/compose.preview.yml` (previously the repo-root `docker-compose.preview.yaml`) — the Dokploy application configuration must be updated to point at the new path when this change merges.

---

## Slot-Based Deployments

There are four named QA slots: **qa1**, **qa2**, **qa3**, and **qa4**. Each slot is a long-lived environment with a fixed URL. A slot runs one deployment at a time — deploying to a slot replaces whatever was there before.

| Slot | URL |
|------|-----|
| qa1 | https://qa1.openmercato.com/backend |
| qa2 | https://qa2.openmercato.com/backend |
| qa3 | https://qa3.openmercato.com/backend |
| qa4 | https://qa4.openmercato.com/backend |

Each deployment spins up a **fresh database** seeded with demo data. There is no persistent state between deployments.

---

## How to Deploy a Branch to QA

1. Go to the repository on GitHub → **Actions** tab.
2. Select **Deploy to Dokploy QA** from the workflow list on the left.
3. Click **Run workflow** (top right of the workflow runs table).
4. Fill in the inputs:

   | Field | Required | What to enter |
   |-------|----------|---------------|
   | **QA slot** | Yes | `qa1`, `qa2`, `qa3`, or `qa4` |
   | **Branch** | Yes | The branch name you want to test (e.g. `feat/my-feature`) |
   | **PR number** | No | The PR number associated with this branch (e.g. `123`). If provided, the workflow will label the PR and post a comment with the deployment details. |

5. Click **Run workflow**.

The workflow will appear in the runs list. Click it to follow the build progress.

> **Only one deployment per slot can run at a time.** If another deployment to the same slot is already in progress, yours will queue and start automatically when the first one finishes.

---

## How Long Does It Take?

The workflow itself (build + push to registry) takes **~5–15 minutes** depending on build cache.

After the workflow completes, the environment still needs time to start up on the server:

- Install dependencies, generate files, build packages — ~5 min
- Initialise the database and run migrations — ~2 min
- Build the Next.js app and start the server — ~3 min

**Total from workflow trigger to ready: approximately 10–20 minutes.**

The environment is ready when the URL returns the login page. Refresh until it loads — it will not send a notification when ready.

---

## Finding the QA URL After Deployment

If you provided a **PR number**, the workflow posts a comment on the PR with the slot and deployed image:

```
🚀 Deployed to qa1
- Image: ghcr.io/org/repo:qa1-a1b2c3d
- Branch: feat/my-feature
```

The slot URL is always the fixed address from the table above — it does not change between deployments.

---

## What Is Reset on Every Deployment

- **Database**: fully wiped and re-seeded with demo data on every deployment.
- **Uploaded files**: not persisted between deployments.
- **Application code**: updated to the deployed branch.

Do not use a QA slot to store test data you need to keep — it will be gone on the next deployment.

---

## Slot Cleanup — What Happens When a PR Is Closed

When a PR that was deployed to a slot is **closed** (merged or abandoned), a workflow runs automatically to stop the slot:

1. It detects the `qa:qa1`, `qa:qa2`, `qa:qa3`, or `qa:qa4` label on the closed PR.
2. It checks whether the slot is still running the image that was deployed for this PR.
3. If yes — it stops the slot.
4. If the slot has since been redeployed for a different PR — it skips the stop to avoid interrupting an active session.

**The slot is not stopped automatically if:**
- The PR was not associated with a deployment (no PR number was entered when triggering the workflow, so no `qa:qa1`/`qa:qa2`/`qa:qa3`/`qa:qa4` label was added).

In that case, contact a developer or DevOps to stop the slot manually.

---

## Running the Preview Image Locally

You can build and run the same image used on QA slots on your own machine using Docker Compose.

### Prerequisites

- Docker Desktop (or Colima / Docker Engine with Compose v2) running. `starters/docker/compose.preview.yml` starts an internal PostgreSQL sidecar without mounting `/var/run/docker.sock`.
- Access to the repository

### 1. Create a `.env.preview` file

Create `.env.preview` in the repo root with unique per-environment values (never reuse production or shared QA credentials):

```dotenv
PREVIEW_POSTGRES_PASSWORD=<generate with: openssl rand -hex 24>
JWT_SECRET=<generate with: openssl rand -hex 32>
FORMS_ENCRYPTION_MASTER_KEY=<generate with: openssl rand -hex 32; retain with database>
TENANT_DATA_ENCRYPTION_FALLBACK_KEY=<generate with: openssl rand -hex 32; retain with database>
OM_INIT_SUPERADMIN_PASSWORD=<unique strong password, >=12 chars, upper/lower/digit/symbol>
OM_INIT_ADMIN_PASSWORD=<unique strong password, >=12 chars, upper/lower/digit/symbol>
OM_INIT_EMPLOYEE_PASSWORD=<unique strong password, >=12 chars, upper/lower/digit/symbol>
```

Setting only `NEXTAUTH_SECRET` is not enough — the preview entrypoint fails closed unless `JWT_SECRET` and all three `OM_INIT_*_PASSWORD` variables are supplied and pass policy checks. `FORMS_ENCRYPTION_MASTER_KEY` and `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` must also be supplied whenever `DATABASE_URL` is configured, including Compose. Retain both keys across app restarts and redeployments for the lifetime of that database; changing them without a key migration makes stored encrypted data unreadable. Other optional signing secrets (`OM_SECURITY_MFA_SETUP_SECRET`, `OM_HUB_OAUTH_STATE_KEY`) are generated freshly per container boot when left unset. Per-boot encryption keys are generated only for disposable databases started by the integration harness. `OM_WEBHOOKS_ALLOW_PRIVATE_URLS` and `OM_TEST_MODE` stay disabled in preview deployments.

Any other app-specific secrets your tenant configuration requires can be added here too (see `apps/mercato/.env.example`).

### 2. Build and start

```bash
docker compose --project-directory . -f starters/docker/compose.preview.yml --env-file .env.preview up --build
```

The first run builds the image from scratch — expect **10–30 minutes** before the app is ready. Subsequent runs that skip `--build` reuse the cached image and are faster, but the database always resets.

### 3. Open the app

The preview port binds to loopback (`127.0.0.1:5000`) by default. Once you see `ready` in the logs, open:

```
http://127.0.0.1:5000/backend
```

Sign in with the email/password you configured in `.env.preview` (for example `admin@acme.com` with `OM_INIT_ADMIN_PASSWORD`).

### 4. Stop and clean up

```bash
docker compose --project-directory . -f starters/docker/compose.preview.yml down -v
```

> The compose stack runs an internal PostgreSQL service on an isolated bridge network with no host port exposure and no Docker socket mount.

### Notes

- The `.env.preview` file is gitignored by default and should **never be committed**.
- To bind a different local port, set `PREVIEW_PORT` in `.env.preview`. Keep `PREVIEW_BIND_HOST=127.0.0.1` for local use.
- If the container exits immediately, run with `docker compose --project-directory . -f starters/docker/compose.preview.yml logs preview-app` to see the preflight or startup error.

---

## Checking Slot Status

You can always check what is currently running on a slot by visiting its URL:
- If the login page loads — the slot is up.
- If you get a connection error or blank page — the slot is stopped or still starting up.

For detailed deployment logs, ask a developer with Dokploy access.

---

## Troubleshooting

| Symptom | Likely cause | What to do |
|---------|-------------|------------|
| Workflow fails in the build step | Build error in the branch | Ask the developer to fix the build and re-trigger |
| Workflow succeeds but URL does not load after 20 min | Startup error inside the container | Ask a developer to check Dokploy logs |
| "Slot queued" — workflow does not start immediately | Another deployment to the same slot is in progress | Wait for the current run to finish; yours starts automatically |
| URL loads stale content after deployment | Browser cache | Hard-refresh (`Cmd+Shift+R` / `Ctrl+Shift+R`) or open in a private window |
| PR has no `qa:qa*` label after deployment | PR number was not entered when triggering | The slot is deployed but not linked to the PR; auto-stop on merge will not fire |
