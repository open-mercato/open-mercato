#!/usr/bin/env node
/**
 * Smoke test for the storefront-ui Storybook static build
 * (`.ai/specs/2026-10-30-storefront-ui-design-system.md` §4):
 * every story renders without a Storybook error display, an uncaught page error
 * or a console error. Build first with `yarn build-storybook:storefront`.
 */
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from '@playwright/test'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const site = path.join(root, 'packages/storefront-ui/storybook-static')
const indexFile = path.join(site, 'index.json')
const PARALLEL_PAGES = 4
const RENDER_TIMEOUT_MS = 15000

if (!fs.existsSync(indexFile)) {
  console.error('Missing packages/storefront-ui/storybook-static. Run `yarn build-storybook:storefront` first.')
  process.exit(1)
}

const stories = Object.values(JSON.parse(fs.readFileSync(indexFile, 'utf8')).entries).filter((entry) => entry.type === 'story')
if (stories.length === 0) {
  console.error('The storefront Storybook build contains no stories.')
  process.exit(1)
}

const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.jpg': 'image/jpeg' }
const server = http.createServer((request, response) => {
  const name = decodeURIComponent(new URL(request.url, 'http://localhost').pathname)
  const file = path.resolve(site, `.${name === '/' ? '/index.html' : name}`)
  if (!file.startsWith(site + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    response.writeHead(404).end('Not found')
    return
  }
  response.setHeader('Content-Type', mime[path.extname(file)] ?? 'application/octet-stream')
  fs.createReadStream(file).pipe(response)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

const browser = await chromium.launch({ headless: true })
const failures = []

async function checkStory(page, story) {
  const problems = []
  const onPageError = (error) => problems.push(`page error: ${error.message}`)
  const onConsole = (message) => {
    if (message.type() === 'error') problems.push(`console error: ${message.text()}`)
  }
  page.on('pageerror', onPageError)
  page.on('console', onConsole)
  try {
    await page.goto(`${base}/iframe.html?id=${encodeURIComponent(story.id)}&viewMode=story`)
    await page.waitForSelector('body.sb-show-main, body.sb-show-errordisplay, body.sb-show-nopreview', { state: 'attached', timeout: RENDER_TIMEOUT_MS })
    const state = await page.evaluate(() => document.body.className)
    if (!state.includes('sb-show-main')) {
      const message = await page.locator('#error-message, #error-stack').allInnerTexts()
      problems.push(`did not render (${state.trim()}): ${message.join(' ').slice(0, 300)}`)
    }
  } catch (error) {
    problems.push(`did not settle: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    page.off('pageerror', onPageError)
    page.off('console', onConsole)
  }
  if (problems.length > 0) failures.push({ id: story.id, problems })
}

const queue = [...stories]
await Promise.all(
  Array.from({ length: PARALLEL_PAGES }, async () => {
    const page = await browser.newPage()
    while (queue.length > 0) {
      const story = queue.shift()
      if (story) await checkStory(page, story)
    }
    await page.close()
  }),
)

await browser.close()
server.close()

if (failures.length > 0) {
  console.error(`storefront Storybook smoke: ${failures.length} of ${stories.length} stories failed`)
  for (const failure of failures) console.error(`- ${failure.id}\n  ${failure.problems.join('\n  ')}`)
  process.exit(1)
}
console.log(`storefront Storybook smoke: ${stories.length} stories rendered without errors`)
