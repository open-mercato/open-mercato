import { expect, test, type Page } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { fillControlledInput } from '@open-mercato/core/helpers/integration/ui'

const LIST_PATH = '/backend/roles'
const CREATE_PATH = '/backend/roles/create'

const historyIndex = (page: Page) =>
  page.evaluate(() => (window as Window & { navigation?: { currentEntry?: { index?: number } } }).navigation?.currentEntry?.index ?? -1)

const openCreateFromList = async (page: Page) => {
  await page.getByRole('main').locator(`a[href="${CREATE_PATH}"]`).first().click()
  await expect(page).toHaveURL((url) => url.pathname === CREATE_PATH)
}

const leaveCreateByCancel = async (page: Page) => {
  await page.getByRole('main').getByRole('link', { name: 'Cancel', exact: true }).first().click()
  await expect(page).toHaveURL((url) => url.pathname === LIST_PATH)
}

const nameInput = (page: Page) => page.getByRole('main').getByRole('textbox').first()

const unsavedDialog = (page: Page) => page.getByRole('alertdialog')

const keepEditing = async (page: Page, expectedIndex: number, value: string) => {
  await unsavedDialog(page).getByRole('button', { name: 'Keep editing', exact: true }).click()
  await expect(unsavedDialog(page)).toBeHidden()
  await expect(page).toHaveURL((url) => url.pathname === CREATE_PATH)
  await expect.poll(() => historyIndex(page)).toBe(expectedIndex)
  await expect(nameInput(page)).toHaveValue(value)
}

const discardChanges = async (page: Page) => {
  await unsavedDialog(page).getByRole('button', { name: 'Discard changes', exact: true }).click()
  await expect(unsavedDialog(page)).toBeHidden()
}

test.describe('TC-UI-007: CrudForm unsaved-changes guard on browser history traversal', () => {
  test.beforeEach(async ({ page }) => {
    await login(page, 'admin')
    await page.goto(LIST_PATH)
    await expect(page.getByRole('main').locator(`a[href="${CREATE_PATH}"]`).first()).toBeVisible()
  })

  test('Forward from a dirty form asks first, restores the entry on Keep editing and follows it on Discard', async ({ page }) => {
    await openCreateFromList(page)
    await leaveCreateByCancel(page)
    await page.goBack()
    await expect(page).toHaveURL((url) => url.pathname === CREATE_PATH)
    const formIndex = await historyIndex(page)
    expect(formIndex).toBeGreaterThan(0)

    const draft = 'QA history forward draft'
    await fillControlledInput(nameInput(page), draft)

    await page.goForward()
    await expect(unsavedDialog(page)).toBeVisible()
    await keepEditing(page, formIndex, draft)

    await page.goForward()
    await expect(unsavedDialog(page)).toBeVisible()
    await discardChanges(page)
    await expect(page).toHaveURL((url) => url.pathname === LIST_PATH)
    await expect.poll(() => historyIndex(page)).toBe(formIndex + 1)
  })

  test('A multi-entry jump back from a dirty form is reversed and replayed to the chosen entry', async ({ page }) => {
    const listIndex = await historyIndex(page)
    await openCreateFromList(page)
    await leaveCreateByCancel(page)
    await openCreateFromList(page)
    const formIndex = await historyIndex(page)
    expect(formIndex).toBe(listIndex + 3)

    const draft = 'QA history jump draft'
    await fillControlledInput(nameInput(page), draft)

    await page.evaluate(() => window.history.go(-3))
    await expect(unsavedDialog(page)).toBeVisible()
    await keepEditing(page, formIndex, draft)

    await page.evaluate(() => window.history.go(-3))
    await expect(unsavedDialog(page)).toBeVisible()
    await discardChanges(page)
    await expect(page).toHaveURL((url) => url.pathname === LIST_PATH)
    await expect.poll(() => historyIndex(page)).toBe(listIndex)
  })
})
