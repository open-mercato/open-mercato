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
