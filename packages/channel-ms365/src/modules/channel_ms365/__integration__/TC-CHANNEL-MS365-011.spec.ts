import { expect, test, type Browser, type Page } from '@playwright/test'
import { readJsonSafe } from '@open-mercato/core/helpers/integration/generalFixtures'
import {
  CONTACTS_IMPORT_PAGE_PATH,
  CONTACTS_STATUS_PATH,
  IMPORTER_FEATURES,
  MANAGER_FEATURES,
  SEED_SCOPES_WITHOUT_CONTACTS,
  TEST_SEAM_DISABLED_REASON,
  callAs,
  connectContactsChannel,
  createContactsImportSandbox,
  createPersonWithEmail,
  createSandboxOrganization,
  createSandboxUser,
  disposeContactsImportSandbox,
  graphContact,
  isContactsTestSeamAvailable,
  loginAsSandboxUser,
  namedContact,
  setContactsImportEnabled,
  startImportOk,
  waitForImportTerminal,
  type ContactsImportSandbox,
  type GraphContactInput,
  type SandboxUser,
} from './helpers/contactsImportFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const NEW_CONTACT_COUNT = 49

function newContactId(index: number): string {
  return `ui-new-${String(index).padStart(3, '0')}`
}

function contactRow(page: Page, contactId: string) {
  return page.getByRole('row').filter({ has: page.getByTestId(`contacts-import-select-${contactId}`) })
}

async function openGatePage(browser: Browser, user: SandboxUser, gate: string, title: string): Promise<void> {
  const context = await browser.newContext()
  try {
    const gatePage = await context.newPage()
    await loginAsSandboxUser(gatePage, user)
    await gatePage.goto(CONTACTS_IMPORT_PAGE_PATH, { waitUntil: 'domcontentloaded' })
    const alert = gatePage.locator(`[data-testid="contacts-import-gate"][data-gate="${gate}"]`)
    await expect(alert).toBeVisible({ timeout: 30_000 })
    await expect(alert).toContainText(title)
    if (gate === 'contacts_scope_missing') {
      await expect(alert.getByRole('button', { name: 'Reconnect Microsoft 365' })).toBeVisible()
    }
    await expect(gatePage.getByTestId('contacts-import-selected-count')).toHaveCount(0)
  } finally {
    await context.close()
  }
}

/**
 * TC-CHANNEL-MS365-011 — contacts import review page.
 *
 * A sandbox user with 52 in-memory Outlook contacts (one without a name, one
 * matching a CRM person, one imported earlier, the rest new) opens the page
 * from the People list toolbar. The spec checks the gate Alerts for a disabled
 * organization and a missing Contacts.Read grant, the state badges, selection
 * kept across pages, the name inputs that unlock a nameless contact, and the
 * confirm dialog (Escape cancels, Cmd/Ctrl+Enter confirms).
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

      const { importId: earlierImport } = await startImportOk(sandbox, importer, [
        { contactId: 'ui-imported', company: { action: 'none' } },
      ])
      expect((await waitForImportTerminal(sandbox, importer, earlierImport)).createdCount).toBe(1)

      await openGatePage(browser, disabledUser, 'contacts_import_disabled', 'Contacts import is turned off')
      await openGatePage(browser, scopeless, 'contacts_scope_missing', 'Contacts access has not been granted yet')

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
      const statusAfterEscape = await callAs(sandbox, importer, 'GET', CONTACTS_STATUS_PATH)
      expect((await readJsonSafe<{ activeImport: unknown }>(statusAfterEscape))?.activeImport ?? null).toBeNull()

      await importButton.click()
      await expect(dialog).toBeVisible()
      await dialog.getByRole('button', { name: 'Import', exact: true }).focus()
      await page.keyboard.press('ControlOrMeta+Enter')
      await expect(dialog).toBeHidden()
      await expect(page.getByText('Import started for 3 contacts.')).toBeVisible({ timeout: 20_000 })

      const activeSandbox = sandbox
      const started: { importId: string | null } = { importId: null }
      await expect
        .poll(async () => {
          const response = await callAs(activeSandbox, importer, 'GET', CONTACTS_STATUS_PATH)
          const body = await readJsonSafe<{ activeImport: { id: string } | null }>(response)
          if (body?.activeImport?.id) started.importId = body.activeImport.id
          if (started.importId) return true
          return page.getByTestId('contacts-import-result').isVisible()
        }, { timeout: 30_000 })
        .toBe(true)
      if (started.importId) {
        const record = await waitForImportTerminal(activeSandbox, importer, started.importId)
        expect(record.itemCount).toBe(3)
      }
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })
})
