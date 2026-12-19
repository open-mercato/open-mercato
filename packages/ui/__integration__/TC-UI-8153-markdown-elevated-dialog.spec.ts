import { expect, test, type Locator } from '@playwright/test'
import {
  startElevatedMarkdownServer,
  type ElevatedMarkdownServer,
} from './elevated-markdown-dialog/server'

let server: ElevatedMarkdownServer
let pageErrors: Error[] = []

test.beforeAll(async () => {
  server = await startElevatedMarkdownServer()
})

test.afterAll(async () => {
  if (server) await server.close()
})

test.beforeEach(async ({ page }) => {
  pageErrors = []
  page.on('pageerror', (error) => {
    pageErrors.push(error)
  })
})

test.afterEach(async () => {
  expect(pageErrors).toEqual([])
})

async function inspectLayering(locator: Locator) {
  return locator.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    const topEl = document.elementFromPoint(cx, cy)
    const popupContainer = element.closest('.mdxeditor-popup-container')
    const dialog = element.closest('[role="dialog"][data-dialog-content]')
    const dialogStyle = dialog ? getComputedStyle(dialog) : null
    const popupStyle = popupContainer ? getComputedStyle(popupContainer) : null
    return {
      centerHitInside: Boolean(topEl && element.contains(topEl)),
      popupContainerInsideDialog: Boolean(dialog && popupContainer && dialog.contains(popupContainer)),
      popupContainerZIndex: popupStyle?.zIndex ?? null,
      dialogZIndex: dialogStyle?.zIndex ?? null,
      dialogHasElevatedClass: Boolean(dialog?.classList.contains('z-modal-elevated')),
    }
  })
}

test('TC-UI-8153: Markdown toolbar select, popover, nested dialog, and tooltip work inside an elevated dialog (en)', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`${server.url}/?locale=en`)

  // Open a real DS popover (z-popover = 45) and launch the elevated dialog (z-modal-elevated = 55) from inside it.
  await page.getByRole('button', { name: 'Open host popover' }).click()
  const hostPopover = page.getByTestId('host-popover')
  await expect(hostPopover).toBeVisible()
  await expect(hostPopover).toHaveCSS('z-index', '45')

  await hostPopover.getByRole('button', { name: 'Open elevated dialog', exact: true }).click()
  const dialog = page.getByTestId('elevated-dialog')
  const overlay = page.locator('[data-slot="dialog-overlay"]')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveCSS('z-index', '55')
  await expect(overlay).toHaveCSS('z-index', '55')

  // Verify MDXEditor scopes its popup container inside the elevated dialog with z-popover (45).
  const popupMeta = await page.evaluate(() => {
    const popup = document.querySelector('.mdxeditor-popup-container')
    const hostDialog = document.querySelector('[data-testid="elevated-dialog"]')
    const rect = hostDialog?.getBoundingClientRect()
    const centerHit = rect
      ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
      : null
    return {
      count: document.querySelectorAll('.mdxeditor-popup-container').length,
      parentIsElevatedDialog: Boolean(popup && hostDialog && popup.parentElement === hostDialog),
      popupZIndex: popup ? getComputedStyle(popup).zIndex : null,
      dialogZIndex: hostDialog ? getComputedStyle(hostDialog).zIndex : null,
      dialogCenterHitInside: Boolean(centerHit && hostDialog?.contains(centerHit)),
    }
  })
  expect(popupMeta).toEqual({
    count: 1,
    parentIsElevatedDialog: true,
    popupZIndex: '45',
    dialogZIndex: '55',
    dialogCenterHitInside: true,
  })

  // 1. Toolbar Select (Block type): layering, selection, and Escape ordering.
  const editorContainer = dialog.getByTestId('mdx-editor-container')
  const contentArea = editorContainer.getByLabel('editable markdown')
  await contentArea.click()
  await page.keyboard.type('Elevated agenda')

  const blockType = dialog.getByRole('combobox', { name: 'Block type' })
  await blockType.click()
  const listbox = page.getByRole('listbox')
  await expect(listbox).toBeVisible()
  const selectLayering = await inspectLayering(listbox)
  expect(selectLayering).toEqual({
    centerHitInside: true,
    popupContainerInsideDialog: true,
    popupContainerZIndex: '45',
    dialogZIndex: '55',
    dialogHasElevatedClass: true,
  })
  await testInfo.attach('elevated-dialog-select-en', {
    body: await page.screenshot({ fullPage: false }),
    contentType: 'image/png',
  })

  await listbox.getByRole('option', { name: 'Heading 2', exact: true }).click()
  await expect(listbox).toBeHidden()
  await expect(dialog).toBeVisible()
  await expect(contentArea.getByRole('heading', { level: 2, name: 'Elevated agenda' })).toBeVisible()

  await blockType.click()
  await expect(listbox).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(listbox).toBeHidden()
  await expect(dialog).toBeVisible()

  // 2. Toolbar Popover (Create link): layering, URL submission, and Escape ordering.
  await contentArea.click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await dialog.getByRole('button', { name: 'Create link' }).click()
  const linkPopover = dialog.locator('[class*="linkDialogPopoverContent"], [class*="popoverContent"]').first()
  await expect(linkPopover).toBeVisible()
  const linkLayering = await inspectLayering(linkPopover)
  expect(linkLayering.centerHitInside).toBe(true)
  expect(linkLayering.popupContainerInsideDialog).toBe(true)
  expect(linkLayering.popupContainerZIndex).toBe('45')
  expect(linkLayering.dialogZIndex).toBe('55')
  await testInfo.attach('elevated-dialog-link-popover-en', {
    body: await page.screenshot({ fullPage: false }),
    contentType: 'image/png',
  })

  await linkPopover.locator('input').nth(0).fill('https://example.com')
  await linkPopover.locator('input').nth(1).fill('Docs')
  await linkPopover.getByRole('button', { name: 'Set URL' }).click()
  await expect(linkPopover.getByRole('button', { name: 'Set URL' })).toBeHidden()
  await expect(dialog).toBeVisible()
  await expect(contentArea.getByRole('link', { name: 'Docs' })).toHaveAttribute('href', 'https://example.com')
  if (await linkPopover.isVisible()) {
    await page.keyboard.press('Escape')
    await expect(linkPopover).toBeHidden()
    await expect(dialog).toBeVisible()
  }

  await contentArea.click()
  await page.keyboard.press('End')
  await page.keyboard.press('Enter')
  await dialog.getByRole('button', { name: 'Create link' }).click()
  await expect(linkPopover).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(linkPopover).toBeHidden()
  await expect(dialog).toBeVisible()

  // 3. Toolbar nested Dialog (Insert image): layering after open animation and Escape ordering.
  await dialog.getByRole('button', { name: 'Insert image' }).click()
  const nestedDialog = dialog.locator('.mdxeditor-popup-container [role="dialog"]').first()
  await expect(nestedDialog).toBeVisible()
  await expect(nestedDialog).toHaveCSS('opacity', '1')
  const imageLayering = await inspectLayering(nestedDialog)
  expect(imageLayering.centerHitInside).toBe(true)
  expect(imageLayering.popupContainerInsideDialog).toBe(true)
  expect(imageLayering.popupContainerZIndex).toBe('45')
  expect(imageLayering.dialogZIndex).toBe('55')
  await testInfo.attach('elevated-dialog-image-dialog-en', {
    body: await page.screenshot({ fullPage: false }),
    contentType: 'image/png',
  })

  await page.keyboard.press('Escape')
  await expect(nestedDialog).toBeHidden()
  await expect(dialog).toBeVisible()

  // 4. Toolbar Tooltip (hover Bold radio toggle): layering and Escape ordering.
  const boldToggle = dialog.getByRole('radio', { name: 'Bold' })
  await boldToggle.hover()
  const tooltipContent = dialog.locator('.mdxeditor-popup-container [class*="tooltipContent"]').first()
  await expect(tooltipContent).toBeVisible()
  const tooltipLayering = await inspectLayering(tooltipContent)
  expect(tooltipLayering.centerHitInside).toBe(true)
  expect(tooltipLayering.popupContainerInsideDialog).toBe(true)
  expect(tooltipLayering.popupContainerZIndex).toBe('45')
  expect(tooltipLayering.dialogZIndex).toBe('55')
  await testInfo.attach('elevated-dialog-tooltip-en', {
    body: await page.screenshot({ fullPage: false }),
    contentType: 'image/png',
  })

  await page.keyboard.press('Escape')
  await expect(tooltipContent).toBeHidden()
  await expect(dialog).toBeVisible()

  // 5. Final Escape closes elevated dialog and restores page interactivity.
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.locator('body')).toHaveCSS('pointer-events', 'auto')

  if (await hostPopover.isVisible()) {
    await page.keyboard.press('Escape')
    await expect(hostPopover).toBeHidden()
  }
  await page.getByRole('button', { name: 'Background action' }).click()
  await expect(page.getByTestId('bg-clicks')).toHaveText('1')
})

test('TC-UI-8153: elevated dialog Markdown editor stays usable in Polish locale (pl)', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`${server.url}/?locale=pl`)

  await page.getByRole('button', { name: 'Open host popover' }).click()
  await page.getByRole('button', { name: 'Open elevated dialog', exact: true }).click()
  const dialog = page.getByTestId('elevated-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveCSS('z-index', '55')

  const editorContainer = dialog.getByTestId('mdx-editor-container')
  const contentArea = editorContainer.getByLabel('Edytowalny tekst Markdown')
  await contentArea.click()
  await page.keyboard.type('Notatka z okna')

  const blockType = dialog.getByRole('combobox')
  await blockType.click()
  const listbox = page.getByRole('listbox')
  await expect(listbox).toBeVisible()
  const selectLayering = await inspectLayering(listbox)
  expect(selectLayering).toEqual({
    centerHitInside: true,
    popupContainerInsideDialog: true,
    popupContainerZIndex: '45',
    dialogZIndex: '55',
    dialogHasElevatedClass: true,
  })
  await testInfo.attach('elevated-dialog-select-pl', {
    body: await page.screenshot({ fullPage: false }),
    contentType: 'image/png',
  })

  await page.keyboard.press('Escape')
  await expect(listbox).toBeHidden()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.locator('body')).toHaveCSS('pointer-events', 'auto')

  const hostPopover = page.getByTestId('host-popover')
  if (await hostPopover.isVisible()) {
    await page.keyboard.press('Escape')
    await expect(hostPopover).toBeHidden()
  }
  await page.getByRole('button', { name: 'Background action' }).click()
  await expect(page.getByTestId('bg-clicks')).toHaveText('1')
})
