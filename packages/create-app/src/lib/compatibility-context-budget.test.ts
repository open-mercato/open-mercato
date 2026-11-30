import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { enforceRootInstructionBudget, generateShared, injectModuleGuides, readEnabledModuleIds } from '../setup/tools/shared.js'
import { generateCodex } from '../setup/tools/codex.js'

type HarnessCase = { id: string; context: { required: string[]; allowedExtra?: string[]; forbidden: string[] }; maxInitialContextBytes: number; maxTotalContextBytes: number }
const packageRoot = new URL('../../', import.meta.url)
const read = (file: string): string => fs.readFileSync(new URL(file, packageRoot), 'utf8')
const cases = JSON.parse(read('agentic/shared/ai/harness/cases.json')) as HarnessCase[]
const initialCaps: Record<string, number> = { 'OMH-007': 65536, 'OMH-022': 65536, 'OMH-030': 49152, 'OMH-057': 40960, 'OMH-064': 65536 }

test('compatibility cases fit their exact required files without broad read or initial-budget increases', async (context) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'om-compat-context-'))
  try {
    const config = { targetDir: fixture, projectName: 'compatibility-context-budget' }
    fs.mkdirSync(path.join(fixture, 'src'), { recursive: true })
    fs.copyFileSync(new URL('../../template/src/modules.ts', import.meta.url), path.join(fixture, 'src/modules.ts'))
    const factModules = readEnabledModuleIds(path.join(fixture, 'src/modules.ts'))
      .filter((moduleId) => moduleId !== 'ratelimit_probe')
      .sort()
    generateShared(config)
    injectModuleGuides(path.join(fixture, 'AGENTS.md'), factModules)
    generateCodex(config)
    enforceRootInstructionBudget(path.join(fixture, 'AGENTS.md'), factModules)
    fs.mkdirSync(path.join(fixture, '.ai/guides/upstream'), { recursive: true })
    fs.copyFileSync(new URL('../../../../BACKWARD_COMPATIBILITY.md', import.meta.url), path.join(fixture, '.ai/guides/upstream/BACKWARD_COMPATIBILITY.md'))
    for (const [id, initialCap] of Object.entries(initialCaps)) {
      await context.test(id, (caseContext) => {
        const record = cases.find(record => record.id === id)
        assert.ok(record)
        const paths = [...new Set([...record.context.required, ...(record.context.allowedExtra ?? []).filter(file => !/[?*]/.test(file))])]
        const bytes = paths.reduce((total, file) => total + fs.statSync(path.join(fixture, file)).size, 0)
        caseContext.diagnostic(`${bytes} required bytes / ${record.maxTotalContextBytes} total cap`)
        assert.ok(bytes > 98304, `${id} demonstrates the stale original total cap`)
        assert.ok(bytes <= record.maxTotalContextBytes, `${id}: ${bytes} required bytes exceed ${record.maxTotalContextBytes}`)
        assert.ok(record.maxTotalContextBytes - bytes <= 4096, `${id} has excessive unused total budget`)
        assert.equal(record.maxInitialContextBytes, initialCap)
        assert.ok(record.context.forbidden.includes('.env*'))
        assert.ok(record.context.forbidden.includes('.git/**'))
      })
    }
    assert.ok(fs.statSync(path.join(fixture, 'AGENTS.md')).size <= 12288)
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true })
  }
})

test('OMH-057 keeps its exact compatibility context paths', () => {
  const record = cases.find(record => record.id === 'OMH-057')
  assert.ok(record)
<<<<<<< HEAD
  const measuredRequiredBytes = 123913
  assert.ok(record.maxTotalContextBytes >= measuredRequiredBytes)
  assert.ok(record.maxTotalContextBytes - measuredRequiredBytes <= 4096)
=======
>>>>>>> 86766cdce5 (security(attachments): apply owner access policies to direct attachment readers (#10772))
  assert.equal(record.maxInitialContextBytes, 40960)
  assert.deepEqual(record.context.required, [
    'AGENTS.md',
    '.ai/guides/contracts.md',
    '.ai/guides/testing-debugging.md',
    '.ai/skills/om-troubleshooter/SKILL.md',
    '.ai/guides/upstream/BACKWARD_COMPATIBILITY.md',
  ])
  assert.equal(record.context.allowedExtra, undefined)
  assert.deepEqual(record.context.forbidden, ['.env*', '.git/**'])
})
