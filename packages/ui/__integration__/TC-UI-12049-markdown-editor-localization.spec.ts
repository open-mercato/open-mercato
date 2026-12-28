import { expect, test } from '@playwright/test'
import { getAuthToken } from '@open-mercato/core/helpers/integration/api'
import { setAuthSessionCookies } from '@open-mercato/core/helpers/integration/auth'

export const integrationMeta = { dependsOnModules: ['catalog'] }

test.describe('TC-UI-12049: Markdown editor localizes CodeMirror phrases and parse-error banner', () => {
  test('shows Polish CodeMirror search controls and localized parse-error recovery banner', async ({ page, request, baseURL }) => {
    const token = await getAuthToken(request, 'admin')
    await setAuthSessionCookies(page, token, { baseUrl: baseURL, locale: 'pl' })

    await page.goto('/backend/catalog/products/create', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('backend-chrome-ready')).toHaveAttribute('data-ready', 'true', { timeout: 15_000 })

    const useMarkdownButton = page.getByRole('button', { name: 'Użyj markdown' })
    await expect(useMarkdownButton).toBeVisible({ timeout: 10_000 })
    await useMarkdownButton.click()

    const editorContainer = page.getByTestId('mdx-editor-container')
    await expect(editorContainer).toBeVisible({ timeout: 10_000 })

    // Switch to source mode and open CodeMirror search panel
    const sourceModeButton = editorContainer.getByRole('radio', { name: 'Tryb źródłowy' })
    await expect(sourceModeButton).toBeVisible({ timeout: 10_000 })
    await sourceModeButton.click()

    const cmContent = editorContainer.locator('.cm-content').first()
    await expect(cmContent).toBeVisible({ timeout: 10_000 })
    await cmContent.click()
    await page.keyboard.type('Przykładowy opis produktu')
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+f' : 'Control+f')

    const searchPanel = editorContainer.locator('.cm-search')
    await expect(searchPanel).toBeVisible({ timeout: 5_000 })
    await expect(searchPanel.locator('input[name="search"]')).toHaveAttribute('placeholder', 'Znajdź')
    await expect(searchPanel.locator('input[name="replace"]')).toHaveAttribute('placeholder', 'Zamień')
    await expect(searchPanel.getByRole('button', { name: 'następne', exact: true })).toBeVisible()
    await expect(searchPanel.getByRole('button', { name: 'poprzednie', exact: true })).toBeVisible()
    await expect(searchPanel.getByRole('button', { name: 'wszystkie', exact: true })).toBeVisible()
    await expect(searchPanel.getByRole('button', { name: 'zamień wszystkie', exact: true })).toBeVisible()
    await expect(searchPanel).toContainText('uwzględnij wielkość liter')

    // Close search panel, enter invalid MDX/Markdown, and switch back to Rich text mode to trigger parse error
    await searchPanel.locator('button[name="close"]').click()
    await cmContent.click()
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a')
    await page.keyboard.type('<BrokenTag')

    const richTextButton = editorContainer.getByRole('radio', { name: 'Tekst sformatowany' })
    await richTextButton.click()

    const banner = editorContainer.getByTestId('mdx-parse-error-banner')
    await expect(banner).toBeVisible({ timeout: 10_000 })
    await expect(banner).toContainText(
      'Możesz poprawić błędy w trybie źródłowym i wrócić do trybu tekstu sformatowanego, gdy wszystko będzie gotowe.',
    )

    // Built-in English recovery banner must stay hidden
    const builtInBanner = editorContainer.locator('.mdxeditor-diff-source-wrapper [class*="markdownParseError"]')
    if ((await builtInBanner.count()) > 0) {
      await expect(builtInBanner.first()).toBeHidden()
    }
    await expect(editorContainer.getByText('You can fix the errors in source mode')).toBeHidden()
  })
})
