import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { crudHttpErrorResponse } from '@open-mercato/shared/lib/crud/http-error-response'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  ChannelThreadMapping,
  CommunicationChannel,
  ExternalConversation,
  ExternalMessage,
  MessageChannelLink,
  SystemEmailDelivery,
} from '../../../data/entities'
import { resolveDefaultEmailFromAddress } from '@open-mercato/shared/lib/email/config'
import { prepareSystemEmailBody } from '../../../lib/system-email'
import { enqueueSystemEmailDelivery } from '../../../lib/system-email-queue'
import { ChannelAccessDeniedError, assertCanManageChannel } from '../../../lib/access-control'
import { withScopedAuthOrg } from '../../../lib/request-org-scope'
import {
  hasUnrestrictedOAuthFeatureAccess,
  type OAuthFeatureAccessRbacLike,
} from '../../../lib/oauth-org-scope'
import {
  COMMUNICATION_CHANNELS_CONNECT_CREDENTIAL_CHANNEL_COMMAND_ID,
  type ConnectCredentialChannelInput,
  type ConnectCredentialChannelResult,
} from '../../../commands/connect-credential-channel'
import {
  COMMUNICATION_CHANNELS_DISCONNECT_CHANNEL_COMMAND_ID,
  type DisconnectChannelInput,
  type DisconnectChannelResult,
} from '../../../commands/disconnect-channel'
import { emitCommunicationChannelsEvent } from '../../../events'
import {
  TEST_SEED_CHAT_PROVIDER_KEY,
  TEST_SEED_PROVIDER_KEY,
  clearTestSeedCapturedMessages,
  createTestSeedPlatformMessage,
  deleteTestSeedPlatformMessage,
  ensureTestSeedAdapterRegistered,
  isTestEmailCaptureAccessAuthorized,
  isTestChannelSeedingEnabled,
  listTestSeedCapturedMessages,
} from '../../../lib/test-seed'
import {
  COMMUNICATION_CHANNELS_INGEST_INBOUND_COMMAND_ID,
  type IngestInboundMessageInput,
  type IngestInboundMessageResult,
} from '../../../commands/ingest-inbound-message'
import { COMMUNICATION_CHANNELS_SYSTEM_USER_ID } from '../../../lib/system-user'

/**
 * TEST-ONLY channel seeding endpoint.
 *
 * Gated by `OM_ENABLE_TEST_CHANNEL_SEEDING` — when the flag is unset (the
 * production default) every request returns 404, so this route is invisible and
 * inert in production. See `lib/test-seed.ts` for the full rationale.
 *
 * Actions, all scoped to the caller's tenant/org:
 *   - `connect-channel`: connect a network-free stub channel owned by the caller
 *     (delegates to the real connect-credential command so the channel persists
 *     credentials + lands in `status='connected'`). Enables the outbound
 *     compose → deliver → `.sent` chain to complete in CI. `providerFlavor: 'chat'`
 *     connects the non-email stub instead, for tests about sender identity, and
 *     `labelAsProviderKey` relabels the connected row so a provider-scoped
 *     listing has something to list without a live credential probe.
 *   - `ingest-inbound`: run the REAL `ingest_inbound_message` command over an
 *     adapter-normalized chat frame, so the platform compose path — and every
 *     validation rule on it — actually executes. Use this for anything that
 *     claims inbound works.
 *   - `emit-inbound`: insert an inbound `MessageChannelLink` (+ a `messages.message`
 *     row for threading) and emit `communication_channels.message.received` so the
 *     customers link-channel-message subscriber runs against real Postgres. Enables
 *     the inbound auto-link tests (TC-CRM-EMAIL-002..005). NOTE: this action
 *     deliberately bypasses `messages.messages.compose` — it can never prove that
 *     the hub accepts a message, only that downstream subscribers fire.
 *   - `purge-inbound`: hard-delete the rows one test-seeded or test-ingested
 *     inbound message created, for integration teardown.
 *   - `disconnect-channel`: run the REAL disconnect command on a channel the
 *     caller owns. No HTTP route disconnects without deleting the row, so this is
 *     the only way a test can reach a listed `disconnected` channel.
 */
type RbacServiceLike = OAuthFeatureAccessRbacLike & {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ isSuperAdmin: boolean; features: string[]; organizations: string[] | null }>
}

export const metadata = {
  path: '/communication_channels/test-seed',
  POST: {
    requireAuth: true,
    requireFeatures: ['communication_channels.connect_user_channel'],
  },
}

const addressObjectSchema = z.object({ address: z.string(), name: z.string().optional() })
const addressFieldSchema = z.union([
  z.string(),
  addressObjectSchema,
  z.array(z.union([z.string(), addressObjectSchema])),
])

const connectChannelSchema = z.object({
  action: z.literal('connect-channel'),
  displayName: z.string().min(1).max(255).optional(),
  externalIdentifier: z.string().min(1).max(255).optional(),
  /**
   * Which stub provider to connect. `email` (default) keeps the historical
   * email-shaped channel; `chat` connects a channel whose senders have no
   * address, so a test can exercise the hub's non-email identity contract
   * without inventing one (#4975).
   */
  providerFlavor: z.enum(['email', 'chat']).optional(),
  /**
   * Connect the channel as a tenant-wide shared channel (`user_id = NULL`) instead
   * of a personal one owned by the caller. A conversation on a shared channel has
   * no default assignee, so its inbound messages are the "unassigned" ones the
   * inbox lists for every operator (#6106); a personal channel routes every
   * inbound message to its owner.
   */
  shared: z.boolean().optional(),
  /**
   * TEST-ONLY: rewrite the connected stub channel's `provider_key` to this value.
   *
   * Routes that a provider package owns filter on their own `provider_key`, and
   * a real channel for those providers cannot be connected in CI — the Discord
   * adapter's `validateCredentials` performs a live API call against a bot token
   * no test environment has. Without this, a provider-scoped listing has nothing
   * to list and can only be asserted against an empty result, which is exactly
   * the assertion that would have stayed green through #5602.
   *
   * It relabels a row; it registers nothing. The stub adapter is still the only
   * adapter present, so the channel remains network-free — but no test should
   * drive an outbound send through a relabelled channel, because delivery would
   * then resolve the real provider's adapter.
   */
  labelAsProviderKey: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9_-]+$/)
    .optional(),
})

/**
 * Drive the REAL `ingest_inbound_message` command with a chat-shaped frame.
 *
 * `emit-inbound` below deliberately bypasses the platform compose path (it
 * inserts the `messages` row with raw SQL) because it only ever needed a
 * landing zone for the CRM-link subscribers. That bypass is why an inbound test
 * could pass while `composeMessageSchema` rejected every real message (#4975).
 * This action takes the opposite approach: it hands the frame to the adapter and
 * the ingest command and asserts nothing on the way, so whatever the hub's
 * contract really is, the test feels it.
 */
const ingestInboundSchema = z.object({
  action: z.literal('ingest-inbound'),
  channelId: z.string().uuid(),
  /**
   * Opaque sender handle — a Discord snowflake, a Slack member id, etc. For a
   * channel connected with the default `email` flavor this is the sender's
   * address, and the email stub normalizes it into an email-shaped frame.
   */
  senderIdentifier: z.string().min(1).max(255),
  senderDisplayName: z.string().max(255).optional(),
  /** Honored by the email stub only; chat frames carry no subject. */
  subject: z.string().max(500).optional(),
  body: z.string().max(50_000).optional(),
  html: z.string().max(50_000).optional(),
  externalMessageId: z.string().min(1).max(255),
  externalConversationId: z.string().min(1).max(255),
})

const seedSystemChannelSchema = z.object({
  action: z.literal('seed-system-channel'),
  displayName: z.string().min(1).max(255).optional(),
  externalIdentifier: z.string().min(1).max(255).optional(),
})

const disconnectChannelSchema = z.object({
  action: z.literal('disconnect-channel'),
  channelId: z.string().uuid(),
})

const clearCaptureSchema = z.object({
  action: z.literal('clear-capture'),
  systemRecipient: z.string().email().max(320).optional(),
  captureCorrelationToken: z.string().min(32).max(512).optional(),
})

const listCaptureSchema = z.object({
  action: z.literal('list-capture'),
  systemRecipient: z.string().email().max(320).optional(),
  captureCorrelationToken: z.string().min(32).max(512).optional(),
})

const emitInboundSchema = z.object({
  action: z.literal('emit-inbound'),
  /** Channel that owns the inbound message; controls authorUserId + default visibility. */
  channelId: z.string().uuid(),
  /** Provider key persisted on the link (defaults to the stub provider). */
  providerKey: z.string().min(1).max(64).optional(),
  /** Normalized inbound addresses (stored under channelPayload). */
  from: addressFieldSchema.optional(),
  to: addressFieldSchema.optional(),
  cc: addressFieldSchema.optional(),
  subject: z.string().max(500).optional(),
  bodyText: z.string().max(200_000).optional(),
  /** RFC2822 Message-ID of this inbound message (for In-Reply-To matching). */
  messageId: z.string().max(500).optional(),
  /** RFC2822 In-Reply-To header (threading-inheritance fallback). */
  inReplyTo: z.string().max(500).optional(),
  references: z.array(z.string().max(500)).max(50).optional(),
  /**
   * Open Mercato `messages.message` thread id this inbound message belongs to.
   * When set, a `messages.message` row is created with this `threadId` so the
   * hub-thread inheritance join can resolve a Person from a sibling message.
   */
  messageThreadId: z.string().uuid().optional(),
  /**
   * Test-only: also create a `ChannelThreadMapping` for the seeded thread. The
   * reaction (`/messages/[id]/reactions`) and thread-assign
   * (`/threads/[id]/assign`) routes resolve the owning channel through this
   * mapping and return 409/404 without it. Opt-in so the existing CRM-link
   * seeds (which don't need a mapping) keep their current mapping-free shape.
   */
  createThreadMapping: z.boolean().optional(),
})

/**
 * Teardown for test-seeded or test-ingested inbound records: hard-delete the
 * thread mapping, channel link, external message, synthetic conversation and
 * platform message, scoped to the caller's channel. Disconnecting a channel
 * deliberately retains these records, so without this every test leaks into the
 * shared integration database.
 */
const purgeInboundSchema = z.object({
  action: z.literal('purge-inbound'),
  channelId: z.string().uuid(),
  channelLinkId: z.string().uuid(),
  messageId: z.string().uuid(),
  conversationId: z.string().uuid(),
})

/**
 * Read-only: report the channel-side rows a platform message carries.
 *
 * The threading contract lives in rows no API exposes — an integration test
 * asserting that a composer send really was routed through the hub can only
 * observe them here.
 */
const inspectMessageLinksSchema = z.object({
  action: z.literal('inspect-message-links'),
  messageId: z.string().uuid(),
})

/**
 * Queue a system email exactly as `sendEmail({ delivery: 'queued' })` would, and return the delivery
 * row id so a test can follow the worker. Combine with the test-seed subject markers
 * (`[test-seed:fail-transient-once]`, `[test-seed:fail-permanent]`) to exercise retries.
 */
const queueSystemEmailSchema = z.object({
  action: z.literal('queue-system-email'),
  to: z.string().email().max(320),
  subject: z.string().min(1).max(500),
  text: z.string().min(1).max(10_000),
})

/** Delivery-state view of a queued system email; never returns recipient or body content. */
const inspectSystemEmailDeliverySchema = z.object({
  action: z.literal('inspect-system-email-delivery'),
  deliveryId: z.string().uuid(),
})

const bodySchema = z.discriminatedUnion('action', [
  connectChannelSchema,
  inspectMessageLinksSchema,
  ingestInboundSchema,
  emitInboundSchema,
  purgeInboundSchema,
  seedSystemChannelSchema,
  disconnectChannelSchema,
  clearCaptureSchema,
  listCaptureSchema,
  queueSystemEmailSchema,
  inspectSystemEmailDeliverySchema,
])

const logger = createLogger('communication_channels').child({ component: 'test-seed' })

const TEST_SEED_CONVERSATION_PREFIX = 'inbound-seed:'

type ResolvedTestSeedOrgScope =
  | {
      ok: true
      organizationId: string | null
      organizationIds: string[] | null
      organizationScope: OrganizationScope
    }
  | {
      ok: false
      response: Response
    }

async function resolveTestSeedOrganizationScope(params: {
  container: AwilixContainer
  auth: NonNullable<Awaited<ReturnType<typeof getAuthFromRequest>>>
  request: Request
}): Promise<ResolvedTestSeedOrgScope> {
  const { container, auth, request } = params
  const tenantId = auth.tenantId as string
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (scope.selectionRejected) {
    if (isSelectionRejectedByFeatureScope(scope)) {
      return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
    }
    const { translate } = await resolveTranslations()
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: translate(
            'api.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        { status: 422 },
      ),
    }
  }
  if (!scope.tenantId || scope.tenantId !== tenantId) {
    return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
  }
  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
  }

  const isAllowed = (orgId: string): boolean => {
    if (Array.isArray(scope.allowedIds) && !scope.allowedIds.includes(orgId)) return false
    if (Array.isArray(scope.filterIds) && !scope.filterIds.includes(orgId)) return false
    return true
  }

  let organizationId: string | null
  const soleFilterId =
    Array.isArray(scope.filterIds) && scope.filterIds.length === 1 && typeof scope.filterIds[0] === 'string'
      ? scope.filterIds[0].trim()
      : ''
  const soleAllowedId =
    Array.isArray(scope.allowedIds) && scope.allowedIds.length === 1 && typeof scope.allowedIds[0] === 'string'
      ? scope.allowedIds[0].trim()
      : ''
  if (typeof scope.selectedId === 'string' && scope.selectedId.trim().length > 0) {
    const selectedId = scope.selectedId.trim()
    if (!isAllowed(selectedId)) {
      return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
    }
    organizationId = selectedId
  } else if (scope.allowedIds === null && scope.filterIds === null) {
    organizationId = null
  } else if (soleFilterId.length > 0 && isAllowed(soleFilterId)) {
    organizationId = soleFilterId
  } else if (scope.filterIds === null && soleAllowedId.length > 0) {
    organizationId = soleAllowedId
  } else {
    return { ok: false, response: NextResponse.json({ error: 'Forbidden' }, { status: 403 }) }
  }

  const organizationIds = organizationId !== null
    ? [organizationId]
    : Array.isArray(scope.filterIds)
      ? scope.filterIds
      : null

  return {
    ok: true,
    organizationId,
    organizationIds,
    organizationScope: scope,
  }
}

async function ingestFailureResponse(err: unknown): Promise<Response> {
  if (err instanceof z.ZodError) {
    return NextResponse.json({ error: err.message, issues: err.issues }, { status: 422 })
  }
  if (isCrudHttpError(err)) return crudHttpErrorResponse(err)
  logger.error('ingest-inbound failed', { err })
  return NextResponse.json(
    { error: err instanceof Error ? err.message : '[internal] ingest-inbound failed' },
    { status: 500 },
  )
}

export async function POST(req: Request): Promise<Response> {
  // Fail-closed: invisible in production. Mirrors an unknown route (404) rather
  // than 403 so the surface leaks nothing when the flag is off.
  if (!isTestChannelSeedingEnabled()) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: z.infer<typeof bodySchema>
  try {
    body = bodySchema.parse(await readJsonSafe(req, null))
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Invalid request body' },
      { status: 422 },
    )
  }

  const tenantId = auth.tenantId as string
  const userId = auth.sub as string
  const container = await createRequestContainer()
  const resolvedScope = await resolveTestSeedOrganizationScope({ container, auth, request: req })
  if (!resolvedScope.ok) {
    return resolvedScope.response
  }
  const { organizationId, organizationIds, organizationScope } = resolvedScope
  const scopedAuth = withScopedAuthOrg(auth, organizationId)
  const captureScope = { tenantId, organizationId }

  if (
    (body.action === 'clear-capture' || body.action === 'list-capture')
    && body.systemRecipient
    && (
      !body.captureCorrelationToken
      || !isTestEmailCaptureAccessAuthorized(req.headers.get('x-om-test-email-capture-access-token'))
    )
  ) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  if (body.action === 'clear-capture') {
    await clearTestSeedCapturedMessages(captureScope, {
      systemRecipient: body.systemRecipient,
      captureCorrelationToken: body.captureCorrelationToken,
    })
    return NextResponse.json({ ok: true })
  }

  if (body.action === 'list-capture') {
    return NextResponse.json({
      items: (await listTestSeedCapturedMessages(captureScope, {
        systemRecipient: body.systemRecipient,
        captureCorrelationToken: body.captureCorrelationToken,
      })).map(({ captureCorrelationToken: _captureCorrelationToken, ...message }) => message),
    })
  }

  // Defensive: make sure the stub adapter is registered for this process even if
  // a worker-only node skipped module di registration.
  ensureTestSeedAdapterRegistered()

  if (body.action === 'inspect-message-links') {
    const em = (container.resolve('em') as EntityManager).fork()
    const links = await em.find(MessageChannelLink, {
      messageId: body.messageId,
      tenantId,
      organizationId,
    })
    const conversationIds = links
      .map((link) => link.externalConversationId)
      .filter((id): id is string => Boolean(id))
    const mappings = conversationIds.length
      ? await em.find(ChannelThreadMapping, {
          externalConversationId: { $in: conversationIds },
          tenantId,
          organizationId,
        })
      : []
    return NextResponse.json({
      links: links.map((link) => ({
        id: link.id,
        direction: link.direction,
        providerKey: link.providerKey,
        channelType: link.channelType,
        deliveryStatus: link.deliveryStatus,
        externalConversationId: link.externalConversationId,
      })),
      threadMappings: mappings.map((mapping) => ({
        id: mapping.id,
        messageThreadId: mapping.messageThreadId,
        channelId: mapping.channelId,
        externalConversationId: mapping.externalConversationId,
      })),
    })
  }

  if (body.action === 'seed-system-channel') {
    const rbac = container.resolve<
      Pick<RbacService, 'userHasAllFeatures'> & OAuthFeatureAccessRbacLike
    >('rbacService')
    const elevatedFeatures = [
      'communication_channels.connect_tenant_channel',
      'communication_channels.admin',
      'communication_channels.manage',
    ] as const
    let canSeedSystemChannel = false
    for (const feature of elevatedFeatures) {
      const granted = await rbac.userHasAllFeatures(userId, [feature], { tenantId, organizationId })
      if (!granted) continue
      if (
        organizationId !== null ||
        (await hasUnrestrictedOAuthFeatureAccess({
          rbac,
          userId,
          features: [feature],
          tenantId,
        }))
      ) {
        canSeedSystemChannel = true
        break
      }
    }
    if (!canSeedSystemChannel) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    const em = (container.resolve('em') as EntityManager).fork()
    const credentialsService = container.resolve<{
      save: (
        integrationId: string,
        credentials: Record<string, unknown>,
        scope: { organizationId: string; tenantId: string; userId?: string | null },
      ) => Promise<void>
    } | undefined>('integrationCredentialsService', { allowUnregistered: true })
    if (!credentialsService) {
      return NextResponse.json({ error: 'integration_credentials_unavailable' }, { status: 503 })
    }
    await credentialsService.save(
      `channel_${TEST_SEED_PROVIDER_KEY}`,
      { testSeed: true },
      { tenantId, organizationId: organizationId ?? tenantId, userId: null },
    )
    let channel = await findOneWithDecryption(
      em,
      CommunicationChannel,
      {
        providerKey: TEST_SEED_PROVIDER_KEY,
        channelType: 'email',
        tenantId,
        organizationId,
        userId: null,
        deletedAt: null,
      },
      undefined,
      { tenantId, organizationId },
    )
    if (!channel) {
      const stamp = Date.now()
      channel = em.create(CommunicationChannel, {
        providerKey: TEST_SEED_PROVIDER_KEY,
        channelType: 'email',
        displayName: body.displayName ?? `Test Seed System Email ${stamp}`,
        externalIdentifier: body.externalIdentifier ?? `system-${stamp}@test-seed.local`,
        userId: null,
        isPrimary: false,
        isActive: true,
        status: 'connected',
        tenantId,
        organizationId,
      })
      em.persist(channel)
      await em.flush()
    } else if (!channel.isActive || channel.status !== 'connected') {
      channel.isActive = true
      channel.status = 'connected'
      channel.lastError = null
      await em.flush()
    }

    return NextResponse.json({ channelId: channel.id }, { status: 201 })
  }

  if (body.action === 'queue-system-email') {
    const from = resolveDefaultEmailFromAddress()
    if (!from) {
      return NextResponse.json({ error: 'EMAIL_FROM_NOT_CONFIGURED' }, { status: 422 })
    }
    const payload = {
      to: body.to,
      subject: body.subject,
      text: body.text,
      from,
      fromIsInstanceDefault: true,
      tenantId,
      organizationId,
    }
    const deliveryId = await enqueueSystemEmailDelivery(container, payload, await prepareSystemEmailBody(payload))
    return NextResponse.json({ deliveryId }, { status: 201 })
  }

  if (body.action === 'inspect-system-email-delivery') {
    const em = (container.resolve('em') as EntityManager).fork()
    const delivery = await findOneWithDecryption(
      em,
      SystemEmailDelivery,
      { id: body.deliveryId, tenantId, ...(organizationId !== null ? { organizationId } : {}) },
      undefined,
      { tenantId, organizationId },
    )
    if (!delivery) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 })
    }
    return NextResponse.json({
      id: delivery.id,
      status: delivery.status,
      attempts: delivery.attempts,
      providerKey: delivery.providerKey ?? null,
      lastError: delivery.lastError ?? null,
      sentAt: delivery.sentAt?.toISOString() ?? null,
      hasContent: Boolean(
        delivery.recipient || delivery.subject || delivery.htmlBody || delivery.textBody || delivery.attachments,
      ),
    })
  }

  if (body.action === 'disconnect-channel') {
    const commandBus = container.resolve('commandBus') as CommandBus
    const { result } = await commandBus.execute<DisconnectChannelInput, DisconnectChannelResult>(
      COMMUNICATION_CHANNELS_DISCONNECT_CHANNEL_COMMAND_ID,
      {
        input: { channelId: body.channelId, userId, scope: { tenantId, organizationId } },
        ctx: {
          container,
          auth: scopedAuth as never,
          organizationScope,
          selectedOrganizationId: organizationId,
          organizationIds,
        },
      },
    )
    if (result.status !== 'disconnected') {
      return NextResponse.json(
        { error: '[internal] test-seed disconnect failed', detail: { status: result.status } },
        { status: 500 },
      )
    }
    return NextResponse.json({ channelId: result.channelId, status: result.status }, { status: 200 })
  }

  if (body.action === 'connect-channel') {
    if (body.shared) {
      const rbac = container.resolve<
        Pick<RbacService, 'userHasAllFeatures'> & OAuthFeatureAccessRbacLike
      >('rbacService')
      const canConnect = await rbac.userHasAllFeatures(userId, ['communication_channels.connect_tenant_channel'], {
        tenantId,
        organizationId,
      })
      if (!canConnect) return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
      if (
        organizationId === null &&
        !(await hasUnrestrictedOAuthFeatureAccess({
          rbac,
          userId,
          features: ['communication_channels.connect_tenant_channel'],
          tenantId,
        }))
      ) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
      }
    }
    const stamp = Date.now()
    const commandBus = container.resolve('commandBus') as CommandBus
    const isChatFlavor = body.providerFlavor === 'chat'
    // A chat channel is deliberately connected WITHOUT an email-ish credential
    // key, so `connect-credential-channel` derives no `externalIdentifier` and
    // the row is shaped exactly like a real Discord channel (identifier NULL —
    // the condition #4977 describes). Inventing one here would recreate the
    // fixture dishonesty that hid #4975.
    const credentials = isChatFlavor
      ? { handle: body.externalIdentifier ?? `test-seed-chat-${stamp}` }
      : {
          username: body.externalIdentifier ?? `test-seed-${stamp}@test-seed.local`,
          fromAddress: body.externalIdentifier ?? `test-seed-${stamp}@test-seed.local`,
        }
    const input: ConnectCredentialChannelInput = {
      providerKey: isChatFlavor ? TEST_SEED_CHAT_PROVIDER_KEY : TEST_SEED_PROVIDER_KEY,
      displayName:
        body.displayName ?? `Test Seed ${isChatFlavor ? 'Chat ' : ''}Channel ${stamp}`,
      credentials,
      userId: body.shared ? null : userId,
      scope: { tenantId, organizationId },
    }
    const { result } = await commandBus.execute<
      ConnectCredentialChannelInput,
      ConnectCredentialChannelResult
    >(COMMUNICATION_CHANNELS_CONNECT_CREDENTIAL_CHANNEL_COMMAND_ID, {
      input,
      ctx: {
        container,
        auth: scopedAuth as never,
        organizationScope,
        selectedOrganizationId: organizationId,
        organizationIds,
      },
    })
    if (result.status !== 'connected') {
      return NextResponse.json(
        { error: '[internal] test-seed connect failed', detail: result },
        { status: 500 },
      )
    }
    if (body.labelAsProviderKey && body.labelAsProviderKey !== input.providerKey) {
      const seedEm = (container.resolve('em') as EntityManager).fork()
      const connected = await findOneWithDecryption(
        seedEm,
        CommunicationChannel,
        { id: result.channelId, tenantId, organizationId },
        undefined,
        { tenantId, organizationId },
      )
      if (!connected) {
        return NextResponse.json(
          { error: '[internal] test-seed could not reload the channel it just connected' },
          { status: 500 },
        )
      }
      connected.providerKey = body.labelAsProviderKey
      await seedEm.flush()
    }
    return NextResponse.json(
      {
        channelId: result.channelId,
        externalIdentifier: result.externalIdentifier,
        providerKey: body.labelAsProviderKey ?? input.providerKey,
      },
      { status: 201 },
    )
  }

  // action === 'ingest-inbound' | 'emit-inbound' | 'purge-inbound' — all address an existing channel.
  const em = (container.resolve('em') as EntityManager).fork()
  // Only the `emit-inbound` branch stamps a caller-chosen provider key onto the
  // rows it seeds; `ingest-inbound` takes the channel's own (see below).
  const providerKey =
    body.action === 'emit-inbound' ? body.providerKey ?? TEST_SEED_PROVIDER_KEY : TEST_SEED_PROVIDER_KEY

  // `channelId` is caller-supplied, so confirm it names a channel this tenant/org
  // actually owns before seeding rows that reference it. Mirrors the ownership
  // lookup every other per-channel route performs (see channels/[id]/test-send).
  const ownedChannel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    {
      id: body.channelId,
      tenantId,
      organizationId,
      deletedAt: null,
    },
    undefined,
    { tenantId, organizationId },
  )
  if (!ownedChannel) {
    return NextResponse.json({ error: 'Channel not found' }, { status: 404 })
  }

  // Tenant/org scope alone does not authorize: `connect_user_channel` is granted
  // broadly, so a same-tenant caller could otherwise seed against a colleague's
  // personal mailbox. Enforce the module's owner-only contract — personal
  // channels are owner-restricted, shared channels need `manage`.
  let userFeatures: string[] = []
  let rbacForChannel: RbacServiceLike | null = null
  try {
    rbacForChannel = container.resolve('rbacService') as RbacServiceLike
    const acl = await rbacForChannel.loadAcl(userId, { tenantId, organizationId })
    userFeatures = acl?.isSuperAdmin ? ['*'] : Array.isArray(acl?.features) ? acl.features : []
  } catch {
    userFeatures = []
  }
  try {
    assertCanManageChannel(
      { userId: ownedChannel.userId },
      userId,
      userFeatures,
      'communication_channels.manage',
    )
  } catch (err) {
    if (err instanceof ChannelAccessDeniedError) {
      return NextResponse.json({ error: 'Channel not found' }, { status: 404 })
    }
    const status = (err as { statusCode?: number }).statusCode ?? 403
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Access denied' },
      { status },
    )
  }
  if (
    ownedChannel.userId == null &&
    (ownedChannel.organizationId ?? null) === null &&
    !(await hasUnrestrictedOAuthFeatureAccess({
      rbac: rbacForChannel,
      userId,
      features: ['communication_channels.manage'],
      tenantId,
    }))
  ) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  if (body.action === 'purge-inbound') {
    const rowScope = { tenantId, organizationId }
    // Only rows hanging off a test-prefixed conversation are purgeable, so a
    // caller cannot use this action to hard-delete real channel traffic.
    const seededConversation = await findOneWithDecryption(
      em,
      ExternalConversation,
      {
        id: body.conversationId,
        channelId: body.channelId,
        externalConversationId: { $like: `${TEST_SEED_CONVERSATION_PREFIX}%` },
        ...rowScope,
      },
      undefined,
      rowScope,
    )
    if (!seededConversation) {
      return NextResponse.json({ error: 'seeded inbound conversation not found' }, { status: 404 })
    }
    await em.nativeDelete(ChannelThreadMapping, {
      externalConversationId: body.conversationId,
      channelId: body.channelId,
      ...rowScope,
    })
    await em.nativeDelete(MessageChannelLink, {
      id: body.channelLinkId,
      externalConversationId: body.conversationId,
      ...rowScope,
    })
    await em.nativeDelete(ExternalMessage, {
      conversationId: body.conversationId,
      channelId: body.channelId,
      ...rowScope,
    })
    await em.nativeDelete(ExternalConversation, {
      id: body.conversationId,
      channelId: body.channelId,
      ...rowScope,
    })
    await deleteTestSeedPlatformMessage(em, {
      messageId: body.messageId,
      channelId: body.channelId,
      conversationId: body.conversationId,
      ...rowScope,
    })
    return NextResponse.json({ ok: true })
  }

  if (body.action === 'ingest-inbound') {
    // Everything below this point is the real path: the adapter normalizes the
    // frame and `ingest_inbound_message` composes the platform message through
    // `messages.messages.compose`. Nothing is short-circuited, so a hub contract
    // the provider cannot satisfy surfaces here as a failure instead of hiding
    // behind seeded rows (#4975).
    // The channel's own provider key, never a hardcoded one: ingest does not
    // check that `providerKey` matches the channel it names, so passing a
    // different one would silently stamp the wrong provider onto the link.
    const channelProviderKey = ownedChannel.providerKey
    if (
      channelProviderKey !== TEST_SEED_CHAT_PROVIDER_KEY
      && channelProviderKey !== TEST_SEED_PROVIDER_KEY
    ) {
      return NextResponse.json(
        {
          error:
            'ingest-inbound requires a channel connected through the test-seed stub; ' +
            `channel ${body.channelId} is '${channelProviderKey}'`,
        },
        { status: 422 },
      )
    }

    const commandBus = container.resolve('commandBus') as CommandBus
    const adapterRegistry = container.resolve('channelAdapterRegistry') as {
      get: (key: string) => { normalizeInbound: (raw: unknown) => Promise<unknown> } | undefined
    }
    const adapter = adapterRegistry.get(channelProviderKey)
    if (!adapter) {
      return NextResponse.json(
        { error: '[internal] test-seed chat adapter is not registered' },
        { status: 500 },
      )
    }

    let normalized: unknown
    try {
      normalized = await adapter.normalizeInbound({
        raw: {
          externalMessageId: body.externalMessageId,
          externalConversationId: body.externalConversationId,
          senderIdentifier: body.senderIdentifier,
          senderDisplayName: body.senderDisplayName,
          ...(body.subject !== undefined ? { subject: body.subject } : {}),
          body: body.body ?? '',
          ...(body.html !== undefined ? { html: body.html } : {}),
        },
        eventType: 'message',
        metadata: {},
      })
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : '[internal] adapter rejected the inbound frame' },
        { status: 422 },
      )
    }

    const ingestInput = {
      channelId: body.channelId,
      providerKey: channelProviderKey,
      channelType: ownedChannel.channelType,
      scope: { tenantId, organizationId },
      message: normalized,
    } as IngestInboundMessageInput

    let result: IngestInboundMessageResult
    try {
      const execution = await commandBus.execute<
        IngestInboundMessageInput,
        IngestInboundMessageResult
      >(COMMUNICATION_CHANNELS_INGEST_INBOUND_COMMAND_ID, {
        input: ingestInput,
        ctx: {
          container,
          auth: scopedAuth as never,
          organizationScope,
          selectedOrganizationId: organizationId,
          organizationIds,
        },
      })
      result = execution.result
    } catch (err) {
      const interceptorRejection = getCommandInterceptorHttpRejection(err)
      if (interceptorRejection) {
        return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
      }
      return ingestFailureResponse(err)
    }

    return NextResponse.json(
      {
        status: result.status,
        messageId: result.messageId ?? null,
        conversationId: result.externalConversationId ?? null,
        channelLinkId: result.channelLinkId ?? null,
        channelType: ownedChannel.channelType,
      },
      { status: result.status === 'skipped' ? 200 : 201 },
    )
  }

  // A MessageChannelLink requires a non-null external_conversation_id (FK) and
  // message_id. Create a synthetic conversation + (optionally threaded) message
  // so the link is shaped like a real inbound row the subscriber can consume.
  const conversation = em.create(ExternalConversation, {
    channelId: body.channelId,
    externalConversationId: `${TEST_SEED_CONVERSATION_PREFIX}${Date.now()}:${Math.random().toString(16).slice(2, 8)}`,
    subject: body.subject ?? null,
    tenantId,
    organizationId,
    lastMessageAt: new Date(),
  })
  em.persist(conversation)
  await em.flush()

  // Mirror `ingest-inbound-message` (#13873): inbound channel messages carry a
  // technical system sender (never the human mailbox owner) and route a
  // personal mailbox's owner via `message_recipients` so detail reads and
  // channel/reaction enrichers authorize through recipient participation.
  const messageId = await createTestSeedPlatformMessage(em, {
    providerKey,
    threadId: body.messageThreadId,
    senderUserId: COMMUNICATION_CHANNELS_SYSTEM_USER_ID,
    recipientUserId: ownedChannel.userId ?? null,
    subject: body.subject,
    bodyText: body.bodyText,
    channelId: body.channelId,
    tenantId,
    organizationId,
  })
  if (!messageId) {
    return NextResponse.json({ error: '[internal] failed to seed message row' }, { status: 500 })
  }

  const link = em.create(MessageChannelLink, {
    messageId,
    externalConversationId: conversation.id,
    providerKey,
    channelType: ownedChannel.channelType,
    direction: 'inbound',
    deliveryStatus: 'delivered',
    channelPayload: {
      ...(body.from !== undefined ? { from: body.from } : {}),
      ...(body.to !== undefined ? { to: body.to } : {}),
      ...(body.cc !== undefined ? { cc: body.cc } : {}),
      ...(body.subject !== undefined ? { subject: body.subject } : {}),
      ...(body.bodyText !== undefined ? { text: body.bodyText } : {}),
      ...(body.inReplyTo !== undefined ? { inReplyTo: body.inReplyTo } : {}),
      ...(body.references !== undefined ? { references: body.references } : {}),
    },
    channelContentType: 'text/plain',
    channelMetadata: {
      ...(body.messageId !== undefined ? { messageId: body.messageId } : {}),
    },
    tenantId,
    organizationId,
  })
  em.persist(link)
  await em.flush()

  // Optionally mirror `ingest-inbound-message`: a real inbound message always
  // lands a ChannelThreadMapping that the reaction + thread-assign routes use to
  // resolve the owning channel. Seeded inbound messages skip it by default; opt
  // in for tests that exercise those routes. Keyed by `messageThreadId ?? messageId`
  // to match how those commands resolve the mapping (`message.threadId ?? message.id`).
  if (body.createThreadMapping) {
    const mapping = em.create(ChannelThreadMapping, {
      externalConversationId: conversation.id,
      messageThreadId: body.messageThreadId ?? messageId,
      channelId: body.channelId,
      providerKey,
      externalThreadRef: conversation.externalConversationId,
      tenantId,
      organizationId,
    })
    em.persist(mapping)
    await em.flush()
  }

  // Emit the hub event through the real event bus so the persistent customers
  // link-channel-message-received subscriber is enqueued to the `events` queue.
  await emitCommunicationChannelsEvent(
    'communication_channels.message.received',
    {
      channelLinkId: link.id,
      channelId: body.channelId,
      providerKey,
      direction: 'inbound',
      tenantId,
      organizationId,
    },
    { persistent: true },
  )

  return NextResponse.json(
    { channelLinkId: link.id, messageId, conversationId: conversation.id },
    { status: 201 },
  )
}

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    POST: {
      summary:
        'Test-only: seed a connected channel, ingest a real inbound message, emit a seeded inbound link, purge one, or queue and inspect a system email delivery (env-gated)',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 200, description: 'Capture/inspection/disconnect/purge completed or ingest skipped' },
        { status: 201, description: 'Channel seeded / inbound message emitted / delivery queued' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Organization access denied or forbidden' },
        {
          status: 404,
          description:
            'Test channel seeding disabled (production default), or the requested channel does not belong to the caller',
        },
        { status: 422, description: 'Invalid request body or unavailable organization selection' },
        { status: 500, description: 'Seed failed' },
        { status: 503, description: 'Integration credentials service unavailable' },
      ],
    },
  },
}

export default POST
