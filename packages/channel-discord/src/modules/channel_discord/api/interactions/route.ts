import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { enforceIpRateLimit, RATE_LIMIT_ERROR_FALLBACK } from '@open-mercato/shared/lib/ratelimit/helpers'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { readBoundedRequestBody, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
<<<<<<< HEAD
=======
import { resolveChannelCredentials, type ChannelCredentialsService } from '@open-mercato/core/modules/communication_channels/lib/channel-credentials'
import {
  acquireUntrustedAdmission,
  buildWebhookVerificationFingerprint,
  chargeUnverifiedFailure,
  rewardUntrustedAdmission,
  type UntrustedAdmissionScope,
} from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'
>>>>>>> 51182266b9 (fix(channel_discord,communication_channels,elevenlabs): isolate public webhook and voice route rate-limit buckets without a trusted proxy (#14664) (#14744))
import { discordCredentialsSchema } from '../../lib/credentials'
import { DISCORD_MESSAGE_FLAG_EPHEMERAL } from '../../lib/discord-rest'
import type { DispatchableInteraction } from '../../lib/interactions-dispatch'
import {
  DEFAULT_INTERACTION_MESSAGES,
  resolveDiscordInteraction,
  screenInteractionRequest,
  type InteractionCandidate,
  type InteractionCandidateFilter,
} from '../../lib/interactions-handler'
import {
  getInteractionDispatchQueue,
  type InteractionDispatchJobPayload,
} from '../../lib/interactions-queue'
import { DiscordInteractionResponseType } from '../../lib/interactions-verify'

const logger = createLogger('channel_discord').child({ component: 'interactions-route' })

/**
 * Discord Interactions endpoint (slash commands, buttons, PING handshake).
 *
 * This is a **provider-owned** signed route — the resolution to the spec's one
 * "under negotiation" hub touch-point. Discord requires a *synchronous* PONG
 * (`{ type: 1 }`) on the initial PING, which the hub's generic
 * `api/post/webhook/[provider]` route cannot return (it 202-acks + enqueues). By
 * shipping this route from the provider package we serve the handshake without
 * changing the hub contract. Operators set the Interactions Endpoint URL to
 * `/api/channel_discord/interactions`.
 *
 * Auth model: unauthenticated at the platform layer — Ed25519 signature
 * verification IS the auth, and it is fail-closed (a tampered/missing signature
 * verifies against no candidate channel → 401).
 *
 * Timing model: Discord closes an interaction that is not answered within three
 * seconds, so a verified slash command / component press is answered with a
 * DEFERRED acknowledgement and handed to `workers/discord-interactions.ts`,
 * which does the two slow halves — writing the interaction into the hub's
 * inbound queue and replacing the "thinking…" placeholder with a real message.
 * The hand-off happens BEFORE the ack is returned, so a queue that cannot accept
 * the job downgrades the response to a visible error instead of promising a
 * follow-up nothing will send.
 */
export const metadata = {
  // Pinned explicitly: this URL is operator-facing — it goes into the Discord
  // application's Interactions Endpoint field — so it is part of this route's
  // contract rather than a by-product of where the file happens to sit. It is
  // the same path the folder derives, so the pin documents the contract instead
  // of overriding it.
  path: '/channel_discord/interactions',
  // Rate limiting is enforced inside the handler (not in the dispatcher) so
  // that at RATE_LIMIT_TRUST_PROXY_DEPTH=0 unsigned traffic cannot exhaust a
  // shared `global` bucket and block valid Ed25519-signed Discord calls.
  POST: {
    requireAuth: false,
  },
}

const discordInteractionsIpRateLimitConfig = {
  points: 120,
  duration: 60,
  keyPrefix: 'discord_interactions',
}

const discordInteractionsUnverifiedRateLimitConfig = {
  points: 120,
  duration: 60,
  keyPrefix: 'discord_interactions:unverified',
}

const discordInteractionsUntrustedAdmissionRateLimitConfig = {
  points: 10,
  duration: 10,
  keyPrefix: 'discord_interactions:admission',
}

const discordInteractionsVerifiedRateLimitConfig = {
  points: 120,
  duration: 60,
  keyPrefix: 'discord_interactions:verified',
}

const DISCORD_INTERACTIONS_ADMISSION_SCOPE: UntrustedAdmissionScope = {
  namespace: 'channel_discord',
  scopeKey: 'interactions',
  unverifiedConfig: discordInteractionsUnverifiedRateLimitConfig,
  admissionConfig: discordInteractionsUntrustedAdmissionRateLimitConfig,
  telemetryModule: 'channel_discord',
  telemetryCode: 'channel_discord.interactions_rate_limit_failed',
}

type RequestContainer = Awaited<ReturnType<typeof createRequestContainer>>

function buildVerifiedDiscordChannelBucketKey(channel: InteractionCandidate): string {
  return createHash('sha256')
    .update(JSON.stringify([channel.tenantId, channel.organizationId ?? '', channel.channelId]))
    .digest('hex')
}

async function checkDiscordInteractionsIpRateLimit(
  container: RequestContainer,
  req: Request,
): Promise<NextResponse | null> {
  return enforceIpRateLimit(req, discordInteractionsIpRateLimitConfig, {
    container,
    key: (clientIp) => clientIp,
    errorMessage: RATE_LIMIT_ERROR_FALLBACK,
    telemetryModule: 'channel_discord',
    telemetryCode: 'channel_discord.interactions_rate_limit_failed',
  })
}

async function checkVerifiedDiscordInteractionRateLimit(
  container: RequestContainer,
  req: Request,
  channel: InteractionCandidate,
): Promise<NextResponse | null> {
  return enforceIpRateLimit(req, discordInteractionsVerifiedRateLimitConfig, {
    container,
    key: (clientIp) => (clientIp ? null : buildVerifiedDiscordChannelBucketKey(channel)),
    errorMessage: RATE_LIMIT_ERROR_FALLBACK,
    telemetryModule: 'channel_discord',
    telemetryCode: 'channel_discord.interactions_rate_limit_failed',
  })
}

class DiscordInteractionLookupError extends Error {
  constructor(cause: unknown) {
    super('Failed to load Discord interaction candidates', { cause })
    this.name = 'DiscordInteractionLookupError'
  }
}

export async function POST(req: Request): Promise<Response> {
  const container = await createRequestContainer()
  const ipRateLimitResponse = await checkDiscordInteractionsIpRateLimit(container, req)
  if (ipRateLimitResponse) return ipRateLimitResponse

  const signatureHex = req.headers.get('x-signature-ed25519')
  const timestamp = req.headers.get('x-signature-timestamp')

  // Screened here as well as inside `resolveDiscordInteraction` so that unsigned,
  // malformed or stale traffic returns before body reads and candidate loads —
  // this route is unauthenticated, so everything decidable from headers alone
  // stays ahead of every other cost and never consumes under-pressure admission.
  const screened = screenInteractionRequest({ signatureHex, timestamp })
  if (screened) {
    const unverifiedRateLimitResponse = await chargeUnverifiedFailure(
      container,
      req,
      DISCORD_INTERACTIONS_ADMISSION_SCOPE,
      null,
    )
    if (unverifiedRateLimitResponse) return unverifiedRateLimitResponse
    return NextResponse.json(screened.body, { status: screened.status })
  }

  let rawBody: string
  try {
    rawBody = await readBoundedRequestBody(req)
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      return NextResponse.json({ error: 'payload_too_large' }, { status: 413 })
    }
    throw error
  }

  const headers: Record<string, string> = {}
  req.headers.forEach((value, key) => {
    headers[key] = value
  })
  const requestFingerprint = buildWebhookVerificationFingerprint('discord', rawBody, headers)

  const admission = await acquireUntrustedAdmission(
    container,
    req,
    DISCORD_INTERACTIONS_ADMISSION_SCOPE,
    requestFingerprint,
  )
  if (!admission.allowed) return admission.response

  let result: Awaited<ReturnType<typeof resolveDiscordInteraction>>
  let translate: Awaited<ReturnType<typeof resolveTranslations>>['t']
  try {
    const translations = await resolveTranslations()
    translate = translations.t
    result = await resolveDiscordInteraction({
      rawBody,
      signatureHex,
      timestamp,
      loadCandidates: (filter) => loadInteractionCandidates(container, filter),
      messages: {
        notDispatchable: translate(
          'channel_discord.interactions.notDispatchable',
          DEFAULT_INTERACTION_MESSAGES.notDispatchable,
        ),
        unsupported: translate('channel_discord.interactions.unsupported', DEFAULT_INTERACTION_MESSAGES.unsupported),
      },
    })
  } catch (err) {
    if (err instanceof DiscordInteractionLookupError) {
      logger.warn('failed to load discord interaction candidates', { err: err.cause })
      reportTelemetryError(err.cause ?? err, {
        module: 'channel_discord',
        code: 'channel_discord.interactions_lookup_failed',
      })
      return NextResponse.json({ error: 'invalid_signature' }, { status: 401 })
    }
    throw err
  } finally {
    admission.release()
  }

<<<<<<< HEAD
=======
  if (result.body.error === 'ambiguous_signature') {
    logger.warn('rejected discord interaction with multiple verifying channels')
  }

  if (!result.matchedChannel) {
    const unverifiedRateLimitResponse = await chargeUnverifiedFailure(
      container,
      req,
      DISCORD_INTERACTIONS_ADMISSION_SCOPE,
      requestFingerprint,
    )
    if (unverifiedRateLimitResponse) return unverifiedRateLimitResponse
    return NextResponse.json(result.body, { status: result.status })
  }

  await rewardUntrustedAdmission(container, DISCORD_INTERACTIONS_ADMISSION_SCOPE, admission)

  const verifiedRateLimitResponse = await checkVerifiedDiscordInteractionRateLimit(
    container,
    req,
    result.matchedChannel,
  )
  if (verifiedRateLimitResponse) return verifiedRateLimitResponse

>>>>>>> 51182266b9 (fix(channel_discord,communication_channels,elevenlabs): isolate public webhook and voice route rate-limit buckets without a trusted proxy (#14664) (#14744))
  // A deferred acknowledgement is a promise of a follow-up. Enqueue it BEFORE
  // answering: if the hand-off fails the user gets a visible error instead of a
  // "thinking…" state nothing will ever replace.
  if (result.dispatch && result.matchedChannel) {
    const enqueued = await enqueueInteractionDispatch(result.dispatch, result.matchedChannel)
    if (!enqueued) {
      return NextResponse.json(
        {
          type: DiscordInteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: translate(
              'channel_discord.interactions.dispatchFailed',
              'Open Mercato could not record this interaction right now. Please try again in a moment.',
            ),
            flags: DISCORD_MESSAGE_FLAG_EPHEMERAL,
          },
        },
        { status: 200 },
      )
    }
  }

  return NextResponse.json(result.body, { status: result.status })
}

/**
 * Hand the verified interaction to the dispatch worker. Returns `false` when the
 * job could not be queued at all, which is the one case where the deferred ack
 * must be downgraded to a visible reply.
 */
async function enqueueInteractionDispatch(
  dispatch: DispatchableInteraction,
  channel: InteractionCandidate,
): Promise<boolean> {
  const payload: InteractionDispatchJobPayload = {
    channelId: channel.channelId,
    channelType: channel.channelType,
    tenantId: channel.tenantId,
    organizationId: channel.organizationId,
    credentialScope: channel.credentialScope,
    interaction: dispatch,
  }
  try {
    await getInteractionDispatchQueue().enqueue(payload as unknown as Record<string, unknown>)
    return true
  } catch (err) {
    logger.error('failed to enqueue discord interaction dispatch', { err, channelId: channel.channelId })
    return false
  }
}

type CredentialsServiceLike = {
  resolve: (
    integrationId: string,
    scope: { organizationId: string; tenantId: string; userId?: string | null },
  ) => Promise<Record<string, unknown> | null>
}

async function loadInteractionCandidates(
  container: RequestContainer,
  filter: InteractionCandidateFilter,
): Promise<InteractionCandidate[]> {
  // Forked EntityManager isolates cross-tenant candidate lookup from request-level identity map state.
  const em = (container.resolve('em') as EntityManager).fork()

  let credentialsService: CredentialsServiceLike | null = null
  try {
    credentialsService = container.resolve<CredentialsServiceLike>('integrationCredentialsService')
  } catch {
    credentialsService = null
  }
  if (!credentialsService) return []

  const candidates: InteractionCandidate[] = []
  try {
    const rows = (await findWithDecryption(em, CommunicationChannel, {
      providerKey: 'discord',
      isActive: true,
      deletedAt: null,
    })) as CommunicationChannel[]

    // Credentials are resolved per (tenant, organization, user) scope, and a
    // tenant's Discord channels usually share one — cache within this request so
    // N channel rows do not become N decrypts of the same credential bag.
    const resolvedByScope = new Map<string, Record<string, unknown> | null>()

    for (const channel of rows) {
      if (!channel.credentialsRef) continue
      const organizationId = channel.organizationId ?? channel.tenantId
      const userId = channel.userId ?? null
      const scopeKey = `${channel.tenantId}|${organizationId}|${userId ?? ''}`
      if (!resolvedByScope.has(scopeKey)) {
        try {
          resolvedByScope.set(
            scopeKey,
            await credentialsService.resolve('channel_discord', {
              tenantId: channel.tenantId,
              organizationId,
              userId,
            }),
          )
        } catch {
          resolvedByScope.set(scopeKey, null)
        }
      }
      const parsed = discordCredentialsSchema.safeParse(resolvedByScope.get(scopeKey) ?? {})
      if (!parsed.success) continue
      // Narrowing only — the signature still decides. A body claiming an
      // application nobody here owns simply verifies against nothing.
      if (filter.applicationId && parsed.data.applicationId !== filter.applicationId) continue
      candidates.push({
        channelId: channel.id,
        channelType: channel.channelType,
        tenantId: channel.tenantId,
        organizationId: channel.organizationId ?? null,
        publicKey: parsed.data.publicKey,
        applicationId: parsed.data.applicationId,
        // The exact scope this row's credentials resolved under, so the worker
        // re-resolves the same bag instead of guessing — and no token travels.
        credentialScope: { tenantId: channel.tenantId, organizationId, userId },
      })
    }
  } catch (err) {
    throw new DiscordInteractionLookupError(err)
  }

  return candidates
}

export const openApi = {
  tags: ['ChannelDiscord'],
  summary: 'Discord Interactions endpoint (slash commands, buttons, PING handshake)',
  methods: {
    POST: {
      summary: 'Verify (Ed25519, fail-closed) and dispatch a Discord interaction',
      tags: ['ChannelDiscord'],
      responses: [
        {
          status: 200,
          description:
            'Verified interaction — PONG for the handshake, a deferred ack for a dispatched slash command / component / modal submission, an empty autocomplete result, or an ephemeral message when the interaction cannot be dispatched',
        },
        { status: 400, description: 'Verified but malformed interaction body' },
        { status: 401, description: 'Signature verification failed against every candidate channel, or the signed timestamp is outside the replay window' },
        { status: 413, description: 'Request body exceeds the configured byte limit (1 MiB by default; OM_WEBHOOK_MAX_BODY_BYTES override)' },
        { status: 429, description: 'Too many interaction requests' },
      ],
    },
  },
}
