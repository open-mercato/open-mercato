#!/usr/bin/env node
/**
 * Guard for fragment-based UPGRADE_NOTES.md and compatibility records.
 *
 * 1. Validates every file in `upgrade-notes/unreleased/` and `upgrade-notes/compatibility-records/`.
 * 2. On non-release pull requests, rejects direct edits to `UPGRADE_NOTES.md`,
 *    `upgrade-notes/versions/**`, and `upgrade-notes/compatibility-records/0000-legacy-records.md`.
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..')

const UNRELEASED_FILE_RE = /^(?:\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md|0000-bootstrap-from-[0-9.]+\.md)$/
const COMPAT_FILE_RE = /^(?:\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md|0000-legacy-records\.md)$/
const TRUSTED_RELEASE_ACTORS = new Set(['open-mercato-assistant[bot]', 'open-mercato-maintenance[bot]'])
const BOT_RELEASE_BRANCH_RE = /^(?:release\/prepare-v\d+\.\d+\.0|chore\/changelog-v\d+\.\d+\.\d+)$/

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

  return errors
}

function isProtectedTarget(filePath) {
  return (
    filePath === 'UPGRADE_NOTES.md' ||
    filePath.startsWith('upgrade-notes/versions/') ||
    filePath === 'upgrade-notes/compatibility-records/0000-legacy-records.md'
  )
}

function hasFragmentLayoutAtBase(root, base) {
  const entries = execFileSync('git', ['ls-tree', '-d', '--name-only', base, '--', 'upgrade-notes/versions'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return entries.trim().length > 0
}

export function checkDiff(root, base, head, allowRelease) {
  if (allowRelease) return []
  let hasLayout
  try {
    hasLayout = hasFragmentLayoutAtBase(root, base)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return [`Cannot inspect base ref "${base}" for upgrade-notes layout: ${message}`]
  }
  if (!hasLayout) return []
  const output = execFileSync('git', ['diff', '--no-renames', '--name-only', base, head], {
    cwd: root,
    encoding: 'utf8',
  })
  const changed = output.split('\n').map((line) => line.trim()).filter(Boolean)
  const errors = []
  for (const filePath of changed) {
    if (isProtectedTarget(filePath)) {
      errors.push(
        `${filePath}: direct edits are disallowed in feature/fix PRs. Add a fragment under upgrade-notes/unreleased/ (or upgrade-notes/compatibility-records/) instead.`,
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
  const errors = [...validateFragmentDirectory(options.root)]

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
