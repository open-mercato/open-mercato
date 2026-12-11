import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const FIRST_PATCHED_BY_MAJOR = new Map([
  [7, [7, 6, 5]],
  [8, [8, 6, 6]],
])

function parseExactVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  assert.ok(match, `protobufjs must be pinned to an exact version, got "${version}"`)
  return match.slice(1).map(Number)
}

function assertPatched(version) {
  const parsed = parseExactVersion(version)
  const firstPatched = FIRST_PATCHED_BY_MAJOR.get(parsed[0])
  assert.ok(firstPatched, `protobufjs ${version} is on an unreviewed major line; re-check GHSA-j3f2-48v5-ccww`)
  const comparison = parsed.findIndex((part, index) => part !== firstPatched[index])
  const isPatched = comparison === -1 || parsed[comparison] > firstPatched[comparison]
  assert.ok(isPatched, `protobufjs ${version} is affected by GHSA-j3f2-48v5-ccww (needs >= ${firstPatched.join('.')})`)
}

test('Dependabot 220: protobufjs resolutions exclude GHSA-j3f2-48v5-ccww', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
  const lockfile = await readFile(new URL('../../yarn.lock', import.meta.url), 'utf8')
  const versions = [...lockfile.matchAll(/^  resolution: "protobufjs@npm:([^"\n]+)"$/gm)].map((match) => match[1])
  const resolution = manifest.resolutions.protobufjs

  assertPatched(resolution)
  assert.ok(versions.length > 0, 'protobufjs must remain covered by the lockfile assertion')
  assert.deepEqual([...new Set(versions)], [resolution])
})


test('protobufjs rejects truncated option declarations without blocking the process', () => {
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import protobuf from 'protobufjs'
    for (const source of [
      'syntax = "proto3"; option unfinished',
      'syntax = "proto3"; option (unfinished',
      'syntax = "proto3"; message Sample { option unfinished',
    ]) {
      assert.throws(() => protobuf.parse(source), /illegal (end of input|token)/)
    }
  `], { cwd: new URL('../../', import.meta.url), timeout: 5000, stdio: 'pipe' })
})
