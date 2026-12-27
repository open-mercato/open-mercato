import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE,
  ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV,
  evaluateEnterpriseGdprWarning,
  type EnterpriseGdprWarningState,
} from './gdpr-warning'

const ENTERPRISE_PACKAGE_NAME = ['@open-mercato', 'enterprise'].join('/')
const STARTUP_NOTICE_SHOWN_SYMBOL = Symbol.for('open-mercato.enterprise.gdprStartupNoticeShown')

function findEnterpriseManifestInAncestors(startDir: string): boolean {
  let current = startDir
  while (true) {
    const candidate = path.join(current, 'node_modules', '@open-mercato', 'enterprise', 'package.json')
    try {
      if (fs.existsSync(candidate)) {
        return true
      }
    } catch {
      // Ignore permission/stat errors and keep walking up.
    }
    const parent = path.dirname(current)
    if (parent === current) return false
    current = parent
  }
}

type GlobalWithStartupNoticeFlag = typeof globalThis & {
  [STARTUP_NOTICE_SHOWN_SYMBOL]?: boolean
}

function manifestDeclaresPackage(manifestPath: string, packageName: string): boolean {
  try {
    const raw = fs.readFileSync(manifestPath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    for (const section of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'] as const) {
      const deps = parsed[section]
      if (deps && typeof deps === 'object' && !Array.isArray(deps) && packageName in deps) {
        return true
      }
    }
    return false
  } catch {
    return false
  }
}

export function isEnterprisePackageAvailable(options?: { appDir?: string }): boolean {
  const baseDir = path.resolve(options?.appDir ?? process.cwd())
  const directManifestPath = path.join(baseDir, 'node_modules', '@open-mercato', 'enterprise', 'package.json')
  try {
    if (fs.existsSync(directManifestPath)) {
      return true
    }
  } catch {
    // Fall through to package.json + createRequire check.
  }

  const appPackageJsonPath = path.join(baseDir, 'package.json')
  try {
    if (!fs.existsSync(appPackageJsonPath)) {
      return false
    }
  } catch {
    return false
  }

  if (!manifestDeclaresPackage(appPackageJsonPath, ENTERPRISE_PACKAGE_NAME)) {
    return false
  }

  try {
    const requireFromApp = createRequire(appPackageJsonPath)
    requireFromApp.resolve(ENTERPRISE_PACKAGE_NAME)
    return true
  } catch {
    return findEnterpriseManifestInAncestors(baseDir)
  }
}

export function resolveEnterpriseGdprWarningState(options?: {
  env?: Record<string, string | undefined>
  appDir?: string
  enterpriseAvailable?: boolean
}): EnterpriseGdprWarningState {
  const enterpriseAvailable = typeof options?.enterpriseAvailable === 'boolean'
    ? options.enterpriseAvailable
    : isEnterprisePackageAvailable({ appDir: options?.appDir })
  return evaluateEnterpriseGdprWarning({
    env: options?.env,
    enterpriseAvailable,
  })
}

export function hasEmittedEnterpriseGdprStartupNotice(
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (env[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV] === '1') {
    return true
  }
  const store = globalThis as GlobalWithStartupNoticeFlag
  return store[STARTUP_NOTICE_SHOWN_SYMBOL] === true
}

export function resetEnterpriseGdprStartupNoticeForTests(): void {
  const store = globalThis as GlobalWithStartupNoticeFlag
  delete store[STARTUP_NOTICE_SHOWN_SYMBOL]
}

const defaultWarn = (message: string): void => {
  process.stderr.write(`${message}\n`)
}

export function emitEnterpriseGdprStartupNoticeOnce(options?: {
  env?: Record<string, string | undefined>
  appDir?: string
  enterpriseAvailable?: boolean
  warn?: (message: string) => void
}): boolean {
  const env = options?.env ?? process.env
  if (hasEmittedEnterpriseGdprStartupNotice(env)) {
    return false
  }

  const state = resolveEnterpriseGdprWarningState({
    env,
    appDir: options?.appDir,
    enterpriseAvailable: options?.enterpriseAvailable,
  })
  if (!state.shouldWarn) {
    return false
  }

  const store = globalThis as GlobalWithStartupNoticeFlag
  store[STARTUP_NOTICE_SHOWN_SYMBOL] = true
  const warn = options?.warn ?? defaultWarn
  warn(ENTERPRISE_GDPR_STARTUP_NOTICE_MESSAGE)
  return true
}

export function applyEnterpriseGdprStartupNotice(
  runtimeEnv: NodeJS.ProcessEnv,
  options?: {
    appDir?: string
    enterpriseAvailable?: boolean
    warn?: (message: string) => void
  },
): boolean {
  const emitted = emitEnterpriseGdprStartupNoticeOnce({
    env: runtimeEnv,
    appDir: options?.appDir,
    enterpriseAvailable: options?.enterpriseAvailable,
    warn: options?.warn,
  })
  if (emitted || hasEmittedEnterpriseGdprStartupNotice(runtimeEnv)) {
    runtimeEnv[ENTERPRISE_GDPR_STARTUP_WARNING_EMITTED_ENV] = '1'
  }
  return emitted
}
