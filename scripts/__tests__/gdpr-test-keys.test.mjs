import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createStandaloneIntegrationEnvironment } from '../lib/standalone-integration-env.mjs'

for (const [file, variable] of [
  ['snapshot.yml', 'OM_STANDALONE_TEST_ENCRYPTION_KEY'],
  ['ci.yml', 'FORMS_ENCRYPTION_MASTER_KEY'],
  ['npm-snapshot-preview.yml', 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY'],
]) {
  test(`${file} generates a fresh test encryption key and masks it before exporting it`, () => {
    const workflow = readFileSync(new URL(`../../.github/workflows/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(workflow, new RegExp(`^\\s*${variable}[:=]`, 'm'))

    const generationStep = workflow.match(
      /      - name: Generate test encryption key\n        run: \|\n((?: {10}[^\n]+\n)+)/,
    )
    assert.ok(generationStep)
    const script = generationStep[1].replace(/^ {10}/gm, '')
    const directory = mkdtempSync(join(tmpdir(), 'gdpr-test-keys-'))
    try {
      const values = ['first', 'second'].map((run) => {
        const envFile = join(directory, run)
        const stdout = execFileSync('bash', ['-e', '-c', script], {
          env: { ...process.env, GITHUB_ENV: envFile },
          encoding: 'utf8',
          timeout: 5000,
        })
        const entry = readFileSync(envFile, 'utf8')
        assert.ok(new RegExp(`^${variable}=[0-9a-f]{64}\\n$`).test(entry))
        assert.ok(stdout === `::add-mask::${entry.trim().split('=')[1]}\n`, 'the step prints only the mask command')
        return entry
      })
      assert.ok(values[0] !== values[1], 'each invocation generates a fresh key')

      if (file === 'npm-snapshot-preview.yml') {
        const copyToDotenv = `printf '${variable}=%s\\n' "$${variable}" >> .env`
        assert.ok(workflow.includes(copyToDotenv))
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
}

test('standalone app and tests share one fixture key', (context) => {
  const options = {
    appDir: '/tmp/standalone-test-app',
    repoRoot: '/repo',
    baseUrl: 'http://localhost:3001',
    databaseUrl: 'postgres://test:test@localhost/fixture',
  }
  const variable = 'OM_STANDALONE_TEST_ENCRYPTION_KEY'
  const previous = process.env[variable]
  context.after(() => {
    if (previous === undefined) delete process.env[variable]
    else process.env[variable] = previous
  })
  delete process.env[variable]
  const local = createStandaloneIntegrationEnvironment(options)
  const keyName = 'TENANT_DATA_ENCRYPTION_FALLBACK_KEY'
  const localKey = local.appEnv[keyName]
  assert.ok(/^[0-9a-f]{64}$/.test(localKey))
  assert.ok(local.testEnv[keyName] === localKey)
  assert.ok(createStandaloneIntegrationEnvironment(options).appEnv[keyName] !== localKey)

  process.env[variable] = localKey
  const published = createStandaloneIntegrationEnvironment(options)
  assert.ok(published.appEnv[keyName] === localKey)
  assert.ok(published.testEnv[keyName] === localKey)
})
