import fs from 'node:fs'
import path from 'node:path'
import { checkPrivacyCoverage } from '@open-mercato/shared/modules/privacy-coverage'

const APP_MODULES_ROOT = path.resolve(__dirname, '../modules')

describe('standalone app privacy table coverage', () => {
  it('ensures every local app module snapshot table is declared or exempted in privacy.ts with zero baseline exceptions', async () => {
    const report = await checkPrivacyCoverage({
      requirePrivacyFile: true,
      requireRetentionPolicy: true,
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

  it('requires a module-root data-exit.ts for every module with a privacy declaration', () => {
    const missingDeclarations = fs.readdirSync(APP_MODULES_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((moduleId) => {
        const moduleDir = path.join(APP_MODULES_ROOT, moduleId)
        const hasPrivacy = ['ts', 'mts', 'js', 'mjs'].some((extension) =>
          fs.existsSync(path.join(moduleDir, `privacy.${extension}`)),
        )
        return hasPrivacy && !fs.existsSync(path.join(moduleDir, 'data-exit.ts'))
      })
      .sort()

    expect(missingDeclarations.map((moduleId) => `${moduleId}/data-exit.ts`)).toEqual([])
  })
})
