import { expect, test } from '@playwright/test'
import { drainIntegrationQueue } from '@open-mercato/core/helpers/integration/queue'
import {
  IMPORTER_FEATURES,
  MANAGER_FEATURES,
  TEST_SEAM_DISABLED_REASON,
  connectContactsChannel,
  contactById,
  countContactLinks,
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
} from './helpers/contactsImportFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const EVENTS_DRAIN_JOB_LIMIT = 1_000

/**
 * TC-CHANNEL-MS365-013 — deleting an imported person removes its import link.
 *
 * The persistent `customers.person.deleted` subscriber only deletes the
 * contact's link rows (the import rows hold no Graph contact id, so there is
 * nothing to strip and they stay as they were). The test polls the test seam's
 * `count-links` until the events worker has run, then re-imports the contact,
 * which creates a new person.
 */
test.describe('TC-CHANNEL-MS365-013: person deletion purges the contact import link', () => {
  test('deleting an imported person removes its link; the contact shows new and can be imported again', async ({ request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-013')
      const box = sandbox
      const organizationId = await createSandboxOrganization(box, 'A')
      const manager = await createSandboxUser(box, { label: 'manager', organizationId, features: MANAGER_FEATURES })
      const importer = await createSandboxUser(box, { label: 'importer', organizationId, features: IMPORTER_FEATURES })
      test.skip(!(await isContactsTestSeamAvailable(box, importer)), TEST_SEAM_DISABLED_REASON)
      await setContactsImportEnabled(box, manager, true)
      await connectContactsChannel(box, importer, {
        contacts: [namedContact('d-1', 'Dora', 'Deleted', `d-1.${box.stamp}@gmail.com`)],
      })

      const { importId } = await startImportOk(box, importer, [{ contactId: 'd-1', company: { action: 'none' } }])
      const record = await waitForImportTerminal(box, importer, importId)
      expect(record).toMatchObject({ status: 'completed', createdCount: 1 })
      expect(record.results[0]).toMatchObject({ index: 0, outcome: 'created' })
      expect(record.results[0]).not.toHaveProperty('contactId')
      const personEntityId = record.results[0]?.personEntityId as string
      expect(personEntityId).toBeTruthy()
      expect(await countContactLinks(box, importer, 'd-1')).toBe(1)
      expect(contactById(await listAllContacts(box, importer), 'd-1').state).toBe('imported')
      const rowBefore = await readImportRow(importId)

      await deletePerson(box, importer, personEntityId)
      await expect
        .poll(async () => {
          await drainIntegrationQueue('events', { jobLimit: EVENTS_DRAIN_JOB_LIMIT }).catch(() => undefined)
          return countContactLinks(box, importer, 'd-1')
        }, { timeout: 60_000 })
        .toBe(0)

      const rowAfter = await readImportRow(importId)
      expect(rowAfter?.result_items, 'the subscriber leaves the import row untouched').toEqual(rowBefore?.result_items)
      expect(rowAfter?.updated_at).toEqual(rowBefore?.updated_at)
      expect((await readImport(box, importer, importId)).results).toEqual(record.results)
      expect(contactById(await listAllContacts(box, importer), 'd-1').state).toBe('new')

      const { importId: reimportId } = await startImportOk(box, importer, [{ contactId: 'd-1', company: { action: 'none' } }])
      const reimport = await waitForImportTerminal(box, importer, reimportId)
      expect(reimport).toMatchObject({ status: 'completed', createdCount: 1 })
      const reimportedPerson = reimport.results[0]?.personEntityId
      expect(reimport.results[0]?.outcome).toBe('created')
      expect(reimportedPerson).toBeTruthy()
      expect(reimportedPerson).not.toBe(personEntityId)
      expect(await countContactLinks(box, importer, 'd-1')).toBe(1)
      expect(contactById(await listAllContacts(box, importer), 'd-1')).toMatchObject({
        state: 'imported',
        importedPersonEntityId: reimportedPerson,
      })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })
})
