# Deploy a standalone app to Vercel from the Mercato CLI

## Goal

A standalone app operator can run `yarn mercato deploy`, select a deployment provider and see what the CLI will provision. In automation the provider is explicit. Vercel is the first addition to the existing Railway deployment command. This work ships incrementally on one branch and one draft PR.

## Command contract

- `mercato deploy` offers provider selection in an interactive terminal. In CI, a missing provider produces usage guidance.
- `mercato deploy vercel --dry-run` inspects the local standalone app and reports a preview deployment plan without credentials, network calls or filesystem writes.
- `mercato deploy vercel --help` describes the options supported by the installed version.
- `mercato deploy railway` keeps its existing arguments, resource state and behavior. See the [Railway spec](2026-05-12-railway-one-command-deploy.md).

The CLI owns provider selection and lazy dispatch. Individual providers own their options, resource reconciliation, readiness checks and deployment steps. Deployment planning runs before application bootstrap and does not require the local database.

## Implementation milestones

1. **Selection and planning.** Register trusted built-in providers, implement the interactive and explicit entry points, and ship the read-only Vercel plan. Test dispatch, help, invalid choices, standalone inspection and secret-free output. Keep unsupported live actions explicit.
2. **Deploy a preview.** Resolve the exact team, project and environment. Reuse an existing project and Neon binding or create the requested resources. Handle terms acceptance and interrupted runs without duplicating resources. Keep stable encryption keys in the environment. Build and verify the exact revision. Run initialization or pending migrations once under an environment lock using the direct database connection. Give the web runtime its pooled connection. Return the protected preview URL after health and application verification.
3. **Production readiness.** Verify that a failed release blocks promotion, rehearse rollback with compatible schema, and validate shared cache, workers, durable uploads and real-time events before declaring support for modules that depend on them.

## First deployment from a fresh scaffold

An authenticated operator runs `yarn mercato deploy vercel`, selects a team and project, and approves a static Production 404 if the project is empty. Stage the placeholder separately from application source and verify project ownership and the active deployment before provisioning Neon. CI supplies the exact target and `--bootstrap-empty-project` to approve this step.

On first initialization, collect the administrator email and generate missing credentials. Retain generated inputs in an operator-private, project-scoped file outside source control. Keep the existing secret-manager workflow for unattended deployments. Store the newly provisioned database endpoint before release so retries use the original Neon endpoint. If Vercel protects the health endpoint, ask permission for the automation bypass during the same interactive command.

## Shared cache on Preview

A standalone app opts in through its generated cache provider registry and Preview-scoped `CACHE_PROVIDER=open-mercato/redis`, `CACHE_PROVIDER_NAMESPACE`, and `REDIS_URL`. The release runner must verify the selected provider has shared placement and reaches the configured TLS endpoint before applying database changes. Existing apps retain their current default.

For hosted acceptance, run two immutable Preview deployments from the current standalone template with one isolated cache namespace. Write a tagged synthetic record in one deployment, read it from the other, invalidate it and check the first deployment observes the miss. Repeat with the same logical key and tag under a second tenant, checking its data survives the first tenant's invalidation. Verify a rejected connection surfaces an error. Record the scaffold and runtime package versions separately.

## Production promotion

`mercato deploy vercel --promote <immutable-preview-url>` requires the linked project, its active Production rollback target, a healthy Preview and a matching prepared source fingerprint. `--dry-run` displays the plan offline. The live path checks dedicated Production bindings, independently writable Neon branches and completed installation plus migration history in read-only transactions. Operators deliver compatible schema migrations through their release pipeline before promotion. Source validation runs in a separate directory from the pristine upload tree. The candidate must be a staged Production build with the expected release metadata. Traffic switches only after candidate health and a fresh comparison of the active rollback target. After the promotion request, read Vercel’s active target to reconcile the outcome. The CLI reports rollback instructions for the observed previous deployment. External concurrent configuration or routing changes require operator coordination.

## Evidence and acceptance

A pilot of published scaffold 0.10.1 ran in Vercel Functions with Neon. The standard 8 GB builder ran out of memory during TypeScript checking. An exact-source type check before the hosted build, an explicit `.mercato/next` output directory and tracing of PDF.js runtime assets yielded a working preview. Current template compatibility must be verified separately.

For the live preview milestone, use a fresh standalone scaffold and synthetic data. Deploy twice and verify stable project and database IDs. Check health, log in as two tenant admins through `POST /api/auth/login`, create a company through `POST /api/customers/companies`, and verify filtered list and direct detail reads as both tenants. Tenant A sees its record and tenant B receives an empty filtered list and a denied detail lookup. Inject a failed release before promotion and verify the prior deployment stays live.

For verification recovery, retry a transient health response within a fixed budget. Accept only a ready immutable Preview owned by the linked project and team. On a protected Preview, exercise the opt-in authenticated probe. Verify that a separate `--verify` invocation reaches the same deployment without release credentials, migrations, an upload, or a new deployment ID.

## Changelog

- 2026-12-10 — Opened the incremental implementation plan with CLI selection and dry-run as the first reviewable slice.

- 2026-12-10 — Added the live Preview command, source staging and build profile, encrypted secrets, Neon endpoint confirmation, serialized release and protected health verification. A successful release records non-secret IDs for a subsequent linked deployment. Production promotion and worker, storage, cache and real-time support remain separate milestones.
- 2026-12-10 — Verified the release failure gate on a linked Preview and rehearsed switching a protected test alias back to the prior deployment against the same schema. The same record remained readable only by its owning tenant on both deployments. Added durable interrupted-init detection for published scaffolds, retry key verification, and release progress reporting. Production traffic and rollback across a migrated schema require separate validation.
- 2026-12-10 — A fresh project provisioned Neon and completed standalone initialization. Vercel CLI 68.9.0 then returned `first_deployment_production` before uploading the app. A Preview release requires prior deployment history. Check it before writing Preview secrets or initializing Neon, and keep approval of a first Production deployment outside the Preview command.
- 2026-12-14 — Added bounded Preview health retries and a verification-only command for existing deployments.
- 2026-12-14 — Rehearsed application rollback on a protected Preview against a real additive migration. A test module added a nullable text column to `customer_entities`. The prior deployment read companies written before and after the migration, inserted another company with the column left `NULL`, and updated the newer company while preserving a test value in the added column. A second tenant received 404 on detail and 403 on update. The migration remained applied exactly once after switching traffic. The temporary alias was removed and the Production deployment ID was unchanged.
- 2026-12-14 — Added fingerprinted Preview releases, an offline Production promotion plan, and a staged Production cutover command with database readiness, health, and rollback-target checks.
- 2026-12-15 — Added a Redis preflight to Preview releases. The current scaffold loaded its generated provider registry, connected to a disposable TLS Redis service, and rejected an unavailable endpoint. Two independent Node processes verified cross-process reads, tag invalidation and tenant isolation against that service.
- 2026-12-15 — On the current standalone template, a protected Preview with unreachable Redis returned HTTP 503 for health, cache reads and cache writes. Two local standalone server processes using the same build verified tenant-scoped reads and invalidation against hosted Redis. On the standard Vercel builder, two runs compiled the same app in 15.1 minutes with the previous profile and 74 seconds with the scaffold's constrained CI settings. The CLI now applies those settings after local type verification on templates that support them.
- 2026-12-15 — Two protected Vercel Preview deployments with distinct function instance IDs verified shared Redis reads in both directions. Each tenant could invalidate its own tagged entry across deployments while the other tenant's identical key and tag remained isolated. Both health endpoints passed. A standard 8 GB builder reported an out-of-memory kill collecting page data with three workers. The replacement collected page data with one worker and completed the drill. The current-template hosted profile now limits this step to one worker.
- 2026-12-15 — Added opt-in staging of a dedicated BullMQ worker for Vercel Daemons, with separate Preview and Production queue bindings. Preview delivery requires an external consumer. Native replica delivery requires Production qualification.
- 2026-12-15 — A production build of a standalone app returned HTTP 202 before any consumer was running. Against disposable PostgreSQL 16 and Redis 7.2, a replacement stock CLI worker completed the queued operation after one intentional failure. Replaying a distinct job for the same operation preserved its receipt. Repeated with the daemon command, `queue worker --all`.
- 2026-12-15 — On a protected Vercel Preview, Vercel built and published the standalone worker image. The hosted producer returned HTTP 202 while no worker was running. An external stock CLI worker consumed the first job against disposable Upstash Redis over TLS. After stopping it, the hosted app submitted another job. A replacement consumer processed that job on its second attempt after an intentional failure. Replaying the first operation completed a third job and preserved the original receipt. The synthetic route returned 404 without its own credential. The release runner's TLS preflight was verified separately against the same broker. Native Production Daemon execution remains unverified. The temporary Preview, environment bindings, container image and synthetic queue keys were removed. The active Production deployment ID matched the pre-test baseline.
- 2026-12-16 — Added interactive first deployment for an empty Vercel project. The installed published 0.10.1 standalone scaffold completed immutable install, module generation, Next route type generation and TypeScript checks through the compiled provider. A local acceptance test with simulated Vercel and database operations covered protected health verification, a lost Neon response, an interrupted database release and two successful deployments from different source revisions using the same scoped credentials and database. A fresh hosted two-deploy test remains pending.
