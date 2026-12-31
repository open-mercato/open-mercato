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
    const ghsaId = extractGhsaId(advisory.url)
    const exemption = ghsaId ? allowlist.get(ghsaId) : undefined
    if (exemption) suppressed.push({ ...advisory, ghsaId, reason: exemption.reason })
    else blocking.push(advisory)
  }
  return { blocking, suppressed }
}

function advisoryKey(advisory) {
  return `${advisory.name}\u0000${extractGhsaId(advisory.url) ?? advisory.url ?? advisory.title}`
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
  const match = trimmed.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/)
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null
  const prerelease = match[4] ? match[4].split('.') : []
  return { major, minor, patch, prerelease }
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
    if (aNum && bNum) return Number(a) < Number(b) ? -1 : 1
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
  let sameMajorPatched = null
  for (const candidate of patchedVersions) {
    if (compareSemver(candidate, highest) > 0) highest = candidate
    if (candidate.major === version.major) {
      if (!sameMajorPatched || compareSemver(candidate, sameMajorPatched) > 0) {
        sameMajorPatched = candidate
      }
    }
  }
  if (sameMajorPatched) {
    return compareSemver(version, sameMajorPatched) >= 0
  }
  return compareSemver(version, highest) >= 0
}

export function matchesVersionRange(versionRaw, rangeRaw, patchedVersionsRaw) {
  const version = parseSemver(versionRaw)
  if (!version || typeof rangeRaw !== 'string') return false
  const trimmedRange = rangeRaw.trim()
  if (!trimmedRange) return false
  const patchedVersions = parsePatchedVersions(patchedVersionsRaw)
  const orGroups = trimmedRange.split('||').map((group) => group.trim()).filter(Boolean)
  if (orGroups.length === 0) return false
  return orGroups.some((group) => {
    const clauses = group.split(',').map((clause) => clause.trim()).filter(Boolean)
    if (clauses.length === 0) return false
    let hasUpperBound = false
    const matched = clauses.every((clause) => {
      const match = clause.match(/^(<=|>=|<|>|=)?\s*([^\s,]+)$/)
      if (!match) return false
      const op = match[1] || '='
      if (op === '<' || op === '<=' || op === '=') hasUpperBound = true
      const target = parseSemver(match[2])
      if (!target) return false
      const cmp = compareSemver(version, target)
      if (cmp === null) return false
      if (op === '=') return cmp === 0
      if (op === '<') return cmp < 0
      if (op === '<=') return cmp <= 0
      if (op === '>') return cmp > 0
      if (op === '>=') return cmp >= 0
      return false
    })
    if (!matched) return false
    // GitHub repository advisories sometimes record an open-ended lower bound
    // (e.g. `>=10.0.0`) alongside concrete `patched_versions` (`15.5.14, 16.1.7`).
    if (!hasUpperBound && isPatchedByConcreteVersions(version, patchedVersions)) {
      return false
    }
    return true
  })
}

export function normalizeGitHubSeverity(severity) {
  if (typeof severity !== 'string') return null
  const normalized = severity.trim().toLowerCase()
  const mapped = normalized === 'medium' ? 'moderate' : normalized
  return SEVERITY_ORDER.includes(mapped) ? mapped : null
}

function parseNextLinkUrl(linkHeader, expectedOrigin) {
  if (typeof linkHeader !== 'string' || !linkHeader) return null
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="next"/i)
    if (!match) continue
    try {
      const parsed = new URL(match[1])
      if (parsed.origin !== expectedOrigin) {
        throw new Error(`refusing cross-origin pagination link (${parsed.origin})`)
      }
      return parsed.toString()
    } catch (error) {
      throw new Error(`invalid pagination link header: ${error.message}`)
    }
  }
  return null
}

export async function fetchRepoAdvisories(repo, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const githubApiBase = (options.githubApiBase ?? GITHUB_API_BASE).replace(/\/+$/, '')
  const expectedOrigin = new URL(githubApiBase).origin
  const timeoutMs = options.timeoutMs ?? 15_000
  const retryDelayMs = options.retryDelayMs ?? 250
  const maxPages = options.maxPages ?? MAX_REPO_ADVISORY_PAGES
  const token = options.githubToken ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? ''

  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'open-mercato-audit-ci',
  }
  if (token) headers.authorization = `Bearer ${token}`

  const advisories = []
  let nextUrl = `${githubApiBase}/repos/${repo}/security-advisories?per_page=100`
  for (let page = 0; page < maxPages && nextUrl; page += 1) {
    let lastError
    let pageItems
    let linkHeader = null
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const res = await fetchImpl(nextUrl, {
          method: 'GET',
          headers,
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
    nextUrl = parseNextLinkUrl(linkHeader, expectedOrigin)
  }
  return advisories
}

export async function collectRepoFlaggedAdvisories(packages, threshold, options = {}) {
  const repoSources = options.repoSources ?? EXTRA_ADVISORY_REPOS
  const thresholdIndex = SEVERITY_ORDER.indexOf(threshold)
  const flagged = []
  const seenKeys = new Set()

  for (const sourceConfig of repoSources) {
    const allowedPackages = Array.isArray(sourceConfig.packages) && sourceConfig.packages.length > 0
      ? new Set(sourceConfig.packages)
      : null
    if (allowedPackages && ![...allowedPackages].some((pkg) => packages.has(pkg))) {
      continue
    }
    const entries = await fetchRepoAdvisories(sourceConfig.repo, options)
    for (const advisory of entries) {
      if (!advisory || typeof advisory !== 'object') continue
      if (advisory.state && advisory.state !== 'published') continue
      const severity = normalizeGitHubSeverity(advisory.severity)
      if (!severity || SEVERITY_ORDER.indexOf(severity) < thresholdIndex) continue
      const ghsaId = typeof advisory.ghsa_id === 'string' ? advisory.ghsa_id : null
      const url = typeof advisory.html_url === 'string' && advisory.html_url
        ? advisory.html_url
        : (ghsaId ? `https://github.com/${sourceConfig.repo}/security/advisories/${ghsaId}` : undefined)
      const title = typeof advisory.summary === 'string' && advisory.summary.trim()
        ? advisory.summary.trim()
        : (ghsaId || 'Repository security advisory')
      const vulnerabilities = Array.isArray(advisory.vulnerabilities) ? advisory.vulnerabilities : []
      for (const vuln of vulnerabilities) {
        const pkg = vuln?.package
        if (!pkg || pkg.ecosystem !== 'npm' || typeof pkg.name !== 'string') continue
        if (allowedPackages && !allowedPackages.has(pkg.name)) continue
        const lockedVersions = packages.get(pkg.name)
        if (!lockedVersions || lockedVersions.size === 0) continue
        const range = typeof vuln.vulnerable_version_range === 'string' ? vuln.vulnerable_version_range.trim() : ''
        if (!range) continue
        const matched = [...lockedVersions].some((version) => matchesVersionRange(version, range, vuln.patched_versions))
        if (!matched) continue
        const record = {
          name: pkg.name,
          severity,
          range,
          title,
          url,
          source: `github-repo:${sourceConfig.repo}`,
        }
        const key = advisoryKey(record)
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
        flagged.push(record)
      }
    }
  }

  flagged.sort((left, right) => SEVERITY_ORDER.indexOf(right.severity) - SEVERITY_ORDER.indexOf(left.severity))
  return flagged
}

export function mergeAdvisories(npmFlagged, repoFlagged) {
  const seenKeys = new Set(npmFlagged.map(advisoryKey))
  const merged = [...npmFlagged]
  for (const advisory of repoFlagged) {
    const key = advisoryKey(advisory)
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    merged.push(advisory)
  }
  merged.sort((left, right) => SEVERITY_ORDER.indexOf(right.severity) - SEVERITY_ORDER.indexOf(left.severity))
  return merged
}

function formatAdvisoryLine(advisory) {
  const sourceTag = advisory.source && advisory.source !== 'npm' ? ` [source: ${advisory.source}]` : ''
  return `  [${advisory.severity}] ${advisory.name} ${advisory.range} — ${advisory.title} (${advisory.url})${sourceTag}`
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
      result = await fetchAdvisories(chunk, { fetchImpl })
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
  const auditOptions = { includeRepoAdvisories, repoSources, githubApiBase, githubToken, retryDelayMs, timeoutMs }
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
      const sourceTag = advisory.source && advisory.source !== 'npm' ? ` [source: ${advisory.source}]` : ''
      console.log(`  [${advisory.severity}] ${advisory.name} ${advisory.range} — ${advisory.ghsaId}: ${advisory.reason}${sourceTag}`)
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
