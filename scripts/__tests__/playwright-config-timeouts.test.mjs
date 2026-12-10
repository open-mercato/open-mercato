import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

const CONFIG_PATHS = [
  '../../.ai/qa/tests/playwright.config.ts',
  '../../packages/create-app/template/.ai/qa/tests/playwright.config.ts',
  '../../packages/create-app/agentic/shared/ai/qa/tests/playwright.config.ts',
]

for (const relativePath of CONFIG_PATHS) {
  test(`${relativePath} uses 45s timeout on CI, 20s locally, and 15s expect timeout`, () => {
    const source = fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8')
    assert.match(source, /const isGitHubActions = process\.env\.GITHUB_ACTIONS === 'true';?/)
    assert.match(source, /timeout:\s*isGitHubActions\s*\?\s*45_000\s*:\s*20_000,/)
    assert.match(source, /expect:\s*\{\s*timeout:\s*15_000,\s*\}/)
  })
}
