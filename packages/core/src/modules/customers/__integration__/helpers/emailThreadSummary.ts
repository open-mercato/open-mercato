import { createHash } from 'node:crypto'
import { expect, test, type APIRequestContext, type APIResponse } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { SELECTED_ORGANIZATION_COOKIE, SELECTED_TENANT_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import {
  apiRequest,
  retryApiKeyVerification,
  withCredentialIsolatedRequest,
} from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import { deleteUserIfExists } from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteChannelIfExists,
  purgeSeededInboundMessage,
  seedConnectedChannel,
  seedInboundMessage,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/modules/messages/__integration__/scheduledSendFixtures'
import type { ScopedActor } from '@open-mercato/core/helpers/integration/scopedActorFixtures'
import {
  deleteFakeLlmUsageInDb,
  startFakeLlmServer,
  withFakeLlmEnvironment,
  type FakeLlmServer,
  type RecordedLlmRequest,
} from '@open-mercato/ai-assistant/modules/ai_assistant/__integration__/helpers/fakeLlmServer'
import type { EmailThreadSummaryCreateResult } from '@open-mercato/core/modules/customers/commands/emailThreadSummaries'
import type { EmailThreadSummaryCreateCommandInput } from '@open-mercato/core/modules/customers/data/validators'
import type { EmailThreadMessageReader } from '@open-mercato/core/modules/customers/lib/personEmailThreads'
import { waitForEmailQueuesToSettle } from './emailQueueSettle'
import {
  INBOUND_APP_ROOT,
  createPersonWithEmail,
  drainEventsQueue,
  type EmailInteraction,
} from './inboundEmail'

/**
 * Shared fixtures of the TC-CRM-EMAIL-SUM-* specs.
 *
 * Calls that may generate a summary run the route in-process, so the model
 * provider can be pointed at the fake OpenAI-compatible server:
 * `withFakeLlmEnvironment` only changes the environment of the test process,
 * and it removes every real provider key for the duration of each call.
 * `postSummaryOverHttp` goes through the app server's API dispatcher and is
 * meant for refusals that answer before any model call.
 */

export const SUMMARIZE_FEATURE = 'customers.email.summarize'
export const SUMMARY_AGENT_ID = 'customers.email_thread_summarizer'
export const SEEDING_SKIP_REASON =
  'OM_ENABLE_TEST_CHANNEL_SEEDING is not enabled in this environment; cannot seed an email thread.'
export const MAILBOX_OWNER_FEATURES = [
  'customers.people.view',
  'customers.people.manage',
  'customers.interactions.view',
  'customers.interactions.manage',
  'customers.email.compose',
  'communication_channels.connect_user_channel',
]

const INTERACTIONS_PATH = '/api/customers/interactions'
const PEOPLE_PATH = '/api/customers/people'
const OUTBOUND_QUEUE = 'communication-channels-outbound'
const EVENTS_QUEUE = 'events'
const INTERACTION_ENTITY_ID = 'customers:customer_interaction'
const FAKE_SENTIMENT = 'neutral'

type SummaryRouteModule = typeof import('@open-mercato/core/modules/customers/api/interactions/[id]/thread-summary/route')

type SummaryRuntime = {
  route: SummaryRouteModule
  di: typeof import('@open-mercato/shared/lib/di/container')
  softResolve: typeof import('@open-mercato/shared/lib/di/tryResolve')
  auth: typeof import('@open-mercato/shared/lib/auth/server')
  access: typeof import('@open-mercato/shared/lib/access/route')
  shares: typeof import('@open-mercato/core/modules/customers/lib/conversationShares')
  threads: typeof import('@open-mercato/core/modules/customers/lib/personEmailThreads')
  summary: typeof import('@open-mercato/core/modules/customers/lib/emailThreadSummary')
  store: typeof import('@open-mercato/core/modules/customers/lib/emailThreadSummaryStore')
  commands: typeof import('@open-mercato/core/modules/customers/commands/emailThreadSummaries')
}

export type SummarySentiment = 'positive' | 'neutral' | 'negative'

export type SummaryCredential =
  | { kind: 'session-cookie'; token: string }
  | { kind: 'session-bearer'; token: string }

export type SummaryScopeSelection = { selectedOrganizationId?: string; selectedTenantId?: string }

export type HttpSummaryCaller =
  | { kind: 'session'; token: string; selectedOrganizationId?: string }
  | { kind: 'api-key'; secret: string }
  | { kind: 'anonymous' }

export type SummaryBody = {
  ok?: boolean
  summary?: string
  sentiment?: string
  messageCount?: number
  generatedAt?: string
  cached?: boolean
  reason?: string
  error?: string
  requiredFeatures?: string[]
}

export type SummaryCall = { status: number; body: SummaryBody | null }

export type StoredSummaryInput = {
  token: string
  personId: string
  anchorLinkId: string
  locale: string
  summary: string
  sentiment: SummarySentiment
}

export type StoredSummary = {
  result: EmailThreadSummaryCreateResult
  messageCount: number
  threadKey: string
  messageSetDigest: string
}

export type SummaryHarness = {
  llm: FakeLlmServer
  post: (interactionId: string, credential: SummaryCredential, scope?: SummaryScopeSelection) => Promise<SummaryCall>
  storeSummary: (input: StoredSummaryInput) => Promise<StoredSummary>
  chatRequests: () => RecordedLlmRequest[]
  close: () => Promise<void>
}

export type Mailbox = { channelId: string; address: string }

export type SeededInbound = { channelLinkId: string; messageId: string; conversationId: string }

export type ThreadEmail = { interactionId: string; linkId: string; messageId: string }

export type SummaryFixtureTracker = {
  adminToken: string
  recordsToken: string
  scopedActors: ScopedActor[]
  userIds: string[]
  mailboxes: Array<{ ownerToken: string; channelId: string; shared: boolean }>
  seeded: Array<{ ownerToken: string; channelId: string; seeded: SeededInbound }>
  interactions: Array<{ ownerToken: string; id: string }>
  personIds: string[]
}

let runtimePromise: Promise<SummaryRuntime> | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveOrigin(): string {
  return process.env.BASE_URL?.trim() || 'http://localhost:3000'
}

async function bootstrapSummaryRuntime(): Promise<SummaryRuntime> {
  const hook = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook')>(
    '@open-mercato/shared/lib/bootstrap/next-subpath-resolve-hook',
  )
  hook.installNextSubpathResolveHook()
  const loader = await importFromAppRuntime<typeof import('@open-mercato/shared/lib/bootstrap/dynamicLoader')>(
    '@open-mercato/shared/lib/bootstrap/dynamicLoader',
  )
  await loader.bootstrapFromAppRoot(resolveAppRoot())
  const [route, di, softResolve, auth, access, shares, threads, summary, store, commands] = await Promise.all([
    importFromAppRuntime<SummaryRouteModule>(
      '@open-mercato/core/modules/customers/api/interactions/[id]/thread-summary/route',
    ),
    importFromAppRuntime<SummaryRuntime['di']>('@open-mercato/shared/lib/di/container'),
    importFromAppRuntime<SummaryRuntime['softResolve']>('@open-mercato/shared/lib/di/tryResolve'),
    importFromAppRuntime<SummaryRuntime['auth']>('@open-mercato/shared/lib/auth/server'),
    importFromAppRuntime<SummaryRuntime['access']>('@open-mercato/shared/lib/access/route'),
    importFromAppRuntime<SummaryRuntime['shares']>('@open-mercato/core/modules/customers/lib/conversationShares'),
    importFromAppRuntime<SummaryRuntime['threads']>('@open-mercato/core/modules/customers/lib/personEmailThreads'),
    importFromAppRuntime<SummaryRuntime['summary']>('@open-mercato/core/modules/customers/lib/emailThreadSummary'),
    importFromAppRuntime<SummaryRuntime['store']>('@open-mercato/core/modules/customers/lib/emailThreadSummaryStore'),
    importFromAppRuntime<SummaryRuntime['commands']>(
      '@open-mercato/core/modules/customers/commands/emailThreadSummaries',
    ),
  ])
  return { route, di, softResolve, auth, access, shares, threads, summary, store, commands }
}

function loadSummaryRuntime(): Promise<SummaryRuntime> {
  runtimePromise ??= bootstrapSummaryRuntime().catch((error: unknown) => {
    runtimePromise = null
    throw error
  })
  return runtimePromise
}

/**
 * Registers the one-time runtime bootstrap as a `beforeAll` hook, so a cold
 * import cannot eat the test budget and no remote fixture is created before the
 * runtime is ready. The hook runs under the spec's budget from
 * `EXTENDED_TEST_TIMEOUTS_MS` in the Playwright config.
 */
export function bootstrapSummaryRuntimeBeforeAll(): void {
  useRaisedExternalEmailBudget()
  test.beforeAll(async () => {
    await test.step('Bootstrap the application runtime for the summary route', async () => {
      const runtime = await loadSummaryRuntime()
      expect(typeof runtime.route.POST, 'the thread-summary route exports POST').toBe('function')
      expect(runtime.di.getDiRegistrars().length, 'the DI registrars are loaded').toBeGreaterThan(0)
    })
  })
}

function buildScopeCookies(scope: SummaryScopeSelection | undefined): string[] {
  const cookies: string[] = []
  if (scope?.selectedOrganizationId) cookies.push(`${SELECTED_ORGANIZATION_COOKIE}=${scope.selectedOrganizationId}`)
  if (scope?.selectedTenantId) cookies.push(`${SELECTED_TENANT_COOKIE}=${scope.selectedTenantId}`)
  return cookies
}

function buildRouteRequest(path: string, credential: SummaryCredential, scope?: SummaryScopeSelection): Request {
  const headers = new Headers({ 'content-type': 'application/json' })
  const cookies = buildScopeCookies(scope)
  if (credential.kind === 'session-cookie') cookies.unshift(`auth_token=${credential.token}`)
  if (credential.kind === 'session-bearer') headers.set('authorization', `Bearer ${credential.token}`)
  if (cookies.length > 0) headers.set('cookie', cookies.join('; '))
  return new Request(new URL(path, resolveOrigin()), { method: 'POST', headers, body: JSON.stringify({}) })
}

function summaryPath(interactionId: string): string {
  return `${INTERACTIONS_PATH}/${interactionId}/thread-summary`
}

async function readSummaryCall(response: APIResponse): Promise<SummaryCall> {
  return { status: response.status(), body: parseSummaryBody(await response.text()) }
}

/**
 * Sends `POST /api/customers/interactions/{id}/thread-summary` to the app
 * server, through its API dispatcher (authentication, `requireFeatures`,
 * selected organization). The app server uses its own model configuration, so
 * use it only for calls that are refused before a model call.
 */
export async function postSummaryOverHttp(
  request: APIRequestContext,
  interactionId: string,
  caller: HttpSummaryCaller,
): Promise<SummaryCall> {
  const path = summaryPath(interactionId)
  if (caller.kind === 'session') {
    const headers = caller.selectedOrganizationId
      ? { Cookie: buildScopeCookies({ selectedOrganizationId: caller.selectedOrganizationId }).join('; ') }
      : undefined
    return readSummaryCall(await apiRequest(request, 'POST', path, { token: caller.token, data: {}, headers }))
  }
  if (caller.kind === 'api-key') {
    const secret = caller.secret
    return withCredentialIsolatedRequest(async (isolated) =>
      readSummaryCall(
        await retryApiKeyVerification(() =>
          isolated.post(path, { headers: { 'content-type': 'application/json', 'x-api-key': secret }, data: {} }),
        ),
      ),
    )
  }
  return withCredentialIsolatedRequest(async (isolated) =>
    readSummaryCall(await isolated.post(path, { headers: { 'content-type': 'application/json' }, data: {} })),
  )
}

function parseSummaryBody(raw: string): SummaryBody | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * The fake model's answer: a summary that carries a digest of the request body,
 * so answers built from different prompts differ verifiably.
 */
export function buildDigestSummary(request: RecordedLlmRequest): { summary: string; sentiment: SummarySentiment } {
  const digest = createHash('sha256').update(request.raw).digest('hex').slice(0, 16)
  return { summary: `Fake thread summary ${digest}`, sentiment: FAKE_SENTIMENT }
}

function readContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).join('\n')
}

export function readUserMessageText(request: RecordedLlmRequest): string {
  const messages = Array.isArray(request.body.messages) ? request.body.messages : []
  return messages
    .filter(isRecord)
    .filter((message) => message.role === 'user')
    .map((message) => readContentText(message.content))
    .join('\n')
}

async function storeSummaryInProcess(runtime: SummaryRuntime, input: StoredSummaryInput): Promise<StoredSummary> {
  const { tenantId, organizationId, userId } = getTokenScope(input.token)
  const request = buildRouteRequest(`${PEOPLE_PATH}/${input.personId}`, { kind: 'session-cookie', token: input.token })
  const auth = await runtime.auth.getAuthFromRequest(request)
  if (!auth?.sub || auth.sub !== userId) throw new Error('[internal] the session token did not resolve to its user')

  const container = await runtime.di.createRequestContainer()
  const em = container.resolve<EntityManager>('em').fork()
  const scope = { tenantId, organizationId }
  const recordAccess = runtime.access.resolveRouteRecordReadGuard(container, { request, auth })
  const [sharedConversations, sharedChannelIds] = await Promise.all([
    runtime.shares.listGrantsForViewerOnPerson(em, scope, userId, input.personId),
    runtime.shares.listSharedChannelIds(em, scope, userId),
  ])
  const membership = await runtime.threads.resolveEmailThreadMembership(em, {
    anchor: { entityId: input.personId, externalMessageId: input.anchorLinkId },
    tenantId,
    organizationId,
    viewerUserId: userId,
    sharedConversations,
    sharedChannelIds,
    threadReader: runtime.softResolve.tryResolve<EmailThreadMessageReader>(container, 'messageThreadReader') ?? null,
    filterReadableInteractionIds: (ids) => recordAccess.filterIds(INTERACTION_ENTITY_ID, ids),
    windowSize: runtime.summary.EMAIL_THREAD_SUMMARY_WINDOW_SIZE,
  })
  if (!membership.ok) throw new Error(`[internal] the thread window could not be resolved: ${membership.reason}`)
  if (membership.window.length === 0) throw new Error('[internal] the thread window is empty for this viewer')

  const messageSetDigest = runtime.summary.computeMessageSetDigest(membership.window)
  const expectedEpoch = await runtime.store.readSummaryEpoch(em, tenantId)
  const commandBus = container.resolve<CommandBus>('commandBus')
  const execution = await commandBus.execute<EmailThreadSummaryCreateCommandInput, EmailThreadSummaryCreateResult>(
    runtime.commands.EMAIL_THREAD_SUMMARY_CREATE_COMMAND_ID,
    {
      input: {
        tenantId,
        organizationId,
        entityId: input.personId,
        threadKey: membership.threadKey,
        messageSetDigest,
        locale: input.locale,
        summary: input.summary,
        sentiment: input.sentiment,
        messageCount: membership.window.length,
        expectedEpoch,
      },
      ctx: {
        container,
        auth,
        organizationScope: null,
        selectedOrganizationId: organizationId,
        organizationIds: [organizationId],
      },
    },
  )
  return {
    result: execution.result,
    messageCount: membership.window.length,
    threadKey: membership.threadKey,
    messageSetDigest,
  }
}

/**
 * Starts the fake model server and returns in-process callers that run only
 * inside `withFakeLlmEnvironment`. The app runtime is booted once per worker by
 * {@link bootstrapSummaryRuntimeBeforeAll}.
 */
export async function startSummaryHarness(): Promise<SummaryHarness> {
  const runtime = await loadSummaryRuntime()
  const llm = await startFakeLlmServer({ object: buildDigestSummary })
  return {
    llm,
    post: async (interactionId, credential, scope) => {
      const request = buildRouteRequest(summaryPath(interactionId), credential, scope)
      const response = await withFakeLlmEnvironment(llm, () =>
        runtime.route.POST(request, { params: Promise.resolve({ id: interactionId }) }),
      )
      return { status: response.status, body: parseSummaryBody(await response.text()) }
    },
    storeSummary: (input) => withFakeLlmEnvironment(llm, () => storeSummaryInProcess(runtime, input)),
    chatRequests: () => llm.requests.filter((entry) => entry.path.endsWith('/chat/completions')),
    close: async () => {
      try {
        await deleteFakeLlmUsageInDb()
      } finally {
        await llm.close()
      }
    },
  }
}

/**
 * `adminToken` deletes the users listed in `userIds`; `recordsToken` deletes the
 * people. Actors made by `createMinimalRoleUser` / `createMultiOrgAdmin` go to
 * `scopedActors` and are removed last, through their own cleanup.
 */
export function createSummaryFixtureTracker(adminToken: string, recordsToken: string = adminToken): SummaryFixtureTracker {
  return {
    adminToken,
    recordsToken,
    scopedActors: [],
    userIds: [],
    mailboxes: [],
    seeded: [],
    interactions: [],
    personIds: [],
  }
}

export async function readUserDisplayName(request: APIRequestContext, token: string, userId: string): Promise<string> {
  const response = await apiRequest(request, 'GET', `/api/auth/users?ids=${encodeURIComponent(userId)}&pageSize=1`, {
    token,
  })
  expect(response.status(), 'GET /api/auth/users should return 200').toBe(200)
  const body = await readJsonSafe<{ items?: Array<{ id?: string; name?: string | null }> }>(response)
  const name = body?.items?.find((item) => item.id === userId)?.name ?? ''
  expect(name.length, 'the actor should have a display name').toBeGreaterThan(0)
  return name
}

export async function createSummaryPerson(
  request: APIRequestContext,
  tracker: SummaryFixtureTracker,
  token: string,
  input: { label: string; primaryEmail: string },
): Promise<string> {
  const personId = await createPersonWithEmail(request, token, {
    firstName: 'EmailSummary',
    lastName: input.label,
    displayName: `EmailSummary ${input.label}`,
    primaryEmail: input.primaryEmail,
  })
  tracker.personIds.push(personId)
  return personId
}

export async function seedMailbox(
  request: APIRequestContext,
  tracker: SummaryFixtureTracker,
  ownerToken: string,
  label: string,
  options: { shared?: boolean } = {},
): Promise<Mailbox> {
  const shared = options.shared === true
  const address = `tc-crm-email-sum-${label}-${uniqueSuffix()}@test-seed.local`
  const channelId = await seedConnectedChannel(request, ownerToken, {
    displayName: `TC-CRM-EMAIL-SUM ${label}`,
    externalIdentifier: address,
    shared,
  })
  tracker.mailboxes.push({ ownerToken, channelId, shared })
  return { channelId, address }
}

export async function listEmailInteractions(
  request: APIRequestContext,
  token: string,
  personId: string,
): Promise<EmailInteraction[]> {
  const response = await apiRequest(
    request,
    'GET',
    `${INTERACTIONS_PATH}?entityId=${encodeURIComponent(personId)}&interactionType=email`,
    { token },
  )
  if (!response.ok()) return []
  const body = await readJsonSafe<{ items?: EmailInteraction[] }>(response)
  return Array.isArray(body?.items) ? body.items : []
}

/**
 * Drains the outbound and events queues until the person's timeline holds an
 * email interaction that matches, then returns it.
 */
export async function waitForEmailInteraction(
  request: APIRequestContext,
  token: string,
  personId: string,
  matches: (interaction: EmailInteraction) => boolean,
  label: string,
): Promise<EmailInteraction> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    await drainIntegrationQueue(OUTBOUND_QUEUE, { appRoot: INBOUND_APP_ROOT })
    await drainEventsQueue()
    const found = (await listEmailInteractions(request, token, personId)).find(matches)
    if (found) return found
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`[internal] Timed out waiting for ${label}`)
}

function workersAreManaged(): boolean {
  return (
    parseBooleanToken(process.env.AUTO_SPAWN_WORKERS) ?? parseBooleanToken(process.env.OM_AUTO_SPAWN_WORKERS) ?? true
  )
}

/**
 * Waits until no delivery or link write is pending on the outbound and events
 * queues, so a thread window read next sees the final `updatedAt` of every
 * message. With app-managed workers the queues are probed until they stay idle;
 * otherwise they are drained in this process until two passes run no job.
 */
export async function settleEmailQueues(): Promise<void> {
  if (workersAreManaged()) {
    await waitForEmailQueuesToSettle(INBOUND_APP_ROOT)
    return
  }
  const deadline = Date.now() + 30_000
  let idlePasses = 0
  while (idlePasses < 2) {
    if (Date.now() >= deadline) throw new Error('[internal] Timed out waiting for email queues to settle')
    const outboundJobs = await drainIntegrationQueue(OUTBOUND_QUEUE, { appRoot: INBOUND_APP_ROOT })
    const eventJobs = await drainIntegrationQueue(EVENTS_QUEUE, { appRoot: INBOUND_APP_ROOT })
    idlePasses = outboundJobs + eventJobs === 0 ? idlePasses + 1 : 0
  }
}

export async function seedInboundEmail(
  request: APIRequestContext,
  tracker: SummaryFixtureTracker,
  ownerToken: string,
  input: {
    mailbox: Mailbox
    personId: string
    from: string
    subject: string
    bodyText: string
    threadId: string
    messageId: string
    inReplyTo?: string
    cc?: string[]
  },
): Promise<ThreadEmail> {
  const seeded = await seedInboundMessage(request, ownerToken, {
    channelId: input.mailbox.channelId,
    from: input.from,
    to: [input.mailbox.address],
    cc: input.cc,
    subject: input.subject,
    bodyText: input.bodyText,
    messageId: input.messageId,
    inReplyTo: input.inReplyTo,
    messageThreadId: input.threadId,
  })
  tracker.seeded.push({ ownerToken, channelId: input.mailbox.channelId, seeded })
  const interaction = await waitForEmailInteraction(
    request,
    ownerToken,
    input.personId,
    (item) => item.externalMessageId === seeded.channelLinkId,
    `the inbound email "${input.subject}" on the person`,
  )
  tracker.interactions.push({ ownerToken, id: interaction.id })
  return { interactionId: interaction.id, linkId: seeded.channelLinkId, messageId: seeded.messageId }
}

export async function sendReplyOnPerson(
  request: APIRequestContext,
  tracker: SummaryFixtureTracker,
  ownerToken: string,
  input: { mailbox: Mailbox; personId: string; to: string; subject: string; body: string; parentMessageId: string },
): Promise<{ interactionId: string; messageId: string; threadId: string | null }> {
  const response = await apiRequest(request, 'POST', `${PEOPLE_PATH}/${input.personId}/emails`, {
    token: ownerToken,
    data: {
      userChannelId: input.mailbox.channelId,
      to: [input.to],
      subject: input.subject,
      body: input.body,
      bodyFormat: 'text',
      visibility: 'private',
      parentMessageId: input.parentMessageId,
    },
  })
  const body = await readJsonSafe<{ messageId?: string; threadId?: string | null }>(response)
  expect(response.status(), `POST ${PEOPLE_PATH}/{id}/emails: ${JSON.stringify(body)}`).toBe(200)
  const messageId = expectId(body?.messageId, 'the compose response should include the message id')
  const interaction = await waitForEmailInteraction(
    request,
    ownerToken,
    input.personId,
    (item) => item.title === input.subject,
    `the sent reply "${input.subject}" on the person`,
  )
  tracker.interactions.push({ ownerToken, id: interaction.id })
  return { interactionId: interaction.id, messageId, threadId: body?.threadId ?? null }
}

export async function countSummaryRowsForEntity(entityId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ total: number }>(
      'select count(*)::int as total from customer_email_thread_summaries where entity_id = $1',
      [entityId],
    )
    return result.rows[0]?.total ?? -1
  })
}

export async function listSummaryOrganizationIdsForEntity(entityId: string): Promise<string[]> {
  return withClient(async (client) => {
    const result = await client.query<{ organization_id: string }>(
      'select organization_id::text as organization_id from customer_email_thread_summaries where entity_id = $1 order by organization_id',
      [entityId],
    )
    return result.rows.map((row) => row.organization_id)
  })
}

export async function countSummaryRowsInOrganization(tenantId: string, organizationId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ total: number }>(
      'select count(*)::int as total from customer_email_thread_summaries where tenant_id = $1 and organization_id = $2',
      [tenantId, organizationId],
    )
    return result.rows[0]?.total ?? -1
  })
}

export async function readSummaryEpochInDb(tenantId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ epoch: number }>(
      'select epoch::int as epoch from customer_email_thread_summary_epochs where tenant_id = $1',
      [tenantId],
    )
    return result.rows[0]?.epoch ?? 0
  })
}

export async function countSummaryAgentRuns(tenantId: string, userId: string): Promise<number> {
  return withClient(async (client) => {
    const result = await client.query<{ total: number }>(
      'select count(*)::int as total from ai_agent_runs where tenant_id = $1 and agent_id = $2 and user_id = $3',
      [tenantId, SUMMARY_AGENT_ID, userId],
    )
    return result.rows[0]?.total ?? -1
  })
}

export async function deleteSummaryRowsForEntities(entityIds: string[]): Promise<void> {
  if (entityIds.length === 0) return
  await withClient((client) =>
    client.query('delete from customer_email_thread_summaries where entity_id = any($1::uuid[])', [entityIds]),
  )
}

export async function cleanupSummaryFixtures(request: APIRequestContext, tracker: SummaryFixtureTracker): Promise<void> {
  await deleteSummaryRowsForEntities(tracker.personIds).catch(() => undefined)
  for (const interaction of tracker.interactions) {
    await deleteEntityIfExists(request, interaction.ownerToken, INTERACTIONS_PATH, interaction.id)
  }
  for (const entry of tracker.seeded) {
    await purgeSeededInboundMessage(request, entry.ownerToken, entry.channelId, entry.seeded)
  }
  for (const mailbox of tracker.mailboxes) {
    await deleteChannelIfExists(request, mailbox.ownerToken, mailbox.channelId, { shared: mailbox.shared })
  }
  for (const personId of tracker.personIds) {
    await deleteEntityIfExists(request, tracker.recordsToken, PEOPLE_PATH, personId)
  }
  await deleteSummaryRowsForEntities(tracker.personIds).catch(() => undefined)
  for (const userId of tracker.userIds) {
    await deleteUserIfExists(request, tracker.adminToken, userId)
  }
  for (const actor of tracker.scopedActors) {
    await actor.cleanup().catch(() => undefined)
  }
}

/**
 * `finally` of every scenario: stops the fake model and removes its usage rows
 * even when the fixture cleanup throws, and the other way round.
 */
export async function finishSummaryScenario(
  request: APIRequestContext,
  tracker: SummaryFixtureTracker,
  harness: SummaryHarness | null,
): Promise<void> {
  try {
    if (harness) await harness.close()
  } finally {
    await cleanupSummaryFixtures(request, tracker)
  }
}
