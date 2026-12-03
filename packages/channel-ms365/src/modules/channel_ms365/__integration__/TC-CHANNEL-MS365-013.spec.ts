import { expect, test } from '@playwright/test'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  IMPORTER_FEATURES,
  MANAGER_FEATURES,
  TEST_SEAM_DISABLED_REASON,
  connectContactsChannel,
  contactById,
  countImportLinks,
  createContactsImportSandbox,
  createSandboxOrganization,
  createSandboxUser,
  deletePerson,
  disposeContactsImportSandbox,
  isContactsTestSeamAvailable,
  listAllContacts,
  namedContact,
  readImport,
  readImportRow,
  setContactsImportEnabled,
  startImportOk,
  waitForImportTerminal,
  type ContactsImportSandbox,
  type ImportResultEntry,
} from './helpers/contactsImportFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const EVENTS_DRAIN_JOB_LIMIT = 1_000

function resultEntries(value: unknown): ImportResultEntry[] {
  return Array.isArray(value) ? (value as ImportResultEntry[]) : []
}

/**
 * TC-CHANNEL-MS365-013 — deleting an imported person purges the import traces.
 *
 * The persistent `customers.person.deleted` subscriber removes the contact
 * import link and strips `contactId` from the import's result entry, so the
 * Outlook contact shows `new` again and a second import creates a new person.
 */
test.describe('TC-CHANNEL-MS365-013: person deletion purges contact import traces', () => {
  test('deleting an imported person removes its link and result contactId; the contact can be imported again', async ({ request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-013')
      const organizationId = await createSandboxOrganization(sandbox, 'A')
      const manager = await createSandboxUser(sandbox, { label: 'manager', organizationId, features: MANAGER_FEATURES })
      const importer = await createSandboxUser(sandbox, { label: 'importer', organizationId, features: IMPORTER_FEATURES })
      test.skip(!(await isContactsTestSeamAvailable(sandbox, importer)), TEST_SEAM_DISABLED_REASON)
      await setContactsImportEnabled(sandbox, manager, true)
      await connectContactsChannel(sandbox, importer, {
        contacts: [namedContact('d-1', 'Dora', 'Deleted', `d-1.${sandbox.stamp}@gmail.com`)],
      })

      const { importId } = await startImportOk(sandbox, importer, [{ contactId: 'd-1', company: { action: 'none' } }])
      const record = await waitForImportTerminal(sandbox, importer, importId)
      expect(record).toMatchObject({ status: 'completed', createdCount: 1 })
      const personEntityId = record.results[0]?.personEntityId as string
      expect(personEntityId).toBeTruthy()
      expect(record.results[0]?.contactId).toBe('d-1')
      expect(await countImportLinks({ organizationId, personEntityId })).toBe(1)
      expect(contactById(await listAllContacts(sandbox, importer), 'd-1').state).toBe('imported')

      await deletePerson(sandbox, importer, personEntityId)
      await expect
        .poll(async () => {
          await drainIntegrationQueue('events', { jobLimit: EVENTS_DRAIN_JOB_LIMIT }).catch(() => undefined)
          return countImportLinks({ organizationId, personEntityId })
        }, { timeout: 60_000 })
        .toBe(0)
      await expect
        .poll(async () => {
          const entry = resultEntries((await readImportRow(importId))?.result_items)
            .find((item) => item.personEntityId === personEntityId)
          return entry ? { hasContactId: 'contactId' in entry, outcome: entry.outcome } : null
        }, { timeout: 30_000 })
        .toEqual({ hasContactId: false, outcome: 'created' })
      const ownerView = await readImport(sandbox, importer, importId)
      expect(ownerView.results[0]?.contactId).toBeUndefined()

      expect(contactById(await listAllContacts(sandbox, importer), 'd-1').state).toBe('new')

      const { importId: reimportId } = await startImportOk(sandbox, importer, [{ contactId: 'd-1', company: { action: 'none' } }])
      const reimport = await waitForImportTerminal(sandbox, importer, reimportId)
      expect(reimport).toMatchObject({ status: 'completed', createdCount: 1 })
      const reimportedPerson = reimport.results[0]?.personEntityId
      expect(reimport.results[0]?.outcome).toBe('created')
      expect(reimportedPerson).toBeTruthy()
      expect(reimportedPerson).not.toBe(personEntityId)
      expect(contactById(await listAllContacts(sandbox, importer), 'd-1')).toMatchObject({
        state: 'imported',
        importedPersonEntityId: reimportedPerson,
      })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })
})
