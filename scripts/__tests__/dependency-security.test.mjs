import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import semver from 'semver'
import YAML from 'yaml'

const require = createRequire(import.meta.url)

async function readLockfileVersions(packageName) {
  const lockfile = YAML.parse(await readFile(new URL('../../yarn.lock', import.meta.url), 'utf8')) ?? {}
  const versions = new Set()
  const prefix = `${packageName}@`
  for (const [entryKey, entry] of Object.entries(lockfile)) {
    if (entryKey === '__metadata' || !entry || typeof entry !== 'object') continue
    const resolution = typeof entry.resolution === 'string' ? entry.resolution : entryKey
    if (resolution.startsWith(prefix) && typeof entry.version === 'string') {
      versions.add(entry.version)
    }
  }
  return [...versions].sort()
}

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

test('package.json and yarn.lock resolve patched versions for issue #11476 high-severity advisories', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
  const resolutions = manifest.resolutions ?? {}

  const requiredPins = [
    { key: 'es-toolkit', pkg: 'es-toolkit', minVersion: '1.53.1', ghsa: 'GHSA-mc5p-3gj7-h877' },
    { key: 'mammoth', pkg: 'mammoth', minVersion: '1.12.3', ghsa: 'GHSA-fp33-4hh4-xjj5' },
    { key: 'parse5', pkg: 'parse5', minVersion: '8.1.1', ghsa: 'GHSA-wp8c-jm64-5g84' },
    { key: 'probe-image-size', pkg: 'probe-image-size', minVersion: '7.5.0', ghsa: 'GHSA-gvwc-5hr5-44p8' },
  ]

  for (const { key, pkg, minVersion, ghsa } of requiredPins) {
    const pinned = resolutions[key]
    assert.ok(pinned, `expected ${key} resolution in root package.json for ${ghsa}`)
    assert.ok(
      semver.gte(pinned, minVersion),
      `expected ${key} resolution >= ${minVersion} for ${ghsa}, got ${pinned}`,
    )

    const versions = await readLockfileVersions(pkg)
    assert.ok(versions.length > 0, `expected ${pkg} in yarn.lock`)
    for (const version of versions) {
      assert.ok(
        semver.gte(version, minVersion),
        `expected all locked ${pkg} versions >= ${minVersion} for ${ghsa}, found ${version}`,
      )
    }
  }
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
})

test('allowlisted domutils <= 4.0.2 remains strictly confined to documented non-production / custom-adapter paths', async () => {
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

test('runtime regression: parse5 handles consecutive low surrogates without RangeError (GHSA-wp8c-jm64-5g84)', async () => {
  const parse5Entry = require.resolve('parse5')
  const parse5Version = await readInstalledPackageVersion(parse5Entry)
  assert.ok(semver.gte(parse5Version, '8.1.1'), `expected installed parse5 >= 8.1.1, got ${parse5Version}`)

  const parse5 = require('parse5')
  const doc = parse5.parse('<a>\uDC00\uDC00</a>')
  assert.ok(doc && typeof parse5.serialize(doc) === 'string')
})

test('runtime regression: es-toolkit and probe-image-size resolve patched installed versions (GHSA-mc5p-3gj7-h877, GHSA-gvwc-5hr5-44p8)', async () => {
  const esToolkitVersion = await readInstalledPackageVersion(require.resolve('es-toolkit'))
  assert.ok(semver.gte(esToolkitVersion, '1.53.1'), `expected installed es-toolkit >= 1.53.1, got ${esToolkitVersion}`)

  const probeVersion = await readInstalledPackageVersion(require.resolve('probe-image-size'))
  assert.ok(semver.gte(probeVersion, '7.5.0'), `expected installed probe-image-size >= 7.5.0, got ${probeVersion}`)
})

test('runtime regression: mammoth style-map tokenizer runs in linear time on unterminated escapes (GHSA-fp33-4hh4-xjj5)', async () => {
  const mammothEntry = require.resolve('mammoth')
  const mammothVersion = await readInstalledPackageVersion(mammothEntry)
  assert.ok(semver.gte(mammothVersion, '1.12.3'), `expected installed mammoth >= 1.12.3, got ${mammothVersion}`)

  const tokeniser = require('mammoth/lib/styles/parser/tokeniser')
  for (const payload of ['\\a'.repeat(50), `${'\\a'.repeat(50)}\\`]) {
    const start = performance.now()
    const tokens = tokeniser.tokenise(`'${payload}`)
    const elapsedMs = performance.now() - start
    assert.deepEqual(
      tokens.map(({ name, value }) => ({ name, value })),
      [
        { name: 'unterminated-string', value: payload },
        { name: 'end', value: null },
      ],
    )
    assert.ok(elapsedMs < 1000, `expected linear tokenization (<1000ms), took ${elapsedMs}ms`)
  }
})

test('runtime regression: htmlparser2 resolves patched domutils >= 4.1.0 and removeSubsets/getFeed remain bounded', async () => {
  const htmlparser2Entry = require.resolve('htmlparser2')
  const htmlparser2Require = createRequire(htmlparser2Entry)
  const domutilsEntry = htmlparser2Require.resolve('domutils')
  const domutilsVersion = await readInstalledPackageVersion(domutilsEntry)
  assert.ok(semver.gte(domutilsVersion, '4.1.0'), `expected htmlparser2/domutils >= 4.1.0, got ${domutilsVersion}`)

  const htmlparser2 = require('htmlparser2')
  const domutils = htmlparser2Require('domutils')

  // Deeply nested document removeSubsets() must complete quickly (GHSA-42h4-gpjh-8xhf)
  const depth = 600
  const nestedHtml = `${'<div>'.repeat(depth)}leaf${'</div>'.repeat(depth)}`
  const dom = htmlparser2.parseDocument(nestedHtml)
  const nodes = []
  const walk = (list) => {
    for (const node of list) {
      nodes.push(node)
      if (node.children) walk(node.children)
    }
  }
  walk(dom.children)
  const start = performance.now()
  const subsets = domutils.removeSubsets(nodes)
  const elapsedMs = performance.now() - start
  assert.equal(subsets.length, 1)
  assert.ok(elapsedMs < 1000, `expected linear removeSubsets (<1000ms), took ${elapsedMs}ms`)

  // Nested feed items must not multiply media objects in getFeed() (GHSA-67qx-9g9r-35qr)
  const nestedFeedXml = [
    '<?xml version="1.0"?>',
    '<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>t</title>',
    '<item><title>outer</title><media:content url="https://example.test/a.jpg"/>',
    '<item><title>inner1</title><media:content url="https://example.test/b.jpg"/>',
    '<item><title>inner2</title><media:content url="https://example.test/c.jpg"/></item>',
    '</item></item>',
    '</channel></rss>',
  ].join('')
  const feed = htmlparser2.parseFeed(nestedFeedXml)
  assert.ok(feed)
  const totalMedia = (feed.items ?? []).reduce((sum, item) => sum + (item.media?.length ?? 0), 0)
  assert.ok(totalMedia <= 3, `expected non-amplifying media count <= 3, got ${totalMedia}`)

  // Consumer compatibility check: sanitize-html, html-to-text, cheerio, renderkid, svgo
  const sanitizeHtml = require('sanitize-html')
  assert.equal(sanitizeHtml('<p onclick="alert(1)">Hello <b>world</b></p>'), '<p>Hello <b>world</b></p>')

  const { convert } = require('html-to-text')
  assert.equal(convert('<p>Hello <b>world</b></p>').trim(), 'Hello world')

  const cheerio = require('cheerio')
  const $ = cheerio.load('<div class="item"><span>ok</span></div>')
  assert.equal($('.item span').text(), 'ok')

  const RenderKid = require('renderkid')
  const rk = new RenderKid()
  assert.match(rk.render('<p>hello</p>'), /hello/)

  const svgo = require('svgo')
  const optimized = svgo.optimize('<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:#123456}</style><rect class="a" width="10" height="10"/></svg>')
  assert.ok(optimized.data.includes('fill:#123456'))
})
