import { expect, test } from '@playwright/test'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  IMPORTER_FEATURES,
  LEASE_TAKEOVER_SECONDS,
  MANAGER_FEATURES,
  MAX_ITEMS_PER_IMPORT,
  PROGRESS_ACTIVE_PATH,
  QUEUED_ABANDON_SECONDS,
  RUNNING_ABANDON_SECONDS,
  STALE_SWEEP_ERROR_PREFIX,
  TEST_SEAM_DISABLED_REASON,
  backdateImport,
  callAs,
  cancelImport,
  connectContactsChannel,
  createCompanyWithDomain,
  createContactsImportSandbox,
  createQueuedImport,
  createSandboxOrganization,
  createSandboxUser,
  disposeContactsImportSandbox,
  getImport,
  isContactsTestSeamAvailable,
  missingContactItems,
  namedContact,
  readImport,
  readImportRow,
  releaseImport,
  revokeUserFeatures,
  sandboxDomain,
  setContactsImportEnabled,
  simulateDeadAttempt,
  staleSweepJob,
  startImport,
  startImportOk,
  waitForImportStatus,
  waitForImportTerminal,
  type ContactsImportSandbox,
  type ErrorBody,
  type GraphContactInput,
  type ImportItemInput,
  type SandboxUser,
} from './helpers/contactsImportFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const TAKEOVER_AGE_SECONDS = 100
const DEAD_AGE_SECONDS = RUNNING_ABANDON_SECONDS + 100
const SLOW_GRAPH_DELAY_MS = 1_500
const SLOW_IMPORT_ITEMS = 40

type CancelBody = { id: string; status: string; effectiveStatus: string }
type ProgressJobBody = { id: string; status: string; errorMessage?: string | null }

async function prepareOrganization(
  sandbox: ContactsImportSandbox,
  input: {
    organizationLabel: string
    users: Array<{ label: string; features?: string[]; contacts?: GraphContactInput[]; testGraphDelayMs?: number }>
  },
): Promise<{ organizationId: string; manager: SandboxUser; users: SandboxUser[] }> {
  const organizationId = await createSandboxOrganization(sandbox, input.organizationLabel)
  const manager = await createSandboxUser(sandbox, {
    label: `${input.organizationLabel}-manager`,
    organizationId,
    features: MANAGER_FEATURES,
  })
  const users: SandboxUser[] = []
  for (const entry of input.users) {
    users.push(await createSandboxUser(sandbox, {
      label: `${input.organizationLabel}-${entry.label}`,
      organizationId,
      features: entry.features ?? IMPORTER_FEATURES,
    }))
  }
  if (users.length > 0) {
    test.skip(!(await isContactsTestSeamAvailable(sandbox, users[0])), TEST_SEAM_DISABLED_REASON)
  }
  await setContactsImportEnabled(sandbox, manager, true)
  for (const [index, entry] of input.users.entries()) {
    if (entry.contacts) {
      await connectContactsChannel(sandbox, users[index], { contacts: entry.contacts, testGraphDelayMs: entry.testGraphDelayMs })
    }
  }
  return { organizationId, manager, users }
}

function freeMailContact(id: string, name: string): GraphContactInput {
  return namedContact(id, name, 'Tc010', `${id}.tc010@gmail.com`)
}

function noneItem(contactId: string): ImportItemInput {
  return { contactId, company: { action: 'none' } }
}

async function expectErrorCode(response: Awaited<ReturnType<typeof startImport>>, status: number, code: string): Promise<ErrorBody> {
  expect(response.status(), await response.text()).toBe(status)
  const body = (await readJsonSafe<ErrorBody>(response)) as ErrorBody
  expect(body.code).toBe(code)
  return body
}

async function cancelOk(sandbox: ContactsImportSandbox, user: SandboxUser, importId: string): Promise<CancelBody> {
  const response = await cancelImport(sandbox, user, importId)
  expect(response.status(), await response.text()).toBe(200)
  return (await readJsonSafe<CancelBody>(response)) as CancelBody
}

async function readProgressJob(sandbox: ContactsImportSandbox, user: SandboxUser, jobId: string): Promise<ProgressJobBody> {
  const response = await callAs(sandbox, user, 'GET', `/api/progress/jobs/${encodeURIComponent(jobId)}`)
  expect(response.status(), await response.text()).toBe(200)
  return (await readJsonSafe<ProgressJobBody>(response)) as ProgressJobBody
}

/**
 * TC-CHANNEL-MS365-010 — import validation, ACL and concurrency.
 *
 * Imports that must not run yet are held with the test seam: `create-queued-import`
 * writes the queued row and its pending ProgressJob without enqueueing it, and
 * `release-import` enqueues it when the test is ready. `simulate-dead-attempt`
 * turns a held row into a `running` row of a dead worker with a chosen keepalive
 * age, so dead and taken-over states never depend on racing a live worker.
 * Every case runs in its own sandbox organization.
 */
test.describe('TC-CHANNEL-MS365-010: contacts import validation, ACL and concurrency', () => {
  test('rejects too many items, duplicate ids, company creation without permission and a link to another organization\'s company', async ({ request }) => {
    test.setTimeout(120_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-validation')
      const nocompDomain = sandboxDomain(sandbox, 'nocomp')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [
          { label: 'importer', contacts: [namedContact('v-1', 'Vera', 'Valid', `vera@${sandboxDomain(sandbox, 'valid')}`)] },
          {
            label: 'no-companies',
            features: IMPORTER_FEATURES.filter((feature) => feature !== 'customers.companies.manage'),
            contacts: [namedContact('v-2', 'Nora', 'Nocomp', `nora@${nocompDomain}`)],
          },
        ],
      })
      const [importer, withoutCompanies] = users
      const organizationB = await createSandboxOrganization(sandbox, 'b')
      const managerB = await createSandboxUser(sandbox, { label: 'b-manager', organizationId: organizationB, features: MANAGER_FEATURES })
      const foreignCompany = await createCompanyWithDomain(sandbox, managerB, {
        displayName: `Foreign ${sandbox.stamp}`,
        domain: sandboxDomain(sandbox, 'foreign'),
      })

      const tooMany = await startImport(sandbox, importer, missingContactItems('too-many', MAX_ITEMS_PER_IMPORT + 1))
      await expectErrorCode(tooMany, 400, 'validation_failed')

      const duplicate = await startImport(sandbox, importer, [noneItem('v-1'), noneItem('v-1')])
      const duplicateBody = await expectErrorCode(duplicate, 400, 'validation_failed')
      expect(duplicateBody.fieldErrors?.['items.1.contactId']).toBe('duplicate_contact_id')

      const createWithoutPermission = await startImport(sandbox, withoutCompanies, [
        { contactId: 'v-2', company: { action: 'create', name: 'Nocomp', domain: nocompDomain } },
      ])
      await expectErrorCode(createWithoutPermission, 403, 'forbidden')

      const foreignLink = await startImport(sandbox, importer, [
        { contactId: 'v-1', company: { action: 'link', companyEntityId: foreignCompany } },
      ])
      const foreignBody = await expectErrorCode(foreignLink, 400, 'company_not_found')
      expect(foreignBody.fieldErrors?.['items.0.company']).toBe('company_not_found')
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('one active import per user, and two users of one organization import side by side', async ({ request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-concurrency')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [
          { label: 'user-a', contacts: [freeMailContact('a-1', 'Anna')] },
          { label: 'user-b', contacts: [freeMailContact('b-1', 'Bart')] },
        ],
      })
      const [userA, userB] = users

      const held = await createQueuedImport(sandbox, userA, [noneItem('a-1')])
      await expectErrorCode(await startImport(sandbox, userA, [noneItem('a-1')]), 409, 'import_in_progress')
      expect((await cancelOk(sandbox, userA, held.importId)).status).toBe('cancelled')

      const { importId: importA } = await startImportOk(sandbox, userA, [noneItem('a-1')])
      const { importId: importB } = await startImportOk(sandbox, userB, [noneItem('b-1')])
      const [recordA, recordB] = await Promise.all([
        waitForImportTerminal(sandbox, userA, importA),
        waitForImportTerminal(sandbox, userB, importB),
      ])
      expect(recordA).toMatchObject({ status: 'completed', createdCount: 1 })
      expect(recordB).toMatchObject({ status: 'completed', createdCount: 1 })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('a dead running import past 5 minutes reads failed/abandoned, is reconciled by the next POST, which is accepted', async ({ request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-dead')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [{ label: 'importer', contacts: [freeMailContact('d-1', 'Dana')] }],
      })
      const [importer] = users
      const held = await createQueuedImport(sandbox, importer, [noneItem('d-1')])
      await simulateDeadAttempt(sandbox, importer, held.importId, DEAD_AGE_SECONDS)

      const dead = await readImport(sandbox, importer, held.importId)
      expect(dead).toMatchObject({
        status: 'running',
        errorCode: null,
        effectiveStatus: 'failed',
        effectiveErrorCode: 'abandoned',
      })

      const { importId: fresh } = await startImportOk(sandbox, importer, [noneItem('d-1')])
      expect(await readImport(sandbox, importer, held.importId)).toMatchObject({
        status: 'failed',
        errorCode: 'abandoned',
        effectiveStatus: 'failed',
        effectiveErrorCode: 'abandoned',
      })
      expect(await waitForImportTerminal(sandbox, importer, fresh)).toMatchObject({ status: 'completed', createdCount: 1 })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('a seeded abandoned row (backdated running) is reconciled to failed/abandoned and a new import is accepted', async ({ request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-abandoned')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [{ label: 'importer', contacts: [freeMailContact('r-1', 'Rita')] }],
      })
      const [importer] = users
      const held = await createQueuedImport(sandbox, importer, [noneItem('r-1')])
      const backdated = await backdateImport(sandbox, importer, { importId: held.importId, ageSeconds: 3_600, running: true })
      expect(backdated.status(), await backdated.text()).toBe(200)
      expect((await readImport(sandbox, importer, held.importId)).effectiveStatus).toBe('failed')

      const { importId: fresh } = await startImportOk(sandbox, importer, [noneItem('r-1')])
      expect(await readImport(sandbox, importer, held.importId)).toMatchObject({ status: 'failed', errorCode: 'abandoned' })
      expect(await waitForImportTerminal(sandbox, importer, fresh)).toMatchObject({ status: 'completed', createdCount: 1 })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('a released delivery takes over a dead running row between 45 seconds and 5 minutes and completes it', async ({ request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-takeover')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [{ label: 'importer', contacts: [freeMailContact('t-1', 'Tola')] }],
      })
      const [importer] = users
      expect(TAKEOVER_AGE_SECONDS).toBeGreaterThan(LEASE_TAKEOVER_SECONDS)
      expect(TAKEOVER_AGE_SECONDS).toBeLessThan(RUNNING_ABANDON_SECONDS)
      const held = await createQueuedImport(sandbox, importer, [noneItem('t-1')])
      await simulateDeadAttempt(sandbox, importer, held.importId, TAKEOVER_AGE_SECONDS)
      expect(await readImport(sandbox, importer, held.importId)).toMatchObject({ status: 'running', effectiveStatus: 'running' })
      await expectErrorCode(await startImport(sandbox, importer, [noneItem('t-1')]), 409, 'import_in_progress')

      await releaseImport(sandbox, importer, held.importId)
      const record = await waitForImportTerminal(sandbox, importer, held.importId)
      expect(record).toMatchObject({ status: 'completed', createdCount: 1, errorCode: null })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('a user without progress.cancel cancels a queued and a running import; DELETE of a dead running row cancels at once; other users get 404', async ({ request }) => {
    test.setTimeout(240_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-cancel')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [
          { label: 'owner', contacts: [freeMailContact('o-1', 'Olga')], testGraphDelayMs: SLOW_GRAPH_DELAY_MS },
          { label: 'other' },
        ],
      })
      const [owner, other] = users
      expect(IMPORTER_FEATURES).not.toContain('progress.cancel')

      const queued = await createQueuedImport(sandbox, owner, [noneItem('o-1')])
      await expectErrorCode(await cancelImport(sandbox, other, queued.importId), 404, 'import_not_found')
      await expectErrorCode(await getImport(sandbox, other, queued.importId), 404, 'import_not_found')
      expect(await cancelOk(sandbox, owner, queued.importId)).toMatchObject({ status: 'cancelled', effectiveStatus: 'cancelled' })
      expect((await readProgressJob(sandbox, owner, queued.progressJobId)).status).toBe('cancelled')

      const { importId: running } = await startImportOk(sandbox, owner, missingContactItems('o-running', SLOW_IMPORT_ITEMS))
      await waitForImportStatus(sandbox, owner, running, ['running'], { drain: false, timeoutMs: 60_000 })
      const runningCancel = await cancelOk(sandbox, owner, running)
      expect(['running', 'cancelled'], 'a live running row is asked to stop; the worker may already have stopped it').toContain(runningCancel.status)
      expect((await readImportRow(running))?.cancel_requested_at).toBeTruthy()
      const runningFinal = await waitForImportTerminal(sandbox, owner, running, { timeoutMs: 60_000 })
      expect(runningFinal).toMatchObject({ status: 'cancelled', errorCode: null })
      expect(runningFinal.createdCount + runningFinal.skippedCount + runningFinal.failedCount).toBeLessThan(SLOW_IMPORT_ITEMS)

      const deadRunning = await createQueuedImport(sandbox, owner, [noneItem('o-1')])
      await simulateDeadAttempt(sandbox, owner, deadRunning.importId, TAKEOVER_AGE_SECONDS)
      expect(await cancelOk(sandbox, owner, deadRunning.importId)).toMatchObject({ status: 'cancelled', effectiveStatus: 'cancelled' })
      expect(await readImport(sandbox, owner, deadRunning.importId)).toMatchObject({ status: 'cancelled', errorCode: null })
      expect((await readProgressJob(sandbox, owner, deadRunning.progressJobId)).status).toBe('cancelled')
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('a held queued import backdated past 24 hours and then cancelled ends cancelled, not failed', async ({ request }) => {
    test.setTimeout(120_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-stale-queued')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [{ label: 'importer', contacts: [freeMailContact('q-1', 'Quinn')] }],
      })
      const [importer] = users
      const held = await createQueuedImport(sandbox, importer, [noneItem('q-1')])
      const backdated = await backdateImport(sandbox, importer, { importId: held.importId, ageSeconds: QUEUED_ABANDON_SECONDS + 3_600 })
      expect(backdated.status(), await backdated.text()).toBe(200)
      expect(await readImport(sandbox, importer, held.importId)).toMatchObject({ status: 'queued', effectiveStatus: 'failed' })

      expect(await cancelOk(sandbox, importer, held.importId)).toMatchObject({ status: 'cancelled', effectiveStatus: 'cancelled' })
      expect(await readImport(sandbox, importer, held.importId)).toMatchObject({ status: 'cancelled', errorCode: null })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('an administrator reads another user\'s import without Graph ids and with CRM ids only for the matching view features', async ({ request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-redaction')
      const { organizationId, users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [
          { label: 'owner', contacts: [freeMailContact('o-1', 'Olga')] },
          { label: 'other' },
        ],
      })
      const [owner, other] = users
      const admin = (label: string, extra: string[]) => createSandboxUser(sandbox as ContactsImportSandbox, {
        label,
        organizationId,
        features: ['channel_ms365.contacts.import', 'channel_ms365.configure', ...extra],
      })
      const adminPlain = await admin('admin-plain', [])
      const adminPeople = await admin('admin-people', ['customers.people.view'])
      const adminCompanies = await admin('admin-companies', ['customers.companies.view'])

      const linkedCompany = await createCompanyWithDomain(sandbox, owner, {
        displayName: `Redaction ${sandbox.stamp}`,
        domain: sandboxDomain(sandbox, 'redaction'),
      })
      const { importId } = await startImportOk(sandbox, owner, [
        { contactId: 'o-1', company: { action: 'link', companyEntityId: linkedCompany } },
      ])
      const completed = await waitForImportTerminal(sandbox, owner, importId)
      expect(completed).toMatchObject({ status: 'completed', createdCount: 1 })
      const ownerEntry = completed.results[0]
      expect(ownerEntry).toMatchObject({ index: 0, outcome: 'created', companyEntityId: linkedCompany, companyOutcome: 'linked' })
      expect(ownerEntry?.personEntityId).toBeTruthy()

      const plain = await readImport(sandbox, adminPlain, importId)
      expect(plain.results).toEqual([{ index: 0, outcome: 'created' }])
      const people = await readImport(sandbox, adminPeople, importId)
      expect(people.results).toEqual([{ index: 0, outcome: 'created', personEntityId: ownerEntry?.personEntityId }])
      const companies = await readImport(sandbox, adminCompanies, importId)
      expect(companies.results).toEqual([{ index: 0, outcome: 'created', companyEntityId: linkedCompany, companyOutcome: 'linked' }])
      for (const record of [completed, plain, people, companies]) {
        expect(JSON.stringify(record.results)).not.toContain('o-1')
      }
      expect(plain).toMatchObject({ createdCount: 1, skippedCount: 0, failedCount: 0 })

      await expectErrorCode(await getImport(sandbox, other, importId), 404, 'import_not_found')
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('another user\'s next import reconciles a third user\'s stale row through the in-worker purge', async ({ request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-purge')
      const { organizationId, users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [
          { label: 'stale-user', contacts: [freeMailContact('s-1', 'Stan')] },
          { label: 'next-user', contacts: [freeMailContact('n-1', 'Nadia')] },
        ],
      })
      const [staleUser, nextUser] = users
      const reader = await createSandboxUser(sandbox, {
        label: 'a-reader',
        organizationId,
        features: ['channel_ms365.contacts.import', 'channel_ms365.configure'],
      })
      const stale = await createQueuedImport(sandbox, staleUser, [noneItem('s-1')])
      await simulateDeadAttempt(sandbox, staleUser, stale.importId, DEAD_AGE_SECONDS)
      expect((await readImportRow(stale.importId))?.request_items).not.toBeNull()

      const { importId } = await startImportOk(sandbox, nextUser, [noneItem('n-1')])
      expect((await waitForImportTerminal(sandbox, nextUser, importId)).status).toBe('completed')

      await expect
        .poll(async () => {
          const record = await readImport(sandbox as ContactsImportSandbox, reader, stale.importId)
          return { status: record.status, errorCode: record.errorCode }
        }, { timeout: 30_000 })
        .toEqual({ status: 'failed', errorCode: 'abandoned' })
      expect((await readImportRow(stale.importId))?.request_items).toBeNull()
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('a stale-swept progress job alone does not abandon a held import', async ({ request }) => {
    test.setTimeout(120_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-stale-swept')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [{ label: 'importer', contacts: [freeMailContact('w-1', 'Wiktor')] }],
      })
      const [importer] = users
      const held = await createQueuedImport(sandbox, importer, [noneItem('w-1')])
      await staleSweepJob(sandbox, importer, held.importId)
      const active = await callAs(sandbox, importer, 'GET', PROGRESS_ACTIVE_PATH)
      expect(active.status(), await active.text()).toBe(200)
      const job = await readProgressJob(sandbox, importer, held.progressJobId)
      expect(job.status).toBe('failed')
      expect(job.errorMessage ?? '').toContain(STALE_SWEEP_ERROR_PREFIX)

      expect(await readImport(sandbox, importer, held.importId)).toMatchObject({ status: 'queued', effectiveStatus: 'queued' })
      await expectErrorCode(await startImport(sandbox, importer, [noneItem('w-1')]), 409, 'import_in_progress')
      expect(await cancelOk(sandbox, importer, held.importId)).toMatchObject({ status: 'cancelled' })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('the importer losing customers.people.manage between POST and execution fails the job with permission_revoked', async ({ request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-revoked')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [{ label: 'importer', contacts: [freeMailContact('p-1', 'Pola')] }],
      })
      const [importer] = users
      const held = await createQueuedImport(sandbox, importer, [noneItem('p-1')])
      expect((await readImport(sandbox, importer, held.importId)).status).toBe('queued')
      await revokeUserFeatures(
        sandbox,
        importer,
        IMPORTER_FEATURES.filter((feature) => feature !== 'customers.people.manage'),
      )
      await releaseImport(sandbox, importer, held.importId)
      const record = await waitForImportTerminal(sandbox, importer, held.importId)
      expect(record).toMatchObject({ status: 'failed', errorCode: 'permission_revoked', createdCount: 0 })
      expect(record.results.some((entry) => typeof entry.personEntityId === 'string')).toBe(false)
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('the per-user import rate limit answers 429 past the limit', async ({ request }) => {
    const points = Number(process.env.RATE_LIMIT_CHANNEL_MS365_CONTACTS_IMPORT_POINTS ?? 10)
    test.skip(
      process.env.OM_TEST_RATE_LIMIT_MODE !== 'enabled' || process.env.OM_TEST_MODE !== '1',
      'rate limits are disabled in the integration environment; start the app and run the spec with OM_TEST_MODE=1 and OM_TEST_RATE_LIMIT_MODE=enabled',
    )
    test.setTimeout(120_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-rate-limit')
      const organizationId = await createSandboxOrganization(sandbox, 'a')
      const importer = await createSandboxUser(sandbox, { label: 'importer', organizationId, features: IMPORTER_FEATURES })
      const other = await createSandboxUser(sandbox, { label: 'other', organizationId, features: IMPORTER_FEATURES })
      for (let call = 1; call <= points; call += 1) {
        const allowed = await startImport(sandbox, importer, [])
        expect(allowed.status(), `call ${call} of ${points} is not throttled`).toBe(400)
      }
      const throttled = await startImport(sandbox, importer, [])
      expect(throttled.status()).toBe(429)
      const otherCall = await startImport(sandbox, other, [])
      expect(otherCall.status(), 'another user keeps a separate bucket').toBe(400)
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })
})
