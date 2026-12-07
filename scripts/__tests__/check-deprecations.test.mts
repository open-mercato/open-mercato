import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { IGNORED, SOURCE_PATHSPECS, evaluate, findDeprecations } from '../check-deprecations.mts'

const tag = '@' + 'deprecated'

test('reads single-line, multi-line and line comments', () => {
  assert.equal(findDeprecations(`/** ${tag} Use b. earliest-removal=0.13.0 */`)[0].removal, '0.13.0')
  assert.equal(findDeprecations(`/**\n * ${tag} Use b.\n * earliest-removal=0.14.0.\n */`)[0].removal, '0.14.0')
  assert.equal(findDeprecations(`// ${tag} Use b.\n// earliest-removal=1.0.0`)[0].removal, '1.0.0')
})

test('does not borrow a version from the next tag or from code', () => {
  assert.equal(findDeprecations(`/**\n * ${tag} Use b.\n * @param x earliest-removal=0.13.0\n */`)[0].removal, null)
  assert.equal(findDeprecations(`/** ${tag} Use b. */\nconst note = 'earliest-removal=0.13.0'`)[0].removal, null)
})

test('keeps reading past a wrapped package name', () => {
  const content = `/**\n * ${tag} Import from\n * @open-mercato/core/x instead.\n * earliest-removal=0.13.0\n */`
  assert.equal(findDeprecations(content)[0].removal, '0.13.0')
})

test('reads CRLF files and single-line comments containing quotes', () => {
  assert.equal(findDeprecations(`/**\r\n * ${tag} Use b.\r\n * earliest-removal=0.13.0\r\n */`)[0].removal, '0.13.0')
  assert.equal(findDeprecations(`/** Don't use. ${tag} */`).length, 1)
  assert.equal(findDeprecations(`  /** The \`x\` alias. ${tag} */`).length, 1)
})

test('rejects incomplete versions and ignores string literals', () => {
  assert.equal(findDeprecations(`/** ${tag} earliest-removal=0.13 */`)[0].removal, null)
  for (const malformed of ['0.13.0beta', '0.13.0-rc', '0.13.0-rc.1', '0.13.0.1', '0.13.0_x']) {
    assert.equal(findDeprecations(`/** ${tag} earliest-removal=${malformed} */`)[0].removal, null, malformed)
  }
  for (const punctuated of ['0.13.0.', '0.13.0,', '0.13.0;', '0.13.0)', '`0.13.0`']) {
    const marker = punctuated.startsWith('`') ? `\`earliest-removal=0.13.0\`` : `earliest-removal=${punctuated}`
    assert.equal(findDeprecations(`/** ${tag} Use b (${marker} then) */`)[0].removal, '0.13.0', punctuated)
  }
  assert.equal(findDeprecations(`const text = '${tag} in a string'`).length, 0)
})

test('allowlist survives moved code, rejects new or duplicated tags and reports stale entries', () => {
  const allowlist = { 'a.ts': ['@' + 'deprecated Old.'] }
  const old = `/** ${tag} Old. */`
  assert.equal(evaluate([{ file: 'a.ts', content: `\n\n${old}` }], allowlist).violations.length, 0)
  assert.equal(evaluate([{ file: 'a.ts', content: `${old}\n${old}` }], allowlist).violations.length, 1)
  assert.equal(evaluate([{ file: 'b.ts', content: old }], allowlist).violations.length, 1)
  assert.equal(evaluate([{ file: 'a.ts', content: '' }], allowlist).stale.length, 1)
})

test('scans .mts and .cts sources while ignoring declaration and test files', () => {
  for (const spec of ['packages/**/*.mts', 'packages/**/*.cts', 'apps/**/*.mts', 'apps/**/*.cts']) {
    assert.ok(SOURCE_PATHSPECS.includes(spec), spec)
  }
  assert.equal(IGNORED.test('packages/core/src/helper.mts'), false)
  assert.equal(IGNORED.test('packages/core/src/helper.cts'), false)
  assert.equal(IGNORED.test('packages/core/src/helper.d.ts'), true)
  assert.equal(IGNORED.test('packages/core/src/helper.d.mts'), true)
  assert.equal(IGNORED.test('packages/core/src/helper.d.cts'), true)
  assert.equal(IGNORED.test('packages/core/src/helper.test.mts'), true)
  assert.equal(IGNORED.test('packages/core/src/helper.spec.cts'), true)
})

test('the deprecation check typechecks under strict, erasable-only TypeScript', () => {
  const tsc = path.resolve('node_modules/.bin/tsc')
  const output = execFileSync(tsc, ['-p', path.resolve('scripts/tsconfig.deprecations.json')], { encoding: 'utf8' })
  assert.equal(output.trim(), '')
})
