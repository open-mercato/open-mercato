# Open Mercato Enterprise Roadmap

New features roll out incrementally through Enterprise module updates. The estimated release quarters below may change. Paying customers can request changes to feature priorities.

## Open Mercato Enterprise Security Bundle

| Feature | Availability or estimated release | Tracking |
| --- | --- | --- |
| **MFA emergency bypass alerts** that notify MFA administrators when the emergency bypass is used. | Included | [#7619](https://github.com/open-mercato/open-mercato/pull/7619) |
| ✅ **Customer portal MFA** with authenticator apps, passkeys, and recovery codes, a challenge on every portal sign-in path, portal enforcement policies, and administrator resets. | Included | [#7345](https://github.com/open-mercato/open-mercato/issues/7345), [#9439](https://github.com/open-mercato/open-mercato/pull/9439), [#11510](https://github.com/open-mercato/open-mercato/pull/11510) |
| **Credential revocation on password change** that signs out other sessions and invalidates outstanding reset links. | Included | [#9449](https://github.com/open-mercato/open-mercato/pull/9449) |
| **Stronger tenant isolation** with opt-in PostgreSQL row-level security (RLS) via `tenant_boundaries` (initial `customer_entities` canary; broader table enrollment continues). | Included | [#244](https://github.com/open-mercato/open-mercato/issues/244), [#9424](https://github.com/open-mercato/open-mercato/pull/9424), [operations guide](README.md#tenant-rls-operations), [specification](../../.ai/specs/enterprise/2026-11-12-row-level-security.md) |
| **Security provider integrations** for Cloudflare Zero Trust and Access. | Q1 2027 | [#9341](https://github.com/open-mercato/open-mercato/issues/9341), [#1518](https://github.com/open-mercato/open-mercato/issues/1518), [#10536](https://github.com/open-mercato/open-mercato/pull/10536) |
| **Cloud key management (KMS)** with Enterprise envelope-encryption adapters for AWS KMS (`@open-mercato/enterprise-kms-driver-aws`), Google Cloud KMS (`@open-mercato/enterprise-kms-driver-gcp`), and Azure Key Vault (`@open-mercato/enterprise-kms-driver-azure`), plus the `encryption_keys` PostgreSQL custody store and rewrap CLI (self-hosted Vault and OpenBao ship as MIT OSS drivers). | Implemented. Live cloud qualification and production support pending. | [#9344](https://github.com/open-mercato/open-mercato/issues/9344), [#235](https://github.com/open-mercato/open-mercato/issues/235), [#11937](https://github.com/open-mercato/open-mercato/pull/11937), [Specification](../../.ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md), [Encryption guide](../../apps/docs/docs/user-guide/encryption.mdx), [OpenBao guide](../../apps/docs/docs/user-guide/encryption-openbao.mdx) |
| **Document- and record-level permissions** with owner-only visibility, field-level access, and data masking for AI agents. | Q2 2027 | [#9345](https://github.com/open-mercato/open-mercato/issues/9345), [#5183](https://github.com/open-mercato/open-mercato/issues/5183), [#6294](https://github.com/open-mercato/open-mercato/issues/6294) |
| **MFA hardening** with SMS one-time codes. | Q3 2027 or on demand | [#7346](https://github.com/open-mercato/open-mercato/issues/7346) |
| **OAuth 2.1 for the MCP endpoint** so hosted AI clients such as Claude.ai and ChatGPT can connect under each user’s own identity. | Q2 2027 | [#6218](https://github.com/open-mercato/open-mercato/issues/6218) |

## Open Mercato Enterprise Maintenance and Deployment Toolkit

| Feature | Availability or estimated release | Tracking |
| --- | --- | --- |
| **Enterprise Database Backup and Restore** with resumable PostgreSQL backups, archive verification, and isolated recovery. | Included | [#9333](https://github.com/open-mercato/open-mercato/pull/9333), [operator guide](../../apps/docs/docs/deployment/enterprise-backup-recovery.mdx) |
| **Admin-panel Backups** with superadmin UI at **Settings → System → Backups**, one-click and scheduled encrypted backups, live per-entity progress, non-secret archive destination and custody overview, offline verification, resume, manifest download, and retention cleanup (restore remains CLI-only). | Included | [#11884](https://github.com/open-mercato/open-mercato/pull/11884), [specification](../../.ai/specs/enterprise/2026-11-25-admin-panel-backups.md), [operator guide](../../apps/docs/docs/deployment/enterprise-backup-recovery.mdx#admin-panel-backups-schedule-and-run-now) |
| **Pluggable backup storage providers** for **Cloudflare R2**, **Google Cloud Storage**, **Azure Blob Storage**, and **SSH/SFTP** (SFTP-only with pinned `known_hosts` and atomic `posix-rename@openssh.com`), shared across Admin UI, queue workers, and standalone `mercato-backup` CLI via `src/providers/backup-storage.ts`. | Included | [#11973](https://github.com/open-mercato/open-mercato/pull/11973), [#11945](https://github.com/open-mercato/open-mercato/issues/11945), [specification](../../.ai/specs/enterprise/2026-12-08-pluggable-backup-storage-providers.md), [operator guide](../../apps/docs/docs/deployment/enterprise-backup-recovery.mdx#pluggable-backup-storage-providers-cloudflare-r2-gcs-azure-blob-sshsftp) |
| **Multi-destination backups and per-destination scheduling** allowing an arbitrary number of named storage targets (local disk, SSH/SFTP, S3, R2, GCS, Azure Blob) with independent UTC schedules, per-destination retention floors, FIFO single-flight queuing, and CLI `--destination` support. | Planned | [specification](../../.ai/specs/enterprise/2026-12-08-multi-destination-backups-and-schedules.md) |
| **Protected (Safe) Key Rotation and Data Verification** with automatic encrypted backup, environment-derived and Vault KV v2 keys, and persisted-data verification. | Included | [#9334](https://github.com/open-mercato/open-mercato/pull/9334), [operator guide](../../apps/docs/docs/user-guide/key-rotation-protection.mdx) |
| **Atomic maintenance mode** to pause writes during sensitive operations such as encryption key rotation. | Included | [#10539](https://github.com/open-mercato/open-mercato/pull/10539), [guide](../../apps/docs/docs/enterprise/maintenance-mode.mdx) |
| **Database Usage** with installation-wide PostgreSQL storage, estimated live rows by module, and read-only retention guidance. | Included | [#11260](https://github.com/open-mercato/open-mercato/pull/11260), [guide](../../apps/docs/docs/enterprise/database-usage.mdx) |
| **Data Exit Kit** for portable tenant and organization data exports (JSON Lines + files in standalone ZIP archives, backend UI + CLI, dry run, cancel/resume, encrypted/plain mode). | Included | [#11515](https://github.com/open-mercato/open-mercato/pull/11515), [#10671](https://github.com/open-mercato/open-mercato/issues/10671), [guide](../../apps/docs/docs/enterprise/data-exit.mdx) |
| **Usage telemetry and monitoring** for on-premises license and billing verification, with a New Relic–style monitoring dashboard. | Q1 2027 for usage reporting. Q3 2027 for the dashboard. | [#2502](https://github.com/open-mercato/open-mercato/issues/2502) |
| **Operational observability** with telemetry, proactive error monitoring, and health endpoints. | No date set | [#9347](https://github.com/open-mercato/open-mercato/issues/9347), [#583](https://github.com/open-mercato/open-mercato/issues/583), [#8925](https://github.com/open-mercato/open-mercato/issues/8925) |
| **Reference deployments for AWS, Google Cloud, and Azure** with Terraform, Helm, and Bicep, database point-in-time recovery, and environment-specific seed profiles. | No date set | [#9346](https://github.com/open-mercato/open-mercato/issues/9346), [#4030](https://github.com/open-mercato/open-mercato/issues/4030), [#6954](https://github.com/open-mercato/open-mercato/issues/6954) |
| **White-label multi-tenant SaaS** with custom domains per organization and branding per tenant. | No date set | [#4271](https://github.com/open-mercato/open-mercato/issues/4271), [#7317](https://github.com/open-mercato/open-mercato/issues/7317), [per-tenant branding specification](../../.ai/specs/enterprise/2026-11-13-per-tenant-branding.md) |

## Open Mercato Enterprise Scalability Toolkit

| Feature | Estimated release | Tracking |
| --- | --- | --- |
| **Queue providers** for AWS, Google Cloud, Azure, and RabbitMQ. | No date set | [#9343](https://github.com/open-mercato/open-mercato/issues/9343), [#10510](https://github.com/open-mercato/open-mercato/pull/10510) |
| **Managed cloud cache providers** for Azure Managed Redis, Amazon ElastiCache (node-based Valkey) and Google Cloud Memorystore (Valkey cluster). | Implemented. Live cloud qualification and production support pending. | [#10529](https://github.com/open-mercato/open-mercato/pull/10529), [Specification](../../.ai/specs/enterprise/2026-11-24-managed-cloud-cache-providers.md), [Operator guide](https://docs.openmercato.com/architecture/cache-providers#enterprise-managed-cloud-cache-providers) |
| **Enterprise Document OCR providers** for on-host Tesseract and Ollama (Qwen / VLMs), OpenRouter, Microsoft Azure (Vision Read, Document Intelligence, OpenAI Vision), Google (Cloud Vision, Gemini Vision), Anthropic Claude (API & sandboxed CLI), Antigravity CLI, and OpenAI Codex CLI. | Included | [#11963](https://github.com/open-mercato/open-mercato/pull/11963), [Configuration guide](../../apps/docs/docs/architecture/document-ocr-providers.mdx) |
| **Open-source cache provider packages** including Valkey, Infinispan and KeyDB. | No date set | [OSS providers #10527](https://github.com/open-mercato/open-mercato/pull/10527), [Provider host #10513](https://github.com/open-mercato/open-mercato/pull/10513) |

## Open Mercato Enterprise Compliance Bundle

| Feature | Estimated release | Tracking |
| --- | --- | --- |
| **SOC 2 readiness** with a control map, evidence exports, IP addresses in sign-in logs, security event alerting, permission-change auditing, and audit log retention. | Q2 2027 | [#9342](https://github.com/open-mercato/open-mercato/issues/9342), [#8106](https://github.com/open-mercato/open-mercato/issues/8106), [sign-in activity #10541](https://github.com/open-mercato/open-mercato/pull/10541), [security event alerting #10181](https://github.com/open-mercato/open-mercato/issues/10181), [alerting specification](../../.ai/specs/enterprise/2026-11-30-security-event-alerting.md), [#8720](https://github.com/open-mercato/open-mercato/issues/8720), [#2980](https://github.com/open-mercato/open-mercato/issues/2980), [#6337](https://github.com/open-mercato/open-mercato/issues/6337) |
| **GDPR readiness** with per-subject export, right-to-erasure workflows, consent versioning, and consent capture in forms. | Q2 2027 | [#8593](https://github.com/open-mercato/open-mercato/issues/8593), [#10673](https://github.com/open-mercato/open-mercato/issues/10673), [#5423](https://github.com/open-mercato/open-mercato/issues/5423), [#7068](https://github.com/open-mercato/open-mercato/issues/7068) |

## To Be Planned

- **Microsoft Entra ID access-token authentication for the Open Mercato API**, with delegated user and app-only access. The [specification](../../.ai/specs/enterprise/2026-06-23-entra-token-api-authentication.md) is ready.
- **IP allowlisting and authentication incident monitoring.** Cloudflare Access covers these capabilities for deployments that use it.
- **Immutable audit logs** backed by cryptographic hash chains.
- **Dedicated audit logs for AI actions** in Agent Orchestrator and AI Assistant, with human interventions highlighted.
- **Automated recovery objective testing** for recovery time (RTO) and recovery point (RPO), built on Enterprise Backup.
- **Approval controls for actions on individual records and documents.**
- **Data warehouse exports** to BigQuery and Snowflake.
