import { createHash } from 'node:crypto'
import { expect, type APIRequestContext } from '@playwright/test'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { apiRequest, getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { resolveAppRoot } from '@open-mercato/core/helpers/integration/appRoot'
import { importFromAppRuntime } from '@open-mercato/core/helpers/integration/appRuntime'
import {
  createRoleFixture,
  createUserFixture,
  deleteRoleIfExists,
  deleteUserIfExists,
  setRoleAclFeatures,
} from '@open-mercato/core/helpers/integration/authFixtures'
import {
  deleteChannelIfExists,
  purgeSeededInboundMessage,
  seedConnectedChannel,
  seedInboundMessage,
} from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { deleteEntityIfExists } from '@open-mercato/core/helpers/integration/crmFixtures'
import { customerTestPassword, uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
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
import {
  INBOUND_APP_ROOT,
  createPersonWithEmail,
  drainEventsQueue,
  type EmailInteraction,
} from './inboundEmail'

/**
 * Shared fixtures of the TC-CRM-EMAIL-SUM-* specs.
 *
 * The summary route is called in-process, so the model provider can be pointed
 * at the fake OpenAI-compatible server: `withFakeLlmEnvironment` only changes
 * the environment of the test process, and it removes every real provider key
 * for the duration of each call. No call of this module can reach a real model.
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
  | { kind: 'api-key'; secret: string }

export type SummaryBody = {
  ok?: boolean
  summary?: string
  sentiment?: string
  messageCount?: number
  generatedAt?: string
  cached?: boolean
  reason?: string
  error?: string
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
  post: (interactionId: string, credential: SummaryCredential) => Promise<SummaryCall>
  storeSummary: (input: StoredSummaryInput) => Promise<StoredSummary>
  chatRequests: () => RecordedLlmRequest[]
  close: () => Promise<void>
}

export type SummaryActor = {
  userId: string
  roleId: string
  email: string
  name: string
  token: string
}

export type Mailbox = { channelId: string; address: string }

export type SeededInbound = { channelLinkId: string; messageId: string; conversationId: string }

export type ThreadEmail = { interactionId: string; linkId: string; messageId: string }

export type SummaryFixtureTracker = {
  adminToken: string
  recordsToken: string
  actors: SummaryActor[]
  mailboxes: Array<{ ownerToken: string; channelId: string }>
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
  runtimePromise ??= bootstrapSummaryRuntime()
  return runtimePromise
}

function buildRouteRequest(path: string, credential: SummaryCredential): Request {
  const headers = new Headers({ 'content-type': 'application/json' })
  if (credential.kind === 'session-cookie') headers.set('cookie', `auth_token=${credential.token}`)
  if (credential.kind === 'session-bearer') headers.set('authorization', `Bearer ${credential.token}`)
  if (credential.kind === 'api-key') headers.set('x-api-key', credential.secret)
  return new Request(new URL(path, resolveOrigin()), { method: 'POST', headers, body: JSON.stringify({}) })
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
 * Boots the app runtime in the test process (once per worker), starts the fake
 * model server and returns callers that run only inside `withFakeLlmEnvironment`.
 */
export async function startSummaryHarness(): Promise<SummaryHarness> {
  const runtime = await loadSummaryRuntime()
  const llm = await startFakeLlmServer({ object: buildDigestSummary })
  return {
    llm,
    post: async (interactionId, credential) => {
      const request = buildRouteRequest(`${INTERACTIONS_PATH}/${interactionId}/thread-summary`, credential)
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

export function createSummaryFixtureTracker(adminToken: string, recordsToken: string = adminToken): SummaryFixtureTracker {
  return { adminToken, recordsToken, actors: [], mailboxes: [], seeded: [], interactions: [], personIds: [] }
}

export async function createSummaryActor(
  request: APIRequestContext,
  tracker: SummaryFixtureTracker,
  input: { label: string; features: string[] },
): Promise<SummaryActor> {
  const scope = getTokenScope(tracker.adminToken)
  const suffix = uniqueSuffix()
  const roleName = `qa_crm_email_sum_${input.label}_${suffix}`
  const email = `qa-crm-email-sum-${input.label}-${suffix}@acme.com`
  const name = `Summary${input.label}${suffix} Actor`
  const password = customerTestPassword()
  const actor: SummaryActor = { userId: '', roleId: '', email, name, token: '' }
  tracker.actors.push(actor)
  actor.roleId = await createRoleFixture(request, tracker.adminToken, { name: roleName, tenantId: scope.tenantId })
  await setRoleAclFeatures(request, tracker.adminToken, { roleId: actor.roleId, features: input.features })
  actor.userId = await createUserFixture(request, tracker.adminToken, {
    email,
    password,
    organizationId: scope.organizationId,
    roles: [roleName],
    name,
  })
  actor.token = await getAuthToken(request, email, password)
  return actor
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
): Promise<Mailbox> {
  const address = `tc-crm-email-sum-${label}-${uniqueSuffix()}@test-seed.local`
  const channelId = await seedConnectedChannel(request, ownerToken, {
    displayName: `TC-CRM-EMAIL-SUM ${label}`,
    externalIdentifier: address,
  })
  tracker.mailboxes.push({ ownerToken, channelId })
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

/**
 * Drains the outbound and events queues once more, so no delivery or link
 * write is still pending when a thread window is read.
 */
export async function settleEmailQueues(): Promise<void> {
  for (let pass = 0; pass < 2; pass += 1) {
    await drainIntegrationQueue(OUTBOUND_QUEUE, { appRoot: INBOUND_APP_ROOT })
    await drainEventsQueue()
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
    await deleteChannelIfExists(request, mailbox.ownerToken, mailbox.channelId)
  }
  for (const personId of tracker.personIds) {
    await deleteEntityIfExists(request, tracker.recordsToken, PEOPLE_PATH, personId)
  }
  await deleteSummaryRowsForEntities(tracker.personIds).catch(() => undefined)
  for (const actor of tracker.actors) {
    await deleteUserIfExists(request, tracker.adminToken, actor.userId || null)
    await deleteRoleIfExists(request, tracker.adminToken, actor.roleId || null)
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
