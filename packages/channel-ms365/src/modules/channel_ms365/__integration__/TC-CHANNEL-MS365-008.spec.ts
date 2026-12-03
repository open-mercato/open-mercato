import { expect, test } from '@playwright/test'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  IMPORTER_FEATURES,
  MANAGER_FEATURES,
  TEST_SEAM_DISABLED_REASON,
  callAs,
  connectContactsChannel,
  contactById,
  createCompanyWithDomain,
  createContactsImportSandbox,
  createPersonWithEmail,
  createSandboxOrganization,
  createSandboxUser,
  disposeContactsImportSandbox,
  fetchContactsPage,
  graphContact,
  isContactsTestSeamAvailable,
  listAllContacts,
  namedContact,
  sandboxDomain,
  setContactsImportEnabled,
  type ContactsImportSandbox,
  type ContactsPage,
  type ErrorBody,
} from './helpers/contactsImportFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const FREE_MAIL_DOMAINS_PATH = '/api/customers/settings/free-mail-domains'

/**
 * TC-CHANNEL-MS365-008 — `GET contacts` matching against the CRM.
 *
 * Seeds in-memory Outlook contacts through the test seam and CRM fixtures
 * through the customers API, then checks the per-contact state, the company
 * suggestion, the organization override of the free-mail list (cross-phase
 * seam with TC-CRM-FREEMAIL-001), organization isolation of company matches,
 * cursor paging, and a tampered cursor. The spec row names `poczta.fm` as the
 * added domain, but it is already a default free-mail domain, so a sandbox
 * domain plays that role.
 */
test.describe('TC-CHANNEL-MS365-008: contacts matching', () => {
  test('matches people, companies and free-mail domains, pages with a cursor and rejects a tampered cursor', async ({ request }) => {
    test.setTimeout(120_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-008')
      const organizationA = await createSandboxOrganization(sandbox, 'A')
      const organizationB = await createSandboxOrganization(sandbox, 'B')
      const managerA = await createSandboxUser(sandbox, { label: 'manager-a', organizationId: organizationA, features: MANAGER_FEATURES })
      const managerB = await createSandboxUser(sandbox, { label: 'manager-b', organizationId: organizationB, features: MANAGER_FEATURES })
      const importer = await createSandboxUser(sandbox, { label: 'importer', organizationId: organizationA, features: IMPORTER_FEATURES })
      test.skip(!(await isContactsTestSeamAvailable(sandbox, importer)), TEST_SEAM_DISABLED_REASON)

      const knownDomain = sandboxDomain(sandbox, 'known')
      const companyDomain = sandboxDomain(sandbox, 'acme')
      const newDomain = sandboxDomain(sandbox, 'globex')
      const regionalMailDomain = sandboxDomain(sandbox, 'regional-mail')
      const knownEmail = `known.person@${knownDomain}`
      const existingPersonId = await createPersonWithEmail(sandbox, importer, { firstName: 'Known', lastName: 'Person', email: knownEmail })
      const companyA = await createCompanyWithDomain(sandbox, managerA, { displayName: `Acme ${sandbox.stamp}`, domain: companyDomain })
      const companyB = await createCompanyWithDomain(sandbox, managerB, { displayName: `Acme B ${sandbox.stamp}`, domain: companyDomain })

      await setContactsImportEnabled(sandbox, managerA, true)
      await connectContactsChannel(sandbox, importer, {
        contacts: [
          namedContact('c-existing', 'Known', 'Person', knownEmail),
          namedContact('c-company', 'Jan', 'Acme', `jan@${companyDomain}`, 'Acme'),
          namedContact('c-new', 'Ola', 'Globex', `ola@${newDomain}`, 'Globex Ltd'),
          namedContact('c-gmail', 'Gina', 'Mail', 'gina.tc008@gmail.com'),
          graphContact('c-mononym', { displayName: 'Mononym' }),
          namedContact('c-regional', 'Piotr', 'Regional', `piotr@${regionalMailDomain}`),
          namedContact('c-wp', 'Wanda', 'Wp', 'wanda.tc008@wp.pl'),
        ],
      })

      const before = await listAllContacts(sandbox, importer)
      expect(before.map((item) => item.contactId).sort()).toEqual(
        ['c-company', 'c-existing', 'c-gmail', 'c-mononym', 'c-new', 'c-regional', 'c-wp'].sort(),
      )

      const existing = contactById(before, 'c-existing')
      expect(existing.state).toBe('existing')
      expect(existing.existingPeople.map((person) => person.entityId)).toContain(existingPersonId)

      const atCompany = contactById(before, 'c-company')
      expect(atCompany.state).toBe('new')
      expect(atCompany.company.type).toBe('existing')
      if (atCompany.company.type === 'existing') {
        expect(atCompany.company.domain).toBe(companyDomain)
        expect(atCompany.company.companies[0]?.entityId).toBe(companyA)
        expect(atCompany.company.companies.map((company) => company.entityId)).not.toContain(companyB)
      }

      const atNewDomain = contactById(before, 'c-new')
      expect(atNewDomain.company).toMatchObject({ type: 'new', domain: newDomain })
      if (atNewDomain.company.type === 'new') expect(atNewDomain.company.suggestedName.length).toBeGreaterThan(0)

      expect(contactById(before, 'c-gmail').company).toEqual({ type: 'none', reason: 'free_mail' })
      expect(contactById(before, 'c-mononym').needsName).toBe(true)
      expect(contactById(before, 'c-new').needsName).toBe(false)
      expect(contactById(before, 'c-regional').company).toMatchObject({ type: 'new', domain: regionalMailDomain })
      expect(contactById(before, 'c-wp').company).toEqual({ type: 'none', reason: 'free_mail' })

      const override = await callAs(sandbox, managerA, 'PUT', FREE_MAIL_DOMAINS_PATH, {
        data: { additional: [regionalMailDomain], excluded: ['wp.pl'] },
      })
      expect(override.status(), await override.text()).toBe(200)
      const after = await listAllContacts(sandbox, importer)
      expect(contactById(after, 'c-regional').company).toEqual({ type: 'none', reason: 'free_mail' })
      expect(contactById(after, 'c-wp').company).toMatchObject({ type: 'new', domain: 'wp.pl' })

      const seen: string[] = []
      let cursor: string | undefined
      let lastPage: ContactsPage | null = null
      let firstCursor: string | null = null
      for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
        const response = await fetchContactsPage(sandbox, importer, { cursor, pageSize: 2 })
        expect(response.status()).toBe(200)
        const page = (await readJsonSafe<ContactsPage>(response)) as ContactsPage
        expect(page.pageSize).toBe(2)
        expect(page.items.length).toBeLessThanOrEqual(2)
        seen.push(...page.items.map((item) => item.contactId))
        lastPage = page
        if (!page.hasMore) break
        expect(typeof page.nextCursor).toBe('string')
        if (!firstCursor) firstCursor = page.nextCursor
        cursor = page.nextCursor as string
      }
      expect(lastPage?.hasMore).toBe(false)
      expect(lastPage?.nextCursor).toBeNull()
      expect(seen.length).toBe(7)
      expect(new Set(seen).size).toBe(7)

      expect(firstCursor).not.toBeNull()
      const tamperedCursors = [
        `${firstCursor as string}!`,
        Buffer.from(JSON.stringify({ v: 1, offset: 100_001 })).toString('base64url'),
        Buffer.from(JSON.stringify({ v: 2, offset: 2 })).toString('base64url'),
      ]
      for (const tampered of tamperedCursors) {
        const response = await fetchContactsPage(sandbox, importer, { cursor: tampered, pageSize: 2 })
        expect(response.status(), `cursor ${tampered} should be rejected`).toBe(400)
        expect(await readJsonSafe<ErrorBody>(response)).toMatchObject({ code: 'invalid_cursor' })
      }
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })
})
