import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

function assertPatched(version) {
  const match = typeof version === 'string' && /^7\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version)
  assert.ok(match, 'protobufjs must be pinned to an exact stable 7.x version')

  const minor = BigInt(match[1])
  const patch = BigInt(match[2])
  assert.ok(minor > 6n || (minor === 6n && patch >= 6n), 'protobufjs must be at least 7.6.6')
}

test('protobufjs version guard enforces the patched 7.x floor', () => {
  for (const version of ['7.6.6', '7.6.7', '7.7.0']) {
    assert.doesNotThrow(() => assertPatched(version), version)
  }
  for (const version of ['7.5.99', '7.6.5']) {
    assert.throws(() => assertPatched(version), /at least 7\.6\.6/, version)
  }
  for (const version of ['8.6.6', '8.8.0', '^7.6.6', '7.6.6-rc.1', '7.06.6', undefined]) {
    assert.throws(() => assertPatched(version), /exact stable 7\.x/, String(version))
  }
})

test('protobufjs manifest and lockfile use the same patched version', async () => {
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
