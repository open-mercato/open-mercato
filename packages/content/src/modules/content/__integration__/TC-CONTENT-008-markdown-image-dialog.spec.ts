import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'

test('TC-CONTENT-008: Markdown image dialog fits a phone viewport', async ({ page }) => {
  await login(page, 'superadmin')
  await page.setViewportSize({ width: 375, height: 667 })
  await page.goto('/backend/content/legal-documents/create')

  const editor = page.getByTestId('mdx-editor-container')
  await editor.getByRole('button', { name: 'Insert image', exact: true }).click()

  const dialog = page.getByRole('dialog', { name: 'Upload an image' })
  const cancel = dialog.getByRole('button', { name: 'Cancel' })
  await expect(dialog).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByRole('heading', { name: 'Upload an image' })).toBeInViewport({ ratio: 1 })
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeInViewport({ ratio: 1 })
  await expect(cancel).toBeInViewport({ ratio: 1 })
  await cancel.click()
  await expect(dialog).toBeHidden()
  await expect(editor).toBeVisible()
})
