import { expect, test } from '@playwright/test'
import {
  IMPORTER_FEATURES,
  MANAGER_FEATURES,
  TEST_SEAM_DISABLED_REASON,
  connectContactsChannel,
  contactById,
  createCompanyWithDomain,
  createContactsImportSandbox,
  createPersonWithEmail,
  createSandboxOrganization,
  createSandboxUser,
  disposeContactsImportSandbox,
  graphContact,
  isContactImportEncryptionMapActive,
  isContactsTestSeamAvailable,
  listAllContacts,
  namedContact,
  readImportRow,
  readPerson,
  sandboxDomain,
  seedContactImportEncryptionMap,
  setContactsImportEnabled,
  startImportOk,
  waitForImportTerminal,
  type ContactsImportSandbox,
  type ImportRecord,
  type ImportResultEntry,
} from './helpers/contactsImportFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const MS365_CONTACTS_SOURCE = 'ms365_contacts'

function resultAt(record: ImportRecord, index: number): ImportResultEntry {
  const entry = record.results.find((result) => result.index === index)
  expect(entry, `result entry for item ${index}`).toBeTruthy()
  return entry as ImportResultEntry
}

/**
 * TC-CHANNEL-MS365-009 — import worker: people, companies and results.
 *
 * Runs an import with link / create / none decisions plus an `existing` contact
 * sent anyway, drains `channel-ms365-contacts-import`, and checks the created
 * people (source, owner, company link), the single company created for two
 * contacts sharing a reviewed new domain (`companyOutcome: 'reused'`), the
 * `imported` state on re-fetch, a re-import answered `skipped_imported`, and
 * that the results (keyed by request `index`) carry no names, emails or Graph
 * contact ids. Meant to run with tenant data encryption on (the default). Sandbox
 * organizations are created by raw SQL and get no setup encryption maps, so the
 * spec seeds an organization-scoped `request_items` map (removed in teardown),
 * resolves the map the way `TenantDataEncryptionService` does for this
 * organization, and, when it applies and the row still holds its request,
 * checks that the stored request is not plaintext.
 */
test.describe('TC-CHANNEL-MS365-009: contacts import worker', () => {
  test('imports link/create/none decisions, reuses one new company, skips existing and already imported contacts', async ({ request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-009')
      const organizationId = await createSandboxOrganization(sandbox, 'A')
      const manager = await createSandboxUser(sandbox, { label: 'manager', organizationId, features: MANAGER_FEATURES })
      const importer = await createSandboxUser(sandbox, { label: 'importer', organizationId, features: IMPORTER_FEATURES })
      test.skip(!(await isContactsTestSeamAvailable(sandbox, importer)), TEST_SEAM_DISABLED_REASON)
      await seedContactImportEncryptionMap(sandbox, organizationId)

      const linkDomain = sandboxDomain(sandbox, 'linked')
      const newDomain = sandboxDomain(sandbox, 'newco')
      const existingEmail = `already.there@${sandboxDomain(sandbox, 'crm')}`
      const linkedCompanyId = await createCompanyWithDomain(sandbox, manager, { displayName: `Linked ${sandbox.stamp}`, domain: linkDomain })
      const existingPersonId = await createPersonWithEmail(sandbox, importer, { firstName: 'Already', lastName: 'There', email: existingEmail })

      const contacts = [
        namedContact('i-link', 'Lena', 'Linked', `lena@${linkDomain}`),
        namedContact('i-create-1', 'Nina', 'Newco', `nina@${newDomain}`, 'NewCo'),
        namedContact('i-create-2', 'Olek', 'Newco', `olek@${newDomain}`, 'NewCo'),
        namedContact('i-none', 'Gosia', 'Gmail', 'gosia.tc009@gmail.com'),
        namedContact('i-existing', 'Already', 'There', existingEmail),
        graphContact('i-mononym', { displayName: 'Mononym' }),
      ]
      const sensitiveValues = [
        `lena@${linkDomain}`,
        `nina@${newDomain}`,
        `olek@${newDomain}`,
        'gosia.tc009@gmail.com',
        existingEmail,
        'Lena',
        'Nina',
        'Olek',
        'Gosia',
        'Mononym',
      ]
      await setContactsImportEnabled(sandbox, manager, true)
      await connectContactsChannel(sandbox, importer, { contacts })

      const before = await listAllContacts(sandbox, importer)
      expect(contactById(before, 'i-existing').state).toBe('existing')
      expect(contactById(before, 'i-link').company.type).toBe('existing')
      expect(contactById(before, 'i-create-1').company).toMatchObject({ type: 'new', domain: newDomain })

      const companyName = `NewCo ${sandbox.stamp}`
      const items = [
        { contactId: 'i-link', company: { action: 'link' as const, companyEntityId: linkedCompanyId } },
        { contactId: 'i-create-1', company: { action: 'create' as const, name: companyName, domain: newDomain } },
        { contactId: 'i-create-2', company: { action: 'create' as const, name: companyName, domain: newDomain } },
        { contactId: 'i-none', company: { action: 'none' as const } },
        { contactId: 'i-existing', company: { action: 'none' as const } },
        { contactId: 'i-mononym', company: { action: 'none' as const }, nameOverride: { firstName: 'Mono', lastName: 'Nym' } },
      ]
      const indexOf = (contactId: string) => items.findIndex((item) => item.contactId === contactId)
      const resultFor = (record: ImportRecord, contactId: string) => resultAt(record, indexOf(contactId))
      const { importId } = await startImportOk(sandbox, importer, items)

      const encryptionActive = await isContactImportEncryptionMapActive(importer.tenantId, organizationId)
      test.info().annotations.push({
        type: 'encryption',
        description: encryptionActive
          ? 'channel_ms365:ms365_contact_import request_items encryption map applies to the sandbox organization'
          : 'no request_items encryption map applies to the sandbox organization: run with TENANT_DATA_ENCRYPTION on to cover the encrypted path',
      })
      const storedRow = await readImportRow(importId)
      expect(storedRow?.user_id).toBe(importer.id)
      if (encryptionActive && storedRow?.request_items) {
        expect(JSON.stringify(storedRow.request_items)).not.toContain('i-create-1')
      } else if (encryptionActive) {
        test.info().annotations.push({
          type: 'encryption',
          description: 'request_items was already cleared by the worker; the encrypted write path is covered by __tests__/request-items-encryption.test.ts',
        })
      }

      const record = await waitForImportTerminal(sandbox, importer, importId)
      expect(record.status, `import ended with ${record.errorCode}`).toBe('completed')
      expect(record.itemCount).toBe(6)
      expect(record.createdCount).toBe(5)
      expect(record.skippedCount).toBe(1)
      expect(record.failedCount).toBe(0)

      const linked = resultFor(record, 'i-link')
      expect(linked).toMatchObject({ outcome: 'created', companyOutcome: 'linked', companyEntityId: linkedCompanyId })
      const firstCreate = resultFor(record, 'i-create-1')
      const secondCreate = resultFor(record, 'i-create-2')
      expect(firstCreate).toMatchObject({ outcome: 'created', companyOutcome: 'created' })
      expect(secondCreate).toMatchObject({ outcome: 'created', companyOutcome: 'reused' })
      expect(secondCreate.companyEntityId).toBe(firstCreate.companyEntityId)
      const noCompany = resultFor(record, 'i-none')
      expect(noCompany.outcome).toBe('created')
      expect(noCompany.companyEntityId).toBeUndefined()
      expect(resultFor(record, 'i-existing')).toMatchObject({ outcome: 'skipped_existing', personEntityId: existingPersonId })
      expect(resultFor(record, 'i-mononym').outcome).toBe('created')

      expect(record.results.map((entry) => entry.index).sort((left, right) => left - right)).toEqual([0, 1, 2, 3, 4, 5])
      const serializedResults = JSON.stringify(record.results)
      for (const value of [...sensitiveValues, ...items.map((item) => item.contactId)]) {
        expect(serializedResults, `results must not contain ${value}`).not.toContain(value)
      }
      for (const entry of record.results) expect(entry).not.toHaveProperty('contactId')
      const storedResults = JSON.stringify((await readImportRow(importId))?.result_items ?? null)
      for (const item of items) expect(storedResults, `stored results must not hold ${item.contactId}`).not.toContain(item.contactId)

      const expectations: Array<{ contactId: string; companyEntityId: string | null }> = [
        { contactId: 'i-link', companyEntityId: linkedCompanyId },
        { contactId: 'i-create-1', companyEntityId: firstCreate.companyEntityId ?? null },
        { contactId: 'i-create-2', companyEntityId: firstCreate.companyEntityId ?? null },
        { contactId: 'i-none', companyEntityId: null },
        { contactId: 'i-mononym', companyEntityId: null },
      ]
      for (const expected of expectations) {
        const personEntityId = resultFor(record, expected.contactId).personEntityId
        expect(personEntityId, `person for ${expected.contactId}`).toBeTruthy()
        const person = await readPerson(sandbox, importer, personEntityId as string)
        expect(person, `person ${expected.contactId} is readable`).not.toBeNull()
        expect(person?.source).toBe(MS365_CONTACTS_SOURCE)
        expect(person?.owner_user_id).toBe(importer.id)
        expect(person?.company_entity_id ?? null).toBe(expected.companyEntityId)
      }

      const after = await listAllContacts(sandbox, importer)
      for (const contactId of ['i-link', 'i-create-1', 'i-create-2', 'i-none', 'i-mononym']) {
        const item = contactById(after, contactId)
        expect(item.state, `${contactId} shows imported`).toBe('imported')
        expect(item.importedPersonEntityId).toBe(resultFor(record, contactId).personEntityId)
      }
      expect(contactById(after, 'i-existing').state).toBe('existing')

      const { importId: secondImportId } = await startImportOk(sandbox, importer, [
        { contactId: 'i-link', company: { action: 'link', companyEntityId: linkedCompanyId } },
      ])
      const second = await waitForImportTerminal(sandbox, importer, secondImportId)
      expect(second.status).toBe('completed')
      expect(second.createdCount).toBe(0)
      expect(resultAt(second, 0)).toMatchObject({ outcome: 'skipped_imported', personEntityId: linked.personEntityId })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })
})
