import { randomUUID } from 'node:crypto'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { apiRequest, getAuthToken, withCredentialIsolatedRequest } from '@open-mercato/core/helpers/integration/api'
import {
  createOrganizationFixture,
  createRoleFixture,
  createUserFixture,
  deleteOrganizationIfExists,
  setUserAclVisibility,
} from '@open-mercato/core/helpers/integration/authFixtures'
import { isChannelSeedingAvailable } from '@open-mercato/core/helpers/integration/communicationChannelsFixtures'
import { customerTestPassword, uniqueSuffix } from '@open-mercato/core/helpers/integration/customerAccountsFixtures'
import { withClient } from '@open-mercato/core/helpers/integration/dbFixtures'
import { expectId, getTokenScope, readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import { useRaisedExternalEmailBudget } from '@open-mercato/core/modules/messages/__integration__/scheduledSendFixtures'
import {
  MAILBOX_OWNER_FEATURES,
  SEEDING_SKIP_REASON,
  SUMMARIZE_FEATURE,
  bootstrapSummaryRuntimeBeforeAll,
  countSummaryRowsForEntity,
  countSummaryRowsInOrganization,
  createSummaryFixtureTracker,
  createSummaryPerson,
  finishSummaryScenario,
  listEmailInteractions,
  readSummaryEpochInDb,
  seedInboundEmail,
  seedMailbox,
  startSummaryHarness,
  waitForEmailInteraction,
  type SummaryCredential,
  type SummaryFixtureTracker,
  type SummaryHarness,
} from './helpers/emailThreadSummary'

export const integrationMeta = {
  dependsOnModules: ['communication_channels', 'messages', 'ai_assistant', 'data_exit'],
}

const PREVIEW_PATH = '/api/data_exit/subjects/erasure/preview'
const ERASURE_PATH = '/api/data_exit/subjects/erasure'
const ERASURE_QUEUE = 'data-exit-run'
const TENANTS_PATH = '/api/directory/tenants'
const USERS_PATH = '/api/auth/users'
const ROLES_PATH = '/api/auth/roles'
const TERMINAL_STATUSES = /^(completed|incomplete|failed|cancelled|expired|refused)$/
const DATA_EXIT_SKIP_REASON =
  'The data_exit enterprise module is not enabled in this environment (GET /api/data_exit/options returned 404)'

type ErasureTarget = { subjects: Array<{ kind: 'customers:person'; id: string }> }
type Preview = { canApply?: boolean; planHash?: string; confirmationPhrase?: string }
type RunDetail = { run?: { status?: string; errorCode?: string | null } }

type Scenario = {
  stamp: string
  tenantId: string
  organizationId: string
  ownerToken: string
  session: SummaryCredential
  operatorToken: string
  tracker: SummaryFixtureTracker
  harness: SummaryHarness
  runIds: string[]
}

function erasureBody(scenario: Scenario, target: ErasureTarget): Record<string, unknown> {
  return {
    tenantId: scenario.tenantId,
    organizationId: scenario.organizationId,
    mode: 'hard_delete',
    hardDeletePolicy: 'fallback_anonymize',
    target,
  }
}

async function previewErasure(request: APIRequestContext, scenario: Scenario, target: ErasureTarget): Promise<Preview> {
  const response = await apiRequest(request, 'POST', PREVIEW_PATH, {
    token: scenario.operatorToken,
    data: erasureBody(scenario, target),
  })
  const body = await readJsonSafe<Preview>(response)
  expect(response.status(), `erasure preview: ${JSON.stringify(body)}`).toBe(200)
  expect(body?.canApply, `the erasure preview can apply: ${JSON.stringify(body)}`).toBe(true)
  return body ?? {}
}

async function applyErasure(
  request: APIRequestContext,
  scenario: Scenario,
  target: ErasureTarget,
  preview: Preview,
): Promise<void> {
  const response = await apiRequest(request, 'POST', ERASURE_PATH, {
    token: scenario.operatorToken,
    data: {
      ...erasureBody(scenario, target),
      planHash: preview.planHash,
      confirmationText: preview.confirmationPhrase,
    },
  })
  const body = await readJsonSafe<{ runId?: string }>(response)
  expect(response.status(), `erasure submit: ${JSON.stringify(body)}`).toBe(202)
  const runId = expectId(body?.runId, 'the erasure submit should return a run id')
  scenario.runIds.push(runId)
  await drainIntegrationQueue(ERASURE_QUEUE)
  let run: RunDetail['run'] = undefined
  await expect
    .poll(
      async () => {
        const detail = await apiRequest(request, 'GET', `/api/data_exit/runs/${runId}`, {
          token: scenario.operatorToken,
        })
        run = (await readJsonSafe<RunDetail>(detail))?.run
        return run?.status ?? 'missing'
      },
      { intervals: [250, 500, 1000], timeout: 60_000 },
    )
    .toMatch(TERMINAL_STATUSES)
  expect(run, 'the erasure run completes and is not refused as plan_stale').toMatchObject({ status: 'completed' })
}


async function deleteErasureRun(runId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query('delete from data_exit_run_items where run_id = $1', [runId])
    const removed = await client.query<{ progress_job_id: string | null }>(
      'delete from data_exit_runs where id = $1 returning progress_job_id',
      [runId],
    )
    const progressJobId = removed.rows[0]?.progress_job_id
    if (progressJobId) await client.query('delete from progress_jobs where id = $1', [progressJobId])
  })
}

async function deleteSummaryStateInTenant(tenantId: string): Promise<void> {
  await withClient(async (client) => {
    await client.query('delete from customer_email_thread_summaries where tenant_id = $1', [tenantId])
    await client.query('delete from customer_email_thread_summary_epochs where tenant_id = $1', [tenantId])
  })
}

function loginIsolated(email: string, password: string): Promise<string> {
  return withCredentialIsolatedRequest((loginRequest) => getAuthToken(loginRequest, email, password))
}

async function createFixtureTenant(request: APIRequestContext, bootstrapToken: string, name: string): Promise<string> {
  const response = await apiRequest(request, 'POST', TENANTS_PATH, { token: bootstrapToken, data: { name } })
  const body = await readJsonSafe<{ id?: string }>(response)
  expect(response.status(), `fixture tenant: ${JSON.stringify(body)}`).toBe(201)
  return expectId(body?.id, 'the fixture tenant should have an id')
}

async function createTenantOperator(
  request: APIRequestContext,
  bootstrapToken: string,
  fixture: { tenantId: string; organizationId: string; stamp: string },
  created: { roleId: string | null; userId: string | null },
): Promise<string> {
  const name = `qa-crm-email-sum-006-operator-${fixture.stamp}`
  created.roleId = await createRoleFixture(request, bootstrapToken, { name, tenantId: fixture.tenantId })
  const roleAcl = await apiRequest(request, 'PUT', '/api/auth/roles/acl', {
    token: bootstrapToken,
    data: {
      roleId: created.roleId,
      tenantId: fixture.tenantId,
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    },
  })
  expect(roleAcl.status(), 'the operator role is a superadmin role of the fixture tenant').toBe(200)
  const email = `${name}@example.com`
  const password = customerTestPassword()
  created.userId = await createUserFixture(request, bootstrapToken, {
    email,
    password,
    organizationId: fixture.organizationId,
    roles: [created.roleId],
  })
  const operatorToken = await loginIsolated(email, password)
  expect(getTokenScope(operatorToken).tenantId, 'the operator belongs to the fixture tenant').toBe(fixture.tenantId)
  return operatorToken
}

async function deleteOperatorRecord(
  request: APIRequestContext,
  bootstrapToken: string,
  path: string,
  id: string | null,
  label: string,
): Promise<void> {
  if (!id) return
  const response = await apiRequest(request, 'DELETE', `${path}?id=${encodeURIComponent(id)}`, {
    token: bootstrapToken,
  })
  expect(response.status(), `${label} is deleted: ${await response.text()}`).toBe(200)
}

async function deleteFixtureTenant(
  request: APIRequestContext,
  bootstrapToken: string,
  tenantId: string | null,
): Promise<void> {
  if (!tenantId) return
  const response = await apiRequest(request, 'DELETE', `${TENANTS_PATH}?id=${encodeURIComponent(tenantId)}`, {
    token: bootstrapToken,
  })
  expect(response.status(), 'the fixture tenant is deleted').toBe(200)
  const deletedAt = await withClient(async (client) => {
    const result = await client.query<{ deleted_at: Date | null }>('select deleted_at from tenants where id = $1', [
      tenantId,
    ])
    return result.rows[0]?.deleted_at ?? null
  })
  expect(deletedAt, 'the fixture tenant is marked deleted').not.toBeNull()
}

async function withErasureScenario(
  request: APIRequestContext,
  label: string,
  run: (scenario: Scenario) => Promise<void>,
): Promise<void> {
  const adminToken = await getAuthToken(request, 'admin')
  test.skip(!(await isChannelSeedingAvailable(request, adminToken)), SEEDING_SKIP_REASON)
  const bootstrapToken = await getAuthToken(request, 'superadmin')
  const dataExitProbe = await apiRequest(request, 'GET', '/api/data_exit/options', { token: bootstrapToken })
  test.skip(dataExitProbe.status() === 404, DATA_EXIT_SKIP_REASON)

  const stamp = uniqueSuffix()
  const tracker = createSummaryFixtureTracker(bootstrapToken)
  const runIds: string[] = []
  const operator: { roleId: string | null; userId: string | null } = { roleId: null, userId: null }
  let tenantId: string | null = null
  let organizationId: string | null = null
  let harness: SummaryHarness | null = null
  try {
    harness = await startSummaryHarness()
    tenantId = await createFixtureTenant(request, bootstrapToken, `TC-CRM-EMAIL-SUM-006 ${label} ${stamp}`)
    organizationId = await createOrganizationFixture(request, bootstrapToken, {
      name: `TC-CRM-EMAIL-SUM-006 ${label} ${stamp}`,
      tenantId,
    })
    const operatorToken = await createTenantOperator(request, bootstrapToken, { tenantId, organizationId, stamp }, operator)
    tracker.adminToken = operatorToken

    const email = `qa-crm-email-sum-006-${label}-${stamp}@acme.com`
    const password = customerTestPassword()
    const userId = await createUserFixture(request, operatorToken, {
      email,
      password,
      organizationId,
      roles: [],
      name: `Summary006${stamp} Owner`,
    })
    tracker.userIds.push(userId)
    await setUserAclVisibility(request, operatorToken, {
      userId,
      organizations: [organizationId],
      features: [...MAILBOX_OWNER_FEATURES, SUMMARIZE_FEATURE],
    })
    const ownerToken = await loginIsolated(email, password)
    tracker.recordsToken = ownerToken
    expect(getTokenScope(ownerToken), 'the owner works in the fixture tenant and organization').toMatchObject({
      tenantId,
      organizationId,
    })
    expect(await readSummaryEpochInDb(tenantId), 'the fixture tenant starts without erasures').toBe(0)
    await run({
      stamp,
      tenantId,
      organizationId,
      ownerToken,
      session: { kind: 'session-cookie', token: ownerToken },
      operatorToken,
      tracker,
      harness,
      runIds,
    })
  } finally {
    try {
      for (const runId of runIds) await deleteErasureRun(runId).catch(() => undefined)
      if (tenantId) await deleteSummaryStateInTenant(tenantId).catch(() => undefined)
    } finally {
      try {
        await finishSummaryScenario(request, tracker, harness)
      } finally {
        try {
          try {
            await deleteOperatorRecord(request, bootstrapToken, USERS_PATH, operator.userId, 'the operator user')
          } finally {
            try {
              await deleteOperatorRecord(request, bootstrapToken, ROLES_PATH, operator.roleId, 'the operator role')
            } finally {
              await deleteOrganizationIfExists(request, bootstrapToken, organizationId)
            }
          }
        } finally {
          await deleteFixtureTenant(request, bootstrapToken, tenantId)
        }
      }
    }
  }
}

/**
 * TC-CRM-EMAIL-SUM-006: a GDPR erasure submitted through the `data_exit` HTTP
 * API purges the stored email summaries of its scope.
 *
 * The scenario runs in a tenant of its own, created and deleted by the test.
 * The erasure epoch is one counter per tenant, so in a shared tenant any other
 * erasure spec would move it under the assertions below, and this erasure would
 * invalidate the generating calls of other summary specs. Inside the fixture
 * tenant a temporary superadmin operator creates the mailbox owner and runs the
 * erasure; the baseline superadmin only creates and removes the tenant, its
 * organization and the operator. The summaries are generated in-process against
 * the fake model; preview, submit and the run status go over HTTP only.
 *
 * Erasing person A removes every summary row of the organization: the row on
 * A and the row on co-recipient B (B was in copy of A's email, so B's summary
 * quotes A). B's row is generated between the preview and the submit and the
 * run still completes instead of being refused as `plan_stale`. The tenant's
 * erasure epoch grows and B's next call generates again. Bystander C shares
 * no email with A, so no per-person cleanup can reach C's row: its removal
 * shows the purge covers the whole scope.
 *
 * An erasure by email identifier alone is not exercised here: when the address
 * matches mail in a CRM person's conversation, `data_exit` refuses the request
 * as `subject_unresolved` until the operator targets that person, which is the
 * case above. The purge on message-only and channel-only refs is covered by
 * `lib/__tests__/emailThreadSummaryPrivacy.test.ts`.
 * Spec: .ai/specs/2026-12-18-crm-email-thread-summary.md (Phase 3)
 */
test.describe('TC-CRM-EMAIL-SUM-006: GDPR erasure purges email thread summaries', () => {
  useRaisedExternalEmailBudget()
  bootstrapSummaryRuntimeBeforeAll()

  test('erasing a person removes the summaries of the scope, also one generated after the preview', async ({ request }) => {
    await withErasureScenario(request, 'person', async (scenario) => {
      const { stamp, tracker, harness, ownerToken, session, tenantId, organizationId } = scenario
      const threadId = randomUUID()
      const annaEmail = `crm-email-sum-006-anna-${stamp}@example.com`
      const bobEmail = `crm-email-sum-006-bob-${stamp}@example.com`
      const annaId = await createSummaryPerson(request, tracker, ownerToken, {
        label: `Sum006 Anna ${stamp}`,
        primaryEmail: annaEmail,
      })
      const bobId = await createSummaryPerson(request, tracker, ownerToken, {
        label: `Sum006 Bob ${stamp}`,
        primaryEmail: bobEmail,
      })
      const mailbox = await seedMailbox(request, tracker, ownerToken, '006-person')

      const annaMessageId = `<sum-006-anna-${stamp}@example.com>`
      const annaMail = await seedInboundEmail(request, tracker, ownerToken, {
        mailbox,
        personId: annaId,
        from: annaEmail,
        cc: [bobEmail],
        subject: `Summary 006 offer ${stamp}`,
        bodyText: `Anna ${stamp}: the offer needs a lower price before we sign.`,
        threadId,
        messageId: annaMessageId,
      })
      const bobCopy = await waitForEmailInteraction(
        request,
        ownerToken,
        bobId,
        (item) => item.externalMessageId === annaMail.linkId,
        "Anna's email on co-recipient Bob",
      )
      tracker.interactions.push({ ownerToken, id: bobCopy.id })
      const bobReply = await seedInboundEmail(request, tracker, ownerToken, {
        mailbox,
        personId: bobId,
        from: bobEmail,
        subject: `Summary 006 offer reply ${stamp}`,
        bodyText: `Bob ${stamp}: I agree with Anna, please revise the offer.`,
        threadId,
        messageId: `<sum-006-bob-${stamp}@example.com>`,
        inReplyTo: annaMessageId,
      })

      const carolEmail = `crm-email-sum-006-carol-${stamp}@example.com`
      const carolId = await createSummaryPerson(request, tracker, ownerToken, {
        label: `Sum006 Carol ${stamp}`,
        primaryEmail: carolEmail,
      })
      const carolMail = await seedInboundEmail(request, tracker, ownerToken, {
        mailbox,
        personId: carolId,
        from: carolEmail,
        subject: `Summary 006 unrelated ${stamp}`,
        bodyText: `Carol ${stamp}: please confirm the delivery date.`,
        threadId: randomUUID(),
        messageId: `<sum-006-carol-${stamp}@example.com>`,
      })

      const annaSummary = await harness.post(annaMail.interactionId, session)
      expect(annaSummary.body, `Anna's summary: ${JSON.stringify(annaSummary.body)}`).toMatchObject({
        ok: true,
        cached: false,
      })
      const carolSummary = await harness.post(carolMail.interactionId, session)
      expect(carolSummary.body, `Carol's summary: ${JSON.stringify(carolSummary.body)}`).toMatchObject({
        ok: true,
        cached: false,
        messageCount: 1,
      })
      expect(await countSummaryRowsForEntity(carolId), "bystander Carol's summary is stored").toBe(1)
      expect(await countSummaryRowsInOrganization(tenantId, organizationId)).toBe(2)
      const epochBefore = await readSummaryEpochInDb(tenantId)

      const target: ErasureTarget = { subjects: [{ kind: 'customers:person', id: annaId }] }
      const preview = await previewErasure(request, scenario, target)
      expect(
        await countSummaryRowsInOrganization(tenantId, organizationId),
        'the dry run purges nothing',
      ).toBe(2)
      expect(await readSummaryEpochInDb(tenantId), 'the dry run does not bump the epoch').toBe(epochBefore)

      const bobSummary = await harness.post(bobReply.interactionId, session)
      expect(bobSummary.body, `Bob's summary after the preview: ${JSON.stringify(bobSummary.body)}`).toMatchObject({
        ok: true,
        cached: false,
        messageCount: 2,
      })
      expect(
        await countSummaryRowsInOrganization(tenantId, organizationId),
        'a summary is stored between the preview and the execution',
      ).toBe(3)
      const requestsBeforeErasure = harness.chatRequests().length

      await applyErasure(request, scenario, target, preview)

      expect(
        await countSummaryRowsInOrganization(tenantId, organizationId),
        "the erasure removes Anna's, co-recipient Bob's and bystander Carol's summary rows",
      ).toBe(0)
      expect(
        await listEmailInteractions(request, ownerToken, carolId),
        "the erasure leaves bystander Carol's email in place",
      ).toHaveLength(1)
      expect(await readSummaryEpochInDb(tenantId), 'the erasure bumps the epoch').toBeGreaterThan(epochBefore)

      const regenerated = await harness.post(bobReply.interactionId, session)
      expect(regenerated.body, `Bob's next call: ${JSON.stringify(regenerated.body)}`).toMatchObject({
        ok: true,
        cached: false,
      })
      expect(harness.chatRequests(), "Bob's next call asks the model again").toHaveLength(requestsBeforeErasure + 1)
      expect(await countSummaryRowsInOrganization(tenantId, organizationId)).toBe(1)
    })
  })
})
