#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_EXCLUDED_AUTHOR_ASSOCIATIONS = Object.freeze([
  'first-time-contributor',
  'outside-collaborator',
  'none',
])

export const DEFAULT_TRUSTED_PATHS = Object.freeze({
  scripts: '.ai/scripts',
  qa: '.ai/qa',
})

const SHA_PATTERN = /^[0-9a-f]{40}$/i
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export function normalizeAuthorAssociation(value) {
  if (typeof value !== 'string') return ''
  return value.trim().toLowerCase().replace(/_/g, '-')
}

export function normalizeExcludedAssociations(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return [...DEFAULT_EXCLUDED_AUTHOR_ASSOCIATIONS]
  }
  const normalized = values
    .map((entry) => normalizeAuthorAssociation(entry))
    .filter(Boolean)
  return normalized.length > 0 ? normalized : [...DEFAULT_EXCLUDED_AUTHOR_ASSOCIATIONS]
}

export function validateRepoRelativeDir(candidate, fallback) {
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    return fallback
  }
  const trimmed = candidate.trim()
  if (
    trimmed.includes('\0')
    || trimmed.startsWith('-')
    || path.isAbsolute(trimmed)
    || /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    throw new Error(`Invalid relative directory in trusted config: ${candidate}`)
  }
  const normalized = path.posix.normalize(trimmed.replace(/\\/g, '/'))
  if (
    normalized === '.'
    || normalized === '..'
    || normalized.startsWith('../')
    || normalized.includes('/../')
  ) {
    throw new Error(`Directory escapes repository root in trusted config: ${candidate}`)
  }
  return normalized.replace(/\/+$/, '')
}

function runGit(repoRoot, args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

export function resolveTrustedBaseRef(repoRoot, requestedBaseRef) {
  const candidates = requestedBaseRef
    ? [requestedBaseRef]
    : ['origin/main', 'main']
  for (const ref of candidates) {
    try {
      runGit(repoRoot, ['rev-parse', '--verify', `${ref}^{commit}`])
      return ref
    } catch {
      // Try next candidate
    }
  }
  throw new Error(`Unable to resolve a trusted base ref (tried: ${candidates.join(', ')})`)
}

/**
 * Reads `.ai/agentic.config.json` strictly from the trusted base git ref — never
 * from an untrusted PR head's working tree.
 */
export function readTrustedBaseConfig(repoRoot, baseRef) {
  const resolvedRef = resolveTrustedBaseRef(repoRoot, baseRef)
  let raw = ''
  try {
    raw = runGit(repoRoot, ['show', `${resolvedRef}:.ai/agentic.config.json`])
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to read .ai/agentic.config.json from trusted base ref ${resolvedRef}: ${message}`)
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Invalid JSON in ${resolvedRef}:.ai/agentic.config.json: ${message}`)
  }

  const scripts = validateRepoRelativeDir(parsed?.paths?.scripts, DEFAULT_TRUSTED_PATHS.scripts)
  const qa = validateRepoRelativeDir(parsed?.paths?.qa, DEFAULT_TRUSTED_PATHS.qa)
  const excludedAuthorAssociations = normalizeExcludedAssociations(
    parsed?.automerge?.eligibility?.excludeAuthorAssociations,
  )

  return {
    baseRef: resolvedRef,
    paths: { scripts, qa },
    excludedAuthorAssociations,
  }
}

/**
 * Evaluates whether a PR head is trusted for local checkout, install, build, test,
 * or test-env boot. Fails closed on missing/malformed inputs, forks, or excluded
 * author associations. `human-triage-accepted` accepts scope, not code, and is
 * deliberately never accepted as a trust bypass.
 */
export function evaluatePrHeadTrust({
  headRepo,
  baseRepo,
  authorAssociation,
  headSha,
  excludedAuthorAssociations = DEFAULT_EXCLUDED_AUTHOR_ASSOCIATIONS,
}) {
  const reasons = []
  const normalizedBase = typeof baseRepo === 'string' ? baseRepo.trim().toLowerCase() : ''
  const normalizedHead = typeof headRepo === 'string' ? headRepo.trim().toLowerCase() : ''
  const normalizedAssociation = normalizeAuthorAssociation(authorAssociation)
  const normalizedSha = typeof headSha === 'string' ? headSha.trim() : ''

  if (!REPO_PATTERN.test(normalizedBase)) {
    reasons.push('missing_or_invalid_base_repo')
  }
  if (!REPO_PATTERN.test(normalizedHead)) {
    reasons.push('missing_or_invalid_head_repo')
  }
  if (REPO_PATTERN.test(normalizedBase) && REPO_PATTERN.test(normalizedHead) && normalizedHead !== normalizedBase) {
    reasons.push(`fork_head:${normalizedHead}!=${normalizedBase}`)
  }
  if (!SHA_PATTERN.test(normalizedSha)) {
    reasons.push('missing_or_invalid_head_sha')
  }

  const excluded = new Set(normalizeExcludedAssociations(excludedAuthorAssociations))
  if (!normalizedAssociation) {
    reasons.push('missing_author_association')
  } else if (excluded.has(normalizedAssociation)) {
    reasons.push(`excluded_author_association:${normalizedAssociation}`)
  }

  return {
    trusted: reasons.length === 0,
    mode: reasons.length === 0 ? 'trusted-local' : 'static-only',
    headRepo: normalizedHead || null,
    baseRepo: normalizedBase || null,
    headSha: normalizedSha || null,
    authorAssociation: normalizedAssociation || null,
    reasons,
  }
}

function isTrackedInGitIndexOrHead(repoRoot, relPosixPath) {
  try {
    runGit(repoRoot, ['ls-files', '--error-unmatch', '--', relPosixPath])
    return true
  } catch {
    // Not in index; also check HEAD tree in case a tracked file was unstaged/deleted in index
  }
  try {
    const treeOut = runGit(repoRoot, ['ls-tree', '--name-only', 'HEAD', '--', relPosixPath]).trim()
    if (treeOut.length > 0) return true
  } catch {
    // Repo may have no HEAD yet; treat as not in HEAD
  }
  return false
}

function hasSymlinkComponent(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true
  const parts = rel.split(path.sep).filter(Boolean)
  let current = rootDir
  for (const part of parts) {
    current = path.join(current, part)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) break
    if (stat.isSymbolicLink()) return true
  }
  return false
}

function isWithinDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Verifies a local test-env artifact (script, descriptor, or credentialsFile) is:
 * - inside `repoRoot` and `allowedBaseDir` (when specified)
 * - not a symlink (nor beneath any symlink inside `repoRoot`)
 * - not tracked by git (`git ls-files` / `HEAD`)
 */
export function checkTestEnvArtifact(repoRoot, candidatePath, { allowedBaseDir, label }) {
  const violations = []
  if (typeof candidatePath !== 'string' || candidatePath.trim().length === 0) {
    violations.push(`${label}: empty path`)
    return { exists: false, safe: false, resolvedPath: null, relPath: null, violations }
  }
  if (candidatePath.includes('\0')) {
    violations.push(`${label}: null byte in path`)
    return { exists: false, safe: false, resolvedPath: null, relPath: null, violations }
  }

  const resolvedRoot = realpathSync(repoRoot)
  const resolvedCandidate = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(resolvedRoot, candidatePath)

  if (!isWithinDir(resolvedRoot, resolvedCandidate)) {
    violations.push(`${label}: path escapes repository root (${candidatePath})`)
    return { exists: existsSync(resolvedCandidate), safe: false, resolvedPath: resolvedCandidate, relPath: null, violations }
  }

  const relNative = path.relative(resolvedRoot, resolvedCandidate)
  const relPosix = relNative.split(path.sep).join('/')

  if (allowedBaseDir) {
    const resolvedAllowed = path.resolve(resolvedRoot, allowedBaseDir)
    if (!isWithinDir(resolvedAllowed, resolvedCandidate)) {
      violations.push(`${label}: path (${relPosix}) escapes trusted directory ${allowedBaseDir}`)
    }
  }

  if (isTrackedInGitIndexOrHead(resolvedRoot, relPosix)) {
    violations.push(`${label}: refuses git-tracked file (${relPosix}) — local test-env artifacts must be untracked`)
  }

  if (hasSymlinkComponent(resolvedRoot, resolvedCandidate)) {
    violations.push(`${label}: refuses symlinked path (${relPosix})`)
  }

  const stat = lstatSync(resolvedCandidate, { throwIfNoEntry: false })
  if (!stat) {
    return {
      exists: false,
      safe: violations.length === 0,
      resolvedPath: resolvedCandidate,
      relPath: relPosix,
      violations,
    }
  }

  if (!violations.some((v) => v.includes('symlinked'))) {
    if (!stat.isFile()) {
      violations.push(`${label}: expected regular file (${relPosix})`)
    } else {
      const realTarget = realpathSync(resolvedCandidate)
      if (!isWithinDir(resolvedRoot, realTarget)) {
        violations.push(`${label}: realpath escapes repository root (${relPosix})`)
      }
      if (allowedBaseDir) {
        const resolvedAllowed = path.resolve(resolvedRoot, allowedBaseDir)
        const realAllowed = existsSync(resolvedAllowed) ? realpathSync(resolvedAllowed) : resolvedAllowed
        if (!isWithinDir(realAllowed, realTarget)) {
          violations.push(`${label}: realpath escapes trusted directory ${allowedBaseDir} (${relPosix})`)
        }
      }
    }
  }

  return {
    exists: true,
    safe: violations.length === 0,
    resolvedPath: resolvedCandidate,
    relPath: relPosix,
    violations,
  }
}

/**
 * Validates test-env entrypoints, descriptor, and referenced credentialsFile against
 * trusted base-branch paths and untracked-only rules.
 */
export function validateTestEnvArtifacts(repoRoot, { baseRef } = {}) {
  const config = readTrustedBaseConfig(repoRoot, baseRef)
  const violations = []
  const checked = []

  const scriptFiles = [
    { name: 'test-env-up.sh', label: 'upScript(posix)' },
    { name: 'test-env-down.sh', label: 'downScript(posix)' },
    { name: 'test-env-up.ps1', label: 'upScript(windows)' },
    { name: 'test-env-down.ps1', label: 'downScript(windows)' },
  ]

  for (const { name, label } of scriptFiles) {
    const rel = path.posix.join(config.paths.scripts, name)
    const result = checkTestEnvArtifact(repoRoot, rel, {
      allowedBaseDir: config.paths.scripts,
      label,
    })
    checked.push({ label, path: rel, exists: result.exists, safe: result.safe })
    violations.push(...result.violations)
  }

  const descriptorRel = path.posix.join(config.paths.qa, 'test-env.json')
  const descriptorResult = checkTestEnvArtifact(repoRoot, descriptorRel, {
    allowedBaseDir: config.paths.qa,
    label: 'envDescriptor',
  })
  checked.push({
    label: 'envDescriptor',
    path: descriptorRel,
    exists: descriptorResult.exists,
    safe: descriptorResult.safe,
  })
  violations.push(...descriptorResult.violations)

  if (descriptorResult.exists && descriptorResult.safe && descriptorResult.resolvedPath) {
    let descriptor = null
    try {
      descriptor = JSON.parse(readFileSync(descriptorResult.resolvedPath, 'utf8'))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      violations.push(`envDescriptor: invalid JSON (${message})`)
    }
    if (descriptor && typeof descriptor === 'object' && typeof descriptor.credentialsFile === 'string' && descriptor.credentialsFile.trim().length > 0) {
      const credsResult = checkTestEnvArtifact(repoRoot, descriptor.credentialsFile, {
        allowedBaseDir: config.paths.qa,
        label: 'credentialsFile',
      })
      checked.push({
        label: 'credentialsFile',
        path: descriptor.credentialsFile,
        exists: credsResult.exists,
        safe: credsResult.safe,
      })
      violations.push(...credsResult.violations)
    }
  }

  return {
    safe: violations.length === 0,
    baseRef: config.baseRef,
    paths: config.paths,
    checked,
    violations,
  }
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv
  const flags = {}
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]
    if (!arg.startsWith('--')) continue
    const key = arg.slice(2)
    const next = rest[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next
      i += 1
    } else {
      flags[key] = 'true'
    }
  }
  return { command, flags }
}

function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2))
  const repoRoot = path.resolve(flags['repo-root'] || process.cwd())

  if (command === 'pr') {
    let excludedAuthorAssociations = DEFAULT_EXCLUDED_AUTHOR_ASSOCIATIONS
    try {
      const config = readTrustedBaseConfig(repoRoot, flags['base-ref'])
      excludedAuthorAssociations = config.excludedAuthorAssociations
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stdout.write(`${JSON.stringify({
        trusted: false,
        mode: 'static-only',
        reasons: [`trusted_config_unreadable:${message}`],
      })}\n`)
      process.exit(2)
    }

    const result = evaluatePrHeadTrust({
      headRepo: flags['head-repo'],
      baseRepo: flags['base-repo'],
      authorAssociation: flags['author-association'],
      headSha: flags['head-sha'],
      excludedAuthorAssociations,
    })
    process.stdout.write(`${JSON.stringify(result)}\n`)
    process.exit(result.trusted ? 0 : 2)
  }

  if (command === 'test-env') {
    try {
      const result = validateTestEnvArtifacts(repoRoot, { baseRef: flags['base-ref'] })
      process.stdout.write(`${JSON.stringify(result)}\n`)
      process.exit(result.safe ? 0 : 2)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stdout.write(`${JSON.stringify({
        safe: false,
        violations: [message],
      })}\n`)
      process.exit(2)
    }
  }

  process.stderr.write(
    'Usage:\n'
    + '  node scripts/check-pr-skill-trust.mjs pr --head-repo <owner/repo> --base-repo <owner/repo> --author-association <assoc> --head-sha <sha> [--base-ref <ref>] [--repo-root <dir>]\n'
    + '  node scripts/check-pr-skill-trust.mjs test-env [--base-ref <ref>] [--repo-root <dir>]\n',
  )
  process.exit(1)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main()
}
