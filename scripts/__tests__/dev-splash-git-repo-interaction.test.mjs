import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { JSDOM } from 'jsdom'

const here = import.meta.dirname
const root = path.resolve(here, '..', '..')
const publishPath = '/actions/git-repo-flow/start'
const promptedKey = 'om-dev-splash:git-repo-prompted:my-app'

function buildState(gitRepoFlow = {}) {
  return {
    ready: true,
    failed: false,
    phase: 'App is ready',
    mode: 'dev',
    loginUrl: 'http://localhost:3000/login',
    activities: [],
    codingFlow: { enabled: false, tools: [] },
    gitRepoFlow: {
      enabled: true,
      ghStatus: 'available',
      authStatus: 'authenticated',
      repoState: 'local_only',
      ownerOptions: ['acme', 'acme-labs'],
      defaultOwner: 'acme',
      defaultRepoName: 'my-app',
      message: 'Publish this local repository to GitHub.',
      ...gitRepoFlow,
    },
  }
}

function jsonResponse(payload, ok = true) {
  return { ok, status: ok ? 200 : 500, json: async () => payload }
}

async function openSplash({ prompted = false } = {}) {
  const html = fs.readFileSync(path.join(root, 'scripts/dev-splash.html'), 'utf8')
    .replace('__SPLASH_INITIAL_LOCALE__', 'en')
    .replace('__SPLASH_INLINE_LOGO_SVG__', '')
    .replace('__SPLASH_BOOTSTRAP__', JSON.stringify({
      gitRepoFlow: { enabled: true, actionToken: 'test-token' },
      codingFlow: { enabled: false },
    }))
  const requests = []
  const intervals = []
  const dom = new JSDOM(html, {
    url: 'http://127.0.0.1:4000/',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(window) {
      if (prompted) window.localStorage.setItem(promptedKey, '1')
      window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
      window.HTMLCanvasElement.prototype.getContext = () => null
      const nativeSetInterval = window.setInterval.bind(window)
      window.setInterval = (...args) => {
        const id = nativeSetInterval(...args)
        intervals.push(id)
        return id
      }
      window.fetch = async (url, init = {}) => {
        if (String(url).startsWith('/status')) return jsonResponse(buildState())
        requests.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null })
        return jsonResponse({ ok: true })
      }
    },
  })
  const { window } = dom
  const byId = (id) => window.document.getElementById(id)
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
  await settle()
  return {
    window,
    byId,
    settle,
    requests,
    publishRequests: () => requests.filter((request) => request.url === publishPath),
    press(element, key) {
      element.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    },
    type(element, value) {
      element.value = value
      element.dispatchEvent(new window.Event('input', { bubbles: true }))
    },
    async refreshStatus() {
      byId('status-retry').click()
      await settle()
    },
    close() {
      intervals.forEach((id) => window.clearInterval(id))
      window.close()
    },
  }
}

test('first ready screen publishes once with the shown private destination', async () => {
  const splash = await openSplash()
  try {
    assert.equal(splash.byId('git-repo-action').hidden, false)
    assert.equal(splash.byId('git-repo-restore').hidden, true)
    assert.equal(splash.byId('git-repo-preview').textContent, 'acme/my-app')
    assert.equal(splash.window.localStorage.getItem(promptedKey) !== null, true)

    splash.byId('git-repo-action').click()
    await splash.settle()

    const publishRequests = splash.publishRequests()
    assert.equal(publishRequests.length, 1)
    assert.equal(publishRequests[0].method, 'POST')
    assert.equal(publishRequests[0].headers['x-om-dev-splash-token'], 'test-token')
    assert.deepEqual(publishRequests[0].body, { owner: 'acme', repoName: 'my-app', visibility: 'private' })
  } finally {
    splash.close()
  }
})

test('later starts show one quiet line and opening it sends no request', async () => {
  const splash = await openSplash({ prompted: true })
  try {
    assert.equal(splash.byId('git-repo-restore').hidden, false)
    assert.equal(splash.byId('git-repo-action').hidden, true)
    assert.equal(splash.byId('git-repo-target').hidden, true)

    splash.byId('git-repo-restore').click()
    await splash.settle()

    assert.equal(splash.requests.length, 0)
    assert.equal(splash.byId('git-repo-restore').hidden, true)
    assert.equal(splash.byId('git-repo-action').hidden, false)
    assert.equal(splash.window.document.activeElement, splash.byId('git-repo-action'))

    await splash.refreshStatus()
    assert.equal(splash.byId('git-repo-action').hidden, false)
  } finally {
    splash.close()
  }
})

test('preview shows the repository name the server will create', async () => {
  const splash = await openSplash()
  try {
    const name = splash.byId('git-repo-name')
    splash.byId('git-repo-toggle').click()

    splash.type(name, 'My Project')
    assert.equal(splash.byId('git-repo-preview').textContent, 'acme/my-project')

    name.dispatchEvent(new splash.window.Event('change', { bubbles: true }))
    assert.equal(name.value, 'my-project')

    splash.type(name, '!!!')
    assert.equal(splash.byId('git-repo-preview').textContent, 'acme/my-app')

    splash.byId('git-repo-action').click()
    await splash.settle()
    assert.equal(splash.publishRequests()[0].body.repoName, 'my-app')
  } finally {
    splash.close()
  }
})

test('edited owner, name and public visibility survive a status refresh and are submitted', async () => {
  const splash = await openSplash()
  try {
    splash.byId('git-repo-toggle').click()
    const owner = splash.byId('git-repo-owner')
    owner.value = 'acme-labs'
    owner.dispatchEvent(new splash.window.Event('change', { bubbles: true }))
    splash.type(splash.byId('git-repo-name'), 'Storefront Demo')

    const [privateOption, publicOption] = splash.window.document.querySelectorAll('#git-repo-segment button')
    privateOption.focus()
    splash.press(privateOption, 'ArrowRight')

    assert.equal(splash.window.document.activeElement, publicOption)
    assert.equal(publicOption.getAttribute('aria-checked'), 'true')
    assert.equal(privateOption.getAttribute('aria-checked'), 'false')
    assert.deepEqual([privateOption.tabIndex, publicOption.tabIndex], [-1, 0])
    assert.equal(splash.byId('git-repo-preview-visibility').textContent, 'public')

    await splash.refreshStatus()

    assert.equal(splash.byId('git-repo-grid').hidden, false)
    assert.equal(splash.byId('git-repo-preview').textContent, 'acme-labs/storefront-demo')
    assert.equal(splash.byId('git-repo-preview-visibility').textContent, 'public')
    assert.equal(publicOption.getAttribute('aria-checked'), 'true')

    splash.byId('git-repo-action').click()
    await splash.settle()

    const publishRequests = splash.publishRequests()
    assert.equal(publishRequests.length, 1)
    assert.deepEqual(publishRequests[0].body, { owner: 'acme-labs', repoName: 'storefront-demo', visibility: 'public' })
  } finally {
    splash.close()
  }
})

test('arrow keys move the visibility choice back to private', async () => {
  const splash = await openSplash()
  try {
    splash.byId('git-repo-toggle').click()
    const [privateOption, publicOption] = splash.window.document.querySelectorAll('#git-repo-segment button')
    publicOption.click()
    assert.equal(splash.byId('git-repo-visibility').value, 'public')

    splash.press(publicOption, 'ArrowLeft')
    assert.equal(splash.byId('git-repo-visibility').value, 'private')
    assert.equal(splash.window.document.activeElement, privateOption)
    assert.equal(splash.byId('git-repo-preview-visibility').textContent, 'private')
  } finally {
    splash.close()
  }
})
