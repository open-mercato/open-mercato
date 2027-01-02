# Open Mercato Enterprise Subscription

The commercial layer of Open Mercato — proprietary enterprise modules plus certification, review, and operational support that take AI-built CRM/ERP systems to production. Delivered as the `@open-mercato/enterprise` package.

## The Problem We Solve

Enterprise clients do not accept production risk.

Open-source or AI-generated systems without certification create concrete concerns around:
- security
- maintainability
- compliance
- long-term support

In serious enterprise environments, "let's deploy and see what happens" is not acceptable.

## Our Position

Uncertified Open Mercato deployments should not go to production.

Production requires:
- enterprise license
- architecture/security audit
- production approval

This is a production requirement.

## The Solution

The Enterprise Subscription answers this directly: run verified builds of Open Mercato on Open Mercato's infrastructure, develop and edit them in the cloud, and let Open Mercato's tooling certify them for production. One subscription bundles the proprietary enterprise modules, the certification path (architecture audit, security / performance / custom-code reviews, homologation), and operational support. It is governed by the Open Mercato Enterprise License Agreement.

## Licensing Model

- **Per project, not per seat.** Charged per Open Mercato project / monorepo, never per developer or end user.
- **Unlimited seats.** No limit on users or servers within a given system.
- **Revenue-based tiers.** The applicable tier is determined by the Licensee's annual revenue, verified against public registry data (e.g. KRS).
- **Planned usage verification ("Phone Home").** On-premises deployments will report aggregate usage counts for billing verification without requiring ongoing access to your repository. See the [Enterprise roadmap](ROADMP.md#open-mercato-enterprise-maintenance-and-deployment-toolkit) for release estimates.

A *project* is a single business domain / department / goal-oriented deployment of Open Mercato — not limited to a single physical instance (a multi-server deployment can be one project).

## Subscription Tiers

Three tiers scale the level of service with company size. Every tier includes the full Enterprise Software Package and unlimited seats. Commercial terms are provided on request.

| Capability | Basic | Medium | Enterprise |
|---|---|---|---|
| Company revenue band | below $25M | $25M–$250M | above $250M |
| [Enterprise Security Bundle](#enterprise-security-bundle), including tenant queue protection (qualification pending), MFA, SSO, record locking, PostgreSQL row-level security (RLS), and Cloud KMS adapters | Included | Included | Included |
| [Enterprise Maintenance and Deployment Toolkit](#enterprise-maintenance-and-deployment-toolkit), including encrypted database backup and restore (CLI, admin panel, and pluggable cloud/SSH storage providers), safe (protected) key rotation, maintenance mode, Database Usage, and Data Exit Kit | Included | Included | Included |
| [Enterprise AI Toolkit](#enterprise-ai-toolkit) | Included | Included | Included |
| Unlimited users & servers (per project / monorepo) | Included | Included | Included |
| Project sandboxes — *time-limited offer* (dev/staging + prod env, CI/CD, AI SDLC pipeline, 7-day restore) | 1 active project | 3 active projects | 10 active projects |
| Priority support (AI-assisted helpdesk, issue triage) | up to 5 accounts | up to 10 accounts, Discord | unlimited accounts, Discord |
| Support & review coverage | Open Mercato core (open-source) | core + custom code | core + custom code |
| Software updates | self-serve | assisted | managed for you |
| Pre-deployment Architecture Audit | — | Included | Included |
| Monthly Security / Performance / Custom-code Reviews | — | optional | Included |
| Production Approval (Homologation) & go-live recommendation | — | optional | Included |
| Proactive deployment monitoring & lead-application upgrades | — | — | Included |
| Dedicated Customer Success Manager (pre-go-live) | — | optional | Included |
| GDPR documentation & production-config advisory | templates | Included | Included |

Startups below $5M in annual revenue can request a startup discount via [info@openmercato.com](mailto:info@openmercato.com).

## Service Detail

**Pre-deployment Architecture Audit.** A structured architecture review before production deployment: overall system architecture, identification of structural risks, and recommendations for production readiness.

**Monthly Security Review (up to 4h/mo).** Application code review, infrastructure and environment configuration review, identification of security risks, and remediation guidance.

**Monthly Performance Review — custom code (up to 4h/mo).** Detection of performance bottlenecks, review of scalability risks, and optimization recommendations.

**Monthly Custom Module Code Review (up to 4h/mo).** Alignment with Open Mercato best practices, code quality and maintainability, agent-friendly architecture patterns, and upgrade safety.

**Priority Technical Support.** Priority helpdesk (Slack / Discord or ticketing) for architecture and development questions, handled with AI assistance within tier limits. Advisory only — it does not include custom software development. Coverage: Basic covers the Open Mercato core (open-source libraries); Medium and Enterprise also cover your custom code.

**Dedicated Customer Success Manager (pre-go-live).** A CSM supports the Product Owner and technical team until launch: one 1-hour online meeting per month, ongoing ticketing support, and rollout-readiness guidance.

**Software Updates.** Security patches, new platform features, and partner-ready upgrade packages with documented risks and upgrade procedures. Basic: update packages are provided and applied by the customer independently. Medium: update packages with support and guidance from our team during the upgrade. Enterprise: managed upgrades — planning, validation, and application by our team. Customers may continue using the software after license expiration, but new updates, security patches, and platform enhancements require an active license.

**Production Approval (Homologation).** A formal production-readiness assessment before go-live: production approval report, risk summary, and go-live recommendation.

**Production Hosting Reference.** A reference self-hosted deployment setup (including Dokploy and parallel queue processing), with an optional fully managed Developer Sandbox Cloud offering for development and testing environments.

## Enterprise Software Package

Every Enterprise subscription includes the proprietary modules in `@open-mercato/enterprise` and all companion commercial packages using the **`packages/enterprise-*` (`@open-mercato/enterprise-*`)** naming convention (such as `@open-mercato/enterprise-ocr-provider-*`, `@open-mercato/enterprise-channel-google-calendar`, `@open-mercato/enterprise-queue-*`, and `@open-mercato/enterprise-backup-storage-*`), plus the managed cloud cache adapters.

**Package naming & OSS boundary:** Separate commercial packages in this repository are always named `packages/enterprise-*` (`@open-mercato/enterprise-*`), marked `"private": true` with `LICENSE.md` (`"license": "SEE LICENSE IN LICENSE.md"`) and restricted publishing, and gated at runtime behind `OM_ENABLE_ENTERPRISE_MODULES=true`. Open Mercato Core (MIT) keeps the neutral hubs and default stock providers — for example, for Document OCR **only** the default OpenAI provider (`@open-mercato/ocr-provider-openai`) is MIT open source while all eight additional first-party OCR providers (`@open-mercato/enterprise-ocr-provider-*`) are commercial Enterprise packages, and for Calendar Sync the provider-neutral hub (`@open-mercato/calendar-sync`) and shared Google OAuth library (`@open-mercato/google-auth`) are MIT open source while the Google Calendar provider (`@open-mercato/enterprise-channel-google-calendar`) is a commercial Enterprise package.

### Enterprise Security Bundle

- **[Tenant queue protection](../enterprise-queue-encryption/README.md)** — Restricted package `@open-mercato/enterprise-queue-encryption`. Application-side tenant payload sealing and offline rotation checks. Qualification pending.

- **Multi-factor authentication** — Protect sign-in with authenticator apps (TOTP), WebAuthn passkeys, or email one-time codes. Set enforcement policies, track enrollment, and support account recovery with backup codes and administrator resets. [MFA administration](../../apps/docs/docs/enterprise/security/mfa-admin.mdx)
- **Customer portal MFA** — Let customer portal users protect their accounts with authenticator apps (TOTP), passkeys, and recovery codes. Every portal sign-in path (password, magic link, invitation) is challenged before a session is issued; administrators can enforce portal MFA per tenant or organization and reset a customer user's MFA. [Portal MFA](../../apps/docs/docs/enterprise/security/mfa-portal.mdx) · [Specification](../../.ai/specs/enterprise/2026-11-13-customer-portal-mfa.md)
- **Step-up authentication** — Require users to verify their identity again before sensitive actions such as an administrator resetting MFA. [Step-up authentication](../../apps/docs/docs/enterprise/security/sudo.mdx)
- **MFA emergency bypass alerts** — Audit every use of the MFA emergency bypass and notify MFA administrators in the affected organization, at most once per day. [Specification](../../.ai/specs/enterprise/2026-10-18-mfa-emergency-bypass-notification.md)
- **Single sign-on and directory sync** — Connect each organization to its OIDC identity provider. Provision users through SCIM 2.0 or at first sign-in, and map directory groups to application roles. [SSO and directory sync](../../apps/docs/docs/enterprise/sso/index.mdx) · setup guides for [Microsoft Entra ID](../../apps/docs/docs/enterprise/sso/entra-id-setup.mdx), [Google Workspace](../../apps/docs/docs/enterprise/sso/google-workspace-setup.mdx), and [Zitadel](../../apps/docs/docs/enterprise/sso/zitadel-setup.mdx)
- **Self-service password changes** — Let users change their passwords with current-password verification, password policy checks, and a change notification. Other sessions and outstanding reset links are revoked when the password changes. [Password changes](../../apps/docs/docs/enterprise/security/change-password.mdx)
- **Record locking** — Prevent accidental overwrites when teams edit the same records. Choose optimistic or exclusive locking, see who is editing, resolve field-level conflicts, and let authorized administrators release locks. [Record locking](../../apps/docs/docs/enterprise/record-locks.mdx)
- **PostgreSQL row-level security (RLS)** — Enforce an opt-in database-level tenant boundary (`tenant_boundaries`, `OM_TENANT_RLS=on`) alongside application tenant filters, RBAC, encryption, and optimistic locking. Uses a restricted runtime login, a separate privileged maintenance role, and a reviewed table manifest with `FORCE ROW LEVEL SECURITY` (starting with the `customer_entities` canary). [Tenant RLS operations](#tenant-rls-operations) · [Specification](../../.ai/specs/enterprise/2026-11-12-row-level-security.md)
- **Cloud key management (KMS)** — Implemented as opt-in Enterprise envelope-encryption adapters for **AWS KMS** (`@open-mercato/enterprise-kms-driver-aws`), **Google Cloud KMS** (`@open-mercato/enterprise-kms-driver-gcp`), and **Azure Key Vault** (`@open-mercato/enterprise-kms-driver-azure`), backed by the Enterprise `encryption_keys` PostgreSQL custody module, cross-provider `mercato encryption_keys rewrap` / `status` CLI, and tamper-evident backup custody manifests. All three drivers passed local SDK/protocol and PostgreSQL 17 verification; live cloud-account qualification and production support are pending for each cloud provider. (Self-hosted HashiCorp Vault `@open-mercato/kms-driver-vault` and OpenBao `@open-mercato/kms-driver-openbao` ship separately as MIT OSS drivers.) [Encryption guide](../../apps/docs/docs/user-guide/encryption.mdx) · [OpenBao guide](../../apps/docs/docs/user-guide/encryption-openbao.mdx) · [Specification](../../.ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md)

### Enterprise Maintenance and Deployment Toolkit

- **Maintenance Mode** — Schedule an instance-wide window that serves a branded HTTP 503 page, pauses background work, and lets operators drain in-flight work before backups or key rotation. Supports temporary operator bypass for ordinary windows. [Maintenance mode guide](../../apps/docs/docs/enterprise/maintenance-mode.mdx)
- **Enterprise Database Backup and Restore** — Create resumable PostgreSQL backups compressed with gzip and encrypted by default (age X25519) from the **Settings → System → Backups** admin panel or standalone CLI, configure recurring schedules with retention cleanup, follow live per-entity progress, inspect non-secret archive destination and encryption custody status, verify archive integrity offline, resume interrupted runs, and restore or run recovery exercises into an isolated database with retained application keys (restore remains CLI-only). [Backup and restore operator guide](../../apps/docs/docs/deployment/enterprise-backup-recovery.mdx) · [Admin-panel backups](../../apps/docs/docs/deployment/enterprise-backup-recovery.mdx#admin-panel-backups-schedule-and-run-now)
- **Pluggable Backup Storage Providers** — Stream encrypted backups directly from Admin-panel workers and the standalone `mercato-backup` CLI to **Cloudflare R2** (`@open-mercato/enterprise-backup-storage-cloudflare-r2`), **Google Cloud Storage** (`@open-mercato/enterprise-backup-storage-gcs`), **Azure Blob Storage** (`@open-mercato/enterprise-backup-storage-azure-blob`), or **SSH/SFTP** (`@open-mercato/enterprise-backup-storage-ssh`, SFTP-only with pinned `known_hosts` and atomic `posix-rename@openssh.com`), alongside built-in S3 and local directory targets, using the shared `src/providers/backup-storage.ts` registry and `@open-mercato/enterprise-backup-storage-kit`. [Pluggable storage providers guide](../../apps/docs/docs/deployment/enterprise-backup-recovery.mdx#pluggable-backup-storage-providers-cloudflare-r2-gcs-azure-blob-sshsftp) · [Pluggable providers spec](../../.ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md) · [Multi-destination & per-destination scheduling spec (planned)](../../.ai/specs/enterprise/2026-12-08-multi-destination-backups-and-schedules.md)
- **Protected (Safe) Key Rotation and Data Verification** — Safely rotate tenant encryption keys offline between environment-derived keys, Vault KV v2, and registered KMS maintenance profiles, or replace keys within any provider, for one or an explicitly selected all-tenant scope. The command creates and verifies an encrypted backup before rewriting data and independently compares persisted data against the original baseline afterward. [Key rotation operator guide](../../apps/docs/docs/user-guide/key-rotation-protection.mdx)
- **Database Usage** — See installation-wide PostgreSQL storage and estimated live rows by module. Installation superadmins can inspect table details and read-only retention guidance. [Database Usage guide](../../apps/docs/docs/enterprise/database-usage.mdx)
- **Data Exit Kit** — Export all data of one organization or a whole tenant — every module's records as JSON Lines plus stored attachment files — into standalone size-capped ZIP archives from the backend or CLI, with dry-run estimates, progress tracking, cancel/resume, encrypted or decrypted (plain) mode, automatic secret redaction, and time-limited audited downloads. [Data exit guide](../../apps/docs/docs/enterprise/data-exit.mdx)
- **Edition and version visibility** — See the Enterprise edition and running application version in System Status when verifying a deployment or troubleshooting an environment.

Backup, restore, and protected key rotation use the Enterprise `backups` module. Enable `OM_ENABLE_ENTERPRISE_MODULES`,
`OM_ENABLE_ENTERPRISE_MODULES_BACKUPS`, and `OM_ENTERPRISE_COMMERCIAL_RIGHTS_ATTESTED=true` to run the
protected commands. Keep recovery artifacts and keys in operator-controlled storage.
Maintenance mode (`maintenance`), Database Usage (`database_usage`), Data Exit Kit (`data_exit`), and Enterprise Cloud KMS custody (`encryption_keys`) are enabled by default when `OM_ENABLE_ENTERPRISE_MODULES=true` (set `OM_ENABLE_ENTERPRISE_MODULES_DATA_EXIT=false` and re-run `yarn generate` to disable `data_exit`).

### Enterprise AI Toolkit

- **Agent Orchestrator** — Run native in-process, file-defined, or external agents that return research, propose actions, or produce artifacts. Start agent-powered workflows manually, on a schedule, or from events, and track progress through business milestones. [AI agents](../../apps/docs/docs/framework/ai-assistant/agents.mdx)
- **Human review and approvals** — Give operators a shared caseload to review, edit, approve, or reject agent proposals. Capture reviewer decisions, reasons, and corrections, and use policy rules for routine approvals.
- **Agent access controls and safeguards** — Scope agent identities and tool permissions, revoke delegated access, and screen inputs and outputs with configurable guardrails.
- **Governed web research** — Configure search providers, allowed domains, and search and fetch budgets for agents that use the web. [Web research](../../apps/docs/docs/framework/ai-assistant/web-research.mdx)
- **Run traces and observability** — Inspect agent runs, tool calls, token usage, and costs in the operator console. Export traces through OpenTelemetry. [Trace capture](../../apps/docs/docs/framework/ai-assistant/agent-trace-capture.mdx) · [OpenTelemetry export](../../apps/docs/docs/framework/ai-assistant/agent-trace-otel-export.mdx)
- **Evaluations and release checks** — Replay evaluation suites, compare results across runs, and gate releases on regression checks in CI. [Agent evals in CI](../../apps/docs/docs/framework/ai-assistant/agent-eval-ci.mdx)
- **Production scaling and recovery** — Run agent jobs on dedicated worker processes with tunable concurrency. Queue workers recover process starts that were committed but interrupted before execution began. [Agent orchestration scaling](../../apps/docs/docs/deployment/agent-orchestration-scaling.mdx)
- **ElevenLabs voice agents** — Bind hosted ElevenLabs Conversational AI agents to Open Mercato ([`@open-mercato/enterprise-elevenlabs`](../enterprise-elevenlabs/LICENSE.md)): mirror the remote agent read-only, detect configuration drift, and provision Open Mercato `external-runtime` tools on the agent with signed calls required and caller overrides disabled. Requires `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_ELEVENLABS=true`. [Specification](../../.ai/specs/enterprise/2026-12-10-elevenlabs-voice-agents-integration.md)
- **Enterprise Document OCR Providers** — Pluggable commercial OCR provider packages (`packages/enterprise-ocr-provider-*`) for on-host and multi-cloud document recognition across attachments, document-structure fallback, and agent ingestion: [Tesseract](../enterprise-ocr-provider-tesseract/LICENSE.md) (`@open-mercato/enterprise-ocr-provider-tesseract`, on-host CLI), [Ollama](../enterprise-ocr-provider-ollama/LICENSE.md) (`@open-mercato/enterprise-ocr-provider-ollama`, on-host or remote VLM with `qwen4:latest`), [OpenRouter](../enterprise-ocr-provider-openrouter/LICENSE.md) (`@open-mercato/enterprise-ocr-provider-openrouter`), [Microsoft Azure](../enterprise-ocr-provider-azure/LICENSE.md) (`@open-mercato/enterprise-ocr-provider-azure`, AI Vision Read / Document Intelligence / Azure OpenAI Vision), [Google](../enterprise-ocr-provider-google/LICENSE.md) (`@open-mercato/enterprise-ocr-provider-google`, Cloud Vision / Gemini Vision), [Anthropic Claude](../enterprise-ocr-provider-claude/LICENSE.md) (`@open-mercato/enterprise-ocr-provider-claude`, Messages API & sandboxed CLI), [Antigravity CLI](../enterprise-ocr-provider-antigravity/LICENSE.md) (`@open-mercato/enterprise-ocr-provider-antigravity`), and [OpenAI Codex CLI](../enterprise-ocr-provider-codex/LICENSE.md) (`@open-mercato/enterprise-ocr-provider-codex`). Requires a commercial Enterprise license and `OM_ENABLE_ENTERPRISE_MODULES=true`. **Only** the default OpenAI provider (`@open-mercato/ocr-provider-openai`) is included in MIT Open Mercato Core. [Document OCR providers guide](../../apps/docs/docs/architecture/document-ocr-providers.mdx)

Enable the Agent Orchestrator with `OM_ENABLE_ENTERPRISE_MODULES` and `OM_ENABLE_ENTERPRISE_MODULES_AGENTS`. Enable Enterprise Document OCR providers with `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_DOCUMENT_OCR_PROVIDER=<provider-id>`.

### Enterprise Scalability Toolkit

- **Full-text search providers** — Optional commercial adapters behind [`@open-mercato/enterprise-search-kit`](../enterprise-search-kit/LICENSE.md) for **Algolia** ([`@open-mercato/enterprise-search-algolia`](../enterprise-search-algolia/LICENSE.md)), **Amazon OpenSearch** Managed and Serverless ([`@open-mercato/enterprise-search-aws-opensearch`](../enterprise-search-aws-opensearch/LICENSE.md)), **Azure AI Search** ([`@open-mercato/enterprise-search-azure-ai-search`](../enterprise-search-azure-ai-search/LICENSE.md)), and **Google Cloud Vertex AI Search** ([`@open-mercato/enterprise-search-gcp-vertex-ai-search`](../enterprise-search-gcp-vertex-ai-search/LICENSE.md)). Enable them with `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_SEARCH_PROVIDERS=true`, then select a registered provider with `FULLTEXT_DRIVER`. The default stock Meilisearch provider (`@open-mercato/fulltext-meilisearch`) is MIT open source. Live cloud qualification remains pending. [Profile matrix](../enterprise-search-kit/EVIDENCE.md) · [Specification](../../.ai/specs/enterprise/2026-12-09-enterprise-fulltext-search-providers.md)
- **Managed cloud cache providers** — Implemented as opt-in Enterprise adapters for Azure Managed Redis, Amazon ElastiCache (node-based Valkey) and Google Cloud Memorystore (Valkey cluster). All three passed container preflight. Live qualification and production support are pending for each profile. [Managed cache provider setup and profile matrix](https://docs.openmercato.com/architecture/cache-providers#enterprise-managed-cloud-cache-providers)
- **Distributed rate-limit providers** — Implemented as opt-in commercial adapters behind `@open-mercato/enterprise-rate-limit-kit` for **Amazon ElastiCache** (`@open-mercato/enterprise-rate-limit-aws-elasticache`), **Google Cloud Memorystore** (`@open-mercato/enterprise-rate-limit-google-memorystore`), **Azure Managed Redis** (`@open-mercato/enterprise-rate-limit-azure-managed-redis`), **Cloudflare Durable Objects** (`@open-mercato/enterprise-rate-limit-cloudflare-durable-objects`, including pre-bundled companion Worker), and **Vercel Marketplace Upstash Redis** (`@open-mercato/enterprise-rate-limit-vercel-upstash`). All five require `OM_ENABLE_ENTERPRISE_MODULES=true` and `OM_ENABLE_ENTERPRISE_MODULES_RATE_LIMIT_PROVIDERS=true` and passed unit/local conformance preflight; live cloud sandbox qualification is pending for each profile. [Specification](../../.ai/specs/enterprise/2026-12-11-enterprise-rate-limit-providers.md)
- **Vercel Firewall rate-limit admission** — The native SDK adapter is an optional commercial Enterprise package. See [the provider documentation](../enterprise-rate-limit-vercel-firewall/README.md) and [package license](../enterprise-rate-limit-vercel-firewall/LICENSE.md).
- **Enterprise Apache Kafka providers** — Opt-in Enterprise queue driver ([`@open-mercato/enterprise-queue-kafka`](../enterprise-queue-kafka/LICENSE.md)), browser SSE event transport ([`@open-mercato/enterprise-event-transport-kafka`](../enterprise-event-transport-kafka/LICENSE.md)), and shared Kafka runtime kit ([`@open-mercato/enterprise-kafka-kit`](../enterprise-kafka-kit/LICENSE.md)) implementing `@open-mercato/queue/driver` v1 (qualified background queues, persistent `events`, and Redis-free `scheduler-execution` paired with `@open-mercato/scheduler-provider-postgres`) and `@open-mercato/events/transport` v1 (group-less manual partition assignment for live staff/portal SSE fan-out while keeping private coordination on PostgreSQL). Includes fixed-delay forward-only retry topics, guaranteed Dead-Letter Topics, verified broker cluster identity, partition-epoch revocation fencing, consumer lag telemetry, and fail-closed operator redrive. Requires a commercial Enterprise license and `OM_ENABLE_ENTERPRISE_MODULES=true`. [Specification](../../.ai/specs/enterprise/2026-12-11-enterprise-kafka-provider.md)
- **Enterprise Cloud Storage Providers** — Opt-in commercial object-storage drivers behind [`@open-mercato/enterprise-storage-kit`](../enterprise-storage-kit/LICENSE.md) for **Cloudflare R2** ([`@open-mercato/enterprise-storage-cloudflare-r2`](../enterprise-storage-cloudflare-r2/LICENSE.md)), **Google Cloud Storage** ([`@open-mercato/enterprise-storage-gcs`](../enterprise-storage-gcs/LICENSE.md)), and **Azure Blob Storage** ([`@open-mercato/enterprise-storage-azure-blob`](../enterprise-storage-azure-blob/LICENSE.md)), registered in `src/providers/storage.ts` alongside MIT OSS local (`@open-mercato/storage-provider-local`) and S3 (`@open-mercato/storage-s3`). Every Enterprise storage driver enforces `OM_ENABLE_ENTERPRISE_MODULES=true` fail-closed, tenant+org+namespace key isolation, SSRF endpoint validation, `0600` non-symlink credential custody, conditional create-only writes, and streaming multipart/resumable/staged-block uploads. All three passed unit/local conformance preflight; live cloud-account qualification is pending for each provider. [Specification](../../.ai/specs/2026-12-08-pluggable-storage-providers.md)

See the [Enterprise roadmap](ROADMP.md) for the remaining Scalability Toolkit work and upcoming Compliance Bundle features.

## Sandboxes

Open Mercato Sandboxes are pre-provisioned cloud environments with Open Mercato (in dev mode) and AI coding agents preinstalled — ready in about 30 seconds, no local setup. Start from a ready-made template (e.g. a CRM app) or an empty project, and you get a real, production-grade stack to build on (RBAC, encryption, multi-tenancy) on an industry-standard toolchain, so skills transfer to real work — no proprietary lock-in.

- A browser workspace: a terminal with your coding agents (Claude Code, Codex) one pick away and a live preview, plus an IDE-with-chat view.
- Full GitHub integration and live previews you can share by URL.
- Pause, resume, or delete sandboxes; state persists, with backups and restore up to 7 days back.

Build and learn in the sandbox, then move the application to your own infrastructure. This unified trial-and-build path replaces ad-hoc demos — start immediately, without first clearing a security review.

Within the Enterprise Subscription, project sandboxes are included as a time-limited offer. Sandboxes are for building and learning; production still runs the certification and homologation path above.

More detail: [Sandboxes spec](../../.ai/specs/enterprise/Sandboxes.md) · pre-launch waitlist: [sandboxes.openmercato.com](https://sandboxes.openmercato.com)

## Open Mercato Partnership Program

Build Open Mercato implementations without production risk.

Open Mercato takes responsibility for platform standards, security, and production certification. Partner agencies own delivery, revenue, and the client relationship.

## Open Mercato Certified Agencies

Certified agencies serve clients with an Open Mercato license. This supports ecosystem quality and enables deeper go-to-market collaboration.

Certified partners receive:
- Official Certified Open Mercato Agency status
- Ability to deliver production-ready Open Mercato projects
- Qualified leads from Open Mercato (when available)
- Joint enterprise sales narrative support (including case-study/media collaboration)
- Support in winning key clients
- Access to platform expertise and standards

## Roles and Responsibilities

Open Mercato acts as:
- owner of the platform standard
- license provider
- certification authority
- ecosystem enabler

Open Mercato does not deliver client projects and does not compete with partners.

Partner agency is responsible for:
- project delivery
- client relationship
- customization and development
- project-level support

Agencies operate on the front line; Open Mercato stands behind system quality.

## Financial Model

- Delivery: handled by the partner agency.
- Platform and enterprise license: provided by Open Mercato.
- Open Mercato sells the platform license directly to the client.
- Agency owns project delivery revenue, client relationship, and ongoing services revenue.
- If Open Mercato provides the lead, commission terms apply under partner agreement.

## Contact

- Enterprise licensing and program details: [info@openmercato.com](mailto:info@openmercato.com)
- Certified agency partnership: [mat@openmercato.com](mailto:mat@openmercato.com)

## Important

- This package does not represent the complete Enterprise Edition offering.
- Enterprise Edition includes implementation standards, certification workflow, and partner support layers beyond code features.


## Tenant RLS operations

`tenant_boundaries` is opt-in defense in depth alongside application tenant filters,
RBAC, encryption and optimistic locking. The initial FORCE RLS canary is
`customer_entities`. The reviewed manifest explicitly classifies other tables as
identity, global, mixed or deferred; these are not implicitly protected.

### Prepare and activate

1. Stop protected traffic and workers for the rollout. Back up the database and
   retain the previous application artifact and exact policy migration version.
   Use PostgreSQL 16, 17 or 18 with direct connections or a session pooler.
   Transaction poolers are unsupported.
2. Enable enterprise modules (`OM_ENABLE_ENTERPRISE_MODULES=true`) in the build
   environment and run `yarn generate`, then build the packages and application.
   Ship the generated registrations for `tenant_boundaries` and module-owned
   `database.ts` declarations together. Custom tables need reviewed declarations
   and manifest entries before activation; unknown tenant tables fail closed.
3. Have the DBA provision a standalone runtime LOGIN with NOSUPERUSER,
   NOBYPASSRLS, NOCREATEROLE, NOCREATEDB and NOREPLICATION, without role
   memberships. It must not own the database, schemas, relations or functions.
   Grant CONNECT, schema USAGE and only the required SELECT/INSERT/UPDATE/DELETE
   and sequence privileges, without GRANT OPTION. Do not grant TRUNCATE,
   database CREATE/TEMP, schema CREATE or executable application SECURITY DEFINER
   functions. Review inherited PUBLIC privileges too: PostgreSQL commonly grants
   TEMP to PUBLIC, so revoking TEMP only from the runtime login is insufficient.
   Coordinate revoking PUBLIC TEMP/database CREATE and schema CREATE with other
   database users. Review default privileges for future objects as well.
4. Provision a distinct reviewed maintenance LOGIN on the same database endpoint.
   It requires BYPASSRLS and the ownership/DDL privileges needed by the migrations
   and declared storage provisioning. It must not be a superuser, hold role
   memberships, or have role/database administration or replication privileges.
   Keep its connection secret available only to processes performing explicitly
   classified maintenance; absence of tenant identity never grants this authority.
5. Supply `DATABASE_URL` for the restricted login and
   `OM_TENANT_RLS_MAINTENANCE_DATABASE_URL` for the separate maintenance login
   through the deployment secret manager. Set `OM_TENANT_RLS=on` and explicitly
   set `OM_TENANT_RLS_POOL_MODE=direct` or `session`. The optional
   `OM_TENANT_RLS_SCHEMA` defaults to `public`; it must match the application
   schema/search path. An optional `OM_TENANT_RLS_MANIFEST` points to a reviewed
   JSON manifest. Never place connection credentials in committed configuration.
6. Run the existing `yarn db:migrate` workflow in that maintenance-enabled
   environment. Its preflight audits inventory and both roles; completion
   provisions declared storage and reconciles the exact reviewed canary policies,
   even with no pending migrations. Resolve failures before allowing traffic;
   do not manually widen policies or bypass startup checks to get a green boot.
7. Start fresh app and worker processes with the same generated declarations and
   configuration. Guarded readiness verifies each runtime endpoint and its policy
   catalog before protected work. Exercise own/foreign reads and writes, public
   flows and jobs in staging. Inspect the
   [actual pool-40 comparison](tests/rls/pool40-analysis.md): isolation passed,
   but the measured high-concurrency run was slower than the genuine pre-PR build.
   Treat capacity and latency acceptance as an explicit rollout decision.

Changes to configuration, credentials, grants, policies or declarations require
stopping new work, draining in-flight requests/jobs, closing affected pools and
restarting all consumers. Runtime pgvector readiness is SELECT-only; provision
storage through the maintenance migration lifecycle. Extension visibility and the
application schema/search path must agree.

Sales document series created while the restricted runtime is active use scoped
counters. Existing series backed by PostgreSQL sequences keep those sequences and
their numbering. Turning RLS off preserves both types of numbering. An older
workspace stranded by a failed verification may need operator repair. Before
repairing any missing legacy sequence, reconcile its last issued number against
the workspace's existing documents.

### Rollback

Stop new protected work and drain requests, subscribers, jobs and transactions.
Close every affected runtime and maintenance pool. Keep the activation and
maintenance configuration enabled while the DBA runs the version-matched
`Migration20261113160000.down` through the approved migration rollback tooling;
its policy rollback verifies the installed policy tuple and refuses mismatches.
Do not run a blind DROP POLICY or disable unrelated policies. Only after exact
policy rollback succeeds may the operator turn `OM_TENANT_RLS` off and restart
the current artifact. Before starting an artifact that predates sales counters,
also roll back `Migration20261130081414_sales` while drained. Its down migration
creates PostgreSQL sequences that continue each counter's numbering. Verify application tenant filtering and foreign
read/write rejection before restoring traffic. Removing policies removes the
second database boundary and must be recorded as a security rollback. Turning
only the adapter off while FORCE policies remain installed can deny all protected
traffic; changing only environment variables is not a complete rollback.

The [disposable regression guide](tests/rls/README.md) documents test commands,
not production credentials or permission to migrate a developer database.
