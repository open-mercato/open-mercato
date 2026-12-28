import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import semver from 'semver'
import { parse } from 'yaml'

const affectedRanges = ['<5.7.3', '>=6.0.0 <6.3.2', '>=7.0.0 <7.8.6']
const requireFromApp = createRequire(new URL('../../apps/mercato/package.json', import.meta.url))
const requireFromBullMQ = createRequire(requireFromApp.resolve('bullmq'))

function assertPatched(version) {
  assert.ok(semver.valid(version), `Invalid semver package version: ${version}`)
  assert.ok(
    !affectedRanges.some((range) => semver.satisfies(version, range, { includePrerelease: true })),
    `semver@${version} falls within GHSA-rfgr-cjwv-66j6`,
  )
}

test('all semver lockfile entries exclude the affected versions', async () => {
  const lockfile = parse(await readFile(new URL('../../yarn.lock', import.meta.url), 'utf8'))
  const semverEntries = Object.entries(lockfile).filter(([descriptor]) => descriptor.startsWith('semver@'))
  assert.ok(semverEntries.length > 0)
  for (const [, entry] of semverEntries) {
    assertPatched(entry.version)
  }
})

test('the application and BullMQ resolve patched range parsers that accept ordinary ranges', () => {
  for (const requireFromConsumer of [requireFromApp, requireFromBullMQ]) {
    assertPatched(requireFromConsumer('semver/package.json').version)
    const parser = requireFromConsumer('semver')
    assert.equal(parser.satisfies('7.8.6', '^7.8.5'), true)
    assert.equal(parser.satisfies('8.0.0', '^7.8.5'), false)
    assert.equal(parser.compare('7.8.5', '7.8.6'), -1)
  }
})
