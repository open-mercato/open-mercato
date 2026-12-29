#!/usr/bin/env node
/**
 * Guard for fragment-based UPGRADE_NOTES.md, compatibility records, security exceptions,
 * and the BACKWARD_COMPATIBILITY.md contract structure/budget.
 *
 * 1. Validates every file in `upgrade-notes/unreleased/`, `upgrade-notes/compatibility-records/`,
 *    and `upgrade-notes/security-exceptions/`.
 * 2. Enforces structure (no trailing dated/issue sections or manual Change Records bullet index)
 *    and a hard byte ceiling on `BACKWARD_COMPATIBILITY.md`.
 * 3. On non-release pull requests, rejects direct edits to `UPGRADE_NOTES.md`,
 *    `upgrade-notes/versions/**`, `upgrade-notes/compatibility-records/0000-legacy-records.md`,
 *    and `upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md`.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..')

const UNRELEASED_FILE_RE = /^(?:\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md|0000-bootstrap-from-[0-9.]+\.md)$/
const COMPAT_FILE_RE = /^(?:\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md|0000-legacy-records\.md)$/
const SECURITY_EXCEPTION_FILE_RE = /^(?:\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md|0000-legacy-security-exceptions\.md)$/
const TRUSTED_RELEASE_ACTORS = new Set(['open-mercato-assistant[bot]', 'open-mercato-maintenance[bot]'])
const BOT_RELEASE_BRANCH_RE = /^(?:release\/prepare-v\d+\.\d+\.0|chore\/changelog-v\d+\.\d+\.\d+)$/

export const BACKWARD_COMPATIBILITY_MAX_BYTES = 48_000
const DATED_BC_HEADING_RE = /^#{2,6}\s+(?:.*\b20\d{2}-\d{2}(?:-\d{2})?\b|.*#\d+\b)/
const MANUAL_CHANGE_RECORD_BULLET_RE = /^\s*(?:[-*+]|\d+\.)\s+(?:\*\*|__)?\[/
const REQUIRED_SECURITY_EXCEPTION_FIELDS = ['surface', 'classification']
const LEGACY_SECURITY_EXCEPTIONS_PATH = 'upgrade-notes/security-exceptions/0000-legacy-security-exceptions.md'
const SECURITY_EXCEPTIONS_BOOTSTRAP_PATHS = new Set([
  LEGACY_SECURITY_EXCEPTIONS_PATH,
  'UPGRADE_NOTES.md',
  'upgrade-notes/versions/0.9.0-to-0.10.0.md',
])

export function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    base: null,
    head: 'HEAD',
    allowRelease: false,
  }
  const requireValue = (flag, index) => {
    const value = argv[index]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`)
    }
    return value
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--root') options.root = path.resolve(requireValue(arg, ++i))
    else if (arg === '--base') options.base = requireValue(arg, ++i)
    else if (arg === '--head') options.head = requireValue(arg, ++i)
    else if (arg === '--allow-release') options.allowRelease = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function stripFrontmatter(content) {
  const normalized = content.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return { frontmatter: null, body: normalized, invalidFrontmatter: false }
  const closeMatch = /\n---(?:\n|$)/.exec(normalized.slice(3))
  if (!closeMatch) return { frontmatter: null, body: normalized, invalidFrontmatter: true }
  const end = 3 + closeMatch.index
  return {
    frontmatter: normalized.slice(4, end),
    body: normalized.slice(end + closeMatch[0].length),
    invalidFrontmatter: false,
  }
}

function parseFrontmatterFields(frontmatter) {
  const fields = new Map()
  if (!frontmatter) return fields
  for (const line of frontmatter.split('\n')) {
    const match = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    let value = match[2].trim()
    if (
      (value.startsWith('"') && value.includes('"', 1)) ||
      (value.startsWith("'") && value.includes("'", 1))
    ) {
      const quote = value[0]
      const closing = value.indexOf(quote, 1)
      const rest = value.slice(closing + 1).trim()
      if (rest === '' || rest.startsWith('#')) {
        value = value.slice(1, closing).trim()
      }
    } else {
      const commentIdx = value.search(/(?:^|\s)#/)
      if (commentIdx >= 0) value = value.slice(0, commentIdx).trim()
      if (/^(?:null|~)$/i.test(value)) value = ''
    }
    fields.set(match[1], value)
  }
  return fields
}

export function validateBackwardCompatibilityContract(root, maxBytes = BACKWARD_COMPATIBILITY_MAX_BYTES) {
  const bcPath = path.join(root, 'BACKWARD_COMPATIBILITY.md')
  if (!fs.existsSync(bcPath)) return []
  const errors = []
  const raw = fs.readFileSync(bcPath, 'utf8')
  const bytes = Buffer.byteLength(raw, 'utf8')
  if (bytes > maxBytes) {
    errors.push(
      `BACKWARD_COMPATIBILITY.md is ${bytes} bytes (limit ${maxBytes}). Move dated disclosures into upgrade-notes/compatibility-records/ or upgrade-notes/security-exceptions/ and keep only timeless contract rules here.`,
    )
  }

  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  let inFence = false
  let inChangeRecords = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    if (/^#{2,6}\s+/.test(line)) {
      if (/^##\s+/.test(line)) {
        const headingText = line.replace(/^##\s+/, '').trim()
        inChangeRecords = /^Change Records\b/i.test(headingText)
      }
      if (DATED_BC_HEADING_RE.test(line)) {
        errors.push(
          `BACKWARD_COMPATIBILITY.md:${i + 1}: dated/issue heading "${line.trim()}" is disallowed. Add a per-PR file under upgrade-notes/security-exceptions/ or upgrade-notes/compatibility-records/ instead.`,
        )
      }
      continue
    }

    if (inChangeRecords && MANUAL_CHANGE_RECORD_BULLET_RE.test(line)) {
      errors.push(
        `BACKWARD_COMPATIBILITY.md:${i + 1}: manual Change Records index items are disallowed. Add a per-PR file under upgrade-notes/compatibility-records/ or upgrade-notes/security-exceptions/ instead.`,
      )
    }
  }

  return errors
}

export function validateFragmentDirectory(root) {
  const errors = []

  const unreleasedDir = path.join(root, 'upgrade-notes', 'unreleased')
  if (fs.existsSync(unreleasedDir)) {
    for (const entry of fs.readdirSync(unreleasedDir).sort((a, b) => a.localeCompare(b))) {
      if (entry === '.gitkeep' || entry.startsWith('.')) continue
      const fullPath = path.join(unreleasedDir, entry)
      if (!fs.statSync(fullPath).isFile()) {
        errors.push(`upgrade-notes/unreleased/${entry}: expected a Markdown file, not a directory`)
        continue
      }
      if (!UNRELEASED_FILE_RE.test(entry)) {
        errors.push(
          `upgrade-notes/unreleased/${entry}: filename must match YYYY-MM-DD-kebab-slug.md`,
        )
        continue
      }
      const raw = fs.readFileSync(fullPath, 'utf8')
      const { body, invalidFrontmatter } = stripFrontmatter(raw)
      if (invalidFrontmatter) {
        errors.push(`upgrade-notes/unreleased/${entry}: unclosed YAML frontmatter`)
        continue
      }
      if (!body.trim()) {
        errors.push(`upgrade-notes/unreleased/${entry}: body cannot be empty`)
      } else if (!/^##\s+\S/m.test(body)) {
        errors.push(`upgrade-notes/unreleased/${entry}: must include at least one "## <Title>" heading`)
      }
    }
  }

  const compatDir = path.join(root, 'upgrade-notes', 'compatibility-records')
  if (fs.existsSync(compatDir)) {
    for (const entry of fs.readdirSync(compatDir).sort((a, b) => a.localeCompare(b))) {
      if (entry === '.gitkeep' || entry.startsWith('.')) continue
      const fullPath = path.join(compatDir, entry)
      if (!fs.statSync(fullPath).isFile()) {
        errors.push(`upgrade-notes/compatibility-records/${entry}: expected a Markdown file, not a directory`)
        continue
      }
      if (!COMPAT_FILE_RE.test(entry)) {
        errors.push(
          `upgrade-notes/compatibility-records/${entry}: filename must match YYYY-MM-DD-kebab-slug.md`,
        )
        continue
      }
      const raw = fs.readFileSync(fullPath, 'utf8')
      const { body, invalidFrontmatter } = stripFrontmatter(raw)
      if (invalidFrontmatter) {
        errors.push(`upgrade-notes/compatibility-records/${entry}: unclosed YAML frontmatter`)
        continue
      }
      if (!body.trim() || !/^##\s+\S/m.test(body)) {
        errors.push(`upgrade-notes/compatibility-records/${entry}: must include a "## <Title>" heading and body`)
      }
    }
  }

  const securityExceptionsDir = path.join(root, 'upgrade-notes', 'security-exceptions')
  if (fs.existsSync(securityExceptionsDir)) {
    for (const entry of fs.readdirSync(securityExceptionsDir).sort((a, b) => a.localeCompare(b))) {
      if (entry === '.gitkeep' || entry.startsWith('.')) continue
      const fullPath = path.join(securityExceptionsDir, entry)
      if (!fs.statSync(fullPath).isFile()) {
        errors.push(`upgrade-notes/security-exceptions/${entry}: expected a Markdown file, not a directory`)
        continue
      }
      if (!SECURITY_EXCEPTION_FILE_RE.test(entry)) {
        errors.push(
          `upgrade-notes/security-exceptions/${entry}: filename must match YYYY-MM-DD-kebab-slug.md`,
        )
        continue
      }
      const raw = fs.readFileSync(fullPath, 'utf8')
      const { frontmatter, body, invalidFrontmatter } = stripFrontmatter(raw)
      if (invalidFrontmatter) {
        errors.push(`upgrade-notes/security-exceptions/${entry}: unclosed YAML frontmatter`)
        continue
      }
      if (entry !== '0000-legacy-security-exceptions.md') {
        const fields = parseFrontmatterFields(frontmatter)
        for (const requiredField of REQUIRED_SECURITY_EXCEPTION_FIELDS) {
          if (!fields.get(requiredField)) {
            errors.push(
              `upgrade-notes/security-exceptions/${entry}: YAML frontmatter must include non-empty "${requiredField}"`,
            )
          }
        }
      }
      if (!body.trim() || !/^##\s+\S/m.test(body)) {
        errors.push(`upgrade-notes/security-exceptions/${entry}: must include a "## <Title>" heading and body`)
      }
    }
  }

  return errors
}

function isProtectedTarget(filePath) {
  return (
    filePath === 'UPGRADE_NOTES.md' ||
    filePath.startsWith('upgrade-notes/versions/') ||
    filePath === 'upgrade-notes/compatibility-records/0000-legacy-records.md' ||
    filePath === LEGACY_SECURITY_EXCEPTIONS_PATH
  )
}

function hasDirectoryAtBase(root, base, dir) {
  const entries = execFileSync('git', ['ls-tree', '-d', '--name-only', base, '--', dir], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return entries.trim().length > 0
}

export function checkDiff(root, base, head, allowRelease) {
  if (allowRelease) return []
  let hasVersionsLayout
  let hasSecurityExceptionsLayout
  try {
    hasVersionsLayout = hasDirectoryAtBase(root, base, 'upgrade-notes/versions')
    hasSecurityExceptionsLayout = hasDirectoryAtBase(root, base, 'upgrade-notes/security-exceptions')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return [`Cannot inspect base ref "${base}" for upgrade-notes layout: ${message}`]
  }
  if (!hasVersionsLayout) return []
  const output = execFileSync('git', ['diff', '--no-renames', '--name-only', base, head], {
    cwd: root,
    encoding: 'utf8',
  })
  const changed = output.split('\n').map((line) => line.trim()).filter(Boolean)
  const isSecurityExceptionsBootstrap = !hasSecurityExceptionsLayout && changed.includes(LEGACY_SECURITY_EXCEPTIONS_PATH)
  const errors = []
  for (const filePath of changed) {
    if (isSecurityExceptionsBootstrap && SECURITY_EXCEPTIONS_BOOTSTRAP_PATHS.has(filePath)) continue
    if (isProtectedTarget(filePath)) {
      errors.push(
        `${filePath}: direct edits are disallowed in feature/fix PRs. Add a fragment under upgrade-notes/unreleased/, upgrade-notes/compatibility-records/, or upgrade-notes/security-exceptions/ instead.`,
      )
    }
  }
  return errors
}

function resolveCiBase(root, explicitBase) {
  if (explicitBase) return { base: explicitBase, error: null }
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request') return { base: null, error: null }
  try {
    execFileSync('git', ['rev-parse', '--quiet', '--verify', 'HEAD^1^{commit}'], {
      cwd: root,
      stdio: 'ignore',
    })
    return { base: 'HEAD^1', error: null }
  } catch {
    return {
      base: null,
      error:
        'Cannot resolve PR base commit HEAD^1 in pull_request CI context (ensure actions/checkout uses fetch-depth: 2 or pass --base).',
    }
  }
}

function isTrustedReleaseContext(root, base, explicitAllow) {
  if (explicitAllow) return true
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request' || !process.env.GITHUB_EVENT_PATH) return false
  const { pull_request: pullRequest } = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))
  if (!pullRequest) return false

  const repository = pullRequest.base?.repo?.full_name
  if (!repository || pullRequest.head?.repo?.full_name !== repository) return false

  const baseRef = typeof pullRequest.base?.ref === 'string' ? pullRequest.base.ref : ''
  const headRef = typeof pullRequest.head?.ref === 'string' ? pullRequest.head.ref : ''
  if (baseRef.startsWith('release/v')) return true

  const author = pullRequest.user?.login
  if (
    pullRequest.user?.type === 'Bot' &&
    TRUSTED_RELEASE_ACTORS.has(author) &&
    baseRef === 'main' &&
    BOT_RELEASE_BRANCH_RE.test(headRef)
  ) {
    return true
  }

  if (
    baseRef !== 'main' ||
    pullRequest.user?.type !== 'User' ||
    typeof author !== 'string' ||
    !/^release\/prepare-v\d+\.\d+\.0$/.test(headRef)
  ) return false

  const policyPath = `${base}:.github/core-team.json`
  const policy = execFileSync('git', ['show', policyPath], { cwd: root, encoding: 'utf8' })
  const { logins } = JSON.parse(policy)
  return Array.isArray(logins) && logins.some(
    (login) => typeof login === 'string' && login.toLowerCase() === author.toLowerCase(),
  )
}

export function run(argv = process.argv.slice(2)) {
  const options = parseArgs(argv)
  const errors = [
    ...validateFragmentDirectory(options.root),
    ...validateBackwardCompatibilityContract(options.root),
  ]

  const { base, error: baseError } = resolveCiBase(options.root, options.base)
  if (baseError) {
    errors.push(baseError)
  } else if (base) {
    const allowRelease = isTrustedReleaseContext(options.root, base, options.allowRelease)
    errors.push(...checkDiff(options.root, base, options.head, allowRelease))
  }

  return errors
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const errors = run()
  if (errors.length > 0) {
    for (const error of errors) console.error(`ERROR: ${error}`)
    process.exit(1)
  }
  console.log('Upgrade notes fragments check passed.')
}
