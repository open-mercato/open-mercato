import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { fileURLToPath } from 'node:url'
import { requirePackageBuild } from './package-build-artifacts.js'
import { resolveEnterpriseGdprWarningState } from '@open-mercato/shared/lib/enterprise/gdpr-warning-server'
import {
  ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE,
  ENTERPRISE_PRICING_URL,
} from '@open-mercato/shared/lib/enterprise/gdpr-warning'

const pkgRoot = fileURLToPath(new URL('../../', import.meta.url))
const distBin = path.join(pkgRoot, 'dist', 'index.js')

requirePackageBuild(pkgRoot)

const tempDirs: string[] = []

after(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function scaffoldPublicOnlyApp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-oss-gdpr-notice-'))
  tempDirs.push(dir)
  const targetDir = path.join(dir, 'oss-app')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OM_SKIP_EXTERNAL_SKILLS: '1',
    OM_CLI_QUIET: '1',
  }
  delete env.OM_ENABLE_ENTERPRISE_MODULES
  execFileSync(
    process.execPath,
    [distBin, targetDir, '--preset', 'classic', '--agents', 'none', '--no-init-git'],
    {
      cwd: pkgRoot,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    },
  )
  return targetDir
}

const ENTERPRISE_STATIC_IMPORT_PATTERN =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']@open-mercato\/enterprise(?:\/[^"']*)?["']/

test('public-only OSS scaffold mirrors Enterprise GDPR startup & UI notice without private Enterprise imports', () => {
  const appDir = scaffoldPublicOnlyApp()

  const packageJson = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
  }
  assert.equal(
    '@open-mercato/enterprise' in (packageJson.dependencies ?? {}),
    false,
    'public-only OSS scaffold must not depend on @open-mercato/enterprise',
  )

  const mirroredFiles = [
    'src/components/EnterpriseGdprNotice.tsx',
    'src/components/GlobalNoticeBars.tsx',
    'src/app/login/page.tsx',
    'src/app/(backend)/backend/layout.tsx',
    'src/instrumentation.ts',
  ]
  for (const relPath of mirroredFiles) {
    const fullPath = path.join(appDir, relPath)
    assert.ok(fs.existsSync(fullPath), `expected ${relPath} in scaffold`)
    const source = fs.readFileSync(fullPath, 'utf8')
    assert.equal(
      ENTERPRISE_STATIC_IMPORT_PATTERN.test(source),
      false,
      `${relPath} must not statically import @open-mercato/enterprise`,
    )
  }

  const noticeSource = fs.readFileSync(path.join(appDir, 'src/components/EnterpriseGdprNotice.tsx'), 'utf8')
  assert.match(noticeSource, /ENTERPRISE_PRICING_URL/)
  assert.match(noticeSource, /ENTERPRISE_GDPR_NOTICE_ACK_COOKIE/)

  const envExample = fs.readFileSync(path.join(appDir, '.env.example'), 'utf8')
  assert.match(envExample, /OM_DISABLE_GDPR_WARNING=false/)

  for (const locale of ['en', 'de', 'es', 'ko', 'pl']) {
    const dict = JSON.parse(
      fs.readFileSync(path.join(appDir, 'src', 'i18n', `${locale}.json`), 'utf8'),
    ) as Record<string, string>
    for (const key of [
      'notices.enterpriseGdpr.acknowledge',
      'notices.enterpriseGdpr.cta',
      'notices.enterpriseGdpr.description',
      'notices.enterpriseGdpr.dismiss',
      'notices.enterpriseGdpr.regionLabel',
      'notices.enterpriseGdpr.title',
    ]) {
      assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `missing ${key} in ${locale}.json`)
    }
  }

  assert.equal(ENTERPRISE_PRICING_URL, 'https://www.openmercato.com/pricing')
  const pricingLink = ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE.match(/https?:\/\/[^\s]+/u)?.[0]
  assert.equal(pricingLink, ENTERPRISE_PRICING_URL)

  // Even if OM_ENABLE_ENTERPRISE_MODULES=true is set on a public-only scaffold without
  // @open-mercato/enterprise installed, Enterprise is unavailable and the warning stays active.
  const stateWithFlagOn = resolveEnterpriseGdprWarningState({
    appDir,
    env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
  })
  assert.equal(stateWithFlagOn.enterpriseAvailable, false)
  assert.equal(stateWithFlagOn.shouldWarn, true)
  assert.equal(stateWithFlagOn.reason, 'enterprise_unavailable')

  const stateSuppressed = resolveEnterpriseGdprWarningState({
    appDir,
    env: { OM_DISABLE_GDPR_WARNING: 'true' },
  })
  assert.equal(stateSuppressed.shouldWarn, false)
  assert.equal(stateSuppressed.warningDisabled, true)
})
