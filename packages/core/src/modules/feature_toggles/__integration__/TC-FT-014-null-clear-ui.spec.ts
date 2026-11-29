import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { login } from '@open-mercato/core/helpers/integration/auth'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import {
  createFeatureToggleFixture,
  deleteFeatureToggleIfExists,
} from '@open-mercato/core/helpers/integration/featureTogglesFixtures'

// Browser follow-up requested on the #9725 fix's QA (TC-FT-013 covers the API
// null-clear contract). The edit form's own clear contract sends '' rather than
// null (see the PR body), a path that already worked before the command change —
// this guards it keeps working now that description/category assignment is
// conditional on `!== undefined` instead of `??`.
test.describe('TC-FT-014: Global feature toggle edit form clears description/category and keeps them cleared', () => {
  test('clearing description/category via the UI survives a reload', async ({ page, request }) => {
    const token = await getAuthToken(request, 'superadmin')
    const identifier = `qa_null_clear_ui_${randomUUID().replace(/-/g, '')}`
    let toggleId: string | null = null

    try {
      toggleId = await createFeatureToggleFixture(request, token, {
        identifier,
        name: 'QA Null Clear UI',
        description: 'Stale description',
        category: 'stale-category',
        type: 'boolean',
        defaultValue: true,
      })

      await login(page, 'superadmin')
      await page.goto(`/backend/feature-toggles/global/${toggleId}/edit`, { waitUntil: 'domcontentloaded' })
      await expect(page).toHaveURL(new RegExp(`/backend/feature-toggles/global/${toggleId}/edit$`, 'i'))

      const descriptionInput = page.locator('[data-crud-field-id="description"] textarea').first()
      const categoryInput = page.locator('[data-crud-field-id="category"] input').first()
      await expect(descriptionInput).toHaveValue('Stale description')
      await expect(categoryInput).toHaveValue('stale-category')

      await descriptionInput.fill('')
      await categoryInput.fill('')
      await page.getByRole('button', { name: 'Save' }).first().click()

      await expect(page).toHaveURL(/\/backend\/feature-toggles\/global(?:\?.*)?$/)

      await page.goto(`/backend/feature-toggles/global/${toggleId}/edit`, { waitUntil: 'domcontentloaded' })
      await expect(page).toHaveURL(new RegExp(`/backend/feature-toggles/global/${toggleId}/edit$`, 'i'))
      await expect(page.locator('[data-crud-field-id="description"] textarea').first()).toHaveValue('')
      await expect(page.locator('[data-crud-field-id="category"] input').first()).toHaveValue('')
    } finally {
      await deleteFeatureToggleIfExists(request, token, toggleId)
    }
  })
})
