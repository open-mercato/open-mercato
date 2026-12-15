import { after, before, test } from 'node:test'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { chromium, expect } from '@playwright/test'

const files = new Set(['index.html', 'tokens.css', 'components.css', 'screens.css', 'prototype.css', 'prototype.js', 'comments.js'])
let browser
let server
let baseUrl

before(async () => {
  server = createServer(async (request, response) => {
    const filename = basename(new URL(request.url, 'http://localhost').pathname) || 'index.html'
    if (!files.has(filename)) {
      response.writeHead(404).end()
      return
    }
    const contentType = filename.endsWith('.css') ? 'text/css' : filename.endsWith('.js') ? 'text/javascript' : 'text/html'
    response.setHeader('Content-Type', contentType)
    response.end(await readFile(new URL(filename, import.meta.url)))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
  browser = await chromium.launch({ headless: true })
})

after(async () => {
  await browser?.close()
  if (server) await new Promise(resolve => server.close(resolve))
})

async function setPresentation(page, wanted) {
  const button = page.getByRole('button', { name: 'Presentation', exact: true })
  const isOn = async () => (await page.locator('body.proto-focus').count()) === 1
  if (await isOn() !== wanted) await button.click()
  await expect.poll(isOn).toBe(wanted)
}

async function showScreen(page, link) {
  await page.getByRole('navigation', { name: 'Screens' }).getByRole('link', { name: link, exact: true }).click()
}

async function withPage(run) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
  try {
    await page.goto(baseUrl)
    await run(page)
  } finally {
    await page.close()
  }
}

test('phase-filtered Calendar navigation reveals the earlier Timeline destination', { timeout: 10000 }, () => withPage(async page => {
  await page.getByRole('tablist', { name: 'Phase filter' }).getByRole('button', { name: '2', exact: true }).click()
  await showScreen(page, '18 Calendar')
  await page.locator('#s18').getByRole('button', { name: 'Timeline', exact: true }).click()
  await expect(page.locator('#s2')).toBeVisible({ timeout: 1000 })
  await expect(page.getByRole('tablist', { name: 'Phase filter' }).getByRole('button', { name: 'All', exact: true })).toHaveAttribute('aria-selected', 'true')
}))

test('Phase 2 saves an hourly booking by name and range, and All restores services and pools', { timeout: 10000 }, () => withPage(async page => {
  const phases = page.getByRole('tablist', { name: 'Phase filter' })
  await phases.getByRole('button', { name: '2', exact: true }).click()
  await showScreen(page, '21 Hourly booking')
  const form = page.locator('#s21').getByRole('dialog', { name: 'New booking' })
  const service = form.getByPlaceholder('Search services')
  const pool = form.getByText('Who is free', { exact: true })
  const price = form.locator('[data-service-summary]')
  await expect(service).toBeHidden()
  await expect(price).toBeHidden()
  await expect(pool).toBeHidden()
  await expect(form.getByPlaceholder('Search vets')).toBeHidden()
  await expect(form.getByPlaceholder('Search customers')).toBeVisible()
  await expect(form.getByPlaceholder('Anything worth knowing')).toBeVisible()
  await form.getByLabel('Vet', { exact: true }).selectOption('Dr Piotr Zaręba')
  await form.getByLabel('Room (optional)').selectOption('Consulting room 1')
  await form.getByRole('button', { name: '13:30', exact: true }).click()
  await form.getByLabel('Duration in minutes').selectOption('45')
  await expect(form.getByText('Mon 9 Nov, 13:30 to 14:15', { exact: true })).toBeVisible({ timeout: 1000 })
  await form.getByRole('button', { name: 'Save', exact: true }).click()
  const saved = page.locator('#s18 [data-just-made]')
  await expect(saved).toHaveCount(2, { timeout: 1000 })
  for (const [index, column] of ['3', '4'].entries()) {
    const bar = saved.nth(index)
    await expect(bar).toBeVisible()
    await expect(bar).toHaveCSS('grid-column-start', column)
    await expect(bar).toHaveCSS('grid-row-start', '25')
    await expect(bar).toHaveCSS('grid-row-end', '28')
    await expect(bar).toContainText('Kowalski')
  }
  await showScreen(page, '21 Hourly booking')
  await phases.getByRole('button', { name: 'All', exact: true }).click()
  await expect(service).toBeVisible()
  await expect(price).toBeVisible()
  await expect(pool).toBeVisible()
  await expect(form.getByPlaceholder('Search vets')).toBeVisible()
}))

test('Phase 1 shows three occupancy notifications and All includes the public request', { timeout: 10000 }, () => withPage(async page => {
  await setPresentation(page, false)
  const phases = page.getByRole('tablist', { name: 'Phase filter' })
  await phases.getByRole('button', { name: '1', exact: true }).click()
  await showScreen(page, '14 Notifications')
  const screen = page.locator('#s14')
  const panel = screen.locator('.popover')
  const request = panel.getByRole('link', { name: /New booking request/ })
  const note = screen.getByText(/A request from the public page arrives/)
  const bell = screen.getByRole('link', { name: 'Notifications', exact: true })
  await expect(panel.getByRole('link')).toHaveCount(3)
  await expect(panel.getByRole('link', { name: /Conflict on Dr Piotr/ })).toBeVisible()
  await expect(panel.getByRole('link', { name: /Dąbrowska has no theatre/ })).toBeVisible()
  await expect(panel.getByRole('link', { name: /Lewandowska needs a vet/ })).toBeVisible()
  await expect(panel.locator('.badge')).toHaveText('3')
  await expect(bell).toHaveText('3')
  await expect(request).toBeHidden()
  await expect(note).toBeHidden()
  await phases.getByRole('button', { name: 'All', exact: true }).click()
  await expect(request).toBeVisible()
  await expect(note).toBeVisible()
  await expect(panel.locator('.badge')).toHaveText('4')
  await expect(bell).toHaveText('4')
}))

async function submitRequest(page, day, time) {
  await showScreen(page, '24 Public page')
  const screen = page.locator('#s24')
  await screen.getByRole('button', { name: new RegExp('^' + day) }).click()
  await screen.getByRole('button', { name: time, exact: true }).click()
  await screen.getByRole('button', { name: 'Continue', exact: true }).click()
  const label = day + ' Nov at ' + time
  await expect(screen.locator('.card[data-when="details"]')).toContainText(label)
  const consent = screen.getByRole('checkbox')
  if (await consent.getAttribute('aria-checked') === 'false') await consent.click()
  await screen.getByRole('button', { name: 'Send request' }).click()
  await expect(screen.locator('[data-when="received"].stack-3')).toContainText(label)
}

test('the public request holds, releases and confirms the selected Tuesday slot', { timeout: 15000 }, () => withPage(async page => {
  const day = 'Tue 10'
  const time = '11:15'
  const label = 'Tue 10 Nov at 11:15'
  const board = page.locator('#s18')
  const bar = board.locator('[data-request-bar]')
  const barTitle = () => bar.evaluate(node => node.title || node.getAttribute('data-tip'))
  const drawer = page.locator('#s25')
  for (const decision of ['Decline', 'Confirm']) {
    await submitRequest(page, day, time)
    await showScreen(page, '18 Calendar')
    await expect(board.getByRole('heading', { name: 'Tue 10 Nov 2026' })).toBeVisible()
    await expect(bar).toBeVisible({ timeout: 1000 })
    await expect(bar).toHaveCSS('border-top-style', 'dashed')
    await expect(bar).toHaveCSS('grid-row-start', '16')
    await expect(bar).toHaveCSS('grid-row-end', '17')
    await expect(bar.locator('b')).toHaveText(time)
    await expect.poll(barTitle, { timeout: 1000 }).toContain('BK-2231, ' + label)
    await showScreen(page, '14 Notifications')
    const request = page.locator('#s14').getByRole('link', { name: /New booking request/ })
    await expect(request).toContainText('BK-2231, Consultation, ' + label)
    await request.click()
    await expect(drawer.locator('.drawer-head')).toContainText('BK-2231')
    await expect(drawer.locator('.drawer-head .t-section')).toHaveText('Consultation, ' + label)
    await expect(drawer.getByRole('row', { name: /Requested slot/ })).toContainText(label)
    await drawer.getByRole('button', { name: decision, exact: true }).click()
    if (decision === 'Decline') {
      const dialog = drawer.getByRole('dialog', { name: 'Decline request' })
      await expect(dialog.locator('.modal-head')).toContainText('BK-2231, Jan Kowalski, Consultation, ' + label)
      await dialog.getByRole('button', { name: 'Decline and e-mail' }).click()
      await expect(drawer.locator('[data-when="declined"] .alert')).toContainText('BK-2231 is gone and 11:15 on Tue 10 Nov is free again')
      await drawer.getByRole('button', { name: 'Show the free slot' }).click()
      await expect(board.getByRole('heading', { name: 'Tue 10 Nov 2026' })).toBeVisible()
      await expect(bar).toBeHidden()
    } else {
      const alert = drawer.locator('[data-when="confirmed"] .alert')
      await expect(alert).toContainText('BK-2231')
      await expect(alert).toContainText(label)
      await drawer.getByRole('button', { name: 'Show it on the day board' }).click()
      await expect(bar).toBeVisible()
      await expect(bar).toHaveCSS('border-top-style', 'solid')
      await expect(bar).toHaveCSS('grid-row-start', '16')
      await expect(bar.locator('b')).toHaveText(time)
      await expect.poll(barTitle, { timeout: 1000 }).toContain(label + ', Kowalski, Consultation, confirmed')
    }
  }
}))

test('the original Monday 10:15 request still opens from its held slot', { timeout: 10000 }, () => withPage(async page => {
  await submitRequest(page, 'Mon 9', '10:15')
  await showScreen(page, '18 Calendar')
  const bar = page.locator('#s18 .cal-slot.awaiting')
  await expect(bar).toHaveCSS('grid-row-start', '12')
  await bar.click()
  await expect(page.locator('#s25 .drawer-head')).toContainText('Consultation, Mon 9 Nov at 10:15')
}))

test('Presentation toolbar navigation changes the visible screen', { timeout: 10000 }, () => withPage(async page => {
  await setPresentation(page, true)
  await showScreen(page, '18 Calendar')
  await expect(page.locator('#s18')).toBeVisible({ timeout: 1000 })
  await expect(page.locator('#s1')).toBeHidden()
}))

test('Presentation starts in the selected phase and preserves visible destinations across phase changes and Back', { timeout: 10000 }, () => withPage(async page => {
  const phases = page.getByRole('tablist', { name: 'Phase filter' })
  await phases.getByRole('button', { name: '2', exact: true }).click()
  await setPresentation(page, true)
  await expect(page.locator('#s17')).toBeVisible()
  await phases.getByRole('button', { name: '4', exact: true }).click()
  await expect(page.locator('#s23')).toBeVisible()
  await showScreen(page, '24 Public page')
  await expect(page.locator('#s24')).toBeVisible()
  await phases.getByRole('button', { name: '1', exact: true }).click()
  await expect(page.locator('#s1')).toBeVisible()
  await page.getByRole('button', { name: '← Back', exact: true }).click()
  await expect(page.locator('#s24')).toBeVisible()
  await expect(phases.getByRole('button', { name: 'All', exact: true })).toHaveAttribute('aria-selected', 'true')
}))

test('keyboard sidebar navigation reveals earlier destinations in Clickable and Presentation', { timeout: 10000 }, () => withPage(async page => {
  for (const presentation of [false, true]) {
    await setPresentation(page, presentation)
    await page.getByRole('tablist', { name: 'Phase filter' }).getByRole('button', { name: '4', exact: true }).click()
    await showScreen(page, '23 Pages')
    const timeline = page.locator('#s23').getByRole('link', { name: 'Timeline', exact: true })
    await timeline.focus()
    await timeline.press('Enter')
    await expect(page.locator('#s2')).toBeVisible()
  }
}))

for (const [screenId, screenLink, emptyText, loadedText] of [
  ['s12', '12 Categories', 'No categories yet', 'Vets'],
  ['s23', '23 Pages', 'No booking pages yet', 'Consultations'],
]) {
  test(`${screenId} distinguishes loading, empty and failed reads and can retry`, { timeout: 10000 }, () => withPage(async page => {
    await showScreen(page, screenLink)
    const screen = page.locator(`#${screenId}`)
    const states = screen.getByRole('tablist')
    await states.getByRole('button', { name: 'Loading', exact: true }).click({ timeout: 1000 })
    await expect(screen.getByText('Loading data…', { exact: true })).toBeVisible()
    await expect(screen.getByRole('cell', { name: loadedText, exact: true })).toBeHidden()
    await states.getByRole('button', { name: 'Empty', exact: true }).click()
    await expect(screen.getByText(emptyText, { exact: true })).toBeVisible()
    await states.getByRole('button', { name: 'Failed to load', exact: true }).click()
    await screen.getByRole('button', { name: 'Try again', exact: true }).click()
    await expect(screen.getByRole('cell', { name: loadedText, exact: true })).toBeVisible()
    await expect(states.getByRole('button', { name: 'List', exact: true })).toHaveAttribute('aria-selected', 'true')
  }))
}
