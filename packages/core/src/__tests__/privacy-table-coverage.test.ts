import fs from 'node:fs'
import path from 'node:path'
import { checkPrivacyCoverage } from '@open-mercato/shared/modules/privacy-coverage'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const BASELINE_PATH = path.join(__dirname, 'privacy-coverage-baseline.json')

// Platform privacy coverage baseline is empty (0 remaining tables). Never raise this ceiling.
const MAX_BASELINE_TABLES = 0

function collectModuleRoots(): string[] {
  const packagesDir = path.join(REPO_ROOT, 'packages')
  const roots: string[] = []
  for (const pkg of fs.readdirSync(packagesDir).sort()) {
    const candidate = path.join(packagesDir, pkg, 'src', 'modules')
    if (fs.existsSync(candidate)) roots.push(candidate)
  }
  const templateModules = path.join(packagesDir, 'create-app', 'template', 'src', 'modules')
  if (fs.existsSync(templateModules)) roots.push(templateModules)
  return roots
}

describe('privacy table coverage', () => {
  it('ensures every snapshot table is claimed in privacy.ts, exempt with a reason, or baselined within ceiling', async () => {
    const report = await checkPrivacyCoverage({
      requirePrivacyFile: true,
      requireRetentionPolicy: true,
      moduleRoots: collectModuleRoots(),
      baselinePath: BASELINE_PATH,
      maxBaseline: MAX_BASELINE_TABLES,
    })

    if (!report.ok) {
      const details = report.violations.map((v) => `[${v.code}] ${v.message}`).join('\n')
      throw new Error(`Privacy coverage check failed with ${report.violations.length} violation(s):\n${details}`)
    }

    expect(report.ok).toBe(true)
    expect(report.tablesChecked).toBeGreaterThan(0)
  })
})
