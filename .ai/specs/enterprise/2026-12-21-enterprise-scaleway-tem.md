# Scaleway Transactional Email for Enterprise

Proposed · 2026-12-21 · Reviewed against main at 68eb606a4c

## 📝 TLDR

An Enterprise operator can remove Resend credentials and still send system mail, channel messages and threaded Inbox Ops replies. Select Scaleway TEM in the Communications Hub and configure a separate inbound source for forwarded messages. Require a zero-Resend traffic test before switching production.

## Overview and problem statement

The [EU providers proposal](../2026-10-09-eu-transactional-email-providers.md) deferred Scaleway because of API maturity and size limits. No Scaleway module exists on the reviewed branch. This extends the [provider design](../2026-06-03-pluggable-email-providers.md) and [queued delivery](../2026-10-29-queued-system-email-delivery.md). Both remain applicable.

| Current dependency | Replacement in a migrated deployment |
|---|---|
| channel-resend adapter, resolver, health check, setup and env preset | Enterprise TEM package with the same registration points |
| communication_channels/lib/system-email-provider-config.ts defaults to resend | Explicit SYSTEM_EMAIL_PROVIDER=scaleway, including pre-tenant sends and workers |
| Persisted Resend channels, explicit SYSTEM_EMAIL_CHANNEL_ID and sender selections | Provision fresh scoped channels and remap active references before cutover |
| inbox_ops draft reply route constructs Resend and reads RESEND_API_KEY | Shared synchronous channel delivery with provider receipt |
| inbox_ops/api/webhook/inbound.ts fetches received mail via Resend SDK | Existing signed custom payload from an operator-controlled receiving service |

## 📝 Proposed solution and architecture

Ship only the provider in `@open-mercato/enterprise-channel-scaleway` under packages/enterprise-channel-scaleway. Use private true, restricted publishConfig, local LICENSE.md and SEE LICENSE IN LICENSE.md. Register module `channel_scaleway` only with OM_ENABLE_ENTERPRISE_MODULES=true and package installed. Exclude SDK imports from OSS, clients and generic core. When explicitly selected but unavailable, report configuration failure before dispatch. Preserve the default for unconfigured installations.

Mirror packages/channel-resend/src/modules/channel_resend layout. Use integration.ts, capabilities.ts (outbound transactional email only), privacy.ts, acl.ts, translations, setup.ts and di.ts. Register the adapter and registerSystemEmailProviderConfigResolver idempotently through setup and process activation in app and worker. Gate the package-local preset on isSelectedSystemEmailProvider('scaleway'). Never overwrite existing credentials on seed. Use Hub credential resolution and existing tenant fallback policy. Reject mismatched channel pins during migration preflight. Never try Resend after failure.

### npm feasibility

On 2026-12-21 an isolated npm install of [@scaleway/sdk-tem](https://www.npmjs.com/package/@scaleway/sdk-tem/v/2.19.0) and [@scaleway/sdk-client](https://www.npmjs.com/package/@scaleway/sdk-client/v/2.19.0) at 2.19.0 succeeded. Constructing Temv1alpha1.API with createClient exposed createEmail and getDomain. Generated CreateEmailRequest includes from, to, cc, bcc, subject, text, html, projectId, attachments and additionalHeaders. CreateEmailResponse contains emails[]. No live credentials or delivery tested. Approve both production dependencies before implementation, pin compatible versions and isolate v1alpha1 behind the adapter.

## 📝 Data models and API contracts

Reuse CommunicationChannel and encrypted integration credentials scoped by tenant and organization. No schema migration, new public endpoint or provider-specific queue. Validate access key, secret key, project UUID, domain UUID and sender with Zod. Map package-owned SCALEWAY_TEM_ACCESS_KEY, SCALEWAY_TEM_SECRET_KEY, SCALEWAY_TEM_PROJECT_ID and SCALEWAY_TEM_DOMAIN_ID plus existing sender configuration for environment delivery. Fix region to fr-par. Health checks read domain status and verify project and sender ownership without sending. Preserve existing ACLs and masked secret handling.

- Reuse prepareSystemEmailBody and convertOutbound metadata. Map formatted addresses, subject, rendered HTML or text, attachments and allowed headers. Supply both SDK body fields using an empty missing alternative, reject empty content. Validate Reply-To, In-Reply-To and References via additionalHeaders against delivered MIME before release. Reject unsupported fields explicitly and prevent header injection or sender overrides.
- Check [TEM limits](https://www.scaleway.com/en/docs/transactional-email/reference-content/tem-capabilities-and-limits/) before dispatch. Default to ten recipients total and 2 MB including encoding overhead. Reject oversize mail intact. Preconfigure the existing channel_smtp against Scaleway for workloads requiring larger mail (50 MB Essential SMTP limit). Never retry an API submission over SMTP automatically.
- Treat complete acceptance as submitted, never proof of delivery. Use the first accepted recipient ID in request order as externalMessageId. Check all returned recipient records. Mark partial, missing or ambiguous receipts for reconciliation without replaying accepted recipients. Map definite transient failures to the existing bounded queue retry path. Disable implicit send retries in the SDK. Verify worker handling of permanent and uncertain outcomes before rollout.
- Extract the synchronous resolution, conversion and send block of communication_channels/lib/system-email.ts into an internal helper returning providerKey and externalMessageId. Keep deliverSystemEmail's existing return shape and queued behavior. POST /api/inbox_ops/proposals/{id}/replies/{replyId}/send uses the helper for explicitly selected transports. Preserve legacy unconfigured Resend behavior, authorization, scope, atomic claim, budget, threading, sentMessageId, message creation and inbox_ops.reply.sent. Release claims on definite rejection. Reconcile uncertain submission before allowing another attempt.
- POST /api/inbox_ops/webhook/inbound keeps its signed custom path and legacy Resend/Svix support. TEM delivery events cannot supply received message bodies. Provision an EU receiving gateway to post complete custom payloads under the existing scoped HMAC contract. Verify recipient mapping, rate limits and deduplication before switching forwarding. Remove old webhook configuration and keys after drain. A site requiring inbound mail cannot complete migration without that gateway.

## 📝 UI/UX

Reuse Integrations credentials and health status with localized provider metadata. The panel manages scoped credentials only for this setup. Register the module in modules.ts and set SYSTEM_EMAIL_PROVIDER=scaleway on app and workers, then restart both. A tenant channel pin takes precedence. Pre-tenant delivery requires environment credentials. No new screen or interaction. Show outbound-only capability and actionable translated configuration or size errors. Preserve existing permission checks and conflict handling.

## Migration & Backward Compatibility

1. Inventory scoped channels, env pins, worker settings, queued jobs, inbound forwarding, recipient counts and encoded sizes. Include deployment manifests and standalone app configuration. Retain historical provider IDs and audit records.
2. Enable the package, verify DNS and sender, seed new tenants and provision existing tenants through Hub settings. Test the gateway and real threaded reply on controlled mailboxes. Pause producers and drain old jobs before changing provider and channel IDs across app and workers.
3. Disable old channels, remove Resend secrets and inbound subscriptions, restart and run the acceptance suite with Resend unreachable. Update operator docs and examples in the provider package. Keep OSS templates, Resend SDK support and legacy contracts available for other installations.
4. On failure pause sending, reconcile accepted IDs and restore previous configuration only with operator approval for the previous data destination. Never replay the whole queue.

## 📝 Edge cases, risks & impact review

| Severity and area | Failure | Mitigation | Residual risk |
|---|---|---|---|
| High, privacy | Stale pin sends through Resend | Inventory, reject conflicting pins, revoke old keys, test network calls | External gateway and recipient systems require separate assessment |
| High, delivery | Timeout after acceptance duplicates a reply | Preserve claim and reconcile provider records | Manual intervention |
| High, inbound | Forwarding disabled prematurely | Require signed end-to-end fixture before withdrawal | Gateway availability |
| Medium, attachments | API rejects invoices | Preflight encoded size and provision SMTP for large workloads | SMTP also has limits |
| Medium, SDK | Alpha response changes | Pin and contract-test before upgrades | Maintenance required |

Do not log bodies, addresses, headers or keys. Use existing redacted telemetry. EU provider processing alone does not establish GDPR compliance for application storage, queues, backups or recipients. Review [provider processing terms](https://www.scaleway.com/en/docs/transactional-email/faq/) at deployment.

## Resolved assumptions (autonomous defaults)

| # | Question | Applied default | Why | Confirm? |
|---|---|---|---|---|
| Q1 | Replacement scope | Explicit Enterprise selection across all send paths | Preserve OSS and existing deployments | Reversible |
| Q2 | Incoming mail | Existing HMAC endpoint plus operator gateway | TEM handles outbound mail | Reversible |
| Q3 | Large mail | Configure Scaleway SMTP in advance | API limit and duplicate risk | Reversible |

## 📋 Phasing and implementation plan

- [ ] Build package, registration, credentials and health checks. Generate registries and verify OSS and Enterprise builds.
- [ ] Share synchronous delivery, cover Inbox Ops and worker failure handling. Ship tests with the implementation.
- [ ] Document gateway, channel migration and rollback. Require staging acceptance before retiring Resend.

### Integration coverage and acceptance

Create isolated tenant and organization fixtures, fake TEM and receiving gateway, record outbound requests and clean up in finally. Assert zero Resend SDK/network calls with its credentials absent.

| Surface | Required evidence |
|---|---|
| Integrations and Hub UI plus backing credential, health and channel APIs | Admin saves masked credentials, verifies domain, selects channel and sends. Deny unauthorized and cross-organization reads/writes. Verify absent provider with Enterprise off. |
| System mail | Pre-tenant onboarding, password reset, invitation and sales attachment through sync and queued workers. Check rendered payloads, correct scoped sender, env fallback policy, explicit pins and missing configuration. |
| Channel send and conversion | Text, HTML, reply headers, binary attachments, size and recipient boundaries, invalid sender, partial acceptance, timeout, throttling and no duplicate retries. |
| Inbox Ops reply POST and draft UI | Concurrent send submits once, records receipt and event, preserves thread, handles budget denial and provider rejection. |
| Inbound POST and inbox UI | Signed custom fixture appears once, reject bad signature and wrong scope. Verify legacy Svix separately with original configuration. |
| Deployment | Repeated seeding, worker restart, disabled package, migration and rollback. Exercise real MIME headers and SMTP size path in opt-in staging. |

## Final compliance report

Design only. No dependency, data, API or runtime change in this PR. Production dependency approval and live delivery checks remain implementation gates. No new editable entities or monetary fields. Existing provider interfaces remain compatible.

## Changelog

- 2026-12-21 — Proposed Enterprise Scaleway delivery, Inbox Ops migration and npm verification.
