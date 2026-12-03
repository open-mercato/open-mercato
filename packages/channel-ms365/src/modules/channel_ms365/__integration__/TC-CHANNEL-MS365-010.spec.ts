import { expect, test } from '@playwright/test'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  IMPORTER_FEATURES,
  LEASE_TAKEOVER_SECONDS,
  MANAGER_FEATURES,
  MAX_ITEMS_PER_IMPORT,
  RUNNING_ABANDON_SECONDS,
  TEST_SEAM_DISABLED_REASON,
  backdateImport,
  cancelImport,
  connectContactsChannel,
  createCompanyWithDomain,
  createContactsImportSandbox,
  createSandboxOrganization,
  createSandboxUser,
  disposeContactsImportSandbox,
  drainContactsImportQueue,
  freezeImportAsDeadWorker,
  getImport,
  integrationWorkersAreManaged,
  isContactsTestSeamAvailable,
  markProgressJobStaleSwept,
  missingContactItems,
  namedContact,
  readImport,
  readImportRow,
  revokeUserFeatures,
  sandboxDomain,
  setContactsImportEnabled,
  startImport,
  startImportOk,
  waitForImportStatus,
  waitForImportTerminal,
  type ContactsImportSandbox,
  type ErrorBody,
  type GraphContactInput,
  type ImportRecord,
  type SandboxUser,
} from './helpers/contactsImportFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const STUCK_SECONDS = 100
const ABANDONED_SECONDS = 3_600
const MANAGED_WORKERS_REASON =
  'workers are auto-spawned (AUTO_SPAWN_WORKERS is not false), so the queued job runs before the test can act between POST and execution; run with AUTO_SPAWN_WORKERS=false'
const DRAIN_DELIVERS_FROZEN_JOB_REASON =
  'without auto-spawned workers the drain also delivers the frozen import\'s own job, which reconciles its row itself, so the cross-user purge is not isolated; run with managed workers'

type CancelBody = { id: string; status: string; effectiveStatus: string }

async function prepareOrganization(
  sandbox: ContactsImportSandbox,
  input: { organizationLabel: string; users: Array<{ label: string; features?: string[]; contacts?: GraphContactInput[] }> },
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
    if (entry.contacts) await connectContactsChannel(sandbox, users[index], { contacts: entry.contacts })
  }
  return { organizationId, manager, users }
}

function freeMailContact(id: string, name: string): GraphContactInput {
  return namedContact(id, name, 'Tc010', `${id}.tc010@gmail.com`)
}

async function expectErrorCode(response: Awaited<ReturnType<typeof startImport>>, status: number, code: string): Promise<ErrorBody> {
  expect(response.status(), await response.text()).toBe(status)
  const body = (await readJsonSafe<ErrorBody>(response)) as ErrorBody
  expect(body.code).toBe(code)
  return body
}

/**
 * TC-CHANNEL-MS365-010 — import validation, ACL and concurrency.
 *
 * A "dead worker" is simulated with the test seam's `backdate-import` and
 * `status: 'running'`: the row moves to a synthetic attempt with an old
 * `updated_at` (`STUCK_SECONDS`, past the `LEASE_TAKEOVER_SECONDS` bound but
 * short of `RUNNING_ABANDON_SECONDS`). What happens next depends on the mode:
 * - auto-spawned workers (the default): the live worker already took the job
 *   and loses its lease, so no job is left to finish the row and it stays
 *   `running` until it is cancelled or abandoned;
 * - `AUTO_SPAWN_WORKERS=false`: the frozen import's job is still queued, so the
 *   next drain delivers it and the worker takes the expired lease over and
 *   finishes (or cancels) the row.
 * Assertions that differ between the modes branch on
 * `integrationWorkersAreManaged()`; tests that only work in one mode say so in
 * their skip reason.
 *
 * Cancelling a running import is asserted on a frozen row in both modes, so the
 * row is still `running` when the cancel lands and the outcome must be
 * `cancelled`. Without managed workers the drained job takes the lease over and
 * the worker honours the cancel request. With managed workers no job is left,
 * so the row is aged past the abandon bound and the next reconciliation turns
 * it `cancelled` (not `failed/abandoned`); a live worker observing the request
 * mid-run is covered only in the unmanaged mode.
 */
test.describe('TC-CHANNEL-MS365-010: contacts import validation, ACL and concurrency', () => {
  test('rejects too many items, duplicate ids, company creation without permission and a link to another organization\'s company', async ({ request }) => {
    test.setTimeout(120_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-validation')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [
          { label: 'importer', contacts: [namedContact('v-1', 'Vera', 'Valid', `vera@${sandboxDomain(sandbox, 'valid')}`)] },
          {
            label: 'no-companies',
            features: IMPORTER_FEATURES.filter((feature) => feature !== 'customers.companies.manage'),
            contacts: [namedContact('v-2', 'Nora', 'Nocomp', `nora@${sandboxDomain(sandbox, 'nocomp')}`)],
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

      const duplicate = await startImport(sandbox, importer, [
        { contactId: 'v-1', company: { action: 'none' } },
        { contactId: 'v-1', company: { action: 'none' } },
      ])
      const duplicateBody = await expectErrorCode(duplicate, 400, 'validation_failed')
      expect(duplicateBody.fieldErrors?.['items.1.contactId']).toBe('duplicate_contact_id')

      const createWithoutPermission = await startImport(sandbox, withoutCompanies, [
        { contactId: 'v-2', company: { action: 'create', name: 'Nocomp' } },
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

  test('one active import per user, two users import side by side, and a dead worker of user A does not block user B', async ({ request }) => {
    test.setTimeout(300_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-concurrency')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [
          { label: 'user-a', contacts: [freeMailContact('a-1', 'Anna')] },
          { label: 'user-b', contacts: [freeMailContact('b-1', 'Bart'), freeMailContact('b-2', 'Bea')] },
        ],
      })
      const [userA, userB] = users

      const { importId: longImport } = await startImportOk(sandbox, userA, missingContactItems('a-long', MAX_ITEMS_PER_IMPORT))
      const blocked = await startImport(sandbox, userA, [{ contactId: 'a-1', company: { action: 'none' } }])
      await expectErrorCode(blocked, 409, 'import_in_progress')
      await waitForImportTerminal(sandbox, userA, longImport)

      const { importId: importA } = await startImportOk(sandbox, userA, [{ contactId: 'a-1', company: { action: 'none' } }])
      const { importId: importB } = await startImportOk(sandbox, userB, [{ contactId: 'b-1', company: { action: 'none' } }])
      const [recordA, recordB] = await Promise.all([
        waitForImportTerminal(sandbox, userA, importA),
        waitForImportTerminal(sandbox, userB, importB),
      ])
      expect(recordA).toMatchObject({ status: 'completed', createdCount: 1 })
      expect(recordB).toMatchObject({ status: 'completed', createdCount: 1 })

      expect(STUCK_SECONDS).toBeGreaterThan(LEASE_TAKEOVER_SECONDS)
      expect(STUCK_SECONDS).toBeLessThan(RUNNING_ABANDON_SECONDS)
      const frozenA = await freezeImportAsDeadWorker(sandbox, userA, { prefix: 'a-dead', ageSeconds: STUCK_SECONDS })
      const stillBlocked = await startImport(sandbox, userA, [{ contactId: 'a-1', company: { action: 'none' } }])
      await expectErrorCode(stillBlocked, 409, 'import_in_progress')

      const { importId: importB2 } = await startImportOk(sandbox, userB, [{ contactId: 'b-2', company: { action: 'none' } }])
      const recordB2 = await waitForImportTerminal(sandbox, userB, importB2)
      expect(recordB2).toMatchObject({ status: 'completed', createdCount: 1 })
      if (integrationWorkersAreManaged()) {
        expect((await readImportRow(frozenA))?.status).toBe('running')
      } else {
        const takenOver = await waitForImportTerminal(sandbox, userA, frozenA)
        expect(takenOver.status, 'the drain delivers the frozen job and the worker takes the expired lease over').toBe('completed')
      }
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('a user without progress.cancel cancels a queued and a running import; other users get 404; an admin reads redacted results', async ({ request }) => {
    test.setTimeout(300_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-cancel')
      const { organizationId, users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [
          { label: 'owner', contacts: [freeMailContact('o-1', 'Olga')] },
          { label: 'other' },
        ],
      })
      const [owner, other] = users
      expect(IMPORTER_FEATURES).not.toContain('progress.cancel')
      const adminWithoutPeople = await createSandboxUser(sandbox, {
        label: 'a-admin-no-people',
        organizationId,
        features: ['channel_ms365.contacts.import', 'channel_ms365.configure'],
      })
      const adminWithPeople = await createSandboxUser(sandbox, {
        label: 'a-admin-people',
        organizationId,
        features: ['channel_ms365.contacts.import', 'channel_ms365.configure', 'customers.people.view'],
      })
      const managed = integrationWorkersAreManaged()

      const { importId: queuedImport } = await startImportOk(sandbox, owner, missingContactItems('o-queued', MAX_ITEMS_PER_IMPORT))
      const otherCancel = await cancelImport(sandbox, other, queuedImport)
      await expectErrorCode(otherCancel, 404, 'import_not_found')
      const otherRead = await getImport(sandbox, other, queuedImport)
      await expectErrorCode(otherRead, 404, 'import_not_found')
      const queuedCancel = await cancelImport(sandbox, owner, queuedImport)
      expect(queuedCancel.status(), await queuedCancel.text()).toBe(200)
      const queuedCancelBody = (await readJsonSafe<CancelBody>(queuedCancel)) as CancelBody
      if (!managed) expect(queuedCancelBody.status).toBe('cancelled')
      else expect(['cancelled', 'running']).toContain(queuedCancelBody.status)
      const queuedFinal = await waitForImportStatus(sandbox, owner, queuedImport, ['cancelled'], { drain: !managed })
      expect(queuedFinal.status).toBe('cancelled')

      const runningImport = await freezeImportAsDeadWorker(sandbox, owner, { prefix: 'o-running', ageSeconds: STUCK_SECONDS })
      const runningCancel = await cancelImport(sandbox, owner, runningImport)
      expect(runningCancel.status(), await runningCancel.text()).toBe(200)
      const runningCancelStatus = ((await readJsonSafe<CancelBody>(runningCancel)) as CancelBody).status
      expect(runningCancelStatus, 'nothing finishes a frozen row before the cancel request lands').toBe('running')
      expect((await readImportRow(runningImport))?.cancel_requested_at, 'the cancel request is recorded on the running row').toBeTruthy()
      if (managed) {
        const backdated = await backdateImport(sandbox, owner, { importId: runningImport, ageSeconds: ABANDONED_SECONDS })
        expect(backdated.status(), 'with managed workers no job is left to finish the frozen row, so it is aged past the abandon bound').toBe(200)
        expect((await readImport(sandbox, owner, runningImport)).effectiveStatus).toBe('cancelled')
        const reconcileCancel = await cancelImport(sandbox, owner, runningImport)
        expect(reconcileCancel.status(), await reconcileCancel.text()).toBe(200)
      }
      const runningFinal = await waitForImportTerminal(sandbox, owner, runningImport)
      expect(runningFinal, managed
        ? 'the abandoned row with a cancel request reconciles to cancelled, not failed'
        : 'the drain delivers the frozen job and the worker that takes the lease over honours the cancel request').toMatchObject({ status: 'cancelled', errorCode: null })

      const linkedCompany = await createCompanyWithDomain(sandbox, owner, {
        displayName: `Redaction ${sandbox.stamp}`,
        domain: sandboxDomain(sandbox, 'redaction'),
      })
      const { importId: completedImport } = await startImportOk(sandbox, owner, [
        { contactId: 'o-1', company: { action: 'link', companyEntityId: linkedCompany } },
      ])
      const completed = await waitForImportTerminal(sandbox, owner, completedImport)
      expect(completed).toMatchObject({ status: 'completed', createdCount: 1 })
      expect(completed.results[0]?.contactId).toBe('o-1')
      const personEntityId = completed.results[0]?.personEntityId
      expect(personEntityId).toBeTruthy()
      expect(completed.results[0]?.companyEntityId).toBe(linkedCompany)

      const redacted = await readImport(sandbox, adminWithoutPeople, completedImport)
      expect(redacted.results).toHaveLength(1)
      expect(redacted.results[0]?.contactId).toBeUndefined()
      expect(redacted.results[0]?.personEntityId).toBeUndefined()
      expect(redacted.results[0]?.companyEntityId).toBeUndefined()
      expect(redacted.results[0]?.outcome).toBe('created')

      const withPeople = await readImport(sandbox, adminWithPeople, completedImport)
      expect(withPeople.results[0]?.contactId).toBeUndefined()
      expect(withPeople.results[0]?.personEntityId).toBe(personEntityId)
      expect(withPeople.results[0]?.companyEntityId).toBe(linkedCompany)

      const otherCompletedRead = await getImport(sandbox, other, completedImport)
      await expectErrorCode(otherCompletedRead, 404, 'import_not_found')
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('an abandoned row is reconciled to failed/abandoned and a new import is accepted', async ({ request }) => {
    test.setTimeout(240_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-abandoned')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [{ label: 'importer', contacts: [freeMailContact('r-1', 'Rita')] }],
      })
      const [importer] = users
      const abandoned = await freezeImportAsDeadWorker(sandbox, importer, { prefix: 'r-dead', ageSeconds: ABANDONED_SECONDS })
      expect(ABANDONED_SECONDS).toBeGreaterThan(RUNNING_ABANDON_SECONDS)
      const stale = await readImport(sandbox, importer, abandoned)
      expect(stale.status).toBe('running')
      expect(stale.effectiveStatus).toBe('failed')

      const { importId: fresh } = await startImportOk(sandbox, importer, [{ contactId: 'r-1', company: { action: 'none' } }])
      const reconciled = await readImport(sandbox, importer, abandoned)
      expect(reconciled).toMatchObject({ status: 'failed', errorCode: 'abandoned' })
      const freshRecord = await waitForImportTerminal(sandbox, importer, fresh)
      expect(freshRecord).toMatchObject({ status: 'completed', createdCount: 1 })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('another user\'s next import reconciles a third user\'s stale row through the in-worker purge', async ({ request }) => {
    test.setTimeout(240_000)
    test.skip(!integrationWorkersAreManaged(), DRAIN_DELIVERS_FROZEN_JOB_REASON)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-purge')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [
          { label: 'stale-user', contacts: [freeMailContact('s-1', 'Stan')] },
          { label: 'next-user', contacts: [freeMailContact('n-1', 'Nadia')] },
        ],
      })
      const [staleUser, nextUser] = users
      const staleImport = await freezeImportAsDeadWorker(sandbox, staleUser, { prefix: 's-dead', ageSeconds: ABANDONED_SECONDS })
      expect((await readImportRow(staleImport))?.request_items).not.toBeNull()

      const { importId } = await startImportOk(sandbox, nextUser, [{ contactId: 'n-1', company: { action: 'none' } }])
      const record = await waitForImportTerminal(sandbox, nextUser, importId)
      expect(record.status).toBe('completed')

      await expect
        .poll(async () => {
          const row = await readImportRow(staleImport)
          return row ? { status: row.status, errorCode: row.error_code, requestCleared: row.request_items === null } : null
        }, { timeout: 30_000 })
        .toEqual({ status: 'failed', errorCode: 'abandoned', requestCleared: true })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('a stale-swept progress job alone does not abandon an active import', async ({ request }) => {
    test.setTimeout(240_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-stale-swept')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [{ label: 'importer', contacts: [freeMailContact('w-1', 'Wiktor')] }],
      })
      const [importer] = users
      const active = await freezeImportAsDeadWorker(sandbox, importer, { prefix: 'w-dead', ageSeconds: STUCK_SECONDS })
      const before: ImportRecord = await readImport(sandbox, importer, active)
      expect(before.progressJobId).toBeTruthy()
      await markProgressJobStaleSwept(before.progressJobId as string)

      const after = await readImport(sandbox, importer, active)
      expect(after.status).toBe('running')
      expect(after.effectiveStatus).toBe('running')
      const next = await startImport(sandbox, importer, [{ contactId: 'w-1', company: { action: 'none' } }])
      await expectErrorCode(next, 409, 'import_in_progress')
      expect((await readImportRow(active))?.status).toBe('running')
    } finally {
      try {
        if (!integrationWorkersAreManaged()) await drainContactsImportQueue()
      } finally {
        await disposeContactsImportSandbox(sandbox)
      }
    }
  })

  test('the importer losing customers.people.manage between POST and execution fails the job with permission_revoked', async ({ request }) => {
    test.setTimeout(180_000)
    test.skip(integrationWorkersAreManaged(), MANAGED_WORKERS_REASON)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-010-revoked')
      const { users } = await prepareOrganization(sandbox, {
        organizationLabel: 'a',
        users: [{ label: 'importer', contacts: [freeMailContact('p-1', 'Pola')] }],
      })
      const [importer] = users
      const { importId } = await startImportOk(sandbox, importer, [{ contactId: 'p-1', company: { action: 'none' } }])
      expect((await readImport(sandbox, importer, importId)).status).toBe('queued')
      await revokeUserFeatures(
        sandbox,
        importer,
        IMPORTER_FEATURES.filter((feature) => feature !== 'customers.people.manage'),
      )
      await drainContactsImportQueue()
      const record = await waitForImportTerminal(sandbox, importer, importId)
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
