import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ALLOWLIST_PATH,
  loadAllowlist,
  partitionAllowlisted,
} from '../audit-ci.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')
const LOCKFILE_PATH = path.join(REPO_ROOT, 'yarn.lock')

const TARGET_PACKAGE = 'html-minifier-terser'
const DOCS_WORKSPACE_RESOLUTION = 'open-mercato-docs@workspace:apps/docs'
const ALLOWED_DIRECT_IMPORTERS = new Set(['@docusaurus/bundler', 'html-webpack-plugin'])
const ALLOWLISTED_GHSAS = [
  'GHSA-8HJF-FPV2-QP3W',
  'GHSA-FQQW-8W82-9WHR',
]

function parseHeaderDescriptors(headerLine) {
  let trimmed = headerLine.replace(/:\s*$/, '').trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    trimmed = trimmed.slice(1, -1)
  }
  return trimmed
    .split(/,\s+/)
    .map((token) => token.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
}

function packageNameFromResolution(resolution) {
  const atIndex = resolution.startsWith('@')
    ? resolution.indexOf('@', 1)
    : resolution.indexOf('@')
  return atIndex > 0 ? resolution.slice(0, atIndex) : resolution
}

export function parseYarnLockGraph(lockContent) {
  const entries = []
  const byDescriptor = new Map()
  const byPackageName = new Map()

  for (const block of lockContent.split(/\r?\n(?=\S)/)) {
    const lines = block.split(/\r?\n/)
    const firstLine = lines[0]
    if (!firstLine || firstLine.startsWith('#') || firstLine.startsWith('__metadata')) continue
    const resolutionMatch = block.match(/\r?\n\s+resolution:\s+"?([^"\r\n]+)"?/)
    if (!resolutionMatch) continue

    const resolution = resolutionMatch[1]
    const versionMatch = block.match(/\r?\n\s+version:\s+"?([^"\r\n]+)"?/)
    const version = versionMatch ? versionMatch[1].trim() : ''
    const descriptors = parseHeaderDescriptors(firstLine)
    const packageName = packageNameFromResolution(resolution)
    const deps = []

    let section = null
    for (const line of lines.slice(1)) {
      if (/^  [a-zA-Z]/.test(line)) {
        section = line.trim().replace(/:$/, '')
        continue
      }
      if (
        (section === 'dependencies' || section === 'optionalDependencies' || section === 'peerDependencies')
        && /^    \S/.test(line)
      ) {
        const quotedKeyMatch = line.match(/^    "([^"]+)":\s+(?:"([^"]*)"|(.+))$/)
        const plainKeyMatch = quotedKeyMatch ? null : line.match(/^    ([^:\s][^:]*):\s+(?:"([^"]*)"|(.+))$/)
        const match = quotedKeyMatch ?? plainKeyMatch
        if (match) {
          deps.push({
            section,
            name: match[1].trim(),
            range: (match[2] ?? match[3]).trim(),
          })
        }
      }
    }

    const entry = { descriptors, resolution, packageName, version, deps }
    entries.push(entry)
    for (const descriptor of descriptors) byDescriptor.set(descriptor, entry)
    if (!byPackageName.has(packageName)) byPackageName.set(packageName, [])
    byPackageName.get(packageName).push(entry)
  }

  return { entries, byDescriptor, byPackageName }
}

export function tracePackageReachability(lockContent, targetPackageName) {
  const { entries, byDescriptor, byPackageName } = parseYarnLockGraph(lockContent)
  const targetEntries = byPackageName.get(targetPackageName) ?? []
  const parentsOf = new Map()
  const directImporters = new Set()

  function addParent(targetResolution, parentResolution) {
    if (!parentsOf.has(targetResolution)) parentsOf.set(targetResolution, new Set())
    parentsOf.get(targetResolution).add(parentResolution)
  }

  for (const entry of entries) {
    for (const dep of entry.deps) {
      const exact = byDescriptor.get(`${dep.name}@${dep.range}`)
        ?? byDescriptor.get(`${dep.name}@npm:${dep.range}`)
      if (exact) {
        addParent(exact.resolution, entry.resolution)
        if (exact.packageName === targetPackageName) directImporters.add(entry.packageName)
        continue
      }
      if (dep.range.startsWith('workspace:')) {
        for (const wsEntry of byPackageName.get(dep.name) ?? []) {
          if (wsEntry.resolution.includes('@workspace:')) {
            addParent(wsEntry.resolution, entry.resolution)
          }
        }
        continue
      }
      // Peer or alias dependency without a matching lockfile descriptor: link
      // conservatively to every resolved entry of that package name so no edge
      // to targetPackageName can be silently dropped.
      if (dep.name === targetPackageName || dep.range.includes(`${targetPackageName}@`)) {
        directImporters.add(entry.packageName)
        for (const target of targetEntries) addParent(target.resolution, entry.resolution)
      }
    }
  }

  const workspaceRoots = new Set()
  const visitedWorkspaces = new Set()
  const nonWorkspaceRoots = new Set()
  const visitedAncestors = new Set()
  const queue = []

  for (const target of targetEntries) {
    if (visitedAncestors.has(target.resolution)) continue
    visitedAncestors.add(target.resolution)
    queue.push(target.resolution)
  }

  for (let head = 0; head < queue.length; head += 1) {
    const resolution = queue[head]
    if (resolution.includes('@workspace:')) visitedWorkspaces.add(resolution)
    const parents = parentsOf.get(resolution)
    if (!parents || parents.size === 0) {
      if (resolution.includes('@workspace:')) workspaceRoots.add(resolution)
      else nonWorkspaceRoots.add(resolution)
      continue
    }
    for (const parent of parents) {
      if (visitedAncestors.has(parent)) continue
      visitedAncestors.add(parent)
      queue.push(parent)
    }
  }

  return {
    targetVersions: targetEntries.map((entry) => entry.version).sort(),
    directImporters: [...directImporters].sort(),
    workspaceRoots: [...workspaceRoots].sort(),
    visitedWorkspaces: [...visitedWorkspaces].sort(),
    nonWorkspaceRoots: [...nonWorkspaceRoots].sort(),
    ancestors: [...visitedAncestors].sort(),
  }
}

function listWorkspacePackageJsonPaths(repoRoot) {
  const manifestPaths = [path.join(repoRoot, 'package.json')]
  for (const baseDir of ['apps', 'packages', path.join('external', 'official-modules', 'packages')]) {
    const fullBaseDir = path.join(repoRoot, baseDir)
    if (!fs.existsSync(fullBaseDir)) continue
    for (const entry of fs.readdirSync(fullBaseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const manifestPath = path.join(fullBaseDir, entry.name, 'package.json')
      if (fs.existsSync(manifestPath)) manifestPaths.push(manifestPath)
    }
  }
  return manifestPaths
}

test('audit-ci allowlist covers the docs-only html-minifier-terser advisories with full justification', () => {
  const allowlist = loadAllowlist(ALLOWLIST_PATH)
  for (const ghsaId of ALLOWLISTED_GHSAS) {
    const entry = allowlist.get(ghsaId)
    assert.ok(entry, `expected ${ghsaId} in scripts/audit-ci-allowlist.json`)
    assert.equal(entry.package, TARGET_PACKAGE)
    assert.equal(typeof entry.reason, 'string')
    assert.match(entry.reason, /apps\/docs/i, `${ghsaId} reason should document apps/docs build-only scope`)
    assert.match(entry.reason, /re-check/i, `${ghsaId} reason should document a re-check trigger`)
    assert.match(entry.addedAt ?? '', /^\d{4}-\d{2}-\d{2}$/, `${ghsaId} addedAt should be an ISO date`)
  }

  const flagged = [
    {
      name: TARGET_PACKAGE,
      severity: 'high',
      range: '<=8.0.0',
      title: 'Quadratic processing time DoS',
      url: 'https://github.com/advisories/GHSA-8hjf-fpv2-qp3w',
    },
    {
      name: TARGET_PACKAGE,
      severity: 'high',
      range: '<=8.0.0',
      title: 'Template injection via decoded delimiters',
      url: 'https://github.com/advisories/GHSA-fqqw-8w82-9whr',
    },
    {
      name: TARGET_PACKAGE,
      severity: 'high',
      range: '<=8.0.0',
      title: 'Hypothetical unallowlisted advisory',
      url: 'https://github.com/advisories/GHSA-0000-0000-0000',
    },
  ]

  const { blocking, suppressed } = partitionAllowlisted(flagged, allowlist)
  assert.deepEqual(
    suppressed.map((advisory) => advisory.ghsaId).sort(),
    ALLOWLISTED_GHSAS,
  )
  assert.deepEqual(
    blocking.map((advisory) => advisory.url),
    ['https://github.com/advisories/GHSA-0000-0000-0000'],
  )
})

test('yarn.lock reaches html-minifier-terser exclusively from apps/docs via Docusaurus build tooling', () => {
  const lockContent = fs.readFileSync(LOCKFILE_PATH, 'utf8')
  const reachability = tracePackageReachability(lockContent, TARGET_PACKAGE)

  assert.ok(
    reachability.targetVersions.length > 0,
    'html-minifier-terser is no longer in yarn.lock — remove GHSA-8hjf-fpv2-qp3w and GHSA-fqqw-8w82-9whr from scripts/audit-ci-allowlist.json',
  )
  assert.deepEqual(
    reachability.nonWorkspaceRoots,
    [],
    `unexpected orphaned lockfile roots reaching ${TARGET_PACKAGE}: ${reachability.nonWorkspaceRoots.join(', ')}`,
  )
  assert.deepEqual(
    reachability.workspaceRoots,
    [DOCS_WORKSPACE_RESOLUTION],
    `${TARGET_PACKAGE} must ONLY be reachable from ${DOCS_WORKSPACE_RESOLUTION}, found: ${reachability.workspaceRoots.join(', ')}`,
  )
  assert.deepEqual(
    reachability.visitedWorkspaces,
    [DOCS_WORKSPACE_RESOLUTION],
    `unexpected workspaces on reachability paths to ${TARGET_PACKAGE}: ${reachability.visitedWorkspaces.join(', ')}`,
  )
  for (const importer of reachability.directImporters) {
    assert.ok(
      ALLOWED_DIRECT_IMPORTERS.has(importer),
      `unexpected direct importer of ${TARGET_PACKAGE}: ${importer}`,
    )
  }
})

test('no workspace package.json outside apps/docs directly declares html-minifier-terser or Docusaurus tooling', () => {
  const forbiddenDirectDeps = new Set([TARGET_PACKAGE, 'html-webpack-plugin'])
  const violations = []

  for (const manifestPath of listWorkspacePackageJsonPaths(REPO_ROOT)) {
    const relativePath = path.relative(REPO_ROOT, manifestPath)
    if (relativePath === path.join('apps', 'docs', 'package.json')) continue

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const deps = manifest[section]
      if (!deps || typeof deps !== 'object') continue
      for (const [depName, depSpec] of Object.entries(deps)) {
        const spec = typeof depSpec === 'string' ? depSpec : ''
        if (
          forbiddenDirectDeps.has(depName)
          || depName.startsWith('@docusaurus/')
          || spec.includes(`npm:${TARGET_PACKAGE}@`)
          || spec.includes('npm:html-webpack-plugin@')
          || spec.includes('npm:@docusaurus/')
        ) {
          violations.push(`${relativePath} (${section}): ${depName}@${spec}`)
        }
      }
    }
  }

  assert.deepEqual(violations, [])
})

test('reachability guard detects runtime workspace, multi-descriptor, alias, and workspace-to-workspace paths', () => {
  const syntheticLockfile = [
    '__metadata:',
    '  version: 8',
    '',
    '"open-mercato-docs@workspace:apps/docs":',
    '  version: 0.0.0-use.local',
    '  resolution: "open-mercato-docs@workspace:apps/docs"',
    '  dependencies:',
    '    "@docusaurus/core": "npm:^3.10.2"',
    '',
    '"@open-mercato/app@workspace:apps/mercato":',
    '  version: 0.0.0-use.local',
    '  resolution: "@open-mercato/app@workspace:apps/mercato"',
    '  dependencies:',
    '    "@open-mercato/core": "workspace:*"',
    '',
    '"@open-mercato/core@workspace:packages/core":',
    '  version: 0.0.0-use.local',
    '  resolution: "@open-mercato/core@workspace:packages/core"',
    '  dependencies:',
    '    minifier-alias: "npm:html-minifier-terser@^7.2.0"',
    '',
    '"@docusaurus/core@npm:3.10.2, @docusaurus/core@npm:^3.10.2":',
    '  version: 3.10.2',
    '  resolution: "@docusaurus/core@npm:3.10.2"',
    '  dependencies:',
    '    "@docusaurus/bundler": "npm:3.10.2"',
    '',
    '"@docusaurus/bundler@npm:3.10.2":',
    '  version: 3.10.2',
    '  resolution: "@docusaurus/bundler@npm:3.10.2"',
    '  dependencies:',
    '    html-minifier-terser: "npm:^7.2.0"',
    '',
    '"html-minifier-terser@npm:^7.2.0, minifier-alias@npm:html-minifier-terser@^7.2.0":',
    '  version: 7.2.0',
    '  resolution: "html-minifier-terser@npm:7.2.0"',
    '',
  ].join('\n')

  const reachability = tracePackageReachability(syntheticLockfile, TARGET_PACKAGE)
  assert.deepEqual(reachability.nonWorkspaceRoots, [])
  assert.deepEqual(reachability.workspaceRoots, [
    '@open-mercato/app@workspace:apps/mercato',
    'open-mercato-docs@workspace:apps/docs',
  ])
  assert.deepEqual(reachability.visitedWorkspaces, [
    '@open-mercato/app@workspace:apps/mercato',
    '@open-mercato/core@workspace:packages/core',
    'open-mercato-docs@workspace:apps/docs',
  ])
  assert.deepEqual(reachability.directImporters, ['@docusaurus/bundler', '@open-mercato/core'])
})
