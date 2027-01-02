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

export const KNOWN_AUTHOR_ASSOCIATIONS = new Set([
  'owner',
  'member',
  'collaborator',
  'contributor',
  'outside-collaborator',
  'first-time-contributor',
  'none',
])

export const DEFAULT_TRUSTED_PATHS = Object.freeze({
  scripts: '.ai/scripts',
  qa: '.ai/qa',
})

const SHA_PATTERN = /^[0-9a-f]{40}$/i
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/
const DESCRIPTOR_SHELL_METACHAR_PATTERN = /[;&|`$()<>"'\s]/
const FORBIDDEN_REF_CHARS_PATTERN = /[\s\0\x00-\x1f\x7f:~^?*[\]{}\\]/
const UNTRUSTED_BASE_REF_EXACT = new Set([
  '@',
  'HEAD',
  'FETCH_HEAD',
  'ORIG_HEAD',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'BISECT_HEAD',
  'AUTO_MERGE',
])

const PR_CLI_FLAGS = new Set([
  'head-repo',
  'base-repo',
  'author-association',
  'base-owner-type',
  'head-sha',
  'base-ref',
  'repo-root',
])

const TEST_ENV_CLI_FLAGS = new Set([
  'base-ref',
  'repo-root',
])

const resolveNativeRealpath = typeof realpathSync.native === 'function'
  ? realpathSync.native
  : realpathSync

export function normalizeAuthorAssociation(value) {
  if (typeof value !== 'string') return ''
  const normalized = value.trim().toLowerCase().replace(/_/g, '-')
  if (normalized === 'first-timer') return 'first-time-contributor'
  if (normalized === 'mannequin') return 'none'
  return normalized
}

export function validateExcludedAssociationsConfig(values) {
  if (values === undefined || values === null) {
    return [...DEFAULT_EXCLUDED_AUTHOR_ASSOCIATIONS]
  }
  if (!Array.isArray(values)) {
    throw new Error('automerge.eligibility.excludeAuthorAssociations must be an array')
  }
  if (values.length === 0) {
    return [...DEFAULT_EXCLUDED_AUTHOR_ASSOCIATIONS]
  }
  const normalized = []
  for (const entry of values) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new Error(`Invalid excludeAuthorAssociations entry: ${String(entry)}`)
    }
    const folded = normalizeAuthorAssociation(entry)
    if (!KNOWN_AUTHOR_ASSOCIATIONS.has(folded)) {
      throw new Error(`Unknown excludeAuthorAssociations entry: ${entry}`)
    }
    normalized.push(folded)
  }
  return normalized
}

export function validateRepoRelativeDir(candidate, fallback) {
  if (candidate === undefined || candidate === null) {
    return fallback
  }
  if (typeof candidate !== 'string' || candidate.trim().length === 0) {
    throw new Error(`Invalid relative directory in trusted config: ${String(candidate)}`)
  }
  if (
    candidate !== candidate.trim()
    || CONTROL_CHAR_PATTERN.test(candidate)
    || candidate.includes('\\')
    || candidate.startsWith('-')
    || candidate.startsWith('/')
    || path.isAbsolute(candidate)
    || DRIVE_PREFIX_PATTERN.test(candidate)
    || /(^|\/)\.\.(\/|$)/.test(candidate)
  ) {
    throw new Error(`Invalid relative directory in trusted config: ${candidate}`)
  }
  const normalized = path.posix.normalize(candidate).replace(/\/+$/, '')
  if (
    normalized.length === 0
    || normalized === '.'
    || normalized === '..'
    || normalized.startsWith('../')
    || normalized.includes('/../')
  ) {
    throw new Error(`Directory escapes repository root in trusted config: ${candidate}`)
  }
  return normalized
}

export function validateBaseRefInput(ref) {
  if (typeof ref !== 'string' || ref.length === 0) {
    throw new Error('Base ref must be a non-empty string')
  }
  if (
    ref !== ref.trim()
    || ref.startsWith('-')
    || FORBIDDEN_REF_CHARS_PATTERN.test(ref)
    || ref.includes('..')
    || ref.includes('@{')
  ) {
    throw new Error(`Invalid base ref: ${ref}`)
  }
  if (UNTRUSTED_BASE_REF_EXACT.has(ref.toUpperCase())) {
    throw new Error(`Untrusted base ref is not allowed: ${ref}`)
  }
  const lower = ref.toLowerCase()
  if (
    lower.startsWith('pull/')
    || lower.startsWith('refs/pull/')
    || lower.includes('/pull/')
  ) {
    throw new Error(`Pull-request ref cannot be used as a trusted base ref: ${ref}`)
  }
  return ref
}

function runGit(repoRoot, args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function normalizePathForCompare(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

export function verifyGitRepoRoot(repoRoot) {
  const resolvedInput = resolveNativeRealpath(repoRoot)
  let topLevelRaw
  try {
    topLevelRaw = runGit(resolvedInput, ['rev-parse', '--show-toplevel']).trim()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Not a valid git repository root (${repoRoot}): ${message}`)
  }
  const resolvedTopLevel = resolveNativeRealpath(topLevelRaw)
  if (normalizePathForCompare(resolvedTopLevel) !== normalizePathForCompare(resolvedInput)) {
    throw new Error(`repoRoot (${resolvedInput}) must be the git repository top-level (${resolvedTopLevel})`)
  }
  return resolvedTopLevel
}

function detectOriginHeadRef(verifiedRoot) {
  try {
    const raw = runGit(verifiedRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']).trim()
    if (!raw) return null
    return validateBaseRefInput(raw)
  } catch {
    return null
  }
}

export function resolveTrustedBaseRef(repoRoot, requestedBaseRef) {
  const verifiedRoot = verifyGitRepoRoot(repoRoot)
  const candidates = []
  if (requestedBaseRef !== undefined) {
    candidates.push(validateBaseRefInput(requestedBaseRef))
  } else {
    const originHead = detectOriginHeadRef(verifiedRoot)
    if (originHead) candidates.push(originHead)
    candidates.push('origin/main', 'main')
  }

  for (const ref of candidates) {
    try {
      const commitSha = runGit(verifiedRoot, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim()
      if (SHA_PATTERN.test(commitSha)) {
        return { ref, commitSha }
      }
    } catch {
      continue
    }
  }
  throw new Error(`Unable to resolve a trusted base ref (tried: ${candidates.join(', ')})`)
}

/**
 * Reads `.ai/agentic.config.json` strictly from the trusted base git ref — never
 * from an untrusted PR head's working tree.
 */
export function readTrustedBaseConfig(repoRoot, baseRef) {
  const verifiedRoot = verifyGitRepoRoot(repoRoot)
  const { ref: resolvedRef, commitSha } = resolveTrustedBaseRef(verifiedRoot, baseRef)
  let raw = ''
  try {
    raw = runGit(verifiedRoot, ['show', `${commitSha}:.ai/agentic.config.json`])
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Failed to read .ai/agentic.config.json from trusted base ref ${resolvedRef} (${commitSha}): ${message}`)
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Invalid JSON in ${resolvedRef}:.ai/agentic.config.json: ${message}`)
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid root value in ${resolvedRef}:.ai/agentic.config.json`)
  }

  const scripts = validateRepoRelativeDir(parsed?.paths?.scripts, DEFAULT_TRUSTED_PATHS.scripts)
  const qa = validateRepoRelativeDir(parsed?.paths?.qa, DEFAULT_TRUSTED_PATHS.qa)
  const excludedAuthorAssociations = validateExcludedAssociationsConfig(
    parsed?.automerge?.eligibility?.excludeAuthorAssociations,
  )

  return {
    baseRef: resolvedRef,
    baseCommit: commitSha,
    paths: { scripts, qa },
    excludedAuthorAssociations,
  }
}

/**
 * Evaluates whether a PR head is trusted for local checkout, install, build, test,
 * or test-env boot. Fails closed on missing/malformed/unknown inputs, forks, raw
 * unnormalized GitHub `COLLABORATOR` without `baseOwnerType: 'User'`, or excluded
 * author associations. `human-triage-accepted` accepts scope, not code, and is
 * deliberately never accepted as a trust bypass.
 */
export function evaluatePrHeadTrust({
  headRepo,
  baseRepo,
  authorAssociation,
  baseOwnerType,
  headSha,
  excludedAuthorAssociations = DEFAULT_EXCLUDED_AUTHOR_ASSOCIATIONS,
}) {
  const reasons = []
  const normalizedBase = typeof baseRepo === 'string' ? baseRepo.trim().toLowerCase() : ''
  const normalizedHead = typeof headRepo === 'string' ? headRepo.trim().toLowerCase() : ''
  const rawAssociation = typeof authorAssociation === 'string' ? authorAssociation.trim() : ''
  let normalizedAssociation = normalizeAuthorAssociation(rawAssociation)
  const normalizedOwnerType = typeof baseOwnerType === 'string' ? baseOwnerType.trim().toLowerCase() : ''
  const normalizedSha = typeof headSha === 'string' ? headSha.trim() : ''

  if (normalizedOwnerType && normalizedOwnerType !== 'organization' && normalizedOwnerType !== 'user') {
    reasons.push(`invalid_base_owner_type:${normalizedOwnerType}`)
  }

  if (normalizedAssociation === 'collaborator') {
    if (normalizedOwnerType === 'organization') {
      normalizedAssociation = 'outside-collaborator'
    } else if (rawAssociation === 'COLLABORATOR' && normalizedOwnerType !== 'user') {
      reasons.push('unnormalized_collaborator_association:use_get-pr-author-association_or_base-owner-type')
    }
  }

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

  const excluded = new Set(validateExcludedAssociationsConfig(excludedAuthorAssociations))
  if (!normalizedAssociation) {
    reasons.push('missing_author_association')
  } else if (!KNOWN_AUTHOR_ASSOCIATIONS.has(normalizedAssociation)) {
    reasons.push(`unknown_author_association:${normalizedAssociation}`)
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

function collectTrackedGitState(repoRoot) {
  const trackedLower = new Set()
  const gitlinkLower = new Set()

  const stageOutput = runGit(repoRoot, ['-c', 'core.quotepath=false', 'ls-files', '--stage', '-z'])
  for (const record of stageOutput.split('\0')) {
    if (!record) continue
    const tabIndex = record.indexOf('\t')
    if (tabIndex === -1) continue
    const meta = record.slice(0, tabIndex)
    const filePath = record.slice(tabIndex + 1)
    const mode = meta.split(' ')[0]
    const lowered = filePath.toLowerCase()
    trackedLower.add(lowered)
    if (mode === '160000') {
      gitlinkLower.add(lowered)
    }
  }

  let hasHead = false
  try {
    const headSha = runGit(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']).trim()
    hasHead = SHA_PATTERN.test(headSha)
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : ''
    if (!/Needed a single revision|unknown revision|not a valid object/i.test(stderr)) {
      throw error
    }
  }

  if (hasHead) {
    const treeOutput = runGit(repoRoot, ['-c', 'core.quotepath=false', 'ls-tree', '-r', '-z', 'HEAD'])
    for (const record of treeOutput.split('\0')) {
      if (!record) continue
      const tabIndex = record.indexOf('\t')
      if (tabIndex === -1) continue
      const meta = record.slice(0, tabIndex)
      const filePath = record.slice(tabIndex + 1)
      const mode = meta.split(' ')[0]
      const lowered = filePath.toLowerCase()
      trackedLower.add(lowered)
      if (mode === '160000') {
        gitlinkLower.add(lowered)
      }
    }
  }

  return { trackedLower, gitlinkLower }
}

function ancestorPrefixes(relPosixPath) {
  const segments = relPosixPath.split('/').filter(Boolean)
  const prefixes = []
  for (let index = 0; index < segments.length; index += 1) {
    prefixes.push(segments.slice(0, index + 1).join('/'))
  }
  return prefixes
}

function hasSymlinkComponentInRawSegments(rootDir, rawSegments) {
  let current = rootDir
  for (const segment of rawSegments) {
    current = path.join(current, segment)
    const stat = lstatSync(current, { throwIfNoEntry: false })
    if (!stat) break
    if (stat.isSymbolicLink()) return true
  }
  return false
}

function hasNestedGitBoundary(rootDir, rawSegments) {
  let current = rootDir
  for (let index = 0; index < rawSegments.length - 1; index += 1) {
    current = path.join(current, rawSegments[index])
    if (lstatSync(path.join(current, '.git'), { throwIfNoEntry: false })) {
      return true
    }
  }
  return false
}

function isWithinDir(parentDir, targetPath) {
  const rel = path.relative(
    normalizePathForCompare(parentDir),
    normalizePathForCompare(targetPath),
  )
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

export function checkTestEnvArtifact(
  repoRoot,
  candidatePath,
  {
    allowedBaseDir,
    label,
    trackedState,
    platform = process.platform,
    rejectShellMetachars = false,
    requireExists = false,
  },
) {
  const violations = []
  if (typeof candidatePath !== 'string' || candidatePath.trim().length === 0) {
    violations.push(`${label}: empty path`)
    return { exists: false, safe: false, resolvedPath: null, relPath: null, violations }
  }
  if (candidatePath !== candidatePath.trim()) {
    violations.push(`${label}: path contains leading or trailing whitespace (${JSON.stringify(candidatePath)})`)
  }
  if (CONTROL_CHAR_PATTERN.test(candidatePath)) {
    violations.push(`${label}: control character in path (${JSON.stringify(candidatePath)})`)
    return { exists: false, safe: false, resolvedPath: null, relPath: null, violations }
  }
  if (rejectShellMetachars && DESCRIPTOR_SHELL_METACHAR_PATTERN.test(candidatePath)) {
    violations.push(`${label}: refuses shell metacharacters or whitespace in descriptor path (${JSON.stringify(candidatePath)})`)
    return { exists: false, safe: false, resolvedPath: null, relPath: null, violations }
  }
  if (platform !== 'win32' && candidatePath.includes('\\')) {
    violations.push(`${label}: refuses backslash in POSIX path (${candidatePath})`)
    return { exists: false, safe: false, resolvedPath: null, relPath: null, violations }
  }
  if (/(^|[\\/])\.\.([\\/]|$)/.test(candidatePath)) {
    violations.push(`${label}: refuses parent-directory traversal segment in path (${candidatePath})`)
    return { exists: false, safe: false, resolvedPath: null, relPath: null, violations }
  }
  if (
    candidatePath.startsWith('/')
    || candidatePath.startsWith('\\')
    || path.isAbsolute(candidatePath)
    || DRIVE_PREFIX_PATTERN.test(candidatePath)
  ) {
    violations.push(`${label}: refuses absolute or drive-prefixed path (${candidatePath})`)
    return { exists: false, safe: false, resolvedPath: null, relPath: null, violations }
  }

  const resolvedRoot = verifyGitRepoRoot(repoRoot)
  const state = trackedState ?? collectTrackedGitState(resolvedRoot)

  const trimmedCandidate = candidatePath.trim()
  const rawPosix = platform === 'win32' ? trimmedCandidate.replace(/\\/g, '/') : trimmedCandidate
  const rawSegments = rawPosix.split('/').filter((segment) => segment.length > 0 && segment !== '.')
  if (rawSegments.length === 0) {
    violations.push(`${label}: empty normalized path (${candidatePath})`)
    return { exists: false, safe: false, resolvedPath: null, relPath: null, violations }
  }

  const resolvedCandidate = path.resolve(resolvedRoot, ...rawSegments)
  if (!isWithinDir(resolvedRoot, resolvedCandidate)) {
    violations.push(`${label}: path escapes repository root (${candidatePath})`)
    return { exists: existsSync(resolvedCandidate), safe: false, resolvedPath: resolvedCandidate, relPath: null, violations }
  }

  const relNative = path.relative(resolvedRoot, resolvedCandidate)
  const relPosix = relNative.split(path.sep).join('/')
  const relSegments = relPosix.split('/').filter(Boolean)

  if (allowedBaseDir) {
    const resolvedAllowed = path.resolve(resolvedRoot, allowedBaseDir)
    if (!isWithinDir(resolvedAllowed, resolvedCandidate)) {
      violations.push(`${label}: path (${relPosix}) escapes trusted directory ${allowedBaseDir}`)
    }
  }

  const symlinked = hasSymlinkComponentInRawSegments(resolvedRoot, rawSegments)
  if (symlinked) {
    violations.push(`${label}: refuses symlinked path (${relPosix})`)
  }

  const relLower = relPosix.toLowerCase()
  if (state.trackedLower.has(relLower) || state.trackedLower.has(trimmedCandidate.toLowerCase())) {
    violations.push(`${label}: refuses git-tracked file (${relPosix}) — local test-env artifacts must be untracked`)
  }

  for (const prefix of ancestorPrefixes(relPosix)) {
    if (state.gitlinkLower.has(prefix.toLowerCase())) {
      violations.push(`${label}: refuses path inside git-tracked submodule/gitlink (${prefix})`)
    }
  }

  if (hasNestedGitBoundary(resolvedRoot, relSegments)) {
    violations.push(`${label}: refuses path inside nested .git repository (${relPosix})`)
  }

  const stat = lstatSync(resolvedCandidate, { throwIfNoEntry: false })
  if (!stat) {
    if (requireExists) {
      violations.push(`${label}: referenced file does not exist (${relPosix})`)
    }
    return {
      exists: false,
      safe: violations.length === 0,
      resolvedPath: resolvedCandidate,
      relPath: relPosix,
      violations,
    }
  }

  if (!symlinked) {
    if (!stat.isFile()) {
      violations.push(`${label}: expected regular file (${relPosix})`)
    } else {
      const realTarget = resolveNativeRealpath(resolvedCandidate)
      const realRoot = resolveNativeRealpath(resolvedRoot)

      if (!isWithinDir(realRoot, realTarget)) {
        violations.push(`${label}: realpath escapes repository root (${relPosix})`)
      } else {
        const nativeRelPosix = path.relative(realRoot, realTarget).split(path.sep).join('/')
        if (nativeRelPosix.toLowerCase() !== relLower && state.trackedLower.has(nativeRelPosix.toLowerCase())) {
          violations.push(`${label}: refuses git-tracked file via case-variant path (${nativeRelPosix})`)
        }
      }

      if (allowedBaseDir) {
        const resolvedAllowed = path.resolve(realRoot, allowedBaseDir)
        const realAllowed = existsSync(resolvedAllowed) ? resolveNativeRealpath(resolvedAllowed) : resolvedAllowed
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

export function validateTestEnvArtifacts(repoRoot, { baseRef, platform = process.platform } = {}) {
  const verifiedRoot = verifyGitRepoRoot(repoRoot)
  const config = readTrustedBaseConfig(verifiedRoot, baseRef)
  const trackedState = collectTrackedGitState(verifiedRoot)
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
    const result = checkTestEnvArtifact(verifiedRoot, rel, {
      allowedBaseDir: config.paths.scripts,
      label,
      trackedState,
      platform,
    })
    checked.push({ label, path: rel, exists: result.exists, safe: result.safe })
    violations.push(...result.violations)
  }

  const descriptorRel = path.posix.join(config.paths.qa, 'test-env.json')
  const descriptorResult = checkTestEnvArtifact(verifiedRoot, descriptorRel, {
    allowedBaseDir: config.paths.qa,
    label: 'envDescriptor',
    trackedState,
    platform,
  })
  checked.push({
    label: 'envDescriptor',
    path: descriptorRel,
    exists: descriptorResult.exists,
    safe: descriptorResult.safe,
  })
  violations.push(...descriptorResult.violations)

  if (descriptorResult.exists && descriptorResult.safe && descriptorResult.resolvedPath) {
    let descriptor
    let parseFailed = false
    try {
      descriptor = JSON.parse(readFileSync(descriptorResult.resolvedPath, 'utf8'))
    } catch (error) {
      parseFailed = true
      const message = error instanceof Error ? error.message : String(error)
      violations.push(`envDescriptor: invalid JSON (${message})`)
    }

    if (!parseFailed) {
      if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
        violations.push('envDescriptor: root JSON value must be an object')
      } else {
        const descriptorFields = [
          { key: 'credentialsFile', allowedBaseDir: config.paths.qa },
          { key: 'startScript', allowedBaseDir: config.paths.scripts },
          { key: 'stopScript', allowedBaseDir: config.paths.scripts },
        ]

        for (const { key, allowedBaseDir } of descriptorFields) {
          if (!Object.prototype.hasOwnProperty.call(descriptor, key) || descriptor[key] === undefined || descriptor[key] === null) {
            continue
          }
          const value = descriptor[key]
          if (typeof value !== 'string' || value.trim().length === 0) {
            violations.push(`${key}: expected non-empty string in test-env.json`)
            checked.push({ label: key, path: null, exists: false, safe: false })
            continue
          }
          const fieldResult = checkTestEnvArtifact(verifiedRoot, value, {
            allowedBaseDir,
            label: key,
            trackedState,
            platform,
            rejectShellMetachars: true,
            requireExists: true,
          })
          checked.push({
            label: key,
            path: value,
            exists: fieldResult.exists,
            safe: fieldResult.safe,
          })
          violations.push(...fieldResult.violations)
        }
      }
    }
  }

  return {
    safe: violations.length === 0,
    baseRef: config.baseRef,
    baseCommit: config.baseCommit,
    paths: config.paths,
    checked,
    violations,
  }
}

export function parseCliArgs(argv) {
  const [command, ...rest] = argv
  const allowedFlags = command === 'pr'
    ? PR_CLI_FLAGS
    : command === 'test-env'
      ? TEST_ENV_CLI_FLAGS
      : null

  if (!allowedFlags) {
    return { command, flags: {}, errors: [`Unknown command: ${command || '(none)'}`] }
  }

  const flags = {}
  const errors = []

  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]
    if (!arg.startsWith('--')) {
      errors.push(`Unexpected positional argument: ${arg}`)
      continue
    }
    const equalIndex = arg.indexOf('=')
    let key
    let value
    if (equalIndex !== -1) {
      key = arg.slice(2, equalIndex)
      value = arg.slice(equalIndex + 1)
    } else {
      key = arg.slice(2)
      const next = rest[index + 1]
      if (next === undefined || next.startsWith('--')) {
        errors.push(`Missing value for flag --${key}`)
        continue
      }
      value = next
      index += 1
    }

    if (!allowedFlags.has(key)) {
      errors.push(`Unknown flag: --${key}`)
      continue
    }
    if (value.trim().length === 0) {
      errors.push(`Empty value for flag --${key}`)
      continue
    }
    if (Object.prototype.hasOwnProperty.call(flags, key)) {
      errors.push(`Duplicate flag: --${key}`)
      continue
    }
    flags[key] = value
  }

  return { command, flags, errors }
}

function main() {
  const { command, flags, errors } = parseCliArgs(process.argv.slice(2))

  if (command !== 'pr' && command !== 'test-env') {
    process.stderr.write(
      'Usage:\n'
      + '  node scripts/check-pr-skill-trust.mjs pr --head-repo <owner/repo> --base-repo <owner/repo> --author-association <assoc> [--base-owner-type <Organization|User>] --head-sha <sha> [--base-ref <ref>] [--repo-root <dir>]\n'
      + '  node scripts/check-pr-skill-trust.mjs test-env [--base-ref <ref>] [--repo-root <dir>]\n',
    )
    process.exit(1)
  }

  if (errors.length > 0) {
    if (command === 'pr') {
      process.stdout.write(`${JSON.stringify({
        trusted: false,
        mode: 'static-only',
        reasons: errors.map((entry) => `invalid_cli_args:${entry}`),
      })}\n`)
    } else {
      process.stdout.write(`${JSON.stringify({
        safe: false,
        violations: errors.map((entry) => `invalid_cli_args:${entry}`),
      })}\n`)
    }
    process.exit(2)
  }

  const repoRoot = flags['repo-root'] !== undefined
    ? path.resolve(flags['repo-root'])
    : process.cwd()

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
      baseOwnerType: flags['base-owner-type'],
      headSha: flags['head-sha'],
      excludedAuthorAssociations,
    })
    process.stdout.write(`${JSON.stringify(result)}\n`)
    process.exit(result.trusted ? 0 : 2)
  }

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

function isInvokedAsMain() {
  if (!process.argv[1]) return false
  try {
    return normalizePathForCompare(resolveNativeRealpath(process.argv[1]))
      === normalizePathForCompare(resolveNativeRealpath(fileURLToPath(import.meta.url)))
  } catch {
    return normalizePathForCompare(path.resolve(process.argv[1]))
      === normalizePathForCompare(fileURLToPath(import.meta.url))
  }
}

if (isInvokedAsMain()) {
  main()
}
