import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE,
  ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV,
  ENTERPRISE_PRICING_URL,
  evaluateEnterpriseGdprWarning,
  formatEnterpriseGdprStartupNotice,
  isEnterpriseGdprWarningDisabled,
  isEnterpriseModulesFlagEnabled,
} from '../gdpr-warning'
import {
  applyEnterpriseGdprStartupNotice,
  emitEnterpriseGdprStartupNoticeOnce,
  hasEmittedEnterpriseGdprStartupNotice,
  isEnterprisePackageAvailable,
  resetEnterpriseGdprStartupNoticeForTests,
  resolveEnterpriseGdprWarningState,
} from '../gdpr-warning-server'

describe('enterprise GDPR warning evaluation and startup notice', () => {
  const tempDirs: string[] = []

  function createTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  beforeEach(() => {
    resetEnterpriseGdprStartupNoticeForTests()
  })

  afterEach(() => {
    resetEnterpriseGdprStartupNoticeForTests()
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('formats the startup notice with exact pricing link and non-guarantee disclaimer', () => {
    const notice = formatEnterpriseGdprStartupNotice()
    expect(notice).toBe(ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE)
    expect(notice.startsWith('Warning: ')).toBe(true)
    expect(notice).toContain("Open Mercato's GDPR compliance features require Open Mercato Enterprise")
    expect(notice).toContain('https://www.openmercato.com/pricing')
    expect(notice).toContain(ENTERPRISE_PRICING_URL)
    expect(notice).toMatch(/does not by itself guarantee legal compliance/i)
    expect(notice).toContain('OM_DISABLE_GDPR_WARNING=true')
  })

  it('evaluates warning state across Enterprise availability, enablement, and OM_DISABLE_GDPR_WARNING', () => {
    expect(evaluateEnterpriseGdprWarning({ env: {}, enterpriseAvailable: false })).toEqual({
      shouldWarn: true,
      enterpriseAvailable: false,
      enterpriseEnabled: false,
      warningDisabled: false,
      reason: 'enterprise_unavailable',
    })

    expect(
      evaluateEnterpriseGdprWarning({
        env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
        enterpriseAvailable: false,
      }),
    ).toEqual({
      shouldWarn: true,
      enterpriseAvailable: false,
      enterpriseEnabled: false,
      warningDisabled: false,
      reason: 'enterprise_unavailable',
    })

    expect(evaluateEnterpriseGdprWarning({ env: {}, enterpriseAvailable: true })).toEqual({
      shouldWarn: true,
      enterpriseAvailable: true,
      enterpriseEnabled: false,
      warningDisabled: false,
      reason: 'enterprise_disabled',
    })

    expect(
      evaluateEnterpriseGdprWarning({
        env: { OM_ENABLE_ENTERPRISE_MODULES: 'false', OM_DISABLE_GDPR_WARNING: 'false' },
        enterpriseAvailable: true,
      }),
    ).toEqual({
      shouldWarn: true,
      enterpriseAvailable: true,
      enterpriseEnabled: false,
      warningDisabled: false,
      reason: 'enterprise_disabled',
    })

    expect(
      evaluateEnterpriseGdprWarning({
        env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
        enterpriseAvailable: true,
      }),
    ).toEqual({
      shouldWarn: false,
      enterpriseAvailable: true,
      enterpriseEnabled: true,
      warningDisabled: false,
      reason: null,
    })

    expect(
      evaluateEnterpriseGdprWarning({
        env: { OM_DISABLE_GDPR_WARNING: 'true' },
        enterpriseAvailable: false,
      }),
    ).toEqual({
      shouldWarn: false,
      enterpriseAvailable: false,
      enterpriseEnabled: false,
      warningDisabled: true,
      reason: 'enterprise_unavailable',
    })

    expect(
      evaluateEnterpriseGdprWarning({
        env: { OM_ENABLE_ENTERPRISE_MODULES: 'false', OM_DISABLE_GDPR_WARNING: 'true' },
        enterpriseAvailable: true,
      }),
    ).toEqual({
      shouldWarn: false,
      enterpriseAvailable: true,
      enterpriseEnabled: false,
      warningDisabled: true,
      reason: 'enterprise_disabled',
    })

    expect(isEnterpriseModulesFlagEnabled({})).toBe(false)
    expect(isEnterpriseModulesFlagEnabled({ OM_ENABLE_ENTERPRISE_MODULES: 'true' })).toBe(true)
    expect(isEnterpriseGdprWarningDisabled({})).toBe(false)
    expect(isEnterpriseGdprWarningDisabled({ OM_DISABLE_GDPR_WARNING: 'false' })).toBe(false)
    expect(isEnterpriseGdprWarningDisabled({ OM_DISABLE_GDPR_WARNING: 'true' })).toBe(true)
  })

  it('detects whether @open-mercato/enterprise is installed without static Enterprise imports', () => {
    const ossDir = createTempDir('om-gdpr-oss-')
    fs.writeFileSync(
      path.join(ossDir, 'package.json'),
      JSON.stringify({ name: 'oss-app', dependencies: { '@open-mercato/core': '0.11.0' } }),
    )
    expect(isEnterprisePackageAvailable({ appDir: ossDir })).toBe(false)

    const declaredMissingDir = createTempDir('om-gdpr-missing-')
    fs.writeFileSync(
      path.join(declaredMissingDir, 'package.json'),
      JSON.stringify({
        name: 'missing-ent-app',
        dependencies: { '@open-mercato/enterprise': '0.11.0' },
      }),
    )
    expect(isEnterprisePackageAvailable({ appDir: declaredMissingDir })).toBe(false)

    const installedDir = createTempDir('om-gdpr-ent-')
    const entPkgDir = path.join(installedDir, 'node_modules', '@open-mercato', 'enterprise')
    fs.mkdirSync(entPkgDir, { recursive: true })
    fs.writeFileSync(
      path.join(entPkgDir, 'package.json'),
      JSON.stringify({ name: '@open-mercato/enterprise', version: '0.11.0' }),
    )
    expect(isEnterprisePackageAvailable({ appDir: installedDir })).toBe(true)

    const resolvedState = resolveEnterpriseGdprWarningState({
      appDir: ossDir,
      env: { OM_ENABLE_ENTERPRISE_MODULES: 'true' },
    })
    expect(resolvedState.shouldWarn).toBe(true)
    expect(resolvedState.reason).toBe('enterprise_unavailable')
  })

  it('emits at most once per process and propagates emitted marker to child runtime env', () => {
    const warn = jest.fn()
    const runtimeEnv: NodeJS.ProcessEnv = { OM_ENABLE_ENTERPRISE_MODULES: 'false' }

    const first = applyEnterpriseGdprStartupNotice(runtimeEnv, {
      enterpriseAvailable: true,
      warn,
    })
    expect(first).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE)
    expect(runtimeEnv[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV]).toBe('1')
    expect(hasEmittedEnterpriseGdprStartupNotice(runtimeEnv)).toBe(true)

    // Repeated call in the same process (e.g. dev server restart) does not re-emit
    // and still stamps the new child runtime env so child instrumentation skips.
    const restartRuntimeEnv: NodeJS.ProcessEnv = { OM_ENABLE_ENTERPRISE_MODULES: 'false' }
    const second = applyEnterpriseGdprStartupNotice(restartRuntimeEnv, {
      enterpriseAvailable: true,
      warn,
    })
    expect(second).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(restartRuntimeEnv[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV]).toBe('1')

    // Simulated child process with inherited env marker skips even after process state reset.
    resetEnterpriseGdprStartupNoticeForTests()
    const childEmitted = emitEnterpriseGdprStartupNoticeOnce({
      env: restartRuntimeEnv,
      enterpriseAvailable: true,
      warn,
    })
    expect(childEmitted).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('does not emit or stamp when Enterprise is enabled or OM_DISABLE_GDPR_WARNING=true', () => {
    const warn = jest.fn()
    const enabledEnv: NodeJS.ProcessEnv = { OM_ENABLE_ENTERPRISE_MODULES: 'true' }
    expect(applyEnterpriseGdprStartupNotice(enabledEnv, { enterpriseAvailable: true, warn })).toBe(false)
    expect(warn).not.toHaveBeenCalled()
    expect(enabledEnv[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV]).toBeUndefined()

    const suppressedEnv: NodeJS.ProcessEnv = {
      OM_ENABLE_ENTERPRISE_MODULES: 'false',
      OM_DISABLE_GDPR_WARNING: 'true',
    }
    expect(applyEnterpriseGdprStartupNotice(suppressedEnv, { enterpriseAvailable: false, warn })).toBe(false)
    expect(warn).not.toHaveBeenCalled()
    expect(suppressedEnv[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV]).toBeUndefined()
  })
})
