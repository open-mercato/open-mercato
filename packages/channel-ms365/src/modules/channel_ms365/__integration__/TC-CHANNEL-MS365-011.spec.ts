import { expect, test, type Browser, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  CONTACTS_IMPORT_PAGE_PATH,
  IMPORTER_FEATURES,
  MANAGER_FEATURES,
  SEED_SCOPES_WITHOUT_CONTACTS,
  TEST_SEAM_DISABLED_REASON,
  cancelImport,
  connectContactsChannel,
  createQueuedImport,
  createContactsImportSandbox,
  createPersonWithEmail,
  createSandboxOrganization,
  createSandboxUser,
  disposeContactsImportSandbox,
  graphContact,
  isContactsTestSeamAvailable,
  fetchContactsPage,
  listImportIdsForUser,
  loginAsSandboxUser,
  namedContact,
  readStatus,
  seedPendingLink,
  setContactsImportEnabled,
  startImportOk,
  waitForImportTerminal,
  type ContactsImportSandbox,
  type ErrorBody,
  type GraphContactInput,
  type SandboxUser,
} from './helpers/contactsImportFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const NEW_CONTACT_COUNT = 49
const PEOPLE_LIST_PATH = '/backend/customers/people'
const TOOLBAR_BUTTON_TEST_ID = 'channel-ms365-contacts-import-button'
const ADMIN_FEATURES = [...IMPORTER_FEATURES, 'channel_ms365.configure']

function newContactId(index: number): string {
  return `ui-new-${String(index).padStart(3, '0')}`
}

function contactRow(page: Page, contactId: string) {
  return page.getByRole('row').filter({ has: page.getByTestId(`contacts-import-select-${contactId}`) })
}

async function expectGateAlert(gatePage: Page, gate: string, title: string): Promise<void> {
  await gatePage.goto(CONTACTS_IMPORT_PAGE_PATH, { waitUntil: 'domcontentloaded' })
  const alert = gatePage.locator(`[data-testid="contacts-import-gate"][data-gate="${gate}"]`)
  await expect(alert).toBeVisible({ timeout: 30_000 })
  await expect(alert).toContainText(title)
  if (gate === 'contacts_scope_missing' || gate === 'reauth_required') {
    await expect(alert.getByRole('button', { name: 'Reconnect Microsoft 365' })).toBeVisible()
  }
  await expect(gatePage.getByTestId('contacts-import-selected-count')).toHaveCount(0)
}

async function openGatePage(browser: Browser, user: SandboxUser, gate: string, title: string): Promise<void> {
  const context = await browser.newContext()
  try {
    const gatePage = await context.newPage()
    await loginAsSandboxUser(gatePage, user)
    await expectGateAlert(gatePage, gate, title)
  } finally {
    await context.close()
  }
}

async function openAllOrganizationsGatePage(browser: Browser, tenantId: string): Promise<void> {
  const context = await browser.newContext()
  try {
    const gatePage = await context.newPage()
    await login(gatePage, 'superadmin')
    const baseUrl = process.env.BASE_URL || 'http://localhost:3000'
    await context.addCookies([
      { name: 'om_selected_tenant', value: tenantId, url: baseUrl, sameSite: 'Lax' },
      { name: 'om_selected_org', value: '__all__', url: baseUrl, sameSite: 'Lax' },
    ])
    await expectGateAlert(gatePage, 'organization_scope_required', 'Select an organization')
  } finally {
    await context.close()
  }
}

async function toolbarButtonCount(browser: Browser, user: SandboxUser): Promise<number> {
  const context = await browser.newContext()
  try {
    const peoplePage = await context.newPage()
    await loginAsSandboxUser(peoplePage, user)
    const summary = peoplePage.waitForResponse(
      (response) => response.url().includes('/api/channel_ms365/contacts/status') && response.url().includes('summary=1'),
      { timeout: 30_000 },
    )
    await peoplePage.goto(PEOPLE_LIST_PATH, { waitUntil: 'domcontentloaded' })
    const body = await (await summary).json() as { contactsImportEnabled?: boolean; canConfigure?: boolean }
    if (body.contactsImportEnabled || body.canConfigure) {
      await expect(peoplePage.getByTestId(TOOLBAR_BUTTON_TEST_ID)).toBeVisible({ timeout: 30_000 })
    } else {
      await expect(peoplePage.getByRole('button', { name: 'Name', exact: true })).toBeVisible({ timeout: 30_000 })
    }
    return peoplePage.getByTestId(TOOLBAR_BUTTON_TEST_ID).count()
  } finally {
    await context.close()
  }
}

/**
 * TC-CHANNEL-MS365-011 — contacts import review page.
 *
 * A sandbox user with 52 in-memory Outlook contacts (one without a name, one
 * matching a CRM person, one imported earlier, the rest new) opens the page
 * from the People list toolbar. The spec checks the toolbar button with the
 * flag off (hidden for an employee, shown for an administrator), the gate
 * Alerts (flag off, missing Contacts.Read grant, no resolvable organization, a
 * token Graph answers with 401), the state badges, selection kept across pages,
 * the name inputs that unlock a nameless contact, the confirm dialog (Escape
 * cancels, Cmd/Ctrl+Enter confirms) and the "Import anyway" path of a contact
 * an interrupted import left a pending link for.
 */
test.describe('TC-CHANNEL-MS365-011: contacts import review page', () => {
  test('navigates from People, shows gates and badges, keeps selection across pages and confirms with the keyboard', async ({ page, browser, request }) => {
    test.setTimeout(240_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-011')
      const organizationA = await createSandboxOrganization(sandbox, 'A')
      const organizationB = await createSandboxOrganization(sandbox, 'B')
      const manager = await createSandboxUser(sandbox, { label: 'manager', organizationId: organizationA, features: MANAGER_FEATURES })
      const importer = await createSandboxUser(sandbox, { label: 'importer', organizationId: organizationA, features: IMPORTER_FEATURES })
      const scopeless = await createSandboxUser(sandbox, { label: 'scopeless', organizationId: organizationA, features: IMPORTER_FEATURES })
      const disabledUser = await createSandboxUser(sandbox, { label: 'disabled', organizationId: organizationB, features: IMPORTER_FEATURES })
      const disabledAdmin = await createSandboxUser(sandbox, { label: 'disabled-admin', organizationId: organizationB, features: ADMIN_FEATURES })
      const revoked = await createSandboxUser(sandbox, { label: 'revoked', organizationId: organizationA, features: IMPORTER_FEATURES })
      test.skip(!(await isContactsTestSeamAvailable(sandbox, importer)), TEST_SEAM_DISABLED_REASON)

      const existingEmail = `ui.existing.${sandbox.stamp}@gmail.com`
      await createPersonWithEmail(sandbox, importer, { firstName: 'Existing', lastName: 'Uiperson', email: existingEmail })
      const contacts: GraphContactInput[] = [
        graphContact('ui-needs-name', { displayName: 'Mononym' }),
        namedContact('ui-existing', 'Existing', 'Uiperson', existingEmail),
        namedContact('ui-imported', 'Imported', 'Earlier', `ui.imported.${sandbox.stamp}@gmail.com`),
      ]
      for (let index = 1; index <= NEW_CONTACT_COUNT; index += 1) {
        contacts.push(namedContact(newContactId(index), `New${index}`, 'Uicontact', `ui.new.${index}.${sandbox.stamp}@gmail.com`))
      }
      await setContactsImportEnabled(sandbox, manager, true)
      await connectContactsChannel(sandbox, importer, { contacts })
      await connectContactsChannel(sandbox, scopeless, { contacts: contacts.slice(0, 2), scopes: SEED_SCOPES_WITHOUT_CONTACTS })
      await connectContactsChannel(sandbox, disabledUser, { contacts: contacts.slice(0, 2) })
      await connectContactsChannel(sandbox, revoked, { contacts: contacts.slice(0, 2), testGraphStatus: 401 })

      expect((await readStatus(sandbox, revoked)).gate, 'a revoked token is only found by the Graph call').toBeNull()
      const revokedContacts = await fetchContactsPage(sandbox, revoked)
      expect(revokedContacts.status()).toBe(409)
      expect(await readJsonSafe<ErrorBody>(revokedContacts)).toMatchObject({ code: 'reauth_required' })

      const { importId: earlierImport } = await startImportOk(sandbox, importer, [
        { contactId: 'ui-imported', company: { action: 'none' } },
      ])
      expect((await waitForImportTerminal(sandbox, importer, earlierImport)).createdCount).toBe(1)

      expect(await toolbarButtonCount(browser, disabledUser), 'flag off: an employee sees no toolbar button').toBe(0)
      expect(await toolbarButtonCount(browser, disabledAdmin), 'flag off: an administrator sees the toolbar button').toBe(1)

      await openGatePage(browser, disabledUser, 'contacts_import_disabled', 'Contacts import is turned off')
      await openGatePage(browser, scopeless, 'contacts_scope_missing', 'Contacts access has not been granted yet')
      await openGatePage(browser, revoked, 'reauth_required', 'Reconnect your Microsoft 365 mailbox')
      await openAllOrganizationsGatePage(browser, sandbox.tenantId)

      await loginAsSandboxUser(page, importer)
      await page.goto('/backend/customers/people', { waitUntil: 'domcontentloaded' })
      const toolbarButton = page.getByTestId('channel-ms365-contacts-import-button')
      await expect(toolbarButton).toBeVisible({ timeout: 30_000 })
      await expect(toolbarButton).toHaveText(/Import from Outlook/)
      await toolbarButton.click()
      await expect(page).toHaveURL(new RegExp(`${CONTACTS_IMPORT_PAGE_PATH}$`))

      const pageNumber = page.getByTestId('contacts-import-page-number')
      const selectedCount = page.getByTestId('contacts-import-selected-count')
      await expect(pageNumber).toHaveText('Page 1', { timeout: 30_000 })
      await expect(contactRow(page, newContactId(1))).toBeVisible({ timeout: 30_000 })
      await expect(page.getByTestId(`contacts-import-select-${newContactId(48)}`)).toHaveCount(0)

      await expect(contactRow(page, newContactId(1)).getByText('New', { exact: true })).toBeVisible()
      await expect(contactRow(page, 'ui-existing').getByText('In CRM', { exact: true })).toBeVisible()
      await expect(contactRow(page, 'ui-imported').getByText('Imported', { exact: true })).toBeVisible()
      await expect(page.getByTestId('contacts-import-select-ui-existing')).toBeDisabled()
      await expect(page.getByTestId('contacts-import-select-ui-imported')).toBeDisabled()

      await page.getByTestId(`contacts-import-select-${newContactId(1)}`).click()
      await expect(selectedCount).toHaveText('1 selected')

      await page.getByRole('button', { name: 'Next', exact: true }).click()
      await expect(pageNumber).toHaveText('Page 2')
      await expect(contactRow(page, newContactId(49))).toBeVisible({ timeout: 30_000 })
      await page.getByTestId(`contacts-import-select-${newContactId(49)}`).click()
      await expect(selectedCount).toHaveText('2 selected')

      await page.getByRole('button', { name: 'Previous', exact: true }).click()
      await expect(pageNumber).toHaveText('Page 1')
      await expect(page.getByTestId(`contacts-import-select-${newContactId(1)}`)).toBeChecked({ timeout: 30_000 })
      await expect(selectedCount).toHaveText('2 selected')

      const nameless = page.getByTestId('contacts-import-select-ui-needs-name')
      await expect(nameless).toBeDisabled()
      const namelessRow = contactRow(page, 'ui-needs-name')
      await namelessRow.getByLabel('First name').fill('Mono')
      await expect(nameless).toBeDisabled()
      await namelessRow.getByLabel('Last name').fill('Nym')
      await expect(nameless).toBeEnabled()
      await nameless.click()
      await expect(selectedCount).toHaveText('3 selected')

      const importButton = page.getByRole('button', { name: 'Import 3 contacts' })
      await importButton.click()
      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toBeVisible()
      await expect(dialog).toContainText('Import 3 contacts?')
      await page.keyboard.press('Escape')
      await expect(dialog).toBeHidden()
      await expect(selectedCount).toHaveText('3 selected')
      expect((await readStatus(sandbox, importer)).latestImport?.id, 'Escape starts no import').toBe(earlierImport)

      await importButton.click()
      await expect(dialog).toBeVisible()
      const cancelButton = dialog.getByRole('button', { name: 'Cancel', exact: true })
      await cancelButton.focus()
      await expect(cancelButton).toBeFocused()
      await page.keyboard.press('ControlOrMeta+Enter')
      await expect(dialog).toBeHidden()
      await expect(page.getByText('Import started for 3 contacts.')).toBeVisible({ timeout: 20_000 })

      let startedImportId: string | undefined
      await expect
        .poll(async () => {
          startedImportId = (await listImportIdsForUser(importer.id))[0]
          return Boolean(startedImportId) && startedImportId !== earlierImport
        }, { timeout: 30_000 })
        .toBe(true)
      const record = await waitForImportTerminal(sandbox, importer, startedImportId as string)
      expect(record.itemCount).toBe(3)
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })
  test('a contact with a pending link from an interrupted import is imported through the Import anyway toggle', async ({ page, request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-011-anyway')
      const organizationId = await createSandboxOrganization(sandbox, 'A')
      const manager = await createSandboxUser(sandbox, { label: 'manager', organizationId, features: MANAGER_FEATURES })
      const importer = await createSandboxUser(sandbox, { label: 'importer', organizationId, features: IMPORTER_FEATURES })
      test.skip(!(await isContactsTestSeamAvailable(sandbox, importer)), TEST_SEAM_DISABLED_REASON)
      await setContactsImportEnabled(sandbox, manager, true)
      await connectContactsChannel(sandbox, importer, {
        contacts: [namedContact('ui-pending', 'Pending', 'Anyway', `ui.pending.${sandbox.stamp}@gmail.com`)],
      })
      const interrupted = await createQueuedImport(sandbox, importer, [{ contactId: 'ui-pending', company: { action: 'none' } }])
      expect((await cancelImport(sandbox, importer, interrupted.importId)).status()).toBe(200)
      await seedPendingLink({
        tenantId: importer.tenantId,
        organizationId,
        userId: importer.id,
        contactId: 'ui-pending',
        importId: interrupted.importId,
      })

      await loginAsSandboxUser(page, importer)
      await page.goto(CONTACTS_IMPORT_PAGE_PATH, { waitUntil: 'domcontentloaded' })
      const row = contactRow(page, 'ui-pending')
      await expect(row).toBeVisible({ timeout: 30_000 })
      await expect(row.getByText('Interrupted import', { exact: true })).toBeVisible()
      const toggle = page.getByTestId('contacts-import-anyway-ui-pending')
      await expect(toggle).toBeVisible()
      await page.getByTestId('contacts-import-select-ui-pending').click()
      await toggle.click()

      const startRequest = page.waitForRequest(
        (candidate) => candidate.method() === 'POST' && new URL(candidate.url()).pathname === '/api/channel_ms365/contacts/imports',
      )
      await page.getByRole('button', { name: 'Import 1 contacts' }).click()
      const dialog = page.getByRole('alertdialog')
      await expect(dialog).toContainText('imported anyway')
      await dialog.getByRole('button', { name: 'Import', exact: true }).click()
      const sent = (await startRequest).postDataJSON() as { items: Array<{ contactId: string; confirmNoDuplicate?: boolean }> }
      expect(sent.items).toEqual([expect.objectContaining({ contactId: 'ui-pending', confirmNoDuplicate: true })])

      let importId: string | undefined
      await expect
        .poll(async () => {
          importId = (await listImportIdsForUser(importer.id))[0]
          return Boolean(importId) && importId !== interrupted.importId
        }, { timeout: 30_000 })
        .toBe(true)
      const record = await waitForImportTerminal(sandbox, importer, importId as string)
      expect(record).toMatchObject({ status: 'completed', createdCount: 1 })
      await expect(row.getByText('Imported', { exact: true })).toBeVisible({ timeout: 30_000 })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })
})
