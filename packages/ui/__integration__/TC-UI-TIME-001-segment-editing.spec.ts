import { expect, test } from '@playwright/test'
import * as http from 'node:http'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import esbuild from 'esbuild'

let server: http.Server
let url: string

test.beforeAll(async () => {
  const bundle = await esbuild.build({
    entryPoints: [path.join(path.dirname(fileURLToPath(import.meta.url)), 'time-input/harness.tsx')],
    alias: { '@open-mercato/shared': path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../shared/src') },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    define: {
      'process.env.NODE_ENV': '"production"',
      'process.env.NEXT_PUBLIC_OM_DATE_FORMAT': 'undefined',
      'process.env.NEXT_PUBLIC_DATE_FORMAT': 'undefined',
      'process.env.NEXT_PUBLIC_OM_DATE_TIME_FORMAT': 'undefined',
      'process.env.NEXT_PUBLIC_DATE_TIME_FORMAT': 'undefined',
    },
    logLevel: 'silent',
  })
  const script = bundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
  server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(`<!doctype html><div id="app"></div><script>${script}</script>`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing harness address')
  url = `http://127.0.0.1:${address.port}`
})

test.afterAll(async () => {
  if (!server) return
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
})

test.beforeEach(async ({ page }) => { await page.goto(url) })

for (const position of ['Home', 'End']) {
  test(`types 11 into zero hours at ${position} with controlled parent echoes`, async ({ page }) => {
    const hour = page.getByRole('spinbutton', { name: 'Hour', exact: true })
    await hour.click()
    await hour.press(position)
    await hour.pressSequentially('1')
    await expect(page.getByTestId('time')).toHaveText('01:00')
    await expect(hour).toHaveValue('1')
    await hour.pressSequentially('1')
    await expect(hour).toHaveValue('11')
    await expect(page.getByTestId('time')).toHaveText('11:00')
    await hour.press('Tab')
    await expect(hour).toHaveValue('11')
  })
}

test('types minutes before zero and replaces an existing nonzero segment', async ({ page }) => {
  const minute = page.getByRole('spinbutton', { name: 'Minute', exact: true })
  await minute.click()
  await minute.press('Home')
  await minute.pressSequentially('3')
  await expect(page.getByTestId('time')).toHaveText('00:03')
  await expect(minute).toHaveValue('3')
  await minute.press('Tab')
  await expect(minute).toHaveValue('03')
  const hour = page.getByRole('spinbutton', { name: 'Hour', exact: true })
  await hour.fill('18')
  await minute.click()
  await hour.click()
  await hour.press('Home')
  await hour.pressSequentially('11')
  await expect(page.getByTestId('time')).toHaveText('11:03')
})

test('supports clear, immediate bounds, paste, arrows and minute steps', async ({ page }) => {
  const hour = page.getByRole('spinbutton', { name: 'Hour', exact: true })
  await hour.fill('99')
  await expect(page.getByTestId('time')).toHaveText('23:00')
  await expect(hour).toHaveValue('99')
  await expect(page.getByTestId('calls')).toHaveText('["23:00"]')
  await hour.press('Tab')
  await expect(hour).toHaveValue('23')
  await expect(page.getByTestId('calls')).toHaveText('["23:00"]')
  await hour.fill('')
  await expect(hour).toHaveValue('')
  await hour.press('Tab')
  await expect(page.getByTestId('time')).toHaveText('23:00')
  await expect(hour).toHaveValue('23')
  await expect(page.getByTestId('calls')).toHaveText('["23:00"]')
  await hour.focus()
  await hour.press('ArrowDown')
  await expect(page.getByTestId('time')).toHaveText('22:00')
  await hour.press('ArrowUp')
  await expect(page.getByTestId('time')).toHaveText('23:00')
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.evaluate(() => navigator.clipboard.writeText('14'))
  await hour.press('Home')
  await hour.press('ControlOrMeta+v')
  await expect(page.getByTestId('time')).toHaveText('14:00')
  const stepped = page.getByRole('spinbutton', { name: 'Step minute', exact: true })
  await stepped.fill('13')
  await stepped.press('Tab')
  await expect(stepped).toHaveValue('15')
  await stepped.press('ArrowUp')
  await expect(page.getByTestId('time')).toHaveText('14:20')
})

test('clearing nonzero hours or minutes and tabbing away restores the value without a write', async ({ page }) => {
  await page.getByRole('button', { name: 'Set external time', exact: true }).click()
  for (const label of ['Hour', 'Minute']) {
    const segment = page.getByRole('spinbutton', { name: label, exact: true })
    await segment.fill('')
    await expect(segment).toHaveValue('')
    await segment.press('Tab')
    await expect(segment).toHaveValue(label === 'Hour' ? '18' : '47')
    await expect(page.getByTestId('time')).toHaveText('18:47')
    await expect(page.getByTestId('calls')).toHaveText('[]')
  }
})

test('DateTimePicker applies typed segments without changing the local calendar date', async ({ page }) => {
  await page.getByRole('button', { name: 'Date', exact: true }).click()
  const hour = page.getByRole('spinbutton', { name: 'Hour', exact: true }).last()
  const minute = page.getByRole('spinbutton', { name: 'Minute', exact: true }).last()
  await hour.click()
  await hour.press('Home')
  await hour.pressSequentially('11')
  await minute.click()
  await minute.press('Home')
  await minute.pressSequentially('3')
  await page.getByRole('button', { name: 'Apply', exact: true }).click()
  await expect(page.getByTestId('date')).toHaveText('2026-12-16 11:3')
})

test('keeps selection editing, focus and accessible spinbutton bounds', async ({ page }) => {
  const hour = page.getByRole('spinbutton', { name: 'Hour', exact: true })
  await expect(hour).toHaveAttribute('aria-valuemin', '0')
  await expect(hour).toHaveAttribute('aria-valuemax', '23')
  await hour.fill('18')
  await hour.press('Home')
  await hour.press('Shift+ArrowRight')
  await hour.pressSequentially('0')
  await expect(hour).toHaveValue('08')
  await expect(page.getByTestId('time')).toHaveText('08:00')
  await hour.press('Tab')
  await expect(page.getByRole('spinbutton', { name: 'Minute', exact: true })).toBeFocused()
  await hour.fill('23')
  await hour.press('ArrowUp')
  await expect(hour).toHaveValue('00')
})

for (const replacement of ['typing', 'paste']) {
  test(`preserves first-edit partial selection during ${replacement}`, async ({ page }) => {
    await page.getByRole('button', { name: 'Set external time' }).click()
    const minute = page.getByRole('spinbutton', { name: 'Minute', exact: true })
    await minute.click()
    await minute.press('Home')
    await minute.press('Shift+ArrowRight')
    expect(await minute.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([0, 1])
    if (replacement === 'typing') {
      await minute.pressSequentially('3')
    } else {
      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'])
      await page.evaluate(() => navigator.clipboard.writeText('3'))
      await minute.press('ControlOrMeta+v')
    }
    await expect(minute).toHaveValue('37')
    await expect(page.getByTestId('time')).toHaveText('18:37')
    expect(await minute.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([1, 1])
    await minute.press('Tab')
    await expect(page.getByTestId('calls')).toHaveText('["18:37"]')
  })
}

test('emits normalized edits immediately once and restores clear on blur', async ({ page }) => {
  const hour = page.getByRole('spinbutton', { name: 'Hour', exact: true })
  const calls = page.getByTestId('calls')
  await hour.click()
  await hour.pressSequentially('11')
  await expect(calls).toHaveText('["01:00","11:00"]')
  await hour.press('Tab')
  await expect(calls).toHaveText('["01:00","11:00"]')
  await hour.fill('99')
  await expect(hour).toHaveValue('99')
  await expect(calls).toHaveText('["01:00","11:00","23:00"]')
  await hour.press('Tab')
  await expect(calls).toHaveText('["01:00","11:00","23:00"]')
  await hour.fill('')
  await hour.press('Tab')
  await expect(calls).toHaveText('["01:00","11:00","23:00"]')
  const stepped = page.getByRole('spinbutton', { name: 'Step minute', exact: true })
  await stepped.fill('13')
  await stepped.press('Tab')
  await expect(stepped).toHaveValue('15')
  await expect(calls).toHaveText('["01:00","11:00","23:00","23:15"]')
})

test('reconciles an external controlled update while editing', async ({ page }) => {
  const hour = page.getByRole('spinbutton', { name: 'Hour', exact: true })
  await hour.click()
  await hour.pressSequentially('1')
  await page.getByRole('button', { name: 'Set external time' }).click()
  await expect(hour).toBeFocused()
  await expect(hour).toHaveValue('18')
  await expect(page.getByRole('spinbutton', { name: 'Minute', exact: true })).toHaveValue('47')
  await hour.click()
  await hour.press('End')
  await hour.pressSequentially('11')
  await hour.press('Tab')
  await expect(page.getByTestId('time')).toHaveText('11:47')
})

test('retains backward partial and full selection replacement with the native caret', async ({ page }) => {
  await page.getByRole('button', { name: 'Set external time' }).click()
  const minute = page.getByRole('spinbutton', { name: 'Minute', exact: true })
  await minute.click()
  await minute.press('End')
  await minute.press('Shift+ArrowLeft')
  expect(await minute.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([1, 2])
  await minute.pressSequentially('3')
  await expect(minute).toHaveValue('43')
  expect(await minute.evaluate((input: HTMLInputElement) => input.selectionStart)).toBe(2)
  await minute.press('Tab')
  await minute.click()
  await minute.press('Home')
  await minute.press('Shift+End')
  expect(await minute.evaluate((input: HTMLInputElement) => [input.selectionStart, input.selectionEnd])).toEqual([0, 2])
  await minute.pressSequentially('2')
  await expect(minute).toHaveValue('2')
  expect(await minute.evaluate((input: HTMLInputElement) => input.selectionStart)).toBe(1)
  await minute.press('Tab')
  await expect(minute).toHaveValue('02')
  await expect(page.getByTestId('calls')).toHaveText('["18:43","18:02"]')
})

test('emits a clamped minute immediately and preserves the raw draft without another blur callback', async ({ page }) => {
  const minute = page.getByRole('spinbutton', { name: 'Minute', exact: true })
  const calls = page.getByTestId('calls')
  await minute.fill('75')
  await expect(minute).toHaveValue('75')
  await expect(page.getByTestId('time')).toHaveText('00:59')
  await expect(calls).toHaveText('["00:59"]')
  await minute.press('Tab')
  await expect(minute).toHaveValue('59')
  await expect(calls).toHaveText('["00:59"]')
})


test('snaps raw stepped minutes before bounding without another blur callback', async ({ page }) => {
  const minute = page.getByRole('spinbutton', { name: 'Step minute', exact: true })
  const calls = page.getByTestId('calls')
  await minute.fill('75')
  await expect(minute).toHaveValue('75')
  await expect(page.getByTestId('time')).toHaveText('00:15')
  await expect(calls).toHaveText('["00:15"]')
  await minute.press('Tab')
  await expect(minute).toHaveValue('15')
  await expect(calls).toHaveText('["00:15"]')
})
