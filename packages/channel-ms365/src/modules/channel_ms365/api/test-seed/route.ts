import { z } from 'zod'
import { sql } from 'kysely'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isTestChannelSeedingEnabled } from '@open-mercato/core/modules/communication_channels/lib/test-seed'
import type { EntityManager } from '@mikro-orm/postgresql'
import { persistChannelCredentials } from '@open-mercato/core/modules/communication_channels/lib/channel-credentials'
import { createConnectedChannelRow } from '@open-mercato/core/modules/communication_channels/lib/connect-channel'
import { IntegrationCredentials } from '@open-mercato/core/modules/integrations/data/entities'
import { ProgressJob } from '@open-mercato/core/modules/progress/data/entities'
import { getMs365ChannelAdapter } from '../../lib/adapter'
import { MS365_INTEGRATION_ID, MS365_PROVIDER_KEY, resolveContactsAccess } from '../../lib/contacts-access'
import {
  createContactImport,
  findActiveContactImportForUser,
  setContactImportProgressJob,
} from '../../lib/contact-import-store'
import { reconcileContactImports } from '../../lib/contact-import-reconciliation'
import { CONTACTS_IMPORT_JOB_TYPE, enqueueContactsImportJob } from '../../lib/contacts-import-queue'
import { contactImportItemsSchema } from '../../data/validators'
import {
  CONTACTS_IMPORT_FEATURE,
  accessGateResponse,
  contactsAccessDeps,
  contactsAccessScope,
  contactsErrorResponse,
  handleContactsRouteError,
  jsonNoStore,
  notFoundResponse,
  progressContextFor,
  resolveContactsRouteContext,
  resolveCredentialsService,
  resolveProgressService,
  validationErrorResponse,
  type ContactsRouteContext,
  type ContactsRouteHandlerContext,
} from '../../lib/contacts-route-support'

/**
 * TEST-ONLY seam for the contacts import integration tests (spec Phase 2 step
 * 14). Answers 404 unless `OM_ENABLE_TEST_CHANNEL_SEEDING` is set. Every
 * action acts on the caller's own rows in the selected organization; mutation
 * guards are deliberately not run, as for the hub's test seam.
 *
 *   - `connect-contacts-channel`: connects a Microsoft 365 channel with polling
 *     disabled and stores, in that channel's own credentials row (as the OAuth
 *     callback does), a fake access token and no refresh token, the granted
 *     scopes under test, `testContacts` and the optional `testGraphStatus` /
 *     `testGraphDelayMs`, so no call ever reaches Microsoft. Options:
 *     `status: 'requires_reauth'`, `withoutUserCredentials` (the channel points
 *     at the tenant's client-config row) and `withoutOrganization` (a channel
 *     with a null organization and credentials under the tenant id).
 *   - `create-queued-import`: inserts a queued import and its pending
 *     `ProgressJob` like `POST imports`, without enqueueing it.
 *   - `release-import`: enqueues a held import's job.
 *   - `simulate-dead-attempt`: turns a held queued import into `running` under
 *     a synthetic attempt whose keepalive is `ageSeconds` old.
 *   - `stale-sweep-job`: backdates the import's `ProgressJob` so the next
 *     `GET /api/progress/active` sweeps it.
 *   - `count-links`: counts the caller's link rows for one Graph contact id.
 *   - `purge-imports`: deletes the caller's import rows and links.
 *   - `backdate-import`: shifts `created_at` / `updated_at` of one of the
 *     caller's import rows into the past; with `status: 'running'` it also
 *     marks the row running under a synthetic attempt.
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [CONTACTS_IMPORT_FEATURE] },
}

const TEST_SEED_ACCESS_TOKEN = 'test-seed-access-token'
const TEST_SEED_TOKEN_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000
const MAX_BACKDATE_SECONDS = 400 * 24 * 60 * 60
const MAX_TEST_GRAPH_DELAY_MS = 30_000
const STALE_SWEEP_BACKDATE_SECONDS = 24 * 60 * 60

const DEFAULT_TEST_SEED_SCOPES = [
  'offline_access',
  'openid',
  'profile',
  'email',
  'User.Read',
  'Mail.ReadWrite',
  'Mail.Send',
  'Contacts.Read',
]

const connectContactsChannelSchema = z
  .object({
    action: z.literal('connect-contacts-channel'),
    email: z.string().email().max(320).optional(),
    displayName: z.string().min(1).max(255).optional(),
    scopes: z.array(z.string().min(1).max(512)).max(50).optional(),
    testContacts: z.array(z.looseObject({ id: z.string().min(1).max(512) })).max(1000).default([]),
    testGraphStatus: z.number().int().min(400).max(599).optional(),
    testGraphDelayMs: z.number().int().min(1).max(MAX_TEST_GRAPH_DELAY_MS).optional(),
    status: z.literal('requires_reauth').optional(),
    withoutUserCredentials: z.literal(true).optional(),
    withoutOrganization: z.literal(true).optional(),
  })
  .strict()

const importRefSchema = { importId: z.guid() }

const createQueuedImportSchema = z
  .object({ action: z.literal('create-queued-import'), items: contactImportItemsSchema })
  .strict()

const releaseImportSchema = z.object({ action: z.literal('release-import'), ...importRefSchema }).strict()

const simulateDeadAttemptSchema = z
  .object({
    action: z.literal('simulate-dead-attempt'),
    ...importRefSchema,
    ageSeconds: z.number().int().min(1).max(MAX_BACKDATE_SECONDS),
  })
  .strict()

const staleSweepJobSchema = z.object({ action: z.literal('stale-sweep-job'), ...importRefSchema }).strict()

const countLinksSchema = z
  .object({ action: z.literal('count-links'), contactId: z.string().min(1).max(512) })
  .strict()

const purgeImportsSchema = z.object({ action: z.literal('purge-imports') }).strict()

const backdateImportSchema = z
  .object({
    action: z.literal('backdate-import'),
    ...importRefSchema,
    ageSeconds: z.number().int().min(1).max(MAX_BACKDATE_SECONDS),
    status: z.literal('running').optional(),
  })
  .strict()

const testSeedRequestSchema = z.discriminatedUnion('action', [
  connectContactsChannelSchema,
  createQueuedImportSchema,
  releaseImportSchema,
  simulateDeadAttemptSchema,
  staleSweepJobSchema,
  countLinksSchema,
  purgeImportsSchema,
  backdateImportSchema,
])

type TestSeedRequest = z.infer<typeof testSeedRequestSchema>

type ImportRow = { id: string; status: string; updated_at: unknown; progress_job_id: string | null }

function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value)
}

function defaultMailbox(ctx: ContactsRouteContext): string {
  return `mailbox-${ctx.userId}@contacts-seed.test`
}

async function findClientConfigRow(ctx: ContactsRouteContext): Promise<IntegrationCredentials | null> {
  const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
  return findOneWithDecryption(
    ctx.em.fork(),
    IntegrationCredentials,
    { integrationId: MS365_INTEGRATION_ID, ...scope, userId: null, deletedAt: null },
    undefined,
    scope,
  )
}

type ConnectTarget = { channelId: string; organizationId: string | null; em: EntityManager }

/**
 * Stores the seeded token in the connected channel's own credentials row, like
 * the OAuth callback does, and returns its id. A failed write aborts the connect.
 */
function userCredentialsPersister(
  ctx: ContactsRouteContext,
  input: z.infer<typeof connectContactsChannelSchema>,
  email: string,
): ((target: ConnectTarget) => Promise<string>) | Response {
  const credentialsService = resolveCredentialsService(ctx.container)
  if (!credentialsService?.saveInstance) {
    return jsonNoStore(
      { error: ctx.translate('api.errors.serviceUnavailable', 'Service temporarily unavailable') },
      503,
    )
  }
  return async (target) => {
    const credentialsRef = await persistChannelCredentials(credentialsService, {
      providerKey: MS365_PROVIDER_KEY,
      channelId: target.channelId,
      em: target.em,
      credentials: {
        accessToken: TEST_SEED_ACCESS_TOKEN,
        expiresAt: new Date(Date.now() + TEST_SEED_TOKEN_LIFETIME_MS).toISOString(),
        scopes: input.scopes ?? DEFAULT_TEST_SEED_SCOPES,
        email,
        displayName: input.displayName ?? email,
        testContacts: input.testContacts,
        ...(input.testGraphStatus !== undefined ? { testGraphStatus: input.testGraphStatus } : {}),
        ...(input.testGraphDelayMs !== undefined ? { testGraphDelayMs: input.testGraphDelayMs } : {}),
        userId: ctx.userId,
      },
      scope: { tenantId: ctx.tenantId, organizationId: target.organizationId ?? ctx.tenantId, userId: ctx.userId },
    })
    if (!credentialsRef) throw new Error('[internal] test seed could not store the channel credentials')
    return credentialsRef
  }
}

async function connectContactsChannel(
  ctx: ContactsRouteContext,
  input: z.infer<typeof connectContactsChannelSchema>,
): Promise<Response> {
  const email = (input.email ?? defaultMailbox(ctx)).trim().toLowerCase()
  let credentialsId: string | null = null
  let persistCredentials: ((target: ConnectTarget) => Promise<string>) | undefined
  if (input.withoutUserCredentials) {
    const clientConfig = await findClientConfigRow(ctx)
    if (!clientConfig) return notFoundResponse(ctx.translate)
    credentialsId = clientConfig.id
  } else {
    const persister = userCredentialsPersister(ctx, input, email)
    if (persister instanceof Response) return persister
    persistCredentials = async (target) => (credentialsId = await persister(target))
  }
  const organizationId = input.withoutOrganization ? null : ctx.organizationId
  const channel = await createConnectedChannelRow({
    em: ctx.em,
    adapter: getMs365ChannelAdapter(),
    providerKey: MS365_PROVIDER_KEY,
    displayName: input.displayName ?? email,
    externalIdentifier: email,
    credentialsRefId: credentialsId,
    persistCredentials,
    userId: ctx.userId,
    scope: { tenantId: ctx.tenantId, organizationId },
    pollIntervalSeconds: null,
    adoptUnidentifiedChannel: true,
  })
  if (input.status === 'requires_reauth') {
    await sql`
      update communication_channels
      set status = 'requires_reauth', updated_at = now()
      where id = ${channel.id} and tenant_id = ${ctx.tenantId} and user_id = ${ctx.userId}`
      .execute(ctx.em.getKysely())
  }
  return jsonNoStore({ ok: true, channelId: channel.id, credentialsId, organizationId })
}

async function createQueuedImport(
  ctx: ContactsRouteContext,
  input: z.infer<typeof createQueuedImportSchema>,
): Promise<Response> {
  const items = input.items
  const access = await resolveContactsAccess(contactsAccessScope(ctx), contactsAccessDeps(ctx))
  if (!access.ok) return accessGateResponse(ctx.translate, access)
  const progressService = resolveProgressService(ctx.container)
  if (!progressService) return contactsErrorResponse(ctx.translate, 503, 'progress_unavailable')
  const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId }
  await reconcileContactImports(ctx.em, { scope, userId: ctx.userId, progressService })
  if (await findActiveContactImportForUser(ctx.em.fork(), { ...scope, userId: ctx.userId })) {
    return contactsErrorResponse(ctx.translate, 409, 'import_in_progress')
  }
  const created = await createContactImport(ctx.em, { ...scope, userId: ctx.userId, channelId: access.channel.id, items })
  if (!created.ok) return contactsErrorResponse(ctx.translate, 409, 'import_in_progress')
  const importId = created.record.id
  const job = await progressService.createJob(
    {
      jobType: CONTACTS_IMPORT_JOB_TYPE,
      name: ctx.translate('channel_ms365.contactsImport.jobName', 'Microsoft 365 contacts import'),
      totalCount: items.length,
      cancellable: true,
      meta: { phase: 'queued', importId },
    },
    progressContextFor(ctx, ctx.userId),
  )
  await setContactImportProgressJob(ctx.em, { ...scope, importId, progressJobId: job.id })
  return jsonNoStore({ ok: true, importId, progressJobId: job.id })
}

async function findOwnImport(ctx: ContactsRouteContext, importId: string): Promise<ImportRow | null> {
  const { rows } = await sql<ImportRow>`
    select id, status, updated_at, progress_job_id
    from channel_ms365_contact_imports
    where id = ${importId}
      and tenant_id = ${ctx.tenantId}
      and organization_id = ${ctx.organizationId}
      and user_id = ${ctx.userId}`
    .execute(ctx.em.getKysely())
  return rows[0] ?? null
}

async function releaseImport(ctx: ContactsRouteContext, input: z.infer<typeof releaseImportSchema>): Promise<Response> {
  const row = await findOwnImport(ctx, input.importId)
  if (!row || (row.status !== 'queued' && row.status !== 'running')) return notFoundResponse(ctx.translate)
  await enqueueContactsImportJob({
    importId: row.id,
    scope: { tenantId: ctx.tenantId, organizationId: ctx.organizationId, userId: ctx.userId },
  })
  return jsonNoStore({ ok: true, id: row.id, status: row.status })
}

async function simulateDeadAttempt(
  ctx: ContactsRouteContext,
  input: z.infer<typeof simulateDeadAttemptSchema>,
): Promise<Response> {
  const { rows } = await sql<ImportRow>`
    update channel_ms365_contact_imports
    set status = 'running',
      attempt_id = gen_random_uuid(),
      updated_at = now() - make_interval(secs => ${input.ageSeconds})
    where id = ${input.importId}
      and tenant_id = ${ctx.tenantId}
      and organization_id = ${ctx.organizationId}
      and user_id = ${ctx.userId}
      and status = 'queued'
    returning id, status, updated_at, progress_job_id`
    .execute(ctx.em.getKysely())
  const row = rows[0]
  if (!row) return notFoundResponse(ctx.translate)
  return jsonNoStore({ ok: true, id: row.id, status: row.status, updatedAt: toIso(row.updated_at) })
}

async function staleSweepJob(ctx: ContactsRouteContext, input: z.infer<typeof staleSweepJobSchema>): Promise<Response> {
  const row = await findOwnImport(ctx, input.importId)
  if (!row?.progress_job_id) return notFoundResponse(ctx.translate)
  const backdated = new Date(Date.now() - STALE_SWEEP_BACKDATE_SECONDS * 1000)
  const affected = await ctx.em.fork().nativeUpdate(
    ProgressJob,
    { id: row.progress_job_id, tenantId: ctx.tenantId, organizationId: ctx.organizationId },
    { heartbeatAt: backdated, createdAt: backdated },
  )
  if (affected === 0) return notFoundResponse(ctx.translate)
  return jsonNoStore({ ok: true, id: row.id, progressJobId: row.progress_job_id })
}

async function countLinks(ctx: ContactsRouteContext, input: z.infer<typeof countLinksSchema>): Promise<Response> {
  const { rows } = await sql<{ count: string | number }>`
    select count(*) as count
    from channel_ms365_contact_import_links
    where tenant_id = ${ctx.tenantId}
      and organization_id = ${ctx.organizationId}
      and user_id = ${ctx.userId}
      and graph_contact_id = ${input.contactId}`
    .execute(ctx.em.getKysely())
  return jsonNoStore({ ok: true, count: Number(rows[0]?.count ?? 0) })
}

async function purgeImports(ctx: ContactsRouteContext): Promise<Response> {
  const db = ctx.em.getKysely()
  const links = await sql<{ id: string }>`
    delete from channel_ms365_contact_import_links
    where tenant_id = ${ctx.tenantId} and organization_id = ${ctx.organizationId} and user_id = ${ctx.userId}
    returning id`
    .execute(db)
  const imports = await sql<{ id: string }>`
    delete from channel_ms365_contact_imports
    where tenant_id = ${ctx.tenantId} and organization_id = ${ctx.organizationId} and user_id = ${ctx.userId}
    returning id`
    .execute(db)
  return jsonNoStore({ ok: true, imports: imports.rows.length, links: links.rows.length })
}

async function backdateImport(
  ctx: ContactsRouteContext,
  input: z.infer<typeof backdateImportSchema>,
): Promise<Response> {
  const db = ctx.em.getKysely()
  const query = input.status === 'running'
    ? sql<ImportRow>`
        update channel_ms365_contact_imports
        set created_at = now() - make_interval(secs => ${input.ageSeconds}),
          updated_at = now() - make_interval(secs => ${input.ageSeconds}),
          status = 'running',
          attempt_id = gen_random_uuid()
        where id = ${input.importId}
          and tenant_id = ${ctx.tenantId}
          and organization_id = ${ctx.organizationId}
          and user_id = ${ctx.userId}
          and status in ('queued', 'running')
        returning id, status, updated_at, progress_job_id`
    : sql<ImportRow>`
        update channel_ms365_contact_imports
        set created_at = now() - make_interval(secs => ${input.ageSeconds}),
          updated_at = now() - make_interval(secs => ${input.ageSeconds})
        where id = ${input.importId}
          and tenant_id = ${ctx.tenantId}
          and organization_id = ${ctx.organizationId}
          and user_id = ${ctx.userId}
        returning id, status, updated_at, progress_job_id`
  const { rows } = await query.execute(db)
  const row = rows[0]
  if (!row) return notFoundResponse(ctx.translate)
  return jsonNoStore({ ok: true, id: row.id, status: row.status, updatedAt: toIso(row.updated_at) })
}

function runAction(ctx: ContactsRouteContext, input: TestSeedRequest): Promise<Response> {
  switch (input.action) {
    case 'connect-contacts-channel':
      return connectContactsChannel(ctx, input)
    case 'create-queued-import':
      return createQueuedImport(ctx, input)
    case 'release-import':
      return releaseImport(ctx, input)
    case 'simulate-dead-attempt':
      return simulateDeadAttempt(ctx, input)
    case 'stale-sweep-job':
      return staleSweepJob(ctx, input)
    case 'count-links':
      return countLinks(ctx, input)
    case 'purge-imports':
      return purgeImports(ctx)
    case 'backdate-import':
      return backdateImport(ctx, input)
  }
}

export async function POST(req: Request, context?: ContactsRouteHandlerContext): Promise<Response> {
  if (!isTestChannelSeedingEnabled()) {
    const { translate } = await resolveTranslations()
    return jsonNoStore({ error: translate('api.errors.notFound', 'Not found') }, 404)
  }
  try {
    const ctx = await resolveContactsRouteContext(req, context, { write: true })
    if (ctx instanceof Response) return ctx
    const parsed = testSeedRequestSchema.safeParse(await readJsonSafe(req, {}))
    if (!parsed.success) return validationErrorResponse(ctx.translate, parsed.error)
    return await runAction(ctx, parsed.data)
  } catch (error) {
    return handleContactsRouteError(error, 'channel_ms365.contacts_test_seed_failed')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Microsoft 365',
  summary: 'Microsoft 365 contacts import test seam',
  methods: {
    POST: {
      summary: 'Seed contacts import test state (test environments only)',
      description:
        'Test-only. Returns 404 unless OM_ENABLE_TEST_CHANNEL_SEEDING is set. Connects a network-free Microsoft 365 channel serving in-memory contacts, holds, releases or ages the caller\'s imports, sweeps an import\'s progress job, counts or purges the caller\'s import rows and links.',
      requestBody: { contentType: 'application/json', schema: testSeedRequestSchema },
      responses: [
        { status: 200, description: 'Seed action applied', schema: z.object({ ok: z.literal(true) }).passthrough() },
        { status: 400, description: 'Invalid request', schema: z.object({ error: z.string() }).passthrough() },
        { status: 404, description: 'Test seeding disabled, or the import row was not found', schema: z.object({ error: z.string() }).passthrough() },
        { status: 409, description: 'An access gate failed or an import is already active (create-queued-import)', schema: z.object({ error: z.string(), code: z.string().optional() }).passthrough() },
      ],
    },
  },
}
