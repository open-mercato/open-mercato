import { expect, test } from '@playwright/test'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  CONTACTS_STATUS_PATH,
  IMPORTER_FEATURES,
  MANAGER_FEATURES,
  SEED_SCOPES_WITHOUT_CONTACTS,
  TEST_SEAM_DISABLED_REASON,
  callAs,
  connectContactsChannel,
  createContactsImportSandbox,
  createSandboxOrganization,
  createSandboxUser,
  disposeContactsImportSandbox,
  fetchContactsPage,
  isContactsTestSeamAvailable,
  namedContact,
  sandboxDomain,
  setContactsImportEnabled,
  type ContactsImportSandbox,
  type ErrorBody,
} from './helpers/contactsImportFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

type StatusBody = {
  channel: { id: string; email: string | null; status: string } | null
  contactsImportEnabled: boolean
  scopeGranted: boolean
  crmAvailable: boolean
  canViewCrm: boolean
  canImport: boolean
  canCreateCompanies: boolean
  canViewProgress: boolean
  activeImport: unknown
}

/**
 * TC-CHANNEL-MS365-007 — contacts import status route and access gate codes.
 *
 * `GET contacts/status` reports the facts the review page needs; the gate code
 * itself comes from `GET contacts` (409). The status route answers 409 only for
 * `channel_in_other_organization`. Every user, organization and channel is
 * created in a sandbox and removed in `finally`.
 */
test.describe('TC-CHANNEL-MS365-007: contacts import status and access gates', () => {
  test('status and gates: no channel, other organization, flag off, scope missing, ready, missing feature', async ({ request }) => {
    test.setTimeout(120_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-007')
      const organizationA = await createSandboxOrganization(sandbox, 'A')
      const organizationB = await createSandboxOrganization(sandbox, 'B')
      const manager = await createSandboxUser(sandbox, { label: 'manager', organizationId: organizationA, features: MANAGER_FEATURES })
      const importer = await createSandboxUser(sandbox, {
        label: 'importer',
        organizationId: organizationA,
        features: IMPORTER_FEATURES,
        organizations: [organizationA, organizationB],
      })
      const scopeless = await createSandboxUser(sandbox, { label: 'scopeless', organizationId: organizationA, features: IMPORTER_FEATURES })
      const outsider = await createSandboxUser(sandbox, {
        label: 'outsider',
        organizationId: organizationA,
        features: ['customers.people.view', 'customers.companies.view'],
      })
      test.skip(!(await isContactsTestSeamAvailable(sandbox, importer)), TEST_SEAM_DISABLED_REASON)

      const forbidden = await callAs(sandbox, outsider, 'GET', CONTACTS_STATUS_PATH)
      expect(forbidden.status(), 'a user without channel_ms365.contacts.import is refused').toBe(403)

      const noChannelStatus = await callAs(sandbox, importer, 'GET', CONTACTS_STATUS_PATH)
      expect(noChannelStatus.status()).toBe(200)
      const noChannel = (await readJsonSafe<StatusBody>(noChannelStatus)) as StatusBody
      expect(noChannel.channel).toBeNull()
      expect(noChannel.activeImport).toBeNull()
      const noChannelContacts = await fetchContactsPage(sandbox, importer)
      expect(noChannelContacts.status()).toBe(409)
      expect(await readJsonSafe<ErrorBody>(noChannelContacts)).toMatchObject({ code: 'channel_not_connected' })

      const contact = namedContact('tc-007-contact-1', 'Ada', 'Gate', `ada@${sandboxDomain(sandbox, 'gate')}`)
      await connectContactsChannel(sandbox, importer, { contacts: [contact] })

      const disabledStatus = await callAs(sandbox, importer, 'GET', CONTACTS_STATUS_PATH)
      expect(disabledStatus.status()).toBe(200)
      const disabled = (await readJsonSafe<StatusBody>(disabledStatus)) as StatusBody
      expect(disabled.channel?.id).toBeTruthy()
      expect(disabled.contactsImportEnabled).toBe(false)
      const disabledContacts = await fetchContactsPage(sandbox, importer)
      expect(disabledContacts.status()).toBe(409)
      expect(await readJsonSafe<ErrorBody>(disabledContacts)).toMatchObject({ code: 'contacts_import_disabled' })

      const otherOrganizationStatus = await callAs(sandbox, importer, 'GET', CONTACTS_STATUS_PATH, { organizationId: organizationB })
      expect(otherOrganizationStatus.status()).toBe(409)
      expect(await readJsonSafe<ErrorBody>(otherOrganizationStatus)).toMatchObject({
        code: 'channel_in_other_organization',
        organizationId: organizationA,
      })
      const otherOrganizationContacts = await fetchContactsPage(sandbox, importer, { organizationId: organizationB })
      expect(otherOrganizationContacts.status()).toBe(409)
      expect(await readJsonSafe<ErrorBody>(otherOrganizationContacts)).toMatchObject({
        code: 'channel_in_other_organization',
        organizationId: organizationA,
      })

      await setContactsImportEnabled(sandbox, manager, true)

      const readyStatus = await callAs(sandbox, importer, 'GET', CONTACTS_STATUS_PATH)
      expect(readyStatus.status()).toBe(200)
      expect(await readJsonSafe<StatusBody>(readyStatus)).toMatchObject({
        contactsImportEnabled: true,
        scopeGranted: true,
        crmAvailable: true,
        canViewCrm: true,
        canImport: true,
        canCreateCompanies: true,
        canViewProgress: true,
        activeImport: null,
      })
      const readyContacts = await fetchContactsPage(sandbox, importer)
      expect(readyContacts.status(), await readyContacts.text()).toBe(200)
      const readyBody = await readJsonSafe<{ items?: Array<{ contactId: string }> }>(readyContacts)
      expect(readyBody?.items?.map((item) => item.contactId)).toEqual(['tc-007-contact-1'])

      await connectContactsChannel(sandbox, scopeless, { contacts: [contact], scopes: SEED_SCOPES_WITHOUT_CONTACTS })
      const scopelessStatus = await callAs(sandbox, scopeless, 'GET', CONTACTS_STATUS_PATH)
      expect(scopelessStatus.status()).toBe(200)
      expect(await readJsonSafe<StatusBody>(scopelessStatus)).toMatchObject({ contactsImportEnabled: true, scopeGranted: false })
      const scopelessContacts = await fetchContactsPage(sandbox, scopeless)
      expect(scopelessContacts.status()).toBe(409)
      expect(await readJsonSafe<ErrorBody>(scopelessContacts)).toMatchObject({ code: 'contacts_scope_missing' })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })
})
