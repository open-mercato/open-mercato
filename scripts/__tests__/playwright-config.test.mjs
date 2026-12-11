import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

const SHARED_PLAYWRIGHT_CONFIGS = [
  '.ai/qa/tests/playwright.config.ts',
  'packages/create-app/template/.ai/qa/tests/playwright.config.ts',
  'packages/create-app/agentic/shared/ai/qa/tests/playwright.config.ts',
]

test('shared Playwright configs enable respectGitIgnore so collection skips transient .mercato queue locks', () => {
  for (const relativeConfigPath of SHARED_PLAYWRIGHT_CONFIGS) {
    const configSource = readFileSync(path.join(REPO_ROOT, relativeConfigPath), 'utf8')
    assert.match(
      configSource,
      /\brespectGitIgnore\s*:\s*true\b/,
      `${relativeConfigPath} must set respectGitIgnore: true so Playwright prunes .mercato/ before scandir`,
    )
    assert.match(
      configSource,
      /\.mercato/,
      `${relativeConfigPath} must also exclude .mercato in STATIC_TEST_IGNORES`,
    )
  }
})
