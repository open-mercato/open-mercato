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
  const blocks = lockfile.split(/\r?\n\r?\n/)
  const escaped = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const headerRe = new RegExp(`^"?${escaped}@npm:`)
  for (const block of blocks) {
    if (!headerRe.test(block)) continue
    const match = block.match(/^\s+version:\s+([^\s]+)/m)
    if (match) versions.add(match[1])
  }
  return [...versions]
}

test('yarn.lock resolves only patched semver versions for GHSA-rfgr-cjwv-66j6', async () => {
  const versions = await readLockfileVersions('semver')
  assert.ok(versions.length > 0, 'expected semver entries in yarn.lock')
  for (const version of versions) {
    const parsed = semver.parse(version)
    assert.ok(parsed, `expected valid semver version, got ${version}`)
    if (parsed.major === 7) {
      assert.ok(semver.gte(parsed, '7.8.6'), `expected semver 7.x >= 7.8.6, got ${version}`)
    } else if (parsed.major === 6) {
      assert.ok(semver.gte(parsed, '6.3.2'), `expected semver 6.x >= 6.3.2, got ${version}`)
    } else if (parsed.major === 5) {
      assert.ok(semver.gte(parsed, '5.7.3'), `expected semver 5.x >= 5.7.3, got ${version}`)
    }
  }
})

test('semver range parsing handles long repeated v/= prefixes in linear time', () => {
  const payload = `${'v'.repeat(20_000)}1.0.0`
  const start = performance.now()
  semver.validRange(payload)
  const elapsedMs = performance.now() - start
  assert.ok(elapsedMs < 500, `expected linear range parsing (<500ms), took ${elapsedMs.toFixed(1)}ms`)
})

test('yarn.lock resolves only patched css-what versions for GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff', async () => {
  const versions = await readLockfileVersions('css-what')
  assert.ok(versions.length > 0, 'expected css-what entries in yarn.lock')
  for (const version of versions) {
    assert.ok(semver.gte(version, '8.1.0'), `expected css-what >= 8.1.0, got ${version}`)
  }
})

test('css-what@8.1.0 remains compatible with css-select, cheerio, and svgo', () => {
  const cssWhat = require('css-what')
  assert.equal(typeof cssWhat.parse, 'function')
  assert.equal(typeof cssWhat.stringify, 'function')

  const parsed = cssWhat.parse('div.card > a[href^="https://"]:not(.disabled)')
  assert.equal(parsed.length, 1)
  assert.ok(cssWhat.stringify(parsed).includes('div.card'))

  const cheerio = require('cheerio')
  const $ = cheerio.load('<div class="card"><a href="https://example.com" class="ok">Open</a><a href="https://example.com" class="disabled">Skip</a></div>')
  assert.equal($('div.card > a[href^="https://"]:not(.disabled)').text(), 'Open')
  assert.equal($('div.card a:nth-child(2)').text(), 'Skip')

  const svgo = require('svgo')
  const result = svgo.optimize('<svg xmlns="http://www.w3.org/2000/svg"><style>.accent{fill:#123456}</style><rect class="accent" width="10" height="10"/></svg>')
  assert.ok(result.data.includes('fill:#123456'))
})

test('package.json and yarn.lock pin htmlparser2/domutils to >= 4.1.0 for GHSA-42h4-gpjh-8xhf and GHSA-67qx-9g9r-35qr', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
  const pinnedVersion = manifest.resolutions?.['htmlparser2/domutils']
  assert.ok(pinnedVersion, 'expected htmlparser2/domutils resolution in root package.json')
  assert.ok(semver.gte(pinnedVersion, '4.1.0'), `expected htmlparser2/domutils >= 4.1.0, got ${pinnedVersion}`)

  const versions = await readLockfileVersions('domutils')
  assert.ok(versions.some((version) => semver.gte(version, '4.1.0')), `expected patched domutils >= 4.1.0 in yarn.lock, got ${versions.join(', ')}`)

  const lockfile = await readFile(new URL('../../yarn.lock', import.meta.url), 'utf8')
  assert.doesNotMatch(lockfile, /"domutils@npm:\^2\.5\.2/, 'htmlparser2@6.x domutils range should resolve through htmlparser2/domutils pin')

  const installedDomutilsVersion = await readInstalledPackageVersion(require.resolve('domutils'))
  assert.ok(
    semver.gte(installedDomutilsVersion, '4.1.0'),
    `expected hoisted domutils >= 4.1.0, got ${installedDomutilsVersion}`,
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

test('domutils >= 4.1.0 handles deep removeSubsets() and nested getFeed() without amplification (GHSA-42h4-gpjh-8xhf, GHSA-67qx-9g9r-35qr)', () => {
  const domutils = require('domutils')
  const htmlparser2 = require('htmlparser2')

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

test('yarn.lock resolves only patched sanitize-html versions for GHSA-8g6g-w2rq-xcmc', async () => {
  const versions = await readLockfileVersions('sanitize-html')
  assert.ok(versions.length > 0, 'expected sanitize-html entries in yarn.lock')
  for (const version of versions) {
    assert.ok(semver.gte(version, '2.18.2'), `expected sanitize-html >= 2.18.2, got ${version}`)
  }
})

test('sanitize-html blocks SMIL attributeName extra-colon javascript: URI bypass (GHSA-8g6g-w2rq-xcmc)', async () => {
  const { default: sanitizeHtml } = await import('sanitize-html')
  const payload = '<svg><a href="https://example.com"><set attributeName="xlink:href:x" to="javascript:alert(1)"></set></a></svg>'
  const sanitized = sanitizeHtml(payload, {
    allowedTags: ['svg', 'a', 'set'],
    allowedAttributes: {
      a: ['href'],
      set: ['attributeName', 'to'],
    },
  })
  assert.ok(!sanitized.toLowerCase().includes('javascript:'), `expected javascript: URI to be stripped, got: ${sanitized}`)
})
