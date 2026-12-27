import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import semver from 'semver'
import YAML from 'yaml'

const require = createRequire(import.meta.url)

async function readInstalledPackageVersion(entryPath) {
  let currentDir = path.dirname(entryPath)
  while (true) {
    const manifestPath = path.join(currentDir, 'package.json')
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      if (typeof manifest.version === 'string') return manifest.version
    }
    const parentDir = path.dirname(currentDir)
    if (parentDir === currentDir) {
      throw new Error(`Could not locate package.json for ${entryPath}`)
    }
    currentDir = parentDir
  }
}

async function readLockfileVersions(packageName) {
  const lockfile = await readFile(new URL('../../yarn.lock', import.meta.url), 'utf8')
  const versions = new Set()
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const resolutionPattern = new RegExp(`resolution: "${escaped}@npm:([^"]+)"`, 'g')
  for (const match of lockfile.matchAll(resolutionPattern)) {
    versions.add(match[1])
  }
  return [...versions]
}

test('yarn.lock resolves patched versions for es-toolkit, mammoth, parse5, and probe-image-size (#11476)', async () => {
  const minimumVersions = [
    ['es-toolkit', '1.53.1', 'GHSA-mc5p-3gj7-h877'],
    ['mammoth', '1.12.3', 'GHSA-fp33-4hh4-xjj5'],
    ['parse5', '8.1.1', 'GHSA-wp8c-jm64-5g84'],
    ['probe-image-size', '7.5.0', 'GHSA-gvwc-5hr5-44p8'],
  ]

  for (const [pkg, minVersion, advisory] of minimumVersions) {
    const versions = await readLockfileVersions(pkg)
    assert.ok(versions.length > 0, `expected ${pkg} in yarn.lock`)
    for (const version of versions) {
      assert.ok(
        semver.gte(version, minVersion),
        `expected ${pkg} >= ${minVersion} for ${advisory}, got ${version}`,
      )
    }
  }
})

test('es-toolkit, parse5, and probe-image-size patched runtime behavior (#11476)', () => {
  const { template } = require('es-toolkit/compat')
  assert.equal(template('Hello <%= name %>')({ name: 'world' }), 'Hello world')
  assert.throws(
    () => template('x', { variable: 'a){}; globalThis.__omPwn = 1; //' }),
    /Invalid `variable` option/,
    'es-toolkit compat.template must reject attacker-controlled variable injection (GHSA-mc5p-3gj7-h877)',
  )

  const parse5 = require('parse5')
  const start = performance.now()
  const doc = parse5.parse(`<p>${'\uDC00'.repeat(20_000)}</p>`)
  const elapsedMs = performance.now() - start
  assert.equal(doc.nodeName, '#document')
  assert.ok(elapsedMs < 500, `expected parse5 low-surrogate handling <500ms (GHSA-wp8c-jm64-5g84), took ${elapsedMs.toFixed(1)}ms`)

  const probe = require('probe-image-size')
  const gif1x1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  const info = probe.sync(gif1x1)
  assert.equal(info?.width, 1)
  assert.equal(info?.height, 1)
  assert.equal(info?.type, 'gif')
})

test('package.json and yarn.lock pin htmlparser2/domutils to >= 4.1.0 for GHSA-42h4-gpjh-8xhf and GHSA-67qx-9g9r-35qr', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
  const pinnedVersion = manifest.resolutions?.['htmlparser2/domutils']
  assert.ok(pinnedVersion, 'expected htmlparser2/domutils resolution in root package.json')
  assert.ok(semver.gte(pinnedVersion, '4.1.0'), `expected htmlparser2/domutils >= 4.1.0, got ${pinnedVersion}`)

  const versions = await readLockfileVersions('domutils')
  assert.ok(
    versions.some((version) => semver.gte(version, '4.1.0')),
    `expected patched domutils >= 4.1.0 in yarn.lock, got ${versions.join(', ')}`,
  )

  const lockfile = await readFile(new URL('../../yarn.lock', import.meta.url), 'utf8')
  assert.doesNotMatch(
    lockfile,
    /"domutils@npm:\^2\.5\.2/,
    'htmlparser2@6.x domutils range should resolve through htmlparser2/domutils pin',
  )

  const htmlparser2Entry = require.resolve('htmlparser2')
  const htmlparser2DomutilsVersion = await readInstalledPackageVersion(
    require.resolve('domutils', { paths: [path.dirname(htmlparser2Entry)] }),
  )
  assert.ok(
    semver.gte(htmlparser2DomutilsVersion, '4.1.0'),
    `expected htmlparser2 domutils >= 4.1.0, got ${htmlparser2DomutilsVersion}`,
  )

  for (const parentPkg of ['html-to-text', 'sanitize-html']) {
    const parentEntry = require.resolve(parentPkg)
    const nestedHtmlparser2 = require.resolve('htmlparser2', { paths: [path.dirname(parentEntry)] })
    const nestedDomutilsVersion = await readInstalledPackageVersion(
      require.resolve('domutils', { paths: [path.dirname(nestedHtmlparser2)] }),
    )
    assert.ok(
      semver.gte(nestedDomutilsVersion, '4.1.0'),
      `expected ${parentPkg} -> htmlparser2 -> domutils >= 4.1.0, got ${nestedDomutilsVersion}`,
    )
  }
})

test('htmlparser2 domutils >= 4.1.0 handles deep removeSubsets() and nested getFeed() without amplification (GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr)', () => {
  const htmlparser2Entry = require.resolve('htmlparser2')
  const htmlparser2 = require('htmlparser2')
  const domutils = createRequire(htmlparser2Entry)('domutils')

  const depth = 400
  const nestedHtml = `${'<div>'.repeat(depth)}leaf${'</div>'.repeat(depth)}`
  const doc = htmlparser2.parseDocument(nestedHtml)
  const allDivs = domutils.findAll((node) => node.name === 'div', doc.children)
  assert.equal(allDivs.length, depth)

  const start = performance.now()
  const topLevel = domutils.removeSubsets([...allDivs])
  const elapsedMs = performance.now() - start
  assert.equal(topLevel.length, 1)
  assert.ok(elapsedMs < 500, `expected linear removeSubsets() (<500ms), took ${elapsedMs.toFixed(1)}ms`)

  const nestedItems = `${'<item><title>n</title>'.repeat(50)}<media:content url="https://example.test/a.jpg"/>${'</item>'.repeat(50)}`
  const rss = `<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Feed</title>${nestedItems}</channel></rss>`
  const feed = htmlparser2.parseFeed(rss)
  assert.ok(feed, 'expected parsed RSS feed')
  assert.equal(feed.items.length, 1, 'nested <item> tags must not multiply feed items')
  assert.equal(feed.items[0].media.length, 1, 'nested <item> tags must not multiply media objects')
})

test('domutils@4.1.2 htmlparser2 pin preserves compatibility across production and docs consumers', () => {
  const { convert } = require('html-to-text')
  assert.equal(convert('<p>Hello <b>world</b></p>').trim(), 'Hello world')

  const sanitizeHtml = require('sanitize-html')
  assert.equal(sanitizeHtml('<p>Safe<script>alert(1)</script></p>'), '<p>Safe</p>')

  const RenderKid = require('renderkid')
  const rendered = new RenderKid().render('<p>Hello <strong>renderkid</strong></p>')
  assert.ok(rendered.includes('Hello'))
  assert.ok(rendered.includes('renderkid'))

  const { parse } = require('node-html-parser')
  const root = parse('<div class="wrap"><ul><li class="a">1</li><li class="b">2</li></ul></div>')
  assert.equal(root.querySelector('div.wrap > ul > li.b')?.text, '2')

  const cheerio = require('cheerio')
  const $ = cheerio.load('<div class="wrap"><span data-id="1">ok</span></div>')
  assert.equal($('div.wrap > span[data-id="1"]').text(), 'ok')

  const svgo = require('svgo')
  const result = svgo.optimize('<svg xmlns="http://www.w3.org/2000/svg"><style>.accent{fill:#123456}</style><rect class="accent" width="10" height="10"/></svg>')
  assert.ok(result.data.includes('fill:#123456'))
})

test('domutils <= 4.0.2 in yarn.lock remains strictly confined to documented non-production / custom-adapter paths', async () => {
  const lockfile = YAML.parse(await readFile(new URL('../../yarn.lock', import.meta.url), 'utf8')) ?? {}
  const parentsOf = new Map()
  const nonHtmlparser2DomutilsRequesters = new Set()

  const extractPackageName = (resolution) => {
    const match = String(resolution).match(/^(@[^@/]+\/[^@]+|[^@]+)@/)
    return match ? match[1] : String(resolution)
  }

  for (const [entryKey, entry] of Object.entries(lockfile)) {
    if (entryKey === '__metadata' || !entry || typeof entry !== 'object') continue
    const requesterResolution = typeof entry.resolution === 'string' ? entry.resolution : entryKey
    const requesterName = extractPackageName(requesterResolution)
    const deps = entry.dependencies ?? {}

    for (const [depName, depRange] of Object.entries(deps)) {
      if (!parentsOf.has(depName)) parentsOf.set(depName, new Set())
      parentsOf.get(depName).add(requesterResolution)

      if (depName === 'domutils' && requesterName !== 'htmlparser2') {
        const range = String(depRange).replace(/^npm:/, '')
        if (!semver.subset(range, '>=4.1.0')) {
          nonHtmlparser2DomutilsRequesters.add(requesterName)
        }
      }
    }
  }

  assert.deepEqual(
    [...nonHtmlparser2DomutilsRequesters].sort(),
    ['cheerio', 'cheerio-select', 'css-select'],
    'unexpected requester pulls domutils <= 4.0.2; update resolution or review GHSA-42h4-gpjh-8xhf / GHSA-67qx-9g9r-35qr allowlist',
  )

  const findReachingWorkspaces = (targetPkg) => {
    const workspaces = new Set()
    const visited = new Set()
    const queue = [targetPkg]
    while (queue.length > 0) {
      const current = queue.shift()
      if (visited.has(current)) continue
      visited.add(current)
      for (const parentResolution of parentsOf.get(current) ?? []) {
        if (parentResolution.includes('@workspace:')) {
          workspaces.add(parentResolution)
        } else {
          queue.push(extractPackageName(parentResolution))
        }
      }
    }
    return [...workspaces].sort()
  }

  for (const docsOnlyPkg of ['cheerio', 'cheerio-select', 'renderkid']) {
    assert.deepEqual(
      findReachingWorkspaces(docsOnlyPkg),
      ['open-mercato-docs@workspace:apps/docs'],
      `${docsOnlyPkg} must remain confined to apps/docs while domutils <= 4.0.2 is allowlisted`,
    )
  }

  assert.deepEqual(
    findReachingWorkspaces('css-select'),
    [
      '@open-mercato/sync-akeneo@workspace:packages/sync-akeneo',
      'open-mercato-docs@workspace:apps/docs',
    ],
    'css-select must remain confined to apps/docs and packages/sync-akeneo (node-html-parser custom adapter)',
  )
})
