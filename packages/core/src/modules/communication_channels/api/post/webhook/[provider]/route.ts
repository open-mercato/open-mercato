import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { enforceIpRateLimit, RATE_LIMIT_ERROR_FALLBACK } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  acquireUntrustedAdmission,
  buildWebhookVerificationFingerprint,
  chargeUnverifiedFailure,
  rewardUntrustedAdmission,
  type UntrustedAdmissionScope,
} from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'
import { CommunicationChannel } from '../../../../data/entities'
import { getChannelAdapterRegistry } from '../../../../lib/adapter-registry-singleton'
import {
  COMMUNICATION_CHANNELS_QUEUES,
  getCommunicationChannelsQueue,
} from '../../../../lib/queue'
import type { InboundMessage } from '../../../../lib/adapter'
import type { InboundProcessorPayload } from '../../../../workers/inbound-processor'
import type { ReactionInboundJob } from '../../../../lib/reaction-processor-types'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { readBoundedRequestBody, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks'
import { resolveChannelCredentials } from '../../../../lib/channel-credentials'
import { isChannelOwnerActive } from '../../../../lib/owner-active'
import { emitCommunicationChannelsEvent } from '../../../../events'

const DELIVERY_STATUS_REASON_MAX_LENGTH = 500

const logger = createLogger('communication_channels').child({ component: 'inbound-webhook' })

/**
 * Inbound webhook endpoint for the communication_channels hub.
 *
 * One endpoint per provider — provider key in the path. The hub iterates all
 * candidate `CommunicationChannel` rows for `(provider_key, is_active=true,
 * deleted_at IS NULL)` across tenants and asks each adapter to verify the
 * signature with that channel's credentials. The first successful verification
 * pins the request to that channel's tenant scope; we then enqueue an inbound
 * processor job and return 202. A delivery status is recorded only when no channel of
 * another tenant or organization also verifies it (scopes can share one provider signing secret);
 * otherwise it is acknowledged with 202 and dropped (`ambiguous_scope`).
 *
 * Fail-closed: if no candidate verifies, we return 401 — never 200. This mirrors
 * the per-tenant authentication model used by `shipping_carriers/api/webhook/[provider]`
 * and the security note in SPEC-045d §13.
 *
 * No auth required at the route level — signature verification IS the auth.
 */
export const metadata = {
  path: '/communication_channels/webhook/[provider]',
  // Rate limiting is enforced inside the handler (not in the dispatcher) so
  // unknown providers return 404 without touching limiter budgets and at
  // RATE_LIMIT_TRUST_PROXY_DEPTH=0 unverified floods cannot exhaust a shared
  // `global` bucket across providers or tenants.
  POST: {
    requireAuth: false,
  },
}

const hubWebhookIpRateLimitConfig = {
  points: 120,
  duration: 60,
  keyPrefix: 'cc_webhook_inbound',
}

const hubWebhookUnverifiedRateLimitConfig = {
  points: 120,
  duration: 60,
  keyPrefix: 'cc_webhook_inbound:unverified',
}

const hubWebhookUntrustedAdmissionRateLimitConfig = {
  points: 10,
  duration: 10,
  keyPrefix: 'cc_webhook_inbound:admission',
}

const hubWebhookVerifiedRateLimitConfig = {
  points: 120,
  duration: 60,
  keyPrefix: 'cc_webhook_inbound:verified',
}

function buildHubWebhookAdmissionScope(providerKey: string): UntrustedAdmissionScope {
  return {
    namespace: 'communication_channels',
    scopeKey: providerKey,
    unverifiedConfig: hubWebhookUnverifiedRateLimitConfig,
    admissionConfig: hubWebhookUntrustedAdmissionRateLimitConfig,
    telemetryModule: 'communication_channels',
    telemetryCode: 'communication_channels.webhook_rate_limit_failed',
  }
}

function buildVerifiedHubWebhookBucketKey(
  providerKey: string,
  channel: Pick<CommunicationChannel, 'id' | 'tenantId' | 'organizationId'>,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([channel.tenantId, channel.organizationId ?? '', channel.id]))
    .digest('hex')
  return `${providerKey}:${digest}`
}

async function checkHubWebhookIpRateLimit(
  container: { resolve: (name: string) => unknown },
  req: Request,
  providerKey: string,
): Promise<NextResponse | null> {
  return enforceIpRateLimit(req, hubWebhookIpRateLimitConfig, {
    container,
    key: (clientIp) => (clientIp ? `${providerKey}:${clientIp}` : null),
    errorMessage: RATE_LIMIT_ERROR_FALLBACK,
    telemetryModule: 'communication_channels',
    telemetryCode: 'communication_channels.webhook_rate_limit_failed',
  })
}

async function checkVerifiedHubWebhookRateLimit(
  container: { resolve: (name: string) => unknown },
  req: Request,
  bucketKey: string,
): Promise<NextResponse | null> {
  return enforceIpRateLimit(req, hubWebhookVerifiedRateLimitConfig, {
    container,
    key: (clientIp) => (clientIp ? null : bucketKey),
    errorMessage: RATE_LIMIT_ERROR_FALLBACK,
    telemetryModule: 'communication_channels',
    telemetryCode: 'communication_channels.webhook_rate_limit_failed',
  })
}

type RouteContext = {
  params: Promise<{ provider: string }> | { provider: string }
}

export async function POST(req: Request, { params }: RouteContext): Promise<Response> {
  const resolvedParams = await params
  const providerKey = resolvedParams.provider

  const registry = getChannelAdapterRegistry()
  const adapter = registry?.get(providerKey)
  if (!adapter || adapter.channelType === 'calendar') {
    return NextResponse.json(
      { error: `No ChannelAdapter for provider: ${providerKey}` },
      { status: 404 },
    )
  }

  const container = await createRequestContainer()
  const ipRateLimitResponse = await checkHubWebhookIpRateLimit(container, req, providerKey)
  if (ipRateLimitResponse) return ipRateLimitResponse

  let rawBody: string
  try {
    rawBody = await readBoundedRequestBody(req)
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      return NextResponse.json({ error: 'Webhook payload too large' }, { status: 413 })
    }
    throw error
  }
  const headers: Record<string, string> = {}
  req.headers.forEach((value, key) => {
    headers[key] = value
  })
  const requestFingerprint = buildWebhookVerificationFingerprint(providerKey, rawBody, headers)
  const admissionScope = buildHubWebhookAdmissionScope(providerKey)

  const admission = await acquireUntrustedAdmission(
    container,
    req,
    admissionScope,
    requestFingerprint,
  )
  if (!admission.allowed) return admission.response

  type CredentialsServiceLike = {
    resolve: (
      providerOrIntegrationId: string,
      scope: { organizationId: string; tenantId: string; userId?: string | null },
    ) => Promise<Record<string, unknown> | null>
  }

  let em: EntityManager | null = null
  let matchedChannel: CommunicationChannel | null = null
  let matchedScope: { tenantId: string; organizationId: string } | null = null
  let event: InboundMessage | null = null
  let ambiguousDeliveryStatus = false
  let shouldChargeUnverified = false

  try {
    // Forked EntityManager isolates cross-tenant candidate lookup from request-level identity map state.
    em = (container.resolve('em') as EntityManager).fork()

    let credentialsService: CredentialsServiceLike | null = null
    const integrationsAvailable = !hasEnabledModulesRegistry() || isModuleEnabled('integrations')
    if (integrationsAvailable) {
      try {
        credentialsService = container.resolve<CredentialsServiceLike>('integrationCredentialsService')
      } catch {
        credentialsService = null
      }
    }

    // The webhook is unauthenticated. The TENANT MUST be derived from a channel whose
    // per-tenant credentials successfully verify the inbound signature — NEVER from
    // attacker-controlled payload headers or unsigned retries.
    const candidates = await findWithDecryption(
      em,
      CommunicationChannel,
      {
        providerKey,
        isActive: true,
        deletedAt: null,
      },
      { orderBy: { createdAt: 'desc' } },
    )

    let matchedIndex = -1
    let lastVerificationError: unknown = null

    const verifyAgainst = async (
      candidate: CommunicationChannel,
    ): Promise<{ event: InboundMessage; scope: { tenantId: string; organizationId: string } }> => {
      const candidateScope = {
        tenantId: candidate.tenantId,
        organizationId: candidate.organizationId ?? candidate.tenantId,
      }
      // Per-user credential lookup: each candidate channel has its own user
      // and therefore its own credentials row. See review R2-C1 / N1.
      const credentialsLookupScope = {
        ...candidateScope,
        userId: candidate.userId ?? null,
      }
      let credentials: Record<string, unknown> = {}
      // A tenant-wide channel (`userId = null`, e.g. the system email channel) has no
      // `credentialsRef`: its credentials are the tenant's single row for the provider,
      // which `resolveChannelCredentials` reads by integration id.
      if (credentialsService && (candidate.credentialsRef || !candidate.userId)) {
        try {
          credentials =
            (await resolveChannelCredentials(credentialsService, candidate, credentialsLookupScope)) ?? {}
        } catch {
          credentials = {}
        }
      }
      const verified = await adapter.verifyWebhook({
        rawBody,
        headers,
        credentials,
        scope: candidateScope,
      })
      return { event: verified, scope: candidateScope }
    }

    const channels = candidates as CommunicationChannel[]
    for (let index = 0; index < channels.length; index += 1) {
      try {
        const verified = await verifyAgainst(channels[index])
        event = verified.event
        matchedScope = verified.scope
        matchedChannel = channels[index]
        matchedIndex = index
        break
      } catch (error: unknown) {
        lastVerificationError = error
      }
    }

    if (!event || !matchedChannel || !matchedScope) {
      shouldChargeUnverified = true
      throw (
        lastVerificationError ?? new Error('Webhook verification failed: no matching channel')
      )
    }

    if (event.eventType === 'status_update' && event.deliveryStatus) {
      // A delivery status carries a tenant- and organization-scoped fact, and scopes may share
      // one provider signing secret (one provider account and webhook per instance). When the
      // event also verifies for a channel of ANOTHER tenant or organization (e.g. an untagged
      // event the adapter cannot attribute), its owner is unknown: fail closed and record
      // nothing. A tenant-wide channel (null organization) is a scope of its own here. 202,
      // because a provider retry would be just as ambiguous.
      const matchedTenantId = matchedScope.tenantId
      const matchedOrganizationId = matchedChannel.organizationId ?? null
      for (const other of channels.slice(matchedIndex + 1)) {
        if (other.tenantId === matchedTenantId && (other.organizationId ?? null) === matchedOrganizationId) continue
        try {
          await verifyAgainst(other)
          ambiguousDeliveryStatus = true
          break
        } catch {
          // Does not verify for this scope: not a competing owner.
        }
      }
    }
  } catch (error: unknown) {
    // Do not echo adapter/verification internals to an unauthenticated caller;
    // log the detail server-side and return a fixed, minimal message.
    logger.warn(
      'inbound webhook verification failed',
      { err: error },
    )
    if (!shouldChargeUnverified) {
      getTelemetryRuntime()?.reportError(error, {
        module: 'communication_channels',
        code: 'communication_channels.webhook_lookup_failed',
      })
    }
    admission.release()
    if (shouldChargeUnverified) {
      const unverifiedRateLimitResponse = await chargeUnverifiedFailure(
        container,
        req,
        admissionScope,
        requestFingerprint,
      )
      if (unverifiedRateLimitResponse) return unverifiedRateLimitResponse
    }
    return NextResponse.json({ error: 'verification_failed' }, { status: 401 })
  } finally {
    admission.release()
  }

  await rewardUntrustedAdmission(container, admissionScope, admission)

  const verifiedBucketKey = ambiguousDeliveryStatus
    ? `${providerKey}:ambiguous`
    : buildVerifiedHubWebhookBucketKey(providerKey, matchedChannel)
  const verifiedRateLimitResponse = await checkVerifiedHubWebhookRateLimit(
    container,
    req,
    verifiedBucketKey,
  )
  if (verifiedRateLimitResponse) return verifiedRateLimitResponse

  try {
    if (
      matchedChannel.userId &&
      em &&
      !(await isChannelOwnerActive(em, matchedChannel.userId, {
        tenantId: matchedScope.tenantId,
        organizationId: matchedChannel.organizationId ?? null,
      }))
    ) {
      return NextResponse.json({ received: true, queued: false }, { status: 202 })
    }

    // Dispatch by event type:
    //   - 'message' (default) → inbound-processor (slice 2b)
    //   - 'reaction'           → reaction-processor (slice 2d)
    //   - 'status_update' with `deliveryStatus` → `communication_channels.message.delivery_status`
    //   - other 'status_update' / 'other' → 202 not handled
    if (event.eventType === 'status_update' && event.deliveryStatus) {
      if (ambiguousDeliveryStatus) {
        logger.warn('delivery status verified for channels of several scopes; not recorded', { providerKey })
        return NextResponse.json(
          { received: true, queued: false, kind: 'delivery_status', reason: 'ambiguous_scope' },
          { status: 202 },
        )
      }
      const update = event.deliveryStatus
      const reason = typeof update.reason === 'string' && update.reason.trim()
        ? update.reason.trim().slice(0, DELIVERY_STATUS_REASON_MAX_LENGTH)
        : null
      try {
        await emitCommunicationChannelsEvent(
          'communication_channels.message.delivery_status',
          {
            channelId: matchedChannel.id,
            providerKey,
            channelType: matchedChannel.channelType,
            externalMessageId: update.externalMessageId,
            status: update.status,
            providerEventType: update.providerEventType,
            reason,
            occurredAt: update.occurredAt ?? null,
            // Scope comes from the channel whose credentials verified the signature, never the payload.
            tenantId: matchedScope.tenantId,
            organizationId: matchedChannel.organizationId ?? null,
          },
          {
            persistent: true,
            tenantId: matchedScope.tenantId,
            organizationId: matchedChannel.organizationId ?? null,
          },
        )
      } catch (error: unknown) {
        // Verified, but not recorded: answer 5xx so the provider retries the delivery.
        logger.error('could not emit delivery status event', { err: error, providerKey })
        getTelemetryRuntime()?.reportError(error, {
          module: 'communication_channels',
          code: 'communication_channels.delivery_status_event_failed',
        })
        return NextResponse.json({ error: 'delivery_status_not_recorded' }, { status: 500 })
      }
      return NextResponse.json(
        { received: true, queued: true, kind: 'delivery_status' },
        { status: 202 },
      )
    }

    if (event.eventType === 'reaction') {
      if (typeof adapter.normalizeInboundReaction !== 'function') {
        return NextResponse.json(
          {
            received: true,
            queued: false,
            reason: `adapter '${providerKey}' does not implement normalizeInboundReaction`,
          },
          { status: 202 },
        )
      }
      const reactionEvent = await adapter.normalizeInboundReaction(event)
      const reactionJob: ReactionInboundJob = {
        kind: 'inbound',
        providerKey,
        channelId: matchedChannel.id,
        channelType: matchedChannel.channelType,
        event: reactionEvent,
        // Use the channel's REAL org (null when null), matching the poll and
        // dedicated gmail webhook path — `candidateScope` falls org
        // back to tenantId for credential/verify lookups, which must not leak
        // into the ingest scope (it would diverge dedup for null-org channels).
        scope: { tenantId: matchedScope.tenantId, organizationId: matchedChannel.organizationId ?? null },
        attempt: 1,
      }
      const reactionsQueue = getCommunicationChannelsQueue(COMMUNICATION_CHANNELS_QUEUES.reactions)
      await reactionsQueue.enqueue(reactionJob as unknown as Record<string, unknown>)
      return NextResponse.json({ received: true, queued: true, kind: 'reaction' }, { status: 202 })
    }

    if (event.eventType && event.eventType !== 'message') {
      return NextResponse.json(
        {
          received: true,
          queued: false,
          reason: `event ${event.eventType} not yet handled`,
        },
        { status: 202 },
      )
    }

    const queue = getCommunicationChannelsQueue(COMMUNICATION_CHANNELS_QUEUES.inbound)
    const jobPayload: InboundProcessorPayload = {
      providerKey,
      channelId: matchedChannel.id,
      channelType: matchedChannel.channelType,
      raw: event,
      // Ingest scope uses the channel's REAL org (null when null) so dedup matches
      // the poll + dedicated webhook paths; see the reaction branch above.
      scope: { tenantId: matchedScope.tenantId, organizationId: matchedChannel.organizationId ?? null },
    }
    await queue.enqueue(jobPayload as unknown as Record<string, unknown>)

    return NextResponse.json({ received: true, queued: true, kind: 'message' }, { status: 202 })
  } catch (error: unknown) {
    logger.warn(
      'inbound webhook dispatch failed',
      { err: error },
    )
    getTelemetryRuntime()?.reportError(error, {
      module: 'communication_channels',
      code: 'communication_channels.webhook_dispatch_failed',
    })
    return NextResponse.json({ error: 'verification_failed' }, { status: 401 })
  }
}

export const openApi = {
  tags: ['CommunicationChannels'],
  summary: 'Receive a communication channel webhook',
  methods: {
    POST: {
      summary: 'Process an inbound channel webhook (Slack, WhatsApp, Email, ...)',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 202, description: 'Webhook accepted for async processing; a delivery status that verifies for channels of several tenants or organizations is acknowledged but not recorded (reason ambiguous_scope)' },
        { status: 500, description: 'Delivery status verified but could not be recorded; the provider should retry' },
        { status: 401, description: 'Signature verification failed against every candidate channel' },
        { status: 413, description: 'Webhook payload too large' },
        { status: 404, description: 'Unknown provider' },
        { status: 429, description: 'Too many webhook requests' },
      ],
    },
  },
}
export default POST
