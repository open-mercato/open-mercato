import { NextResponse } from 'next/server'
import { z } from 'zod'
import { sql } from 'kysely'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isTestChannelSeedingEnabled } from '@open-mercato/core/modules/communication_channels/lib/test-seed'
import { createConnectedChannelRow } from '@open-mercato/core/modules/communication_channels/lib/connect-channel'
import { IntegrationCredentials } from '@open-mercato/core/modules/integrations/data/entities'
import { getMs365ChannelAdapter } from '../../lib/adapter'
import { MS365_INTEGRATION_ID, MS365_PROVIDER_KEY } from '../../lib/contacts-access'
import {
  CONTACTS_IMPORT_FEATURE,
  handleContactsRouteError,
  jsonNoStore,
  notFoundResponse,
  resolveContactsRouteContext,
  resolveCredentialsService,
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
 *   - `connect-contacts-channel`: saves the caller's `channel_ms365` credentials
 *     with fake tokens, the granted scopes under test and `testContacts`, then
 *     connects a Microsoft 365 channel with polling disabled, so no call ever
 *     reaches Microsoft (the contacts client serves `testContacts` from memory).
 *   - `backdate-import`: shifts `created_at` / `updated_at` of one of the
 *     caller's import rows into the past; with `status: 'running'` it also
 *     marks the row running under a synthetic attempt, simulating a dead worker.
 */

export const metadata = {
  POST: { requireAuth: true, requireFeatures: [CONTACTS_IMPORT_FEATURE] },
}

const TEST_SEED_ACCESS_TOKEN = 'test-seed-access-token'
const TEST_SEED_REFRESH_TOKEN = 'test-seed-refresh-token'
const TEST_SEED_TOKEN_LIFETIME_MS = 365 * 24 * 60 * 60 * 1000
const MAX_BACKDATE_SECONDS = 400 * 24 * 60 * 60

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
    email: z.string().email().max(320),
    displayName: z.string().min(1).max(255).optional(),
    scopes: z.array(z.string().min(1).max(512)).max(50).optional(),
    testContacts: z.array(z.looseObject({ id: z.string().min(1).max(512) })).max(1000).default([]),
  })
  .strict()

const backdateImportSchema = z
  .object({
    action: z.literal('backdate-import'),
    importId: z.guid(),
    ageSeconds: z.number().int().min(1).max(MAX_BACKDATE_SECONDS),
    status: z.literal('running').optional(),
  })
  .strict()

const testSeedRequestSchema = z.discriminatedUnion('action', [connectContactsChannelSchema, backdateImportSchema])

async function connectContactsChannel(
  ctx: ContactsRouteContext,
  input: z.infer<typeof connectContactsChannelSchema>,
): Promise<Response> {
  const credentialsService = resolveCredentialsService(ctx.container)
  if (!credentialsService?.save) {
    return NextResponse.json(
      { error: ctx.translate('api.errors.serviceUnavailable', 'Service temporarily unavailable') },
      { status: 503 },
    )
  }
  const scope = { tenantId: ctx.tenantId, organizationId: ctx.organizationId, userId: ctx.userId }
  const email = input.email.trim().toLowerCase()
  await credentialsService.save(
    MS365_INTEGRATION_ID,
    {
      accessToken: TEST_SEED_ACCESS_TOKEN,
      refreshToken: TEST_SEED_REFRESH_TOKEN,
      expiresAt: new Date(Date.now() + TEST_SEED_TOKEN_LIFETIME_MS).toISOString(),
      scopes: input.scopes ?? DEFAULT_TEST_SEED_SCOPES,
      email,
      displayName: input.displayName ?? email,
      testContacts: input.testContacts,
      userId: ctx.userId,
    },
    scope,
  )
  const credentialsRow = await findOneWithDecryption(
    ctx.em.fork(),
    IntegrationCredentials,
    {
      integrationId: MS365_INTEGRATION_ID,
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      userId: scope.userId,
      deletedAt: null,
    },
    undefined,
    scope,
  )
  const credentialsId = credentialsRow?.id ?? null
  const channel = await createConnectedChannelRow({
    em: ctx.em,
    adapter: getMs365ChannelAdapter(),
    providerKey: MS365_PROVIDER_KEY,
    displayName: input.displayName ?? email,
    externalIdentifier: email,
    credentialsRefId: credentialsId,
    userId: ctx.userId,
    scope: { tenantId: ctx.tenantId, organizationId: ctx.organizationId },
    pollIntervalSeconds: null,
    adoptUnidentifiedChannel: true,
  })
  return jsonNoStore({ ok: true, channelId: channel.id, credentialsId, organizationId: ctx.organizationId })
}

async function backdateImport(
  ctx: ContactsRouteContext,
  input: z.infer<typeof backdateImportSchema>,
): Promise<Response> {
  const db = ctx.em.getKysely()
  const query = input.status === 'running'
    ? sql<{ id: string; status: string; updated_at: unknown }>`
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
        returning id, status, updated_at`
    : sql<{ id: string; status: string; updated_at: unknown }>`
        update channel_ms365_contact_imports
        set created_at = now() - make_interval(secs => ${input.ageSeconds}),
          updated_at = now() - make_interval(secs => ${input.ageSeconds})
        where id = ${input.importId}
          and tenant_id = ${ctx.tenantId}
          and organization_id = ${ctx.organizationId}
          and user_id = ${ctx.userId}
        returning id, status, updated_at`
  const { rows } = await query.execute(db)
  const row = rows[0]
  if (!row) return notFoundResponse(ctx.translate)
  const updatedAt = row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at)
  return jsonNoStore({ ok: true, id: row.id, status: row.status, updatedAt })
}

export async function POST(req: Request, context?: ContactsRouteHandlerContext): Promise<Response> {
  if (!isTestChannelSeedingEnabled()) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.notFound', 'Not found') }, { status: 404 })
  }
  try {
    const ctx = await resolveContactsRouteContext(req, context, { write: true })
    if (ctx instanceof Response) return ctx
    const parsed = testSeedRequestSchema.safeParse(await readJsonSafe(req, {}))
    if (!parsed.success) return validationErrorResponse(ctx.translate, parsed.error)
    if (parsed.data.action === 'connect-contacts-channel') return await connectContactsChannel(ctx, parsed.data)
    return await backdateImport(ctx, parsed.data)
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
        'Test-only. Returns 404 unless OM_ENABLE_TEST_CHANNEL_SEEDING is set. Connects a network-free Microsoft 365 channel serving in-memory contacts, or backdates one of the caller\'s import rows.',
      requestBody: { contentType: 'application/json', schema: testSeedRequestSchema },
      responses: [
        { status: 200, description: 'Seed action applied', schema: z.object({ ok: z.literal(true) }).passthrough() },
        { status: 400, description: 'Invalid request', schema: z.object({ error: z.string() }).passthrough() },
        { status: 404, description: 'Test seeding disabled, or the import row was not found', schema: z.object({ error: z.string() }).passthrough() },
      ],
    },
  },
}
