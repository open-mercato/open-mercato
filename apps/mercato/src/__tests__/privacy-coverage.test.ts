import path from 'node:path'
import { checkPrivacyCoverage } from '@open-mercato/shared/modules/privacy-coverage'

const APP_MODULES_ROOT = path.resolve(__dirname, '../modules')

describe('standalone app privacy table coverage', () => {
  it('ensures every local app module snapshot table is declared or exempted in privacy.ts with zero baseline exceptions', async () => {
    const report = await checkPrivacyCoverage({
      moduleRoots: [APP_MODULES_ROOT],
      maxBaseline: 0,
    })

    if (!report.ok) {
      const details = report.violations.map((v) => `[${v.code}] ${v.message}`).join('\n')
      throw new Error(`App privacy coverage check failed with ${report.violations.length} violation(s):\n${details}`)
    }

    expect(report.ok).toBe(true)
    expect(report.baselinedTables).toBe(0)
  })
})
