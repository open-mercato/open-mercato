import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import semver from 'semver'

const require = createRequire(import.meta.url)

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

test('yarn.lock resolves only patched next versions (>= 16.5.2) for December 2026 security release', async () => {
  for (const pkg of ['next', 'eslint-config-next', '@next/eslint-plugin-next']) {
    const versions = await readLockfileVersions(pkg)
    assert.ok(versions.length > 0, `expected ${pkg} entries in yarn.lock`)
    for (const version of versions) {
      assert.ok(
        semver.gte(version, '16.5.2'),
        `expected ${pkg} >= 16.5.2 (December 2026 security release), got ${version}`,
      )
    }
  }
})

test('workspace manifests and create-app template pin next >= 16.5.2', async () => {
  const manifests = [
    { file: '../../package.json', entries: [['dependencies', 'next'], ['devDependencies', '@next/eslint-plugin-next']] },
    { file: '../../apps/mercato/package.json', entries: [['dependencies', 'next'], ['devDependencies', 'eslint-config-next']] },
    { file: '../../apps/design/package.json', entries: [['dependencies', 'next']] },
    { file: '../../apps/storefront/package.json', entries: [['dependencies', 'next']] },
    { file: '../../packages/inbox-ops/package.json', entries: [['peerDependencies', 'next']] },
    { file: '../../packages/ledger/package.json', entries: [['devDependencies', 'next']] },
    { file: '../../packages/create-app/template/package.json.template', entries: [['dependencies', 'next'], ['devDependencies', 'eslint-config-next']] },
  ]

  for (const { file, entries } of manifests) {
    const raw = await readFile(new URL(file, import.meta.url), 'utf8')
    const parsed = JSON.parse(raw.replace(/\{\{[A-Z_]+\}\}/g, '0.0.0'))
    for (const [section, pkg] of entries) {
      const range = parsed[section]?.[pkg]
      assert.ok(typeof range === 'string' && range.length > 0, `expected ${file} ${section}.${pkg} to be declared`)
      const min = semver.minVersion(range)
      assert.ok(min, `expected valid semver range for ${file} ${section}.${pkg}, got ${range}`)
      assert.ok(
        semver.gte(min, '16.5.2'),
        `expected ${file} ${section}.${pkg} >= 16.5.2, got ${range}`,
      )
    }
  }
})
