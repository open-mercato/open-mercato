#!/usr/bin/env node
// Dependency CVE audit for CI.
//
// Why this exists instead of a bare `yarn npm audit`:
// the npm registry's bulk advisories endpoint
// (https://registry.npmjs.org/-/npm/v1/security/advisories/bulk) currently
// returns a gzip-compressed body WITHOUT a `Content-Encoding: gzip` response
// header (and ignores `Accept-Encoding: identity`). Yarn 4.x's HTTP client
// correctly declines to auto-decompress a body with no encoding header, so
// `yarn npm audit` dies with `ParseError: ... is not valid JSON` before it can
// evaluate a single advisory — failing every audit whose result cache misses.
//
// This script performs the same audit (all resolved packages == `--all
// --recursive`, fail on `high`+ severity) but decompresses defensively by
// sniffing the gzip magic bytes, so it works whether or not npm sends the
// header. It NEVER softens the gate: it fails closed (exit 2) if advisory data
// cannot be retrieved, and exits 1 on any advisory at or above the threshold.
//
// Revert to `yarn npm audit --all --recursive --severity high` once the npm
// registry restores a correct `Content-Encoding` header on that endpoint.
//
// A flagged advisory with no upstream fix would otherwise block the gate
// forever; audit-ci-allowlist.json holds narrowly-scoped, justified
// exceptions (matched by GHSA id) for exactly that case.
//
// `--baseline <lockfile>` turns the gate into a "new advisories only" check:
// an advisory also flagged against the baseline lockfile (the PR base / the
// previous push) is reported but does not fail the run. Without it a PR that
// merely adds one clean dependency stays red for every advisory already on the
// base branch, which it can neither cause nor fix. Pre-existing advisories are
// owned by the scheduled `.github/workflows/audit.yml`, which runs without a
// baseline and keeps a tracking issue open until they are resolved.

import fs from 'node:fs'
import zlib from 'node:zlib'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const SEVERITY_ORDER = ['info', 'low', 'moderate', 'high', 'critical']
export const ENDPOINT = 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'
export const GITHUB_API_BASE = 'https://api.github.com'
export const ALLOWLIST_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'audit-ci-allowlist.json')

// Upstream GitHub repositories whose published security advisories frequently appear
// days or weeks before they propagate into the npm bulk advisory feed (#14971).
// Checked only when `--include-repo-advisories` is enabled (daily scheduled audit).
export const EXTRA_ADVISORY_REPOS = Object.freeze([
  Object.freeze({
    repo: 'vercel/next.js',
    packages: Object.freeze(['next']),
  }),
])

const MAX_REPO_ADVISORY_PAGES = 10

export function parseArgs(argv) {
  const inlineSeverity = (argv.find((arg) => arg.startsWith('--severity=')) || '').split('=')[1]
  const severityIndex = argv.indexOf('--severity')
  const threshold = inlineSeverity
    || (severityIndex >= 0 && argv[severityIndex + 1] && !argv[severityIndex + 1].startsWith('--')
      ? argv[severityIndex + 1]
      : 'high')
  if (!SEVERITY_ORDER.includes(threshold)) {
    throw new Error(`unknown --severity "${threshold}" (expected one of ${SEVERITY_ORDER.join(', ')})`)
  }
  const reportArg = argv.find((arg) => arg.startsWith('--report-severity='))
  const reportThreshold = reportArg ? reportArg.slice('--report-severity='.length) : threshold
  if (!SEVERITY_ORDER.includes(reportThreshold) || SEVERITY_ORDER.indexOf(reportThreshold) > SEVERITY_ORDER.indexOf(threshold)) {
    throw new Error(`--report-severity must be at or below ${threshold}`)
  }
  const inlineBaseline = (argv.find((arg) => arg.startsWith('--baseline=')) || '').slice('--baseline='.length)
  const baselineIndex = argv.indexOf('--baseline')
  const separateBaseline = baselineIndex >= 0 ? argv[baselineIndex + 1] : undefined
  if (baselineIndex >= 0 && (!separateBaseline || separateBaseline.startsWith('--'))) {
    throw new Error('--baseline requires a lockfile path')
  }
  const baseline = inlineBaseline || separateBaseline
  const includeRepoAdvisories = argv.includes('--include-repo-advisories')
  const lockArg = argv.find((arg, index) => arg.endsWith('yarn.lock') && !arg.startsWith('--') && (baselineIndex < 0 || index !== baselineIndex + 1))
  return {
    threshold,
    reportThreshold,
    includeRepoAdvisories,
    lockPath: path.resolve(lockArg || 'yarn.lock'),
    baselinePath: baseline ? path.resolve(baseline) : null,
  }
}

export function readLockPackages(lockFile) {
  // Yarn v4 lockfile: each top-level block carries `resolution: "<name>@<protocol>:<selector>"`
  // and `version: "<resolved>"`. Only npm-protocol packages can carry npm advisories.
  const raw = fs.readFileSync(lockFile, 'utf8')
  const packages = new Map()
  for (const block of raw.split(/\n(?=\S)/)) {
    const resolutionMatch = block.match(/\n\s+resolution:\s+"([^"]+)"/)
    const versionMatch = block.match(/\n\s+version:\s+"?([^"\n]+)"?/)
    if (!resolutionMatch || !versionMatch) continue
    const resolution = resolutionMatch[1]
    const protocolMatch = resolution.match(/^(.+?)@(npm|patch):/)
    if (!protocolMatch) continue // workspace/file/link/portal/git — no npm advisory surface
    const name = protocolMatch[1]
    const version = versionMatch[1].trim()
    if (!name || !version) continue
    if (!packages.has(name)) packages.set(name, new Set())
    packages.get(name).add(version)
  }
  return packages
}

export function decodeAdvisoryResponse(bytes) {
  const body = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b
    ? zlib.gunzipSync(bytes).toString('utf8')
    : bytes.toString('utf8')
  const result = JSON.parse(body)
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('advisory response must be an object')
  }
  for (const [name, entries] of Object.entries(result)) {
    if (!Array.isArray(entries)) throw new Error(`advisory response for ${name} must be an array`)
    for (const advisory of entries) {
      if (!advisory || typeof advisory !== 'object' || !SEVERITY_ORDER.includes(advisory.severity)) {
        throw new Error(`advisory response for ${name} contains an invalid severity`)
      }
    }
  }
  return result
}

export async function fetchAdvisories(chunk, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const endpoint = options.endpoint ?? ENDPOINT
  const timeoutMs = options.timeoutMs ?? 15_000
  const retryDelayMs = options.retryDelayMs ?? 250
  let lastError
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(chunk),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const bytes = Buffer.from(await res.arrayBuffer())
      return decodeAdvisoryResponse(bytes)
    } catch (error) {
      lastError = error
      if (attempt < 2 && retryDelayMs > 0) await delay(retryDelayMs * (2 ** attempt))
    }
  }
  throw lastError
}

export function collectFlaggedAdvisories(advisories, threshold) {
  const thresholdIndex = SEVERITY_ORDER.indexOf(threshold)
  const flagged = []
  for (const [name, entries] of Object.entries(advisories)) {
    for (const advisory of entries) {
      if (SEVERITY_ORDER.indexOf(advisory.severity) >= thresholdIndex) {
        flagged.push({ name, severity: advisory.severity, range: advisory.vulnerable_versions, title: advisory.title, url: advisory.url })
      }
    }
  }
  flagged.sort((left, right) => SEVERITY_ORDER.indexOf(right.severity) - SEVERITY_ORDER.indexOf(left.severity))
  return flagged
}

export function extractGhsaId(url) {
  const match = typeof url === 'string' ? url.match(/GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/i) : null
  return match ? match[0].toUpperCase() : null
}

// Advisories with no upstream fix (e.g. an archived package) would otherwise
// block the gate forever. Each entry needs a recorded reason so the exception
// stays reviewable — see audit-ci-allowlist.json.
export function loadAllowlist(filePath = ALLOWLIST_PATH) {
  if (!fs.existsSync(filePath)) return new Map()
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || typeof parsed.advisories !== 'object') {
    throw new Error(`${filePath} must contain an "advisories" object`)
  }
  return new Map(Object.entries(parsed.advisories).map(([ghsaId, entry]) => [ghsaId.toUpperCase(), entry]))
}

export function partitionAllowlisted(flagged, allowlist) {
  const blocking = []
  const suppressed = []
  for (const advisory of flagged) {
    const ghsaId = advisory.ghsaId ?? extractGhsaId(advisory.url)
    const exemption = ghsaId ? allowlist.get(ghsaId) : undefined
    if (exemption) suppressed.push({ ...advisory, ghsaId, reason: exemption.reason })
    else blocking.push(advisory)
  }
  return { blocking, suppressed }
}

function advisoryKey(advisory) {
  return `${advisory.name}\u0000${advisory.ghsaId ?? extractGhsaId(advisory.url) ?? advisory.url ?? advisory.title}`
}

// An advisory is pre-existing when the same advisory on the same package is
// already flagged against the baseline lockfile — even if the change moved the
// package to another still-vulnerable version, it did not introduce the issue.
export function partitionByBaseline(flagged, baselineFlagged) {
  const baselineKeys = new Set(baselineFlagged.map(advisoryKey))
  const introduced = []
  const preexisting = []
  for (const advisory of flagged) {
    if (baselineKeys.has(advisoryKey(advisory))) preexisting.push(advisory)
    else introduced.push(advisory)
  }
  return { introduced, preexisting }
}

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^v/i, '')
  const match = trimmed.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  const prerelease = match[4] ? match[4].split('.') : []
  return { major, minor, patch, prerelease }
}

function parsePartialSemver(raw, allowWildcard = false) {
  const full = parseSemver(raw)
  if (full) return { ...full, precision: 3 }
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim().replace(/^v/i, '')
  const minorMatch = trimmed.match(allowWildcard ? /^(\d+)\.(\d+)(?:\.[xX*])?$/ : /^(\d+)\.(\d+)$/)
  if (minorMatch) {
    const major = Number(minorMatch[1])
    const minor = Number(minorMatch[2])
    if (Number.isSafeInteger(major) && Number.isSafeInteger(minor)) {
      return { major, minor, patch: 0, prerelease: [], precision: 2 }
    }
  }
  const majorMatch = trimmed.match(allowWildcard ? /^(\d+)(?:\.[xX*]){0,2}$/ : /^(\d+)$/)
  if (majorMatch) {
    const major = Number(majorMatch[1])
    if (Number.isSafeInteger(major)) {
      return { major, minor: 0, patch: 0, prerelease: [], precision: 1 }
    }
  }
  return null
}

export function compareSemver(leftRaw, rightRaw) {
  const left = typeof leftRaw === 'string' ? parseSemver(leftRaw) : leftRaw
  const right = typeof rightRaw === 'string' ? parseSemver(rightRaw) : rightRaw
  if (!left || !right) return null
  if (left.major !== right.major) return left.major < right.major ? -1 : 1
  if (left.minor !== right.minor) return left.minor < right.minor ? -1 : 1
  if (left.patch !== right.patch) return left.patch < right.patch ? -1 : 1
  const lp = left.prerelease
  const rp = right.prerelease
  if (lp.length === 0 && rp.length === 0) return 0
  if (lp.length === 0) return 1
  if (rp.length === 0) return -1
  const len = Math.max(lp.length, rp.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= lp.length) return -1
    if (i >= rp.length) return 1
    const a = lp[i]
    const b = rp[i]
    if (a === b) continue
    const aNum = /^\d+$/.test(a)
    const bNum = /^\d+$/.test(b)
    if (aNum && bNum) {
      const aBig = BigInt(a)
      const bBig = BigInt(b)
      if (aBig === bBig) continue
      return aBig < bBig ? -1 : 1
    }
    if (aNum) return -1
    if (bNum) return 1
    return a < b ? -1 : 1
  }
  return 0
}

function parsePatchedVersions(patchedRaw) {
  if (typeof patchedRaw !== 'string') return null
  const parts = patchedRaw.split(',').map((part) => part.trim().replace(/^>=\s*/, '')).filter(Boolean)
  if (parts.length === 0) return null
  const parsed = []
  for (const part of parts) {
    if (/[\s*?xX|]/.test(part)) return null
    const semver = parseSemver(part)
    if (!semver) return null
    parsed.push(semver)
  }
  return parsed
}

function isPatchedByConcreteVersions(version, patchedVersions) {
  if (!patchedVersions || patchedVersions.length === 0) return false
  let highest = patchedVersions[0]
  let sameMajorHighest = null
  let sameMinorHighest = null
  for (const candidate of patchedVersions) {
    if (compareSemver(candidate, highest) > 0) highest = candidate
    if (candidate.major === version.major) {
      if (!sameMajorHighest || compareSemver(candidate, sameMajorHighest) > 0) {
        sameMajorHighest = candidate
      }
      if (candidate.minor === version.minor) {
        if (!sameMinorHighest || compareSemver(candidate, sameMinorHighest) > 0) {
          sameMinorHighest = candidate
        }
      }
    }
  }
  if (sameMinorHighest && compareSemver(version, sameMinorHighest) >= 0) {
    return true
  }
  if (sameMajorHighest) {
    return compareSemver(version, sameMajorHighest) >= 0
  }
  return compareSemver(version, highest) >= 0
}

function upperBoundExclusiveForPartial(target) {
  if (target.precision === 2) {
    return { major: target.major, minor: target.minor + 1, patch: 0, prerelease: [] }
  }
  return { major: target.major + 1, minor: 0, patch: 0, prerelease: [] }
}

function evaluateSingleComparator(version, op, rawTarget) {
  const target = parsePartialSemver(rawTarget, op === '=')
  if (!target) return { valid: false, matched: false, hasUpperBound: false }
  const isUpper = op === '<' || op === '<=' || op === '='
  if (target.precision === 3) {
    const cmp = compareSemver(version, target)
    if (cmp === null) return { valid: false, matched: false, hasUpperBound: false }
    if (op === '=') return { valid: true, matched: cmp === 0, hasUpperBound: true }
    if (op === '<') return { valid: true, matched: cmp < 0, hasUpperBound: true }
    if (op === '<=') return { valid: true, matched: cmp <= 0, hasUpperBound: true }
    if (op === '>') return { valid: true, matched: cmp > 0, hasUpperBound: false }
    if (op === '>=') return { valid: true, matched: cmp >= 0, hasUpperBound: false }
    return { valid: false, matched: false, hasUpperBound: false }
  }
  const lowerFloor = { major: target.major, minor: target.minor, patch: 0, prerelease: [] }
  const upperExclusive = upperBoundExclusiveForPartial(target)
  const cmpLower = compareSemver(version, lowerFloor)
  const cmpUpper = compareSemver(version, upperExclusive)
  if (cmpLower === null || cmpUpper === null) return { valid: false, matched: false, hasUpperBound: false }
  if (op === '=') return { valid: true, matched: cmpLower >= 0 && cmpUpper < 0, hasUpperBound: true }
  if (op === '<') return { valid: true, matched: cmpLower < 0, hasUpperBound: true }
  if (op === '<=') return { valid: true, matched: cmpUpper < 0, hasUpperBound: true }
  if (op === '>') return { valid: true, matched: cmpUpper >= 0, hasUpperBound: false }
  if (op === '>=') return { valid: true, matched: cmpLower >= 0, hasUpperBound: false }
  return { valid: false, matched: false, hasUpperBound: isUpper }
}

function parsePartTokens(part) {
  const normalizedPart = part.replace(/\s+/g, ' ').trim()
  if (!normalizedPart) return null
  if (normalizedPart === '*') return [{ op: '*', target: '*' }]
  // Support hyphen range `A - B` (including prereleases, equivalent to `>= A, <= B`)
  const hyphenMatch = normalizedPart.match(/^([^\s,<>=]+) - ([^\s,<>=]+)$/)
  if (hyphenMatch) {
    return [
      { op: '>=', target: hyphenMatch[1] },
      { op: '<=', target: hyphenMatch[2] },
    ]
  }
  // Run regex on whitespace-collapsed text to avoid O(N^2) backtracking on spaces.
  const matches = [...normalizedPart.matchAll(/(<=|>=|=>|<|>|=)? ?([^\s,<>=]+)/g)]
  if (matches.length === 0) return null
  const reconstructed = matches.map((m) => m[0]).join(' ').trim()
  if (reconstructed !== normalizedPart) return null
  return matches.map((match) => ({
    op: match[1] === '=>' ? '>=' : (match[1] || '='),
    target: match[2],
  }))
}

function effectiveComparatorBound(token) {
  const target = parsePartialSemver(token.target, false)
  if (!target) return null
  if (target.precision === 3) {
    return { version: target, inclusive: token.op === '>=' || token.op === '<=' }
  }
  const lowerFloor = { major: target.major, minor: target.minor, patch: 0, prerelease: [] }
  const upperExclusive = upperBoundExclusiveForPartial(target)
  if (token.op === '>=') return { version: lowerFloor, inclusive: true }
  if (token.op === '>') return { version: upperExclusive, inclusive: true }
  if (token.op === '<') return { version: lowerFloor, inclusive: false }
  if (token.op === '<=') return { version: upperExclusive, inclusive: false }
  return null
}

function isSatisfiableBoundPair(lowerToken, upperToken) {
  const lower = effectiveComparatorBound(lowerToken)
  const upper = effectiveComparatorBound(upperToken)
  if (!lower || !upper) return false
  const cmp = compareSemver(lower.version, upper.version)
  if (cmp === null) return false
  return cmp < 0 || (cmp === 0 && lower.inclusive && upper.inclusive)
}

function parseGroupBranches(group) {
  const trimmed = group.trim()
  if (!trimmed) return null
  const commaParts = trimmed.split(',').map((part) => part.trim()).filter(Boolean)
  if (commaParts.length === 0) return null
  const parsedParts = commaParts.map(parsePartTokens)
  if (parsedParts.some((part) => !part)) return null

  // Treat comma-separated parts as one ANDed interval only when they form a single
  // satisfiable lower/upper bound pair (e.g. `>= 16.0.0, <= 16.5.1`). Disjoint
  // compound ranges (`>=13.0.0 < 15.5.15, >= 16.0 < 16.2.3`), inverted pairs
  // (`<= 14.2.30, >= 16.0.0`), or repeated lower/upper bounds
  // (`>= 13.3, >= 14, >=15, >=16`) are OR branches.
  let isSingleInterval = false
  if (
    parsedParts.length === 2
    && parsedParts.every((part) => part.length === 1 && part[0].op !== '=' && part[0].op !== '*')
  ) {
    const lowerTokens = parsedParts.map((part) => part[0]).filter((token) => token.op === '>' || token.op === '>=')
    const upperTokens = parsedParts.map((part) => part[0]).filter((token) => token.op === '<' || token.op === '<=')
    if (lowerTokens.length === 1 && upperTokens.length === 1) {
      isSingleInterval = isSatisfiableBoundPair(lowerTokens[0], upperTokens[0])
    }
  }

  return isSingleInterval ? [parsedParts.flat()] : parsedParts
}

export function evaluateVersionRange(versionRaw, rangeRaw, patchedVersionsRaw) {
  const version = parseSemver(versionRaw)
  if (!version || typeof rangeRaw !== 'string') return { valid: false, matched: false }
  const trimmedRange = rangeRaw.trim()
  if (!trimmedRange) return { valid: false, matched: false }
  const patchedVersions = parsePatchedVersions(patchedVersionsRaw)
  const orGroups = trimmedRange.split('||').map((group) => group.trim()).filter(Boolean)
  if (orGroups.length === 0) return { valid: false, matched: false }

  const allBranches = []
  for (const group of orGroups) {
    const branches = parseGroupBranches(group)
    if (!branches) return { valid: false, matched: false }
    allBranches.push(...branches)
  }

  let matchedAny = false
  for (const tokens of allBranches) {
    let branchMatched = true
    let hasUpperBound = false
    for (const token of tokens) {
      if (token.op === '*') continue
      const res = evaluateSingleComparator(version, token.op, token.target)
      if (!res.valid) return { valid: false, matched: false }
      if (res.hasUpperBound) hasUpperBound = true
      if (!res.matched) branchMatched = false
    }
    if (branchMatched) {
      // GitHub repository advisories sometimes record an open-ended lower bound
      // (e.g. `>=10.0.0`) alongside concrete `patched_versions` (`15.5.14, 16.1.7`).
      if (!hasUpperBound && isPatchedByConcreteVersions(version, patchedVersions)) {
        continue
      }
      matchedAny = true
    }
  }
  return { valid: true, matched: matchedAny }
}

export function matchesVersionRange(versionRaw, rangeRaw, patchedVersionsRaw) {
  return evaluateVersionRange(versionRaw, rangeRaw, patchedVersionsRaw).matched
}

export function normalizeGitHubSeverity(severity, cvssScore) {
  if (typeof severity === 'string' && severity.trim()) {
    const normalized = severity.trim().toLowerCase()
    const mapped = normalized === 'medium' ? 'moderate' : normalized
    if (SEVERITY_ORDER.includes(mapped)) return mapped
  }
  if (typeof cvssScore === 'number' && Number.isFinite(cvssScore) && cvssScore > 0) {
    if (cvssScore >= 9.0) return 'critical'
    if (cvssScore >= 7.0) return 'high'
    if (cvssScore >= 4.0) return 'moderate'
    return 'low'
  }
  return null
}

export function sanitizeDisplayText(value) {
  if (typeof value !== 'string') return ''
  return value
    // Strip ASCII control characters (including CR/LF/NUL/ESC) so untrusted advisory text
    // cannot inject GitHub Actions workflow commands (`::error::`) or multi-line Markdown.
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    // Neutralize fenced code block closers and HTML comment closers inside tracking issue reports.
    .replace(/```+/g, "'''")
    .replace(/--!?>/g, '-- >')
    .replace(/\s+/g, ' ')
    .trim()
}

function sanitizeAdvisoryUrl(rawUrl, fallbackUrl) {
  if (typeof rawUrl === 'string' && !/[\u0000-\u001f\u007f\s]/.test(rawUrl)) {
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
        return parsed.toString()
      }
    } catch {
      // fall through to canonical fallback
    }
  }
  return fallbackUrl
}

const VALID_GITHUB_REPO_RE = /^(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/

function isAllowedRepoAdvisoryPathname(pathname, repo) {
  const normalized = pathname.replace(/\/+$/, '')
  if (normalized.toLowerCase() === `/repos/${repo}/security-advisories`.toLowerCase()) return true
  return /^\/repositories\/\d+\/security-advisories$/i.test(normalized)
}

function parseNextLinkUrl(linkHeader, expectedOrigin, repo) {
  if (typeof linkHeader !== 'string' || !linkHeader) return null
  for (const part of linkHeader.split(',')) {
    const trimmed = part.trim()
    const match = trimmed.match(/^<([^<>]+)>\s*;\s*rel="next"$/i)
    if (!match) continue
    try {
      const parsed = new URL(match[1])
      if (parsed.origin !== expectedOrigin) {
        throw new Error(`refusing cross-origin pagination link (${parsed.origin})`)
      }
      if (parsed.username || parsed.password) {
        throw new Error('refusing pagination link with embedded credentials')
      }
      if (!isAllowedRepoAdvisoryPathname(parsed.pathname, repo)) {
        throw new Error(`refusing unexpected pagination pathname (${parsed.pathname})`)
      }
      return parsed.toString()
    } catch (error) {
      throw new Error(`invalid pagination link header: ${error.message}`)
    }
  }
  return null
}

export async function fetchRepoAdvisories(repo, options = {}) {
  if (typeof repo !== 'string' || !VALID_GITHUB_REPO_RE.test(repo)) {
    throw new Error(`invalid GitHub repository identifier: "${repo}"`)
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const githubApiBase = (options.githubApiBase ?? GITHUB_API_BASE).replace(/\/+$/, '')
  const parsedBase = new URL(githubApiBase)
  const expectedOrigin = parsedBase.origin
  const timeoutMs = options.timeoutMs ?? 15_000
  const retryDelayMs = options.retryDelayMs ?? 250
  const maxPages = options.maxPages ?? MAX_REPO_ADVISORY_PAGES
  const allowEnvToken = parsedBase.origin === 'https://api.github.com'
  const token = options.githubToken !== undefined
    ? options.githubToken
    : (allowEnvToken ? (process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? '') : '')

  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'open-mercato-audit-ci',
  }
  if (token) headers.authorization = `Bearer ${token}`

  const advisories = []
  let nextUrl = `${githubApiBase}/repos/${repo}/security-advisories?state=published&per_page=100`
  const seenUrls = new Set()
  for (let page = 0; page < maxPages && nextUrl; page += 1) {
    if (seenUrls.has(nextUrl)) {
      throw new Error(`pagination cycle detected while fetching advisories for ${repo}`)
    }
    seenUrls.add(nextUrl)
    let lastError
    let pageItems
    let linkHeader = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const res = await fetchImpl(nextUrl, {
          method: 'GET',
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const bytes = Buffer.from(await res.arrayBuffer())
        const parsed = JSON.parse(bytes.toString('utf8'))
        if (!Array.isArray(parsed)) {
          throw new Error(`GitHub advisories response for ${repo} must be an array`)
        }
        pageItems = parsed
        linkHeader = typeof res.headers?.get === 'function' ? res.headers.get('link') : null
        break
      } catch (error) {
        lastError = error
        if (attempt < 2 && retryDelayMs > 0) await delay(retryDelayMs * (2 ** attempt))
      }
    }
    if (!pageItems) throw lastError
    advisories.push(...pageItems)
    nextUrl = parseNextLinkUrl(linkHeader, expectedOrigin, repo)
  }
  if (nextUrl) {
    throw new Error(`GitHub advisories for ${repo} exceeded ${maxPages} pages; refusing truncated audit`)
  }
  return advisories
}

export async function collectRepoFlaggedAdvisories(packages, threshold, options = {}) {
  const repoSources = options.repoSources ?? EXTRA_ADVISORY_REPOS
  const repoCache = options.repoCache
  const thresholdIndex = SEVERITY_ORDER.indexOf(threshold)
  const flaggedByKey = new Map()

  for (const sourceConfig of repoSources) {
    const allowedPackages = Array.isArray(sourceConfig.packages) && sourceConfig.packages.length > 0
      ? new Set(sourceConfig.packages)
      : null
    if (allowedPackages && ![...allowedPackages].some((pkg) => packages.has(pkg))) {
      continue
    }
    let entries
    if (repoCache?.has(sourceConfig.repo)) {
      entries = repoCache.get(sourceConfig.repo)
    } else {
      entries = await fetchRepoAdvisories(sourceConfig.repo, options)
      if (repoCache) repoCache.set(sourceConfig.repo, entries)
    }
    for (const advisory of entries) {
      if (!advisory || typeof advisory !== 'object') continue
      if (advisory.state && advisory.state !== 'published') continue
      if (advisory.withdrawn_at) continue
      const cvssScore = typeof advisory.cvss?.score === 'number'
        ? advisory.cvss.score
        : (typeof advisory.cvss_severities?.cvss_v3?.score === 'number' ? advisory.cvss_severities.cvss_v3.score : undefined)
      const severity = normalizeGitHubSeverity(advisory.severity, cvssScore)
      if (!severity || SEVERITY_ORDER.indexOf(severity) < thresholdIndex) continue
      const ghsaId = extractGhsaId(advisory.ghsa_id) ?? extractGhsaId(advisory.html_url)
      const canonicalUrl = ghsaId
        ? `https://github.com/${sourceConfig.repo}/security/advisories/${ghsaId}`
        : `https://github.com/${sourceConfig.repo}/security/advisories`
      const url = sanitizeAdvisoryUrl(advisory.html_url, canonicalUrl)
      const title = sanitizeDisplayText(advisory.summary) || ghsaId || 'Repository security advisory'
      const vulnerabilities = Array.isArray(advisory.vulnerabilities) ? advisory.vulnerabilities : []
      for (const vuln of vulnerabilities) {
        const pkg = vuln?.package
        if (!pkg || typeof pkg.ecosystem !== 'string' || pkg.ecosystem.toLowerCase() !== 'npm' || typeof pkg.name !== 'string') continue
        if (allowedPackages && !allowedPackages.has(pkg.name)) continue
        const lockedVersions = packages.get(pkg.name)
        if (!lockedVersions || lockedVersions.size === 0) continue
        const rawRange = typeof vuln.vulnerable_version_range === 'string' ? vuln.vulnerable_version_range.trim() : ''
        if (!rawRange) continue
        let matched = false
        let invalidRange = false
        for (const version of lockedVersions) {
          const evalResult = evaluateVersionRange(version, rawRange, vuln.patched_versions)
          if (!evalResult.valid) {
            invalidRange = true
            break
          }
          if (evalResult.matched) {
            matched = true
            break
          }
        }
        if (invalidRange) {
          // Log to stdout (audit-report.log) rather than stderr (audit-blockers.log) so
          // unparseable historical advisory ranges do not pollute the tracking issue body.
          console.log(`audit-ci: warning: could not parse version range "${sanitizeDisplayText(rawRange)}" for ${pkg.name} (${ghsaId ?? sourceConfig.repo})`)
          continue
        }
        if (!matched) continue
        const record = {
          name: pkg.name,
          severity,
          range: sanitizeDisplayText(rawRange),
          title,
          url,
          ...(ghsaId ? { ghsaId } : {}),
          source: `github-repo:${sourceConfig.repo}`,
        }
        const key = advisoryKey(record)
        const existing = flaggedByKey.get(key)
        if (!existing || SEVERITY_ORDER.indexOf(record.severity) > SEVERITY_ORDER.indexOf(existing.severity)) {
          flaggedByKey.set(key, record)
        }
      }
    }
  }

  const flagged = [...flaggedByKey.values()]
  flagged.sort((left, right) => SEVERITY_ORDER.indexOf(right.severity) - SEVERITY_ORDER.indexOf(left.severity))
  return flagged
}

export function mergeAdvisories(npmFlagged, repoFlagged) {
  // Preserve every npm entry — the same (package, GHSA) can legitimately appear
  // multiple times when multiple major lines are locked (e.g. ws@7 and ws@8).
  const merged = [...npmFlagged]
  const npmIndexesByKey = new Map()
  for (let index = 0; index < merged.length; index += 1) {
    const key = advisoryKey(merged[index])
    if (!npmIndexesByKey.has(key)) npmIndexesByKey.set(key, [])
    npmIndexesByKey.get(key).push(index)
  }
  const repoIndexByKey = new Map()
  for (const advisory of repoFlagged) {
    const key = advisoryKey(advisory)
    const npmIndexes = npmIndexesByKey.get(key)
    if (npmIndexes) {
      // Prefer npm entries on equal/higher severity; upgrade lower-severity npm entries
      // when the upstream repository advisory reports a strictly higher severity.
      const repoRank = SEVERITY_ORDER.indexOf(advisory.severity)
      if (npmIndexes.length === 1) {
        const idx = npmIndexes[0]
        if (repoRank > SEVERITY_ORDER.indexOf(merged[idx].severity)) {
          merged[idx] = advisory
        }
      } else {
        for (const idx of npmIndexes) {
          if (repoRank > SEVERITY_ORDER.indexOf(merged[idx].severity)) {
            merged[idx] = { ...merged[idx], severity: advisory.severity, source: advisory.source }
          }
        }
      }
      continue
    }
    const existingRepoIndex = repoIndexByKey.get(key)
    if (existingRepoIndex === undefined) {
      repoIndexByKey.set(key, merged.length)
      merged.push(advisory)
    } else if (SEVERITY_ORDER.indexOf(advisory.severity) > SEVERITY_ORDER.indexOf(merged[existingRepoIndex].severity)) {
      merged[existingRepoIndex] = advisory
    }
  }
  merged.sort((left, right) => SEVERITY_ORDER.indexOf(right.severity) - SEVERITY_ORDER.indexOf(left.severity))
  return merged
}

function formatAdvisoryLine(advisory) {
  const sourceTag = advisory.source && advisory.source !== 'npm' ? ` [source: ${sanitizeDisplayText(advisory.source)}]` : ''
  const range = sanitizeDisplayText(advisory.range ?? '')
  const title = sanitizeDisplayText(advisory.title ?? '')
  const url = sanitizeDisplayText(advisory.url ?? '')
  return `  [${advisory.severity}] ${advisory.name} ${range} — ${title} (${url})${sourceTag}`
}

// Returns null (after logging) when the lockfile cannot be audited, so callers fail closed.
async function auditLockfile(lockPath, threshold, fetchImpl, options = {}) {
  const packages = readLockPackages(lockPath)
  const names = [...packages.keys()]
  if (names.length === 0) {
    console.error(`audit-ci: no npm packages found in ${lockPath}`)
    return null
  }
  const advisories = {}
  for (let i = 0; i < names.length; i += 200) {
    const chunk = {}
    for (const name of names.slice(i, i + 200)) chunk[name] = [...packages.get(name)]
    let result
    try {
      result = await fetchAdvisories(chunk, {
        fetchImpl,
        retryDelayMs: options.retryDelayMs,
        timeoutMs: options.timeoutMs,
      })
    } catch (error) {
      // Fail closed — never pass the gate when advisory data is unavailable.
      console.error(`audit-ci: could not retrieve advisories for ${lockPath} (batch ${i / 200 + 1}): ${error.message}`)
      return null
    }
    Object.assign(advisories, result)
  }
  let flagged = collectFlaggedAdvisories(advisories, threshold)
  if (options.includeRepoAdvisories) {
    let repoFlagged
    try {
      repoFlagged = await collectRepoFlaggedAdvisories(packages, threshold, {
        fetchImpl,
        repoSources: options.repoSources,
        repoCache: options.repoCache,
        githubApiBase: options.githubApiBase,
        githubToken: options.githubToken,
        retryDelayMs: options.retryDelayMs,
        timeoutMs: options.timeoutMs,
      })
    } catch (error) {
      // Fail closed — never pass the scheduled gate when upstream repo advisories cannot be retrieved.
      console.error(`audit-ci: could not retrieve repository advisories for ${lockPath}: ${error.message}`)
      return null
    }
    flagged = mergeAdvisories(flagged, repoFlagged)
  }
  return { scanned: names.length, flagged }
}

export async function main(
  argv = process.argv.slice(2),
  { fetchImpl, allowlistPath, repoSources, githubApiBase, githubToken, retryDelayMs, timeoutMs } = {},
) {
  let options
  try {
    options = parseArgs(argv)
  } catch (error) {
    console.error(`audit-ci: ${error.message}`)
    return 2
  }

  const { lockPath, threshold, reportThreshold, baselinePath, includeRepoAdvisories } = options
  const repoCache = includeRepoAdvisories ? new Map() : undefined
  const auditOptions = { includeRepoAdvisories, repoSources, repoCache, githubApiBase, githubToken, retryDelayMs, timeoutMs }
  const audit = await auditLockfile(lockPath, reportThreshold, fetchImpl, auditOptions)
  if (!audit) return 2

  let allowlist
  try {
    allowlist = loadAllowlist(allowlistPath)
  } catch (error) {
    // Fail closed — a broken allowlist must never silently suppress advisories.
    console.error(`audit-ci: could not read allowlist: ${error.message}`)
    return 2
  }
  const { blocking: eligible, suppressed } = partitionAllowlisted(audit.flagged, allowlist)
  const thresholdIndex = SEVERITY_ORDER.indexOf(threshold)
  const unallowlisted = eligible.filter((advisory) => SEVERITY_ORDER.indexOf(advisory.severity) >= thresholdIndex)
  const informational = eligible.filter((advisory) => SEVERITY_ORDER.indexOf(advisory.severity) < thresholdIndex)

  let blocking = unallowlisted
  let preexisting = []
  if (baselinePath) {
    const baselineAudit = await auditLockfile(baselinePath, threshold, fetchImpl, auditOptions)
    if (!baselineAudit) return 2
    ;({ introduced: blocking, preexisting } = partitionByBaseline(unallowlisted, baselineAudit.flagged))
  }

  console.log(`audit-ci: scanned ${audit.scanned} packages; threshold=${threshold}+${baselinePath ? `; baseline=${baselinePath}` : ''}${includeRepoAdvisories ? '; repo-advisories=on' : ''}`)
  if (suppressed.length > 0) {
    console.log(`audit-ci: ${suppressed.length} advisory(ies) allowlisted:`)
    for (const advisory of suppressed) {
      const sourceTag = advisory.source && advisory.source !== 'npm' ? ` [source: ${sanitizeDisplayText(advisory.source)}]` : ''
      console.log(`  [${advisory.severity}] ${advisory.name} ${sanitizeDisplayText(advisory.range ?? '')} — ${advisory.ghsaId}: ${sanitizeDisplayText(advisory.reason ?? '')}${sourceTag}`)
    }
  }
  if (preexisting.length > 0) {
    console.log(`audit-ci: ${preexisting.length} advisory(ies) already present in the baseline (not introduced by this change; tracked by .github/workflows/audit.yml):`)
    for (const advisory of preexisting) {
      console.log(formatAdvisoryLine(advisory))
    }
  }
  if (informational.length > 0) {
    console.log(`audit-ci: ${informational.length} advisory(ies) below the ${threshold} failure threshold:`)
    for (const advisory of informational) {
      console.log(formatAdvisoryLine(advisory))
    }
  }
  if (blocking.length === 0) {
    console.log(baselinePath ? 'audit-ci: no new advisories at or above threshold.' : 'audit-ci: no advisories at or above threshold.')
    return 0
  }
  console.error(`audit-ci: ${blocking.length} ${baselinePath ? 'new ' : ''}advisory(ies) at or above ${threshold}:`)
  for (const advisory of blocking) {
    console.error(formatAdvisoryLine(advisory))
  }
  return 1
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : null
if (invokedPath === import.meta.url) {
  main().then((exitCode) => {
    process.exitCode = exitCode
  }).catch((error) => {
    console.error(`audit-ci: unexpected failure: ${error.stack || error.message}`)
    process.exitCode = 2
  })
}
