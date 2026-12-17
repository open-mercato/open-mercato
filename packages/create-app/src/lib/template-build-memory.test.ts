import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

function readJson(relativeUrl) {
  return JSON.parse(fs.readFileSync(new URL(relativeUrl, import.meta.url), 'utf8'))
}

function extractMaxOldSpaceSize(buildScript) {
  const match = buildScript.match(/--max-old-space-size=(\d+)/)
  return match ? Number(match[1]) : null
}

test('standalone template build script raises the Node heap to match the main app', () => {
  const template = readJson('../../template/package.json.template')
  const mainApp = readJson('../../../../apps/mercato/package.json')

  const mainAppHeap = extractMaxOldSpaceSize(mainApp.scripts.build)
  const templateHeap = extractMaxOldSpaceSize(template.scripts.build)

  assert.ok(
    mainAppHeap && mainAppHeap > 0,
    'expected apps/mercato build script to set --max-old-space-size',
  )
  assert.ok(
    templateHeap && templateHeap > 0,
    'expected standalone template build script to set --max-old-space-size (prevents OOM during next build)',
  )
  assert.ok(
    templateHeap >= mainAppHeap,
    `standalone template heap (${templateHeap} MB) must be >= main app heap (${mainAppHeap} MB)`,
  )
})

<<<<<<< HEAD
test('standalone template ships cross-env so the heap flag works cross-platform', () => {
  const template = readJson('../../template/package.json.template')
  const declared =
    template.dependencies?.['cross-env'] ?? template.devDependencies?.['cross-env']

  assert.ok(
    declared,
    'expected standalone template to declare cross-env (used by the build script NODE_OPTIONS prefix)',
  )
  assert.ok(
    template.scripts.build.includes('cross-env'),
    'expected standalone template build script to invoke cross-env',
  )
  assert.ok(
    template.scripts.typecheck.includes('cross-env'),
    'expected standalone template typecheck script to invoke cross-env',
  )
})

test('standalone template typecheck uses the same Node heap as its build', () => {
  const template = readJson('../../template/package.json.template')

  const buildHeap = extractMaxOldSpaceSize(template.scripts.build)
  const typecheckHeap = extractMaxOldSpaceSize(template.scripts.typecheck)
=======
test('standalone template uses cross-platform Node wrappers for build and typecheck settings', () => {
  const template = readJson('../../template/package.json.template')
  assert.ok(template.dependencies?.['cross-env'] ?? template.devDependencies?.['cross-env'])
  assert.match(template.scripts.build, /cross-env\s+NODE_ENV=production\s+node /)
  assert.equal(template.scripts.typecheck, 'node ./scripts/typecheck.mjs')
})

test('standalone typecheck preserves the host heap and accepts the bounded gate override', (t) => {
  const buildHeap = extractMaxOldSpaceSize(executeBuild(t, wrappers.template).options)
  for (const override of [undefined, '--max-old-space-size=5120']) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'om-template-typecheck-memory-'))
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
    fs.mkdirSync(path.join(directory, 'scripts'))
    fs.copyFileSync(new URL('../../template/scripts/typecheck.mjs', import.meta.url), path.join(directory, 'scripts/typecheck.mjs'))
    fs.mkdirSync(path.join(directory, 'node_modules/typescript/bin'), { recursive: true })
    fs.writeFileSync(path.join(directory, 'node_modules/typescript/bin/tsc'),
      'process.stdout.write(JSON.stringify({options:process.env.NODE_OPTIONS,args:process.argv.slice(2)}));process.exitCode=Number(process.env.TSC_EXIT_CODE??0)')
    for (const exitCode of [0, 2]) {
      const env = { ...process.env, TSC_EXIT_CODE: String(exitCode), NODE_OPTIONS: '--max-old-space-size=512' }
      delete env.OM_TYPECHECK_NODE_OPTIONS
      if (override !== undefined) env.OM_TYPECHECK_NODE_OPTIONS = override
      const result = spawnSync(process.execPath, [path.join(directory, 'scripts/typecheck.mjs'), '--pretty', 'false'], { cwd: directory, env, encoding: 'utf8' })
      assert.equal(result.status, exitCode, result.stderr)
      const child = JSON.parse(result.stdout)
      assert.equal(extractMaxOldSpaceSize(child.options), override ? 5120 : buildHeap)
      assert.deepEqual(child.args, ['--noEmit', '--pretty', 'false'])
    }
  }
})
>>>>>>> 45c5a3df3c (fix(core,enterprise,wms): group 12 reworked security, concurrency, data-sync, catalog, and MFA fixes (#12786))

  assert.ok(buildHeap && buildHeap > 0, 'expected standalone build to set --max-old-space-size')
  assert.equal(
    typecheckHeap,
    buildHeap,
    'standalone typecheck must keep the same heap headroom as standalone build',
  )
})

test('standalone template forces production mode for Next builds', () => {
  const template = readJson('../../template/package.json.template')

  assert.match(
    template.scripts.build,
    /cross-env\s+NODE_ENV=production\s+NODE_OPTIONS=/,
    'the development container exports NODE_ENV=development, so the build script must override it before invoking Next',
  )
})
