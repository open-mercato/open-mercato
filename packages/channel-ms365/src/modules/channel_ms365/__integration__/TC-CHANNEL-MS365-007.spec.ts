import { expect, test } from '@playwright/test'
import { apiRequest } from '@open-mercato/core/helpers/integration/api'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  CONTACTS_PATH,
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
  disconnectChannel,
  disposeContactsImportSandbox,
  fetchContactsPage,
  isContactsTestSeamAvailable,
  namedContact,
  readStatus,
  sandboxDomain,
  sandboxMailbox,
  setContactsImportEnabled,
  softDeleteChannelInDb,
  type ContactsImportSandbox,
  type ErrorBody,
  type SandboxUser,
} from './helpers/contactsImportFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const CONNECT_USER_CHANNEL_FEATURE = 'communication_channels.connect_user_channel'

/**
 * TC-CHANNEL-MS365-007 — contacts import status route and access gate codes.
 *
 * `GET contacts/status` answers 200 with `gate` (the first failing access gate,
 * `null` when the page can fetch); `GET contacts` answers the same code as a
 * 409. Every user, organization and channel is created in a sandbox and
 * removed in `finally`.
 */
test.describe('TC-CHANNEL-MS365-007: contacts import status and access gates', () => {
  test('reports every access gate through status and GET contacts', async ({ request }) => {
    test.setTimeout(240_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-007')
      const box = sandbox
      const organizationA = await createSandboxOrganization(box, 'A')
      const organizationB = await createSandboxOrganization(box, 'B')
      const manager = await createSandboxUser(box, {
        label: 'manager',
        organizationId: organizationA,
        features: MANAGER_FEATURES,
        organizations: [organizationA, organizationB],
      })
      const importer = await createSandboxUser(box, {
        label: 'importer',
        organizationId: organizationA,
        features: IMPORTER_FEATURES,
        organizations: [organizationA, organizationB],
      })
      const newImporter = (label: string, extraFeatures: string[] = []) =>
        createSandboxUser(box, { label, organizationId: organizationA, features: [...IMPORTER_FEATURES, ...extraFeatures] })
      const outsider = await createSandboxUser(box, {
        label: 'outsider',
        organizationId: organizationA,
        features: ['customers.people.view', 'customers.companies.view'],
      })
      test.skip(!(await isContactsTestSeamAvailable(box, importer)), TEST_SEAM_DISABLED_REASON)
      const contact = namedContact('tc-007-contact-1', 'Ada', 'Gate', `ada@${sandboxDomain(box, 'gate')}`)

      const expectGate = async (user: SandboxUser, code: string | null, options: { organizationId?: string; gateOrganizationId?: string } = {}) => {
        const status = await readStatus(box, user, options.organizationId)
        if (code === null) {
          expect(status.gate, `${user.email}: no gate`).toBeNull()
          const contacts = await fetchContactsPage(box, user, { organizationId: options.organizationId })
          expect(contacts.status(), await contacts.text()).toBe(200)
          return status
        }
        expect(status.gate, `${user.email}: status gate`).toEqual(
          options.gateOrganizationId ? { code, organizationId: options.gateOrganizationId } : { code },
        )
        const contacts = await fetchContactsPage(box, user, { organizationId: options.organizationId })
        expect(contacts.status(), `${user.email}: GET contacts`).toBe(409)
        const body = (await readJsonSafe<ErrorBody>(contacts)) as ErrorBody
        expect(body.code).toBe(code)
        if (options.gateOrganizationId) expect(body.organizationId).toBe(options.gateOrganizationId)
        return status
      }

      const forbidden = await callAs(box, outsider, 'GET', CONTACTS_STATUS_PATH)
      expect(forbidden.status(), 'a user without channel_ms365.contacts.import is refused').toBe(403)

      await connectContactsChannel(box, importer, { contacts: [contact] })
      const disabled = await expectGate(importer, 'contacts_import_disabled')
      expect(disabled.contactsImportEnabled).toBe(false)
      expect(disabled.canConfigure).toBe(false)

      await setContactsImportEnabled(box, manager, true)
      await setContactsImportEnabled(box, manager, true, organizationB)

      const ready = await expectGate(importer, null)
      expect(ready).toMatchObject({
        contactsImportEnabled: true,
        scopeGranted: true,
        crmAvailable: true,
        canViewCrm: true,
        canImport: true,
        canCreateCompanies: true,
        canViewProgress: true,
        canConfigure: false,
        latestImport: null,
      })
      const readyBody = await readJsonSafe<{ items?: Array<{ contactId: string }> }>(await fetchContactsPage(box, importer))
      expect(readyBody?.items?.map((item) => item.contactId)).toEqual(['tc-007-contact-1'])

      await expectGate(importer, 'channel_in_other_organization', {
        organizationId: organizationB,
        gateOrganizationId: organizationA,
      })

      const noChannel = await newImporter('no-channel')
      const noChannelStatus = await expectGate(noChannel, 'channel_not_connected')
      expect(noChannelStatus.channel).toBeNull()

      const twoMailboxes = await newImporter('two-mailboxes', [CONNECT_USER_CHANNEL_FEATURE])
      await connectContactsChannel(box, twoMailboxes, { contacts: [contact], mailbox: sandboxMailbox(box, twoMailboxes, 'older') })
      const laterChannel = await connectContactsChannel(box, twoMailboxes, {
        contacts: [contact],
        mailbox: sandboxMailbox(box, twoMailboxes, 'later'),
      })
      const bothConnected = await expectGate(twoMailboxes, null)
      expect(bothConnected.channel?.email).toBe(sandboxMailbox(box, twoMailboxes, 'later'))
      await disconnectChannel(box, twoMailboxes, laterChannel)
      const olderOnly = await expectGate(twoMailboxes, null)
      expect(olderOnly.channel?.email).toBe(sandboxMailbox(box, twoMailboxes, 'older'))

      const clientConfigOnly = await newImporter('client-config-only')
      await connectContactsChannel(box, clientConfigOnly, { contacts: [], withoutUserCredentials: true })
      await expectGate(clientConfigOnly, 'reauth_required')

      const disconnected = await newImporter('disconnected', [CONNECT_USER_CHANNEL_FEATURE])
      const disconnectedChannel = await connectContactsChannel(box, disconnected, { contacts: [contact] })
      await disconnectChannel(box, disconnected, disconnectedChannel)
      await expectGate(disconnected, 'channel_not_connected')

      const flagged = await newImporter('requires-reauth')
      await connectContactsChannel(box, flagged, { contacts: [contact], status: 'requires_reauth', testGraphStatus: 503 })
      const flaggedStatus = await expectGate(flagged, 'reauth_required')
      expect(flaggedStatus.channel?.status, 'the gate answers before any Graph call (a Graph call would answer 503)').toBe('requires_reauth')

      const withoutOrganization = await newImporter('without-organization')
      const orphanChannel = await connectContactsChannel(box, withoutOrganization, { contacts: [contact], withoutOrganization: true })
      await expectGate(withoutOrganization, 'channel_without_organization')
      await softDeleteChannelInDb(orphanChannel)
      await connectContactsChannel(box, withoutOrganization, { contacts: [contact] })
      await expectGate(withoutOrganization, null)

      const scopeless = await newImporter('scopeless')
      await connectContactsChannel(box, scopeless, { contacts: [contact], scopes: SEED_SCOPES_WITHOUT_CONTACTS })
      const scopelessStatus = await expectGate(scopeless, 'contacts_scope_missing')
      expect(scopelessStatus).toMatchObject({ contactsImportEnabled: true, scopeGranted: false })

      const allOrganizations = { Cookie: `om_selected_tenant=${box.tenantId}; om_selected_org=__all__` }
      for (const path of [CONTACTS_STATUS_PATH, CONTACTS_PATH]) {
        const response = await apiRequest(box.request, 'GET', path, { token: box.rootToken, headers: allOrganizations })
        expect(response.status(), `${path} as a super-admin with All organizations`).toBe(400)
        expect(await readJsonSafe<ErrorBody>(response)).toMatchObject({ code: 'organization_scope_required' })
      }
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })
})
