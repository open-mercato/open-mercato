# QA Deployment Guide

This guide explains how to run a branch for QA, in a hosted sandbox or on your own machine.

---

## QA and merging

QA is not a merge gate for PRs into `main`. A PR merges when required CI is green on its current head, it has an approval, no outstanding changes requested, no conflicts, and the Enterprise guard passed; a `needs-qa` or `needs-human-qa` PR does **not** wait for `qa-approved`. `qa-failed`, `do-not-merge`, `blocked`, and a contradictory `needs-qa` + `skip-qa` pair still block the merge. QA happens on the batch: on demand a maintainer cuts `stabilize/qa-<date>` from `main`, QA deploys it to a sandbox (below), makes one pass and records `qa-approved` or `qa-failed` on the batch PR; the batch is then tagged `green/<date>` and squash-merged back to `main`. Blockers are fixed by the stabilizer directly on the batch branch. Runbook: `CONTRIBUTING.md` → "Batch: stabilizer runbook".

**Self-QA exception:** manual QA is normally done by the dedicated QA reviewers. When they have no capacity, any engineer may self-QA — but only by checking the PR out, running it locally, clicking through the affected flow, and attaching proof to the PR (a screenshot showing it working, or a written confirmation of what was exercised). Then add **both** `qa-approved` (the record that QA passed) and `qa-self-verified` (so the audit trail shows a non-QA engineer signed off via this exception). Those two labels need `triage` permission or higher: a contributor with `read` access (typical for fork-based PRs) can run the QA and post the evidence, but a maintainer has to apply the labels on top of it. `skip-qa` remains the opt-out for genuinely low-risk, non-customer-facing changes — never combine it with `needs-qa`, `needs-human-qa` or `qa-approved`. See `.ai/docs/pr-workflow.md` for the authoritative rules.

---

## Overview

There are two ways to get a QA environment:

1. **On-demand sandbox previews** — disposable sandboxes a maintainer starts for one branch.
2. **Local preview image** — the same kind of environment on your own machine, with Docker Compose.

---

## On-Demand Sandbox Previews

The **Deploy Preview Environment** workflow (`.github/workflows/preview-deploy.yml`) builds one branch in a disposable sandbox. The sandbox is deleted after 24 hours by default and after 168 hours (7 days) at most.

Workflow logs and summaries are public, so the run shows only the sandbox name. The share link contains an access token, and it is treated as a credential together with the superadmin login.

### Get the address and sign-in details

A maintainer with access to the sandbox reads them on their own machine. Sign in with `npx --yes mercato-sandbox@0.1.7 login`, or load a `MERCATO_API_TOKEN` with the `sandbox:read` and `sandbox:write` scopes from your secret store. Take the sandbox name from the run summary:

```bash
npx --yes mercato-sandbox@0.1.7 sandbox exec "<sandbox name>" -- cat /workspace/.preview-access
```

The output has the share link, the superadmin email and the password. Pass them to a reviewer in a private channel. Never paste them into an issue, a pull request, a commit or a workflow, and do not run this command in a workflow.

If a login or share link becomes public, delete the sandbox and start a new preview. Every preview gets its own password, link and signing secrets:

```bash
npx --yes mercato-sandbox@0.1.7 sandbox delete "<sandbox name>" --yes
```

---

## Running the Preview Image Locally

You can build and run the preview image on your own machine using Docker Compose.

### Prerequisites

- Docker Desktop (or Colima / Docker Engine with Compose v2) running. `starters/docker/compose.preview.yml` starts an internal PostgreSQL sidecar without mounting `/var/run/docker.sock`.
- Access to the repository

### 1. Create a `.env.preview` file

Create `.env.preview` in the repo root with unique per-environment values (never reuse production credentials):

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
