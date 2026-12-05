import { expect, test, type Page } from '@playwright/test'
import {
  CONTACTS_IMPORT_PAGE_PATH,
  IMPORTER_FEATURES,
  MANAGER_FEATURES,
  TEST_SEAM_DISABLED_REASON,
  backdateImport,
  connectContactsChannel,
  createContactsImportSandbox,
  createQueuedImport,
  createSandboxOrganization,
  createSandboxUser,
  disposeContactsImportSandbox,
  isContactsTestSeamAvailable,
  listImportIdsForUser,
  loginAsSandboxUser,
  namedContact,
  readImport,
  setContactsImportEnabled,
  waitForImportStatus,
  waitForImportTerminal,
  type ContactsImportSandbox,
  type ImportRecord,
  type SandboxUser,
} from './helpers/contactsImportFixtures'

export const integrationMeta = { dependsOnModules: ['customers'] }

const CONTACT_IDS = ['ui12-1', 'ui12-2', 'ui12-3']
const EVENTS_STREAM_ROUTE = '**/api/events/stream**'
const PROGRESS_ACTIVE_ROUTE = '**/api/progress/active**'
const OLDER_THAN_A_DAY_SECONDS = 25 * 60 * 60

type Prepared = { importer: SandboxUser; names: string[] }

async function prepare(sandbox: ContactsImportSandbox): Promise<Prepared> {
  const organizationId = await createSandboxOrganization(sandbox, 'A')
  const manager = await createSandboxUser(sandbox, { label: 'manager', organizationId, features: MANAGER_FEATURES })
  const importer = await createSandboxUser(sandbox, { label: 'importer', organizationId, features: IMPORTER_FEATURES })
  test.skip(!(await isContactsTestSeamAvailable(sandbox, importer)), TEST_SEAM_DISABLED_REASON)
  const names = CONTACT_IDS.map((_contactId, index) => `Imp${index + 1}${sandbox.stamp.replace(/[^a-z0-9]/g, '')}`)
  await setContactsImportEnabled(sandbox, manager, true)
  await connectContactsChannel(sandbox, importer, {
    contacts: CONTACT_IDS.map((contactId, index) =>
      namedContact(contactId, names[index], 'Uitwelve', `${contactId}.${sandbox.stamp}@gmail.com`)),
  })
  return { importer, names }
}

async function selectAllContacts(page: Page): Promise<void> {
  await page.goto(CONTACTS_IMPORT_PAGE_PATH, { waitUntil: 'domcontentloaded' })
  for (const contactId of CONTACT_IDS) {
    const checkbox = page.getByTestId(`contacts-import-select-${contactId}`)
    await expect(checkbox).toBeEnabled({ timeout: 30_000 })
    await checkbox.click()
  }
  await expect(page.getByTestId('contacts-import-selected-count')).toHaveText(`${CONTACT_IDS.length} selected`)
}

async function openConfirmDialog(page: Page) {
  await page.getByRole('button', { name: `Import ${CONTACT_IDS.length} contacts` }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog).toBeVisible()
  return dialog
}

async function waitForStartedImport(importer: SandboxUser): Promise<string> {
  let importId: string | undefined
  await expect
    .poll(async () => {
      importId = (await listImportIdsForUser(importer.id))[0]
      return Boolean(importId)
    }, { timeout: 30_000 })
    .toBe(true)
  return importId as string
}

function setPageVisibility(page: Page, state: 'hidden' | 'visible'): Promise<void> {
  return page.evaluate((visibility) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => visibility === 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

function createdPersonIds(record: ImportRecord): string[] {
  return record.results
    .filter((entry) => entry.outcome === 'created' && typeof entry.personEntityId === 'string')
    .map((entry) => entry.personEntityId as string)
}

/**
 * TC-CHANNEL-MS365-012 — import from the review page and follow its progress.
 *
 * The review page starts an import, follows it through the progress job, and
 * shows the result panel; its "Open imported people" link opens the People list
 * filtered by `ids`, which renders an "Imported people (N)" chip and keeps the
 * other URL parameters while the user searches and sorts. Going back to (or
 * reloading) the review page restores the result panel from
 * `status.latestImport` (the page keeps no URL state); an import finished more
 * than 24 hours ago only shows the *Last import* link. Also covers the
 * "Import queued" Alert with cancel on a held import, and a completion that
 * happens while the page is hidden. Fixtures live in a sandbox organization
 * removed in `finally`.
 */
test.describe('TC-CHANNEL-MS365-012: contacts import progress and result', () => {
  test('completes an import, lists outcomes, marks rows imported and opens the filtered People list', async ({ page, request }) => {
    test.setTimeout(240_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-012-result')
      const { importer, names } = await prepare(sandbox)
      await loginAsSandboxUser(page, importer)
      await selectAllContacts(page)
      const dialog = await openConfirmDialog(page)
      await dialog.getByRole('button', { name: 'Import', exact: true }).click()
      await expect(page.getByText(`Import started for ${CONTACT_IDS.length} contacts.`)).toBeVisible({ timeout: 20_000 })

      const importId = await waitForStartedImport(importer)
      const record = await waitForImportTerminal(sandbox, importer, importId)
      expect(record).toMatchObject({ status: 'completed', createdCount: CONTACT_IDS.length })
      const personIds = createdPersonIds(record)
      expect(personIds).toHaveLength(CONTACT_IDS.length)

      const resultPanel = page.getByTestId('contacts-import-result')
      await expect(resultPanel).toBeVisible({ timeout: 60_000 })
      await expect(resultPanel).toContainText('Import result')
      await expect(resultPanel).toContainText(`${CONTACT_IDS.length} imported, 0 skipped, 0 failed`)
      for (const contactId of CONTACT_IDS) {
        const row = page.getByRole('row').filter({ has: page.getByTestId(`contacts-import-select-${contactId}`) })
        await expect(row.getByText('Imported', { exact: true })).toBeVisible({ timeout: 30_000 })
      }

      expect(new URL(page.url()).searchParams.get('importId')).toBeNull()
      await resultPanel.getByRole('link', { name: 'Open imported people' }).click()
      await expect(page).toHaveURL(/\/backend\/customers\/people\?/)

      await page.goBack()
      await expect(page).toHaveURL(new RegExp(`${CONTACTS_IMPORT_PAGE_PATH}$`))
      await expect(resultPanel).toBeVisible({ timeout: 30_000 })
      await expect(resultPanel).toContainText(`${CONTACT_IDS.length} imported, 0 skipped, 0 failed`)
      await page.reload({ waitUntil: 'domcontentloaded' })
      await expect(resultPanel).toBeVisible({ timeout: 30_000 })
      await expect(resultPanel).toContainText(`${CONTACT_IDS.length} imported, 0 skipped, 0 failed`)
      expect(new URL(page.url()).searchParams.get('importId')).toBeNull()

      await resultPanel.getByRole('link', { name: 'Open imported people' }).click()
      await expect(page).toHaveURL(/\/backend\/customers\/people\?/)
      const landedIds = (new URL(page.url()).searchParams.get('ids') ?? '').split(',').filter(Boolean).sort()
      expect(landedIds).toEqual([...personIds].sort())

      const chip = page.getByTestId('customers-people-ids-filter-chip')
      await expect(chip).toBeVisible({ timeout: 30_000 })
      await expect(chip).toContainText(`Imported people (${CONTACT_IDS.length})`)
      for (const name of names) {
        await expect(page.getByText(`${name} Uitwelve`).first()).toBeVisible({ timeout: 30_000 })
      }
      const nameSortButton = page.getByRole('button', { name: 'Name', exact: true })
      const peopleTable = page.getByRole('table').filter({ has: nameSortButton })
      const peopleRows = peopleTable.getByRole('row').filter({ has: page.getByRole('cell') })
      await expect(peopleRows).toHaveCount(CONTACT_IDS.length)

      const searchInput = page.getByPlaceholder(/Search by name/i)
      await searchInput.fill(names[0])
      await expect.poll(() => new URL(page.url()).searchParams.get('search'), { timeout: 15_000 }).toBe(names[0])
      expect(new URL(page.url()).searchParams.get('ids')?.split(',').sort()).toEqual([...personIds].sort())
      await expect(peopleRows).toHaveCount(1, { timeout: 15_000 })

      await peopleTable.getByRole('button', { name: 'Name', exact: true }).click()
      await expect.poll(() => new URL(page.url()).searchParams.get('sortField'), { timeout: 15_000 }).toBe('name')
      const sortedUrl = new URL(page.url())
      expect(sortedUrl.searchParams.get('search')).toBe(names[0])
      expect(sortedUrl.searchParams.get('ids')?.split(',').sort()).toEqual([...personIds].sort())

      await chip.getByRole('button', { name: 'Show all people' }).click()
      await expect(chip).toBeHidden()
      await expect.poll(() => new URL(page.url()).searchParams.get('ids'), { timeout: 15_000 }).toBeNull()
      expect(new URL(page.url()).searchParams.get('search')).toBe(names[0])

      const backdated = await backdateImport(sandbox, importer, { importId, ageSeconds: OLDER_THAN_A_DAY_SECONDS })
      expect(backdated.status(), await backdated.text()).toBe(200)
      await page.goto(CONTACTS_IMPORT_PAGE_PATH, { waitUntil: 'domcontentloaded' })
      const lastImport = page.getByTestId('contacts-import-last-import')
      await expect(lastImport).toBeVisible({ timeout: 30_000 })
      await expect(lastImport).toContainText('Last import: Completed')
      await expect(resultPanel).toBeHidden()
      await lastImport.click()
      await expect(resultPanel).toBeVisible({ timeout: 30_000 })
      await expect(resultPanel).toContainText(`${CONTACT_IDS.length} imported, 0 skipped, 0 failed`)
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('re-fetches the import on becoming visible when it finished while the page was hidden and progress updates were blocked', async ({ page, request }) => {
    test.setTimeout(240_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-012-hidden')
      const { importer } = await prepare(sandbox)
      await page.route(EVENTS_STREAM_ROUTE, (route) => route.abort())
      await loginAsSandboxUser(page, importer)
      await selectAllContacts(page)
      const dialog = await openConfirmDialog(page)
      await page.route(PROGRESS_ACTIVE_ROUTE, (route) => route.abort())
      await setPageVisibility(page, 'hidden')
      await dialog.getByRole('button', { name: 'Import', exact: true }).click()

      const importId = await waitForStartedImport(importer)
      const record = await waitForImportTerminal(sandbox, importer, importId)
      expect(record.status).toBe('completed')
      const resultPanel = page.getByTestId('contacts-import-result')
      await expect(page.getByTestId('contacts-import-active')).toBeVisible()
      await expect(resultPanel).toBeHidden()

      const refetch = page.waitForRequest(
        (candidate) => candidate.method() === 'GET' && new URL(candidate.url()).pathname === `/api/channel_ms365/contacts/imports/${importId}`,
        { timeout: 30_000 },
      )
      await setPageVisibility(page, 'visible')
      await refetch

      await expect(resultPanel).toBeVisible({ timeout: 30_000 })
      await expect(resultPanel).toContainText(`${CONTACT_IDS.length} imported, 0 skipped, 0 failed`)
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined)
      await disposeContactsImportSandbox(sandbox)
    }
  })

  test('a held queued import shows the Import queued Alert and can be cancelled from the page', async ({ page, request }) => {
    test.setTimeout(180_000)
    let sandbox: ContactsImportSandbox | null = null
    try {
      sandbox = await createContactsImportSandbox(request, 'tc-ms365-012-queued')
      const { importer } = await prepare(sandbox)
      const { importId } = await createQueuedImport(
        sandbox,
        importer,
        CONTACT_IDS.map((contactId) => ({ contactId, company: { action: 'none' as const } })),
      )
      await loginAsSandboxUser(page, importer)
      await page.goto(CONTACTS_IMPORT_PAGE_PATH, { waitUntil: 'domcontentloaded' })

      expect((await readImport(sandbox, importer, importId)).effectiveStatus).toBe('queued')
      const active = page.getByTestId('contacts-import-active')
      await expect(active).toBeVisible({ timeout: 30_000 })
      await expect(active).toContainText('Import queued')
      await active.getByRole('button', { name: 'Cancel import' }).click()

      const cancelled = await waitForImportStatus(sandbox, importer, importId, ['cancelled'], { drain: false })
      expect(cancelled).toMatchObject({ status: 'cancelled', createdCount: 0 })
      await expect(active).toBeHidden({ timeout: 30_000 })
    } finally {
      await disposeContactsImportSandbox(sandbox)
    }
  })
})
