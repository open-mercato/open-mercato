import { expect, type APIRequestContext } from '@playwright/test';
import { apiRequest } from './api';
import { expectId, readJsonSafe } from './generalFixtures';

/**
 * Communication-channels integration fixtures.
 *
 * These drive the TEST-ONLY seed endpoint `POST /api/communication_channels/test-seed`,
 * which is gated by `OM_ENABLE_TEST_CHANNEL_SEEDING` (inert/404 in production). Use
 * {@link isChannelSeedingAvailable} to skip tests when the gate is off rather than
 * failing them.
 */

export type SeedAddressField =
  | string
  | { address: string; name?: string }
  | Array<string | { address: string; name?: string }>;

/**
 * Version 1 of the attachment digest the test-seed adapter records for every
 * attachment whose bytes it holds (read by the hub, or a `data:` URL). A later
 * shape gets a new `version`.
 */
export type CapturedTestSeedAttachmentDigest = {
  version: 1;
  fileName: string;
  mimeType: string;
  fileSize: number;
  sha256: string;
};

export type CapturedTestSeedEmail = {
  capturedAt: string;
  externalMessageId: string;
  conversationId?: string;
  content: {
    text?: string;
    html?: string;
    bodyFormat?: 'text' | 'markdown' | 'html';
    /** The attachments handed to the adapter, recorded as before. Files the hub read from the attachments module carry bytes and no URL, so they appear only in `attachmentDigests`. */
    attachments?: Array<{ url: string; mimeType: string; fileName: string; fileSize?: number; inline?: boolean }>;
    attachmentDigests?: CapturedTestSeedAttachmentDigest[];
    raw?: Record<string, unknown>;
  };
  credentials: Record<string, unknown>;
  scope: {
    tenantId: string;
    organizationId: string;
  };
  metadata?: Record<string, unknown>;
};

const TEST_SEED_PATH = '/api/communication_channels/test-seed';

function resolveSystemCaptureCredentials(): {
  accessToken: string;
  captureCorrelationToken: string;
} {
  const accessToken = process.env.OM_TEST_EMAIL_CAPTURE_ACCESS_TOKEN?.trim();
  const captureCorrelationToken = process.env.OM_TEST_EMAIL_CAPTURE_CORRELATION_TOKEN?.trim();
  if (!accessToken || !captureCorrelationToken) {
    throw new Error('[internal] System email capture credentials are not configured by the integration harness');
  }
  return { accessToken, captureCorrelationToken };
}

/**
 * Probe whether the env-gated test-seed endpoint is enabled in the target app.
 * Returns false when the route answers 404 (flag off) so callers can `test.skip`.
 * The caller's token must hold `communication_channels.connect_user_channel`.
 */
export async function isChannelSeedingAvailable(
  request: APIRequestContext,
  token: string,
): Promise<boolean> {
  // A malformed body returns 422 when the gate is ON and 404 when it is OFF.
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: { action: '__probe__' },
  });
  return response.status() !== 404;
}

/**
 * Seed a connected, network-free `__test_seed__` channel owned by the caller.
 * Returns the new channel id. Tear down with {@link deleteChannelIfExists}.
 */
export async function seedConnectedChannel(
  request: APIRequestContext,
  token: string,
  input: {
    displayName?: string;
    externalIdentifier?: string;
    /**
     * `chat` connects the non-email stub instead: a channel whose senders carry
     * an opaque handle and no address, and whose `externalIdentifier` is NULL —
     * the shape a real Discord/Slack channel has. Use it for anything asserting
     * the hub's sender-identity contract (#4975); the default `email` flavor
     * cannot prove it, because it can only ever supply email-shaped data.
     */
    providerFlavor?: 'email' | 'chat';
    /**
     * Connect a tenant-wide shared channel (`user_id = NULL`) instead of a personal
     * mailbox owned by the caller. Inbound messages on a shared channel have no
     * default assignee, so the conversation is genuinely unassigned and no
     * `message_recipients` row is written — the shape #6106's inbox list targets.
     * A personal channel routes every inbound message to its owner.
     */
    shared?: boolean;
    /**
     * Relabel the connected stub channel's `provider_key`. Provider packages own
     * routes that filter on their own key, and a real channel for those providers
     * cannot be connected in CI (the Discord adapter validates its bot token
     * against the live API), so without this a provider-scoped listing can only
     * be asserted against an empty result — the assertion that stayed green
     * through #5602.
     *
     * The row is relabelled, nothing is registered: do not drive an outbound send
     * through a relabelled channel, because delivery would resolve the real
     * provider's adapter.
     */
    labelAsProviderKey?: string;
  } = {},
): Promise<string> {
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: { action: 'connect-channel', ...input },
  });
  expect(
    response.status(),
    'POST /api/communication_channels/test-seed (connect-channel) should return 201',
  ).toBe(201);
  const body = await readJsonSafe<{ channelId?: string }>(response);
  return expectId(body?.channelId, 'connect-channel response should include channelId');
}

/**
 * Disconnect a channel the caller owns through the real disconnect command. The
 * row stays listed with `status: 'disconnected'` (a UI disconnect deletes it).
 */
export async function disconnectSeededChannel(
  request: APIRequestContext,
  token: string,
  channelId: string,
): Promise<void> {
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: { action: 'disconnect-channel', channelId },
  });
  expect(
    response.status(),
    'POST /api/communication_channels/test-seed (disconnect-channel) should return 200',
  ).toBe(200);
}

export async function seedSystemEmailChannel(
  request: APIRequestContext,
  token: string,
  input: { displayName?: string; externalIdentifier?: string } = {},
): Promise<string> {
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: { action: 'seed-system-channel', ...input },
  });
  expect(
    response.status(),
    'POST /api/communication_channels/test-seed (seed-system-channel) should return 201',
  ).toBe(201);
  const body = await readJsonSafe<{ channelId?: string }>(response);
  return expectId(body?.channelId, 'seed-system-channel response should include channelId');
}

export async function clearCapturedSystemEmails(
  request: APIRequestContext,
  token: string,
  options: { systemRecipient?: string } = {},
): Promise<void> {
  const captureCredentials = options.systemRecipient ? resolveSystemCaptureCredentials() : null;
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: {
      action: 'clear-capture',
      ...options,
      ...(captureCredentials
        ? { captureCorrelationToken: captureCredentials.captureCorrelationToken }
        : {}),
    },
    headers: captureCredentials
      ? { 'x-om-test-email-capture-access-token': captureCredentials.accessToken }
      : undefined,
  });
  expect(response.ok(), 'POST /api/communication_channels/test-seed (clear-capture) should succeed').toBeTruthy();
}

export async function listCapturedSystemEmails(
  request: APIRequestContext,
  token: string,
  options: { systemRecipient?: string } = {},
): Promise<CapturedTestSeedEmail[]> {
  const captureCredentials = options.systemRecipient ? resolveSystemCaptureCredentials() : null;
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: {
      action: 'list-capture',
      ...options,
      ...(captureCredentials
        ? { captureCorrelationToken: captureCredentials.captureCorrelationToken }
        : {}),
    },
    headers: captureCredentials
      ? { 'x-om-test-email-capture-access-token': captureCredentials.accessToken }
      : undefined,
  });
  expect(response.ok(), 'POST /api/communication_channels/test-seed (list-capture) should succeed').toBeTruthy();
  const body = await readJsonSafe<{ items?: CapturedTestSeedEmail[] }>(response);
  return Array.isArray(body?.items) ? body.items : [];
}

export async function waitForCapturedSystemEmail(
  request: APIRequestContext,
  token: string,
  predicate: (email: CapturedTestSeedEmail) => boolean,
  options: {
    timeoutMs?: number;
    intervalMs?: number;
    description?: string;
    systemRecipient?: string;
  } = {},
): Promise<CapturedTestSeedEmail> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const intervalMs = options.intervalMs ?? 1_000;
  const deadline = Date.now() + timeoutMs;
  let lastItems: CapturedTestSeedEmail[] = [];
  while (Date.now() < deadline) {
    lastItems = await listCapturedSystemEmails(request, token, {
      systemRecipient: options.systemRecipient,
    });
    const found = lastItems.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  const summary = lastItems.map((item) => ({
    to: item.metadata?.to,
    from: item.metadata?.from,
    subject: item.metadata?.subject,
    scope: item.scope,
    bodyFormat: item.content?.bodyFormat,
  }));
  throw new Error(
    `Timed out waiting for captured system email${options.description ? `: ${options.description}` : ''}. Captured ${lastItems.length} message(s): ${JSON.stringify(summary)}`,
  );
}

/**
 * Seed an inbound `MessageChannelLink` for `channelId` and emit
 * `communication_channels.message.received` through the real event bus. The
 * persistent customers link-channel-message-received subscriber is enqueued to
 * the `events` queue — drain it with `drainIntegrationQueue('events')`.
 *
 * Returns the created link + message ids (the message id is the platform
 * `messages.message` id, usable as `messageThreadId` to thread a follow-up).
 *
 * Pass `createThreadMapping: true` to also seed a `ChannelThreadMapping` for the
 * thread — required before exercising the reaction (`/messages/[id]/reactions`)
 * and thread-assign (`/threads/[id]/assign`) routes, which resolve the owning
 * channel through that mapping.
 */
export async function seedInboundMessage(
  request: APIRequestContext,
  token: string,
  input: {
    channelId: string;
    from?: SeedAddressField;
    to?: SeedAddressField;
    cc?: SeedAddressField;
    subject?: string;
    bodyText?: string;
    messageId?: string;
    inReplyTo?: string;
    references?: string[];
    messageThreadId?: string;
    providerKey?: string;
    createThreadMapping?: boolean;
  },
): Promise<{ channelLinkId: string; messageId: string; conversationId: string }> {
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: { action: 'emit-inbound', ...input },
  });
  expect(
    response.status(),
    'POST /api/communication_channels/test-seed (emit-inbound) should return 201',
  ).toBe(201);
  const body = await readJsonSafe<{
    channelLinkId?: string;
    messageId?: string;
    conversationId?: string;
  }>(response);
  return {
    channelLinkId: expectId(body?.channelLinkId, 'emit-inbound response should include channelLinkId'),
    messageId: expectId(body?.messageId, 'emit-inbound response should include messageId'),
    conversationId: expectId(
      body?.conversationId,
      'emit-inbound response should include conversationId',
    ),
  };
}

/**
 * Best-effort hard delete of the rows one seeded or test-ingested inbound message
 * created (thread mapping, channel link, external message, conversation and
 * platform message). Run it before
 * {@link deleteChannelIfExists}: the purge is authorized against the live channel,
 * and disconnecting a channel deliberately retains its conversations and messages.
 * Safe to call with null ids in `finally`.
 */
export async function purgeSeededInboundMessage(
  request: APIRequestContext,
  token: string | null,
  channelId: string | null,
  seeded: { channelLinkId: string; messageId: string; conversationId: string } | null,
  options: { verify?: boolean } = {},
): Promise<void> {
  if (!token || !channelId || !seeded) return;
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: { action: 'purge-inbound', channelId, ...seeded },
  }).catch(() => undefined);
  if (options.verify) expect.soft(response?.status(), `purge inbound message ${seeded.messageId}`).toBe(200);
}

/**
 * Ingest an inbound chat message through the REAL `ingest_inbound_message`
 * command: the stub adapter normalizes the frame and the hub composes the
 * platform message via `messages.messages.compose`.
 *
 * Unlike {@link seedInboundMessage}, nothing here is short-circuited — no row is
 * inserted behind the compose path — so a hub contract the provider cannot
 * satisfy fails the test instead of hiding behind seeded data. That bypass is
 * exactly why CI was green while every real inbound Discord message was rejected
 * (#4975).
 *
 * The sender is identified only by `senderIdentifier` (a Discord snowflake, a
 * Slack member id, …). There is deliberately no way to pass an address.
 */
export async function ingestInboundChatMessage(
  request: APIRequestContext,
  token: string,
  input: {
    channelId: string;
    senderIdentifier: string;
    senderDisplayName?: string;
    body?: string;
    externalMessageId: string;
    externalConversationId: string;
  },
): Promise<{
  status: string;
  messageId: string | null;
  conversationId: string | null;
  channelLinkId: string | null;
  channelType: string | null;
}> {
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: { action: 'ingest-inbound', ...input },
  });
  expect(
    response.status(),
    'POST /api/communication_channels/test-seed (ingest-inbound) should return 201 — ' +
      'a non-201 here means the hub rejected a sender with no email address',
  ).toBe(201);
  const body = await readJsonSafe<{
    status?: string;
    messageId?: string | null;
    conversationId?: string | null;
    channelLinkId?: string | null;
    channelType?: string | null;
  }>(response);
  return {
    status: body?.status ?? 'unknown',
    messageId: body?.messageId ?? null,
    conversationId: body?.conversationId ?? null,
    channelLinkId: body?.channelLinkId ?? null,
    channelType: body?.channelType ?? null,
  };
}

/**
 * Ingest an inbound email through the real `ingest_inbound_message` command on a
 * channel connected with the default `email` flavor. The stub adapter turns the
 * frame into an email-shaped inbound message whose sender is `senderAddress`, so
 * the hub derives `externalEmail` from it and composes the platform message via
 * `messages.messages.compose` exactly as a real IMAP/Gmail/Graph adapter would.
 *
 * Use this — not {@link seedInboundMessage}, which bypasses compose — for any
 * assertion about what the hub does with an inbound email after ingest (for
 * example that it is not echoed back to its sender, #6089). Prefix the supplied
 * external conversation id with `inbound-seed:` when the test will use
 * {@link purgeSeededInboundMessage} for teardown.
 */
export async function ingestInboundEmailMessage(
  request: APIRequestContext,
  token: string,
  input: {
    channelId: string;
    senderAddress: string;
    senderDisplayName?: string;
    subject?: string;
    body?: string;
    html?: string;
    externalMessageId: string;
    externalConversationId: string;
  },
): Promise<{
  status: string;
  messageId: string | null;
  conversationId: string | null;
  channelLinkId: string | null;
  channelType: string | null;
}> {
  const { senderAddress, ...rest } = input;
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: { action: 'ingest-inbound', senderIdentifier: senderAddress, ...rest },
  });
  const body = await readJsonSafe<{
    status?: string;
    messageId?: string | null;
    conversationId?: string | null;
    channelLinkId?: string | null;
    channelType?: string | null;
  }>(response);
  expect(
    response.status(),
    'POST /api/communication_channels/test-seed (ingest-inbound, email) should report successful ingest',
  ).toBe(body?.status === 'skipped' ? 200 : 201);
  return {
    status: body?.status ?? 'unknown',
    messageId: body?.messageId ?? null,
    conversationId: body?.conversationId ?? null,
    channelLinkId: body?.channelLinkId ?? null,
    channelType: body?.channelType ?? null,
  };
}

export type InspectedMessageLinks = {
  links: Array<{
    id: string;
    direction: string;
    providerKey: string;
    channelType: string;
    deliveryStatus: string;
    externalConversationId: string | null;
  }>;
  threadMappings: Array<{
    id: string;
    messageThreadId: string;
    channelId: string;
    externalConversationId: string;
  }>;
};

/**
 * Report the `MessageChannelLink` rows and `ChannelThreadMapping` rows a
 * platform message carries. No product API exposes them, so this is the only way
 * to assert that a send really was routed through the hub rather than the
 * platform sender.
 */
export async function inspectMessageChannelLinks(
  request: APIRequestContext,
  token: string,
  messageId: string,
): Promise<InspectedMessageLinks> {
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: { action: 'inspect-message-links', messageId },
  });
  expect(
    response.status(),
    'POST /api/communication_channels/test-seed (inspect-message-links) should return 200',
  ).toBe(200);
  const body = await readJsonSafe<InspectedMessageLinks>(response);
  return {
    links: Array.isArray(body?.links) ? body.links : [],
    threadMappings: Array.isArray(body?.threadMappings) ? body.threadMappings : [],
  };
}

/**
 * Delete a seeded personal or shared channel through its corresponding DELETE route.
 * Safe to call with a null id in `finally`.
 */
export async function deleteChannelIfExists(
  request: APIRequestContext,
  token: string | null,
  channelId: string | null,
  options: { shared?: boolean; verify?: boolean } = {},
): Promise<void> {
  if (!token || !channelId) return;
  const path = options.shared ? '/api/communication_channels/admin/channels' : '/api/communication_channels/channels';
  const response = await apiRequest(
    request,
    'DELETE',
    `${path}/${encodeURIComponent(channelId)}`,
    { token },
  ).catch(() => undefined);
  if (options.verify) expect.soft(response?.status(), `delete channel ${channelId}`).toBe(204);
}

export type SystemEmailDeliveryState = {
  id: string;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  providerKey: string | null;
  lastError: string | null;
  sentAt: string | null;
  hasContent: boolean;
};

/**
 * Queue a system email through the queued delivery path (`OM_SYSTEM_EMAIL_DELIVERY=queued`) for the
 * caller's tenant and return the delivery row id. Put a test-seed failure marker
 * (`[test-seed:fail-transient-once]`, `[test-seed:fail-permanent]`) in `subject` to drive retries.
 */
export async function queueSystemEmail(
  request: APIRequestContext,
  token: string,
  input: { to: string; subject: string; text: string },
): Promise<string> {
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: { action: 'queue-system-email', ...input },
  });
  expect(
    response.status(),
    'POST /api/communication_channels/test-seed (queue-system-email) should return 201',
  ).toBe(201);
  const body = await readJsonSafe<{ deliveryId?: string }>(response);
  return expectId(body?.deliveryId, 'queue-system-email response should include deliveryId');
}

export async function inspectSystemEmailDelivery(
  request: APIRequestContext,
  token: string,
  deliveryId: string,
): Promise<SystemEmailDeliveryState> {
  const response = await apiRequest(request, 'POST', TEST_SEED_PATH, {
    token,
    data: { action: 'inspect-system-email-delivery', deliveryId },
  });
  expect(
    response.status(),
    'POST /api/communication_channels/test-seed (inspect-system-email-delivery) should return 200',
  ).toBe(200);
  const body = await readJsonSafe<SystemEmailDeliveryState>(response);
  if (!body) throw new Error('[internal] inspect-system-email-delivery returned no body');
  return body;
}

export async function waitForSystemEmailDeliveryStatus(
  request: APIRequestContext,
  token: string,
  deliveryId: string,
  status: SystemEmailDeliveryState['status'],
  options: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<SystemEmailDeliveryState> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const intervalMs = options.intervalMs ?? 500;
  const deadline = Date.now() + timeoutMs;
  let last = await inspectSystemEmailDelivery(request, token, deliveryId);
  while (last.status !== status && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    last = await inspectSystemEmailDelivery(request, token, deliveryId);
  }
  if (last.status !== status) {
    throw new Error(
      `Timed out waiting for system email delivery ${deliveryId} to reach '${status}'. Last state: ${JSON.stringify(last)}`,
    );
  }
  return last;
}

export async function listInboxSubjects(request: APIRequestContext, token: string): Promise<string[]> {
  const response = await apiRequest(request, 'GET', '/api/messages?folder=inbox&pageSize=50', { token })
  const body = (await response.json()) as { items?: Array<{ subject?: string }> }
  return (body.items ?? []).map((message) => message.subject ?? '')
}
