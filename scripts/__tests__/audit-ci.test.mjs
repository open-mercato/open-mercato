import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import zlib from 'node:zlib'

import {
  ALLOWLIST_PATH,
  ENDPOINT,
  EXTRA_ADVISORY_REPOS,
  GITHUB_API_BASE,
  collectFlaggedAdvisories,
  collectRepoFlaggedAdvisories,
  compareSemver,
  decodeAdvisoryResponse,
  extractGhsaId,
  fetchAdvisories,
  fetchRepoAdvisories,
  loadAllowlist,
  main,
  matchesVersionRange,
  mergeAdvisories,
  normalizeGitHubSeverity,
  parseArgs,
  parseSemver,
  partitionAllowlisted,
  partitionByBaseline,
  readLockPackages,
  sanitizeDisplayText,
} from '../audit-ci.mjs'

test('parses npm and patched packages from a Yarn lockfile', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-'))
  const lockPath = path.join(directory, 'yarn.lock')
  try {
    fs.writeFileSync(lockPath, [
      '__metadata:',
      '  version: 8',
      '',
      '"@scope/pkg@npm:^1.0.0":',
      '  version: 1.2.3',
      '  resolution: "@scope/pkg@npm:1.2.3"',
      '',
      '"plain@patch:plain@npm%3A2.0.0#optional!builtin<compat/plain>":',
      '  version: 2.0.0',
      '  resolution: "plain@patch:plain@npm%3A2.0.0#optional!builtin<compat/plain>::version=2.0.0&hash=abc"',
      '',
      '"local@workspace:packages/local":',
      '  version: 0.0.0-use.local',
      '  resolution: "local@workspace:packages/local"',
      '',
    ].join('\n'))

    const packages = readLockPackages(lockPath)
    assert.deepEqual([...packages.get('@scope/pkg')], ['1.2.3'])
    assert.deepEqual([...packages.get('plain')], ['2.0.0'])
    assert.equal(packages.has('local'), false)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('accepts both severity argument forms and rejects unknown values', () => {
  assert.equal(parseArgs(['--severity=critical']).threshold, 'critical')
  assert.equal(parseArgs(['--severity', 'moderate']).threshold, 'moderate')
  assert.throws(() => parseArgs(['--severity=urgent']), /unknown --severity/)
  assert.equal(parseArgs(['--severity=moderate']).reportThreshold, 'moderate')
  assert.equal(parseArgs(['--report-severity=low']).reportThreshold, 'low')
  assert.throws(() => parseArgs(['--report-severity=critical']), /must be at or below high/)
})

test('decodes gzip advisory responses and fails closed on malformed shapes', () => {
  const payload = {
    lodash: [{ severity: 'high', title: 'prototype pollution', vulnerable_versions: '<4.17.21', url: 'https://example.test/advisory' }],
  }
  const decoded = decodeAdvisoryResponse(zlib.gzipSync(Buffer.from(JSON.stringify(payload))))
  assert.deepEqual(decoded, payload)
  assert.throws(() => decodeAdvisoryResponse(Buffer.from('[]')), /must be an object/)
  assert.throws(() => decodeAdvisoryResponse(Buffer.from('{"lodash":{"severity":"high"}}')), /must be an array/)
  assert.throws(() => decodeAdvisoryResponse(Buffer.from('{"lodash":[{"severity":"urgent"}]}')), /invalid severity/)
})

test('retries transient failures and sends a bounded request signal', async () => {
  let attempts = 0
  const result = await fetchAdvisories({ lodash: ['4.17.20'] }, {
    retryDelayMs: 0,
    timeoutMs: 50,
    fetchImpl: async (_url, init) => {
      attempts += 1
      assert.ok(init.signal instanceof AbortSignal)
      if (attempts < 3) throw new Error('temporary registry failure')
      const body = Buffer.from('{"lodash":[]}')
      return { ok: true, status: 200, arrayBuffer: async () => body }
    },
  })
  assert.equal(attempts, 3)
  assert.deepEqual(result, { lodash: [] })
})

test('flags only advisories at or above the configured threshold', () => {
  const advisories = {
    alpha: [{ severity: 'moderate', title: 'A' }],
    beta: [{ severity: 'critical', title: 'B' }],
    gamma: [{ severity: 'high', title: 'C' }],
  }
  assert.deepEqual(
    collectFlaggedAdvisories(advisories, 'high').map(({ name, severity }) => [name, severity]),
    [['beta', 'critical'], ['gamma', 'high']],
  )
})

test('audit advisory retries abort stalled registry responses before failing closed', async () => {
  let attempts = 0
  const stalledFetch = (_url, options) => {
    attempts += 1
    return new Promise((_resolve, reject) => {
      const fallback = setTimeout(() => reject(new Error('audit request did not abort')), 1_000)
      options.signal.addEventListener('abort', () => {
        clearTimeout(fallback)
        reject(options.signal.reason)
      }, { once: true })
    })
  }

  await assert.rejects(
    fetchAdvisories(
      { example: ['1.0.0'] },
      { fetchImpl: stalledFetch, retryDelayMs: 0, timeoutMs: 10 },
    ),
    (error) => error?.name === 'TimeoutError',
  )
  assert.equal(attempts, 3)
})

test('extracts a GHSA id from an advisory url regardless of case', () => {
  assert.equal(extractGhsaId('https://github.com/advisories/GHSA-w3rx-r6r6-pgpr'), 'GHSA-W3RX-R6R6-PGPR')
  assert.equal(extractGhsaId('https://github.com/advisories/ghsa-5p2g-fcmc-qvqq'), 'GHSA-5P2G-FCMC-QVQQ')
  assert.equal(extractGhsaId('https://example.test/not-a-ghsa-link'), null)
  assert.equal(extractGhsaId(undefined), null)
})

test('the shipped allowlist parses and covers the documented image-size exceptions', () => {
  const allowlist = loadAllowlist(ALLOWLIST_PATH)
  assert.equal(allowlist.get('GHSA-W3RX-R6R6-PGPR')?.package, 'image-size')
  assert.equal(allowlist.get('GHSA-5P2G-FCMC-QVQQ')?.package, 'image-size')
})

test('loadAllowlist returns an empty map when the file is missing', () => {
  const missingPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-')), 'missing.json')
  assert.deepEqual(loadAllowlist(missingPath), new Map())
})

test('loadAllowlist fails closed on a malformed allowlist file', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-'))
  const allowlistPath = path.join(directory, 'audit-ci-allowlist.json')
  try {
    fs.writeFileSync(allowlistPath, JSON.stringify({ version: 1 }))
    assert.throws(() => loadAllowlist(allowlistPath), /must contain an "advisories" object/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('partitionAllowlisted suppresses only advisories matched by GHSA id', () => {
  const flagged = [
    { name: 'image-size', severity: 'high', range: '<=2.0.2', title: 'ICNS DoS', url: 'https://github.com/advisories/GHSA-w3rx-r6r6-pgpr' },
    { name: 'lodash', severity: 'high', range: '<4.17.21', title: 'prototype pollution', url: 'https://github.com/advisories/GHSA-unrelated-0000-0000' },
  ]
  const allowlist = new Map([['GHSA-W3RX-R6R6-PGPR', { package: 'image-size', reason: 'archived, unpatched, build-time only' }]])
  const { blocking, suppressed } = partitionAllowlisted(flagged, allowlist)
  assert.deepEqual(blocking.map((advisory) => advisory.name), ['lodash'])
  assert.deepEqual(suppressed.map((advisory) => advisory.name), ['image-size'])
  assert.equal(suppressed[0].reason, 'archived, unpatched, build-time only')
})

test('parses the baseline lockfile without mistaking it for the audited lockfile', () => {
  assert.equal(parseArgs(['--severity', 'high']).baselinePath, null)
  const separate = parseArgs(['--severity', 'high', '--baseline', '/tmp/base/yarn.lock'])
  assert.equal(separate.baselinePath, path.resolve('/tmp/base/yarn.lock'))
  assert.equal(separate.lockPath, path.resolve('yarn.lock'))
  const inline = parseArgs(['--baseline=/tmp/base/yarn.lock', 'other/yarn.lock'])
  assert.equal(inline.baselinePath, path.resolve('/tmp/base/yarn.lock'))
  assert.equal(inline.lockPath, path.resolve('other/yarn.lock'))
  assert.throws(() => parseArgs(['--baseline']), /--baseline requires a lockfile path/)
  assert.throws(() => parseArgs(['--baseline', '--severity', 'high']), /--baseline requires a lockfile path/)
})

test('partitionByBaseline treats an advisory as pre-existing only for the same package and GHSA id', () => {
  const braces = { name: 'braces', severity: 'high', range: '<=3.0.3', title: 'stack exhaustion', url: 'https://github.com/advisories/GHSA-vfj7-8cjw-p6xm' }
  const forge = { name: 'node-forge', severity: 'high', range: '<=1.4.0', title: 'signature bypass', url: 'https://github.com/advisories/GHSA-86w9-cpqp-85rv' }
  const forgeOtherPackage = { ...forge, name: 'forge-fork' }
  const { introduced, preexisting } = partitionByBaseline(
    [braces, forge, forgeOtherPackage],
    [{ ...braces, range: '<=3.0.2' }, { ...forge, url: forge.url.toLowerCase() }],
  )
  assert.deepEqual(preexisting.map((advisory) => advisory.name), ['braces', 'node-forge'])
  assert.deepEqual(introduced.map((advisory) => advisory.name), ['forge-fork'])
})

function writeLock(directory, name, packages) {
  const lockPath = path.join(directory, name, 'yarn.lock')
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const blocks = Object.entries(packages).map(([pkg, version]) => [
    `"${pkg}@npm:^${version}":`,
    `  version: ${version}`,
    `  resolution: "${pkg}@npm:${version}"`,
  ].join('\n'))
  fs.writeFileSync(lockPath, ['__metadata:', '  version: 8', '', ...blocks, ''].join('\n'))
  return lockPath
}

function advisoryFetch(vulnerable) {
  return async (_endpoint, init) => {
    const requested = JSON.parse(init.body)
    const body = {}
    for (const [pkg, versions] of Object.entries(requested)) {
      const advisory = vulnerable[pkg]
      if (advisory && versions.some((version) => advisory.versions.includes(version))) {
        body[pkg] = [{ severity: advisory.severity ?? 'high', title: `${pkg} issue`, vulnerable_versions: advisory.range, url: advisory.url }]
      }
    }
    return { ok: true, arrayBuffer: async () => Buffer.from(JSON.stringify(body)) }
  }
}

async function runMain(argv, fetchImpl, allowlistPath) {
  const output = []
  const original = { log: console.log, error: console.error }
  console.log = (line) => output.push(line)
  console.error = (line) => output.push(line)
  try {
    const exitCode = await main(argv, { fetchImpl, allowlistPath })
    return { exitCode, output: output.join('\n') }
  } finally {
    console.log = original.log
    console.error = original.error
  }
}

test('main with a baseline fails only on advisories the change introduces', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-baseline-'))
  try {
    const allowlistPath = path.join(directory, 'allowlist.json')
    fs.writeFileSync(allowlistPath, JSON.stringify({ advisories: {} }))
    const vulnerable = {
      braces: { versions: ['3.0.3'], range: '<=3.0.3', url: 'https://github.com/advisories/GHSA-vfj7-8cjw-p6xm' },
      'node-forge': { versions: ['1.4.0'], range: '<=1.4.0', url: 'https://github.com/advisories/GHSA-86w9-cpqp-85rv' },
    }
    const baseLock = writeLock(directory, 'base', { braces: '3.0.3', 'cross-env': '10.1.0' })
    const cleanChange = writeLock(directory, 'clean', { braces: '3.0.3', 'cross-env': '10.1.0', 'left-pad': '1.3.0' })
    const vulnerableChange = writeLock(directory, 'vulnerable', { braces: '3.0.3', 'node-forge': '1.4.0' })
    const fetchImpl = advisoryFetch(vulnerable)

    const strict = await runMain([cleanChange], fetchImpl, allowlistPath)
    assert.equal(strict.exitCode, 1)

    const clean = await runMain([cleanChange, '--baseline', baseLock], fetchImpl, allowlistPath)
    assert.equal(clean.exitCode, 0)
    assert.match(clean.output, /1 advisory\(ies\) already present in the baseline/)
    assert.match(clean.output, /no new advisories/)

    const introduced = await runMain([vulnerableChange, '--baseline', baseLock], fetchImpl, allowlistPath)
    assert.equal(introduced.exitCode, 1)
    assert.match(introduced.output, /1 new advisory\(ies\) at or above high/)
    assert.match(introduced.output, /node-forge/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('main fails closed when the baseline advisories cannot be retrieved', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-baseline-'))
  try {
    const allowlistPath = path.join(directory, 'allowlist.json')
    fs.writeFileSync(allowlistPath, JSON.stringify({ advisories: {} }))
    const changeLock = writeLock(directory, 'change', { 'left-pad': '1.3.0' })
    const baseLock = writeLock(directory, 'base', { 'right-pad': '1.0.0' })
    const healthy = advisoryFetch({})
    const fetchImpl = async (endpoint, init) => {
      if (JSON.parse(init.body)['right-pad']) return { ok: false, status: 503 }
      return healthy(endpoint, init)
    }
    const result = await runMain([changeLock, '--baseline', baseLock], fetchImpl, allowlistPath)
    assert.equal(result.exitCode, 2)
    assert.match(result.output, /could not retrieve advisories for .*base/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('reports below-threshold advisories without weakening the high-severity gate', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-report-'))
  try {
    const allowlistPath = path.join(directory, 'allowlist.json')
    fs.writeFileSync(allowlistPath, JSON.stringify({ advisories: {} }))
    const advisory = { versions: ['1.0.0'], range: '<2.0.0', url: 'https://example.test/advisory' }
    const reportOnlyLock = writeLock(directory, 'report', { 'low-package': '1.0.0' })
    const blockingLock = writeLock(directory, 'blocking', { 'low-package': '1.0.0', 'high-package': '1.0.0' })
    const fetchImpl = advisoryFetch({ 'low-package': { ...advisory, severity: 'low' }, 'high-package': advisory })
    const reportOnly = await runMain([reportOnlyLock, '--report-severity=low'], fetchImpl, allowlistPath)
    assert.equal(reportOnly.exitCode, 0)
    assert.match(reportOnly.output, /1 advisory\(ies\) below the high failure threshold/)
    assert.match(reportOnly.output, /\[low\] low-package/)
    const blocking = await runMain([blockingLock, '--report-severity=low'], fetchImpl, allowlistPath)
    assert.equal(blocking.exitCode, 1)
    assert.match(blocking.output, /1 advisory\(ies\) at or above high:\n {2}\[high\] high-package/)
    const defaultGate = await runMain([reportOnlyLock], fetchImpl, allowlistPath)
    assert.doesNotMatch(defaultGate.output, /low-package/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('the change-triggered audit job passes a baseline lockfile to the gate', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..')
  const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.match(workflow, /node scripts\/audit-ci\.mjs --severity high \$\{\{ steps\.audit-baseline\.outputs\.args \}\}/)
  const scheduled = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'audit.yml'), 'utf8')
  assert.doesNotMatch(scheduled, /node scripts\/audit-ci\.mjs[^\n]*--baseline/)
})

test('the scheduled audit scans both maintenance branches and retains the high threshold', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..')
  const scheduled = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'audit.yml'), 'utf8')
  assert.match(scheduled, /branch:\n\s+- main\n\s+- release\/v0\.10\.x\n\s+- release\/v0\.9\.x/)
  assert.match(scheduled, /node scripts\/audit-ci\.mjs --severity high --report-severity=low --include-repo-advisories audited-branch\/yarn\.lock/)
  assert.match(scheduled, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/)
  assert.match(scheduled, /> audit-report\.log 2> audit-blockers\.log/)
  assert.match(scheduled, /report = fs\.readFileSync\('audit-blockers\.log', 'utf8'\)/)
  const ciWorkflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.doesNotMatch(ciWorkflow, /--include-repo-advisories/)
})

test('the change-triggered audit job has a hard workflow timeout', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..', '..')
  const workflow = fs.readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8')
  assert.match(
    workflow,
    /^\s{2}audit:\n(?:^(?!\s{2}\S)[^\n]*\n)*?\s{4}timeout-minutes:\s+15$/m,
  )
})

test('parses --include-repo-advisories flag and exposes vercel/next.js in EXTRA_ADVISORY_REPOS (#14971)', () => {
  assert.equal(parseArgs(['--severity', 'high']).includeRepoAdvisories, false)
  assert.equal(parseArgs(['--severity', 'high', '--include-repo-advisories']).includeRepoAdvisories, true)
  const nextSource = EXTRA_ADVISORY_REPOS.find((entry) => entry.repo === 'vercel/next.js')
  assert.ok(nextSource)
  assert.deepEqual([...nextSource.packages], ['next'])
})

test('evaluates SemVer comparisons and GitHub advisory version ranges accurately', () => {
  assert.deepEqual(parseSemver('16.4.5'), { major: 16, minor: 4, patch: 5, prerelease: [] })
  assert.equal(parseSemver('not-a-version'), null)
  assert.equal(compareSemver('16.4.5', '16.5.1'), -1)
  assert.equal(compareSemver('16.5.2-canary.1', '16.5.2'), -1)
  assert.equal(compareSemver('16.5.2-canary.2', '16.5.2-canary.10'), -1)

  assert.equal(matchesVersionRange('16.4.5', '>= 16.0.0, <= 16.5.1'), true)
  assert.equal(matchesVersionRange('16.5.1', '>= 16.0.0, <= 16.5.1'), true)
  assert.equal(matchesVersionRange('16.5.2', '>= 16.0.0, <= 16.5.1'), false)
  assert.equal(matchesVersionRange('15.5.30', '>= 16.0.0, <= 16.5.1'), false)
  assert.equal(matchesVersionRange('16.4.5', '= 16.4.5'), true)
  assert.equal(matchesVersionRange('16.4.5', '< 16.5.0 || >= 17.0.0, < 17.1.0'), true)
  assert.equal(matchesVersionRange('16.4.5', '>=13.5.1', '13.5.7'), false)
  assert.equal(matchesVersionRange('13.5.6', '>=13.5.1', '13.5.7'), true)
  assert.equal(matchesVersionRange('16.4.5', '>=10.0.0', '15.5.14, 16.1.7'), false)
  assert.equal(matchesVersionRange('16.0.5', '>=10.0.0', '15.5.14, 16.1.7'), true)
  assert.equal(matchesVersionRange('15.5.15', '>=10.0.0', '15.5.14, 16.1.7'), false)
  assert.equal(matchesVersionRange('15.5.13', '>=10.0.0', '15.5.14, 16.1.7'), true)
  assert.equal(matchesVersionRange('16.4.5', '>= 16.0.0', '16.3.?'), true)
  assert.equal(matchesVersionRange('16.4.5', ''), false)
  assert.equal(matchesVersionRange('16.4.5', 'invalid-range'), false)

  assert.equal(normalizeGitHubSeverity('medium'), 'moderate')
  assert.equal(normalizeGitHubSeverity('HIGH'), 'high')
  assert.equal(normalizeGitHubSeverity('unknown'), null)
})

test('main with --include-repo-advisories flags vercel/next.js advisories missing from npm feed and marks source (#14971)', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-repo-'))
  try {
    const allowlistPath = path.join(directory, 'allowlist.json')
    fs.writeFileSync(allowlistPath, JSON.stringify({ advisories: {} }))
    const lockPath = writeLock(directory, 'next', { next: '16.4.5', react: '19.1.0' })

    const githubAdvisories = [
      {
        ghsa_id: 'GHSA-7v27-pfr2-q832',
        state: 'published',
        severity: 'high',
        summary: 'Denial of service in self-hosted Next.js image optimization',
        html_url: 'https://github.com/vercel/next.js/security/advisories/GHSA-7v27-pfr2-q832',
        vulnerabilities: [
          { package: { ecosystem: 'npm', name: 'next' }, vulnerable_version_range: '>= 16.0.0, <= 16.5.1' },
        ],
      },
      {
        ghsa_id: 'GHSA-ccxq-p9j9-rxm5',
        state: 'published',
        severity: 'medium',
        summary: 'Turbopack font fetching trusts compromised certificate authorities',
        html_url: 'https://github.com/vercel/next.js/security/advisories/GHSA-ccxq-p9j9-rxm5',
        vulnerabilities: [
          { package: { ecosystem: 'npm', name: 'next' }, vulnerable_version_range: '>= 16.0.0, <= 16.5.1' },
        ],
      },
      {
        ghsa_id: 'GHSA-aaaa-bbbb-cccc',
        state: 'published',
        severity: 'critical',
        summary: 'Old Next.js 14 only advisory',
        html_url: 'https://github.com/vercel/next.js/security/advisories/GHSA-aaaa-bbbb-cccc',
        vulnerabilities: [
          { package: { ecosystem: 'npm', name: 'next' }, vulnerable_version_range: '>= 14.0.0, < 14.2.0' },
        ],
      },
      {
        ghsa_id: 'GHSA-dddd-eeee-ffff',
        state: 'withdrawn',
        severity: 'critical',
        summary: 'Withdrawn advisory must be ignored',
        html_url: 'https://github.com/vercel/next.js/security/advisories/GHSA-dddd-eeee-ffff',
        vulnerabilities: [
          { package: { ecosystem: 'npm', name: 'next' }, vulnerable_version_range: '>= 16.0.0, <= 16.5.1' },
        ],
      },
    ]

    let githubCalls = 0
    const fetchImpl = async (url, init) => {
      if (String(url) === ENDPOINT) {
        return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('{}') }
      }
      const parsedUrl = new URL(String(url))
      if (parsedUrl.origin === GITHUB_API_BASE && parsedUrl.pathname === '/repos/vercel/next.js/security-advisories') {
        githubCalls += 1
        assert.equal(init.method, 'GET')
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          arrayBuffer: async () => Buffer.from(JSON.stringify(githubAdvisories)),
        }
      }
      throw new Error(`unexpected URL: ${url}`)
    }

    // Default mode (PR CI) does NOT query GitHub repository advisories
    const prRun = await runMain([lockPath, '--severity=high'], fetchImpl, allowlistPath)
    assert.equal(prRun.exitCode, 0)
    assert.equal(githubCalls, 0)

    // Daily scheduled mode (--include-repo-advisories) catches the Next.js high + medium advisories
    const scheduledRun = await runMain(
      [lockPath, '--severity=high', '--report-severity=low', '--include-repo-advisories'],
      fetchImpl,
      allowlistPath,
    )
    assert.equal(scheduledRun.exitCode, 1)
    assert.equal(githubCalls, 1)
    assert.match(scheduledRun.output, /repo-advisories=on/)
    assert.match(scheduledRun.output, /\[high\] next >= 16\.0\.0, <= 16\.5\.1 — Denial of service .* \[source: github-repo:vercel\/next\.js\]/)
    assert.match(scheduledRun.output, /\[moderate\] next >= 16\.0\.0, <= 16\.5\.1 — Turbopack font fetching .* \[source: github-repo:vercel\/next\.js\]/)
    assert.doesNotMatch(scheduledRun.output, /GHSA-aaaa-bbbb-cccc/)
    assert.doesNotMatch(scheduledRun.output, /GHSA-dddd-eeee-ffff/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('deduplicates repo advisories already present in the npm feed and supports allowlist suppression (#14971)', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-dedupe-'))
  try {
    const allowlistPath = path.join(directory, 'allowlist.json')
    fs.writeFileSync(allowlistPath, JSON.stringify({
      advisories: {
        'GHSA-8887-pcm3-cj28': { package: 'next', reason: 'tracked exception' },
      },
    }))
    const lockPath = writeLock(directory, 'next', { next: '16.4.5' })

    const npmPayload = {
      next: [{
        severity: 'high',
        title: 'npm feed title for 7v27',
        vulnerable_versions: '>=16.0.0 <=16.5.1',
        url: 'https://github.com/advisories/GHSA-7v27-pfr2-q832',
      }],
    }
    const repoPayload = [
      {
        ghsa_id: 'GHSA-7v27-pfr2-q832',
        state: 'published',
        severity: 'high',
        summary: 'duplicate from github repo',
        html_url: 'https://github.com/vercel/next.js/security/advisories/GHSA-7v27-pfr2-q832',
        vulnerabilities: [
          { package: { ecosystem: 'npm', name: 'next' }, vulnerable_version_range: '>= 16.0.0, <= 16.5.1' },
        ],
      },
      {
        ghsa_id: 'GHSA-8887-pcm3-cj28',
        state: 'published',
        severity: 'high',
        summary: 'allowlisted repo advisory',
        html_url: 'https://github.com/vercel/next.js/security/advisories/GHSA-8887-pcm3-cj28',
        vulnerabilities: [
          { package: { ecosystem: 'npm', name: 'next' }, vulnerable_version_range: '>= 16.0.0, <= 16.5.1' },
        ],
      },
    ]

    const fetchImpl = async (url) => {
      if (String(url) === ENDPOINT) {
        return { ok: true, status: 200, arrayBuffer: async () => Buffer.from(JSON.stringify(npmPayload)) }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => Buffer.from(JSON.stringify(repoPayload)),
      }
    }

    const result = await runMain([lockPath, '--include-repo-advisories'], fetchImpl, allowlistPath)
    assert.equal(result.exitCode, 1)
    assert.match(result.output, /1 advisory\(ies\) at or above high:/)
    assert.match(result.output, /npm feed title for 7v27/)
    assert.doesNotMatch(result.output, /duplicate from github repo/)
    assert.match(result.output, /1 advisory\(ies\) allowlisted:/)
    assert.match(result.output, /GHSA-8887-PCM3-CJ28: tracked exception \[source: github-repo:vercel\/next\.js\]/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('fails closed on GitHub repo advisory fetch failure, supports pagination, and blocks cross-origin Link headers', async () => {
  // Pagination follows same-origin Link rel="next"
  let pageCalls = 0
  const paged = await fetchRepoAdvisories('vercel/next.js', {
    retryDelayMs: 0,
    fetchImpl: async (url) => {
      pageCalls += 1
      if (pageCalls === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            link: '<https://api.github.com/repos/vercel/next.js/security-advisories?per_page=100&page=2>; rel="next"',
          }),
          arrayBuffer: async () => Buffer.from(JSON.stringify([{ ghsa_id: 'GHSA-1111-1111-1111' }])),
        }
      }
      assert.match(String(url), /page=2/)
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => Buffer.from(JSON.stringify([{ ghsa_id: 'GHSA-2222-2222-2222' }])),
      }
    },
  })
  assert.equal(pageCalls, 2)
  assert.equal(paged.length, 2)

  // Cross-origin pagination link is rejected
  await assert.rejects(
    fetchRepoAdvisories('vercel/next.js', {
      retryDelayMs: 0,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ link: '<https://evil.example/advisories?page=2>; rel="next"' }),
        arrayBuffer: async () => Buffer.from('[]'),
      }),
    }),
    /refusing cross-origin pagination link/,
  )

  // Skips repo query when none of its configured packages exist in the lockfile
  let skippedCalls = 0
  const none = await collectRepoFlaggedAdvisories(
    new Map([['lodash', new Set(['4.17.21'])]]),
    'low',
    {
      fetchImpl: async () => {
        skippedCalls += 1
        return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => Buffer.from('[]') }
      },
    },
  )
  assert.deepEqual(none, [])
  assert.equal(skippedCalls, 0)

  // main() fails closed (exit 2) when GitHub API returns 503
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-repo-fail-'))
  try {
    const allowlistPath = path.join(directory, 'allowlist.json')
    fs.writeFileSync(allowlistPath, JSON.stringify({ advisories: {} }))
    const lockPath = writeLock(directory, 'next', { next: '16.4.5' })
    const exitCode = await main([lockPath, '--include-repo-advisories'], {
      allowlistPath,
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        if (String(url) === ENDPOINT) {
          return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('{}') }
        }
        return { ok: false, status: 503, headers: new Headers(), arrayBuffer: async () => Buffer.from('') }
      },
    })
    assert.equal(exitCode, 2)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('mergeAdvisories deduplicates by package + GHSA id case-insensitively and preserves severity order', () => {
  const merged = mergeAdvisories(
    [{ name: 'next', severity: 'high', range: '<16.5.2', title: 'npm', url: 'https://github.com/advisories/ghsa-7v27-pfr2-q832' }],
    [
      { name: 'next', severity: 'high', range: '<= 16.5.1', title: 'repo-dup', url: 'https://github.com/vercel/next.js/security/advisories/GHSA-7v27-pfr2-q832', source: 'github-repo:vercel/next.js' },
      { name: 'next', severity: 'critical', range: '<= 16.5.1', title: 'repo-crit', url: 'https://github.com/vercel/next.js/security/advisories/GHSA-9999-8888-7777', source: 'github-repo:vercel/next.js' },
    ],
  )
  assert.deepEqual(merged.map((item) => item.title), ['repo-crit', 'npm'])
})

test('mergeAdvisories upgrades to higher upstream severity when npm feed lags behind (#14971)', async () => {
  const upgraded = mergeAdvisories(
    [{ name: 'next', severity: 'moderate', range: '<16.5.2', title: 'stale-npm', url: 'https://github.com/advisories/GHSA-7v27-pfr2-q832' }],
    [{ name: 'next', severity: 'high', range: '>= 16.0.0, <= 16.5.1', title: 'upgraded-repo', ghsaId: 'GHSA-7V27-PFR2-Q832', url: 'https://github.com/vercel/next.js/security/advisories/GHSA-7v27-pfr2-q832', source: 'github-repo:vercel/next.js' }],
  )
  assert.equal(upgraded.length, 1)
  assert.equal(upgraded[0].severity, 'high')
  assert.equal(upgraded[0].title, 'upgraded-repo')

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-upgrade-'))
  try {
    const allowlistPath = path.join(directory, 'allowlist.json')
    fs.writeFileSync(allowlistPath, JSON.stringify({ advisories: {} }))
    const lockPath = writeLock(directory, 'next', { next: '16.4.5' })
    const fetchImpl = async (url) => {
      if (String(url) === ENDPOINT) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => Buffer.from(JSON.stringify({
            next: [{ severity: 'moderate', title: 'stale npm moderate', vulnerable_versions: '<16.5.2', url: 'https://github.com/advisories/GHSA-7v27-pfr2-q832' }],
          })),
        }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => Buffer.from(JSON.stringify([{
          ghsa_id: 'GHSA-7v27-pfr2-q832',
          state: 'published',
          severity: 'high',
          summary: 'upgraded high in repo',
          html_url: 'https://github.com/vercel/next.js/security/advisories/GHSA-7v27-pfr2-q832',
          vulnerabilities: [{ package: { ecosystem: 'npm', name: 'next' }, vulnerable_version_range: '>= 16.0.0, <= 16.5.1' }],
        }])),
      }
    }
    const result = await runMain([lockPath, '--severity=high', '--report-severity=low', '--include-repo-advisories'], fetchImpl, allowlistPath)
    assert.equal(result.exitCode, 1)
    assert.match(result.output, /\[high\] next .* upgraded high in repo .* \[source: github-repo:vercel\/next\.js\]/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('handles space-separated ranges, wildcards, hyphen ranges, partial versions, multi-minor patches, and BigInt prereleases', () => {
  // Space-separated comparators, wildcard, hyphen range, partial versions
  assert.equal(matchesVersionRange('16.4.5', '>=16.0.0 <=16.5.1'), true)
  assert.equal(matchesVersionRange('16.5.2', '>=16.0.0 <=16.5.1'), false)
  assert.equal(matchesVersionRange('16.4.5', '*'), true)
  assert.equal(matchesVersionRange('16.4.5', '16.0.0 - 16.5.1'), true)
  assert.equal(matchesVersionRange('16.5.2', '16.0.0 - 16.5.1'), false)
  assert.equal(matchesVersionRange('15.0.2-canary.1', '15.0.0-canary.0 - 15.0.4-canary.51'), true)
  assert.equal(matchesVersionRange('15.0.5', '15.0.0-canary.0 - 15.0.4-canary.51'), false)
  assert.equal(matchesVersionRange('16.4.5', '< 16.5'), true)
  assert.equal(matchesVersionRange('16.5.0', '< 16.5'), false)
  assert.equal(matchesVersionRange('16.5.9', '<= 16.5'), true)
  assert.equal(matchesVersionRange('16.6.0', '<= 16.5'), false)
  assert.equal(matchesVersionRange('10.2.3', '10.x'), true)
  assert.equal(matchesVersionRange('11.0.0', '10.x'), false)
  assert.equal(matchesVersionRange('14.2.20', '=>14.0 <14.2.25'), true)

  // Comma-separated multi-branch ranges and repeated lower bounds
  assert.equal(matchesVersionRange('15.5.14', '>=13.0.0 < 15.5.15, >= 16.0 < 16.2.3'), true)
  assert.equal(matchesVersionRange('16.1.0', '>=13.0.0 < 15.5.15, >= 16.0 < 16.2.3'), true)
  assert.equal(matchesVersionRange('16.2.3', '>=13.0.0 < 15.5.15, >= 16.0 < 16.2.3'), false)
  assert.equal(matchesVersionRange('15.2.0', '< 14.2.31, 15.0.0 - 15.4.4'), true)
  assert.equal(matchesVersionRange('15.4.5', '< 14.2.31, 15.0.0 - 15.4.4'), false)
  assert.equal(matchesVersionRange('15.1.10', '>= 13.3, >= 14, >=15, >=16', '14.2.35, 15.0.7, 15.1.11, 15.5.9, 16.0.10, 16.1.0-canary.19'), true)
  assert.equal(matchesVersionRange('15.1.11', '>= 13.3, >= 14, >=15, >=16', '14.2.35, 15.0.7, 15.1.11, 15.5.9, 16.0.10, 16.1.0-canary.19'), false)
  assert.equal(matchesVersionRange('14.2.30', '<= 14.2.30, >= 16.0.0'), true)
  assert.equal(matchesVersionRange('15.0.0', '<= 14.2.30, >= 16.0.0'), false)
  assert.equal(matchesVersionRange('16.0.0', '<= 14.2.30, >= 16.0.0'), true)
  assert.equal(matchesVersionRange('16.2.0', '<= 14.2.30, >= 16.0.0', '16.1.0'), false)
  assert.equal(matchesVersionRange('16.0.0', '>= 16.0.0, <= 16.0.0'), true)
  assert.equal(matchesVersionRange('16.0.1', '>= 16.0.0, <= 16.0.0'), false)
  assert.equal(matchesVersionRange('15.9.9', '< 16.0.0, > 16.0.0'), true)
  assert.equal(matchesVersionRange('16.0.0', '< 16.0.0, > 16.0.0'), false)
  assert.equal(matchesVersionRange('16.4.5', '>= 16.0.0, invalid-range'), false)

  // Multi-minor backports within one major (e.g. 15.1.11 and 15.2.8)
  assert.equal(matchesVersionRange('15.1.11', '>= 15.0.0', '15.1.11, 15.2.8'), false)
  assert.equal(matchesVersionRange('15.1.10', '>= 15.0.0', '15.1.11, 15.2.8'), true)
  assert.equal(matchesVersionRange('15.2.7', '>= 15.0.0', '15.1.11, 15.2.8'), true)
  assert.equal(matchesVersionRange('15.2.8', '>= 15.0.0', '15.1.11, 15.2.8'), false)
  assert.equal(matchesVersionRange('15.3.0', '>= 15.0.0', '15.1.11, 15.2.8'), false)

  // Antisymmetric BigInt prerelease comparison + reject empty dot segments
  assert.equal(compareSemver('1.0.0-01', '1.0.0-1'), 0)
  assert.equal(compareSemver('1.0.0-1', '1.0.0-01'), 0)
  assert.equal(compareSemver('1.0.0-20261231000000001', '1.0.0-20261231000000002'), -1)
  assert.equal(compareSemver('1.0.0-20261231000000002', '1.0.0-20261231000000001'), 1)
  assert.equal(parseSemver('1.0.0-canary..1'), null)
})

test('fetchRepoAdvisories enforces redirect:error, pathname/cycle/truncation/timeout/token guards', async () => {
  // Sends redirect: 'error' and state=published; includes explicit token
  let seenInit
  let seenUrl
  await fetchRepoAdvisories('vercel/next.js', {
    githubToken: 'test-token',
    retryDelayMs: 0,
    fetchImpl: async (url, init) => {
      seenUrl = String(url)
      seenInit = init
      return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => Buffer.from('[]') }
    },
  })
  assert.match(seenUrl, /\/repos\/vercel\/next\.js\/security-advisories\?state=published&per_page=100$/)
  assert.equal(seenInit.redirect, 'error')
  assert.equal(seenInit.headers.authorization, 'Bearer test-token')

  // Rejects invalid repo identifier (including dot segments)
  await assert.rejects(
    fetchRepoAdvisories('../evil', { fetchImpl: async () => { throw new Error('should not fetch') } }),
    /invalid GitHub repository identifier/,
  )
  await assert.rejects(
    fetchRepoAdvisories('vercel/..', { fetchImpl: async () => { throw new Error('should not fetch') } }),
    /invalid GitHub repository identifier/,
  )

  // Aborts stalled requests via bounded AbortSignal.timeout
  let stalledAttempts = 0
  await assert.rejects(
    fetchRepoAdvisories('vercel/next.js', {
      retryDelayMs: 0,
      timeoutMs: 10,
      fetchImpl: (_url, init) => {
        stalledAttempts += 1
        return new Promise((_resolve, reject) => {
          const fallback = setTimeout(() => reject(new Error('repo advisory request did not abort')), 1_000)
          init.signal.addEventListener('abort', () => {
            clearTimeout(fallback)
            reject(init.signal.reason)
          }, { once: true })
        })
      },
    }),
    (error) => error?.name === 'TimeoutError',
  )
  assert.equal(stalledAttempts, 3)

  // Rejects unexpected pagination pathname on same origin
  await assert.rejects(
    fetchRepoAdvisories('vercel/next.js', {
      retryDelayMs: 0,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ link: '<https://api.github.com/user/repos?page=2>; rel="next"' }),
        arrayBuffer: async () => Buffer.from('[]'),
      }),
    }),
    /refusing unexpected pagination pathname/,
  )

  // Rejects pagination cycle
  await assert.rejects(
    fetchRepoAdvisories('vercel/next.js', {
      retryDelayMs: 0,
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        headers: new Headers({ link: `<${url}>; rel="next"` }),
        arrayBuffer: async () => Buffer.from('[]'),
      }),
    }),
    /pagination cycle detected/,
  )

  // Fails closed when pagination exceeds maxPages instead of truncating silently
  await assert.rejects(
    fetchRepoAdvisories('vercel/next.js', {
      maxPages: 1,
      retryDelayMs: 0,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({
          link: '<https://api.github.com/repos/vercel/next.js/security-advisories?state=published&per_page=100&page=2>; rel="next"',
        }),
        arrayBuffer: async () => Buffer.from('[]'),
      }),
    }),
    /exceeded 1 pages; refusing truncated audit/,
  )

  // Rejects non-array JSON payload
  await assert.rejects(
    fetchRepoAdvisories('vercel/next.js', {
      retryDelayMs: 0,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => Buffer.from('{"message":"not an array"}'),
      }),
    }),
    /must be an array/,
  )

  // Does not leak process.env.GITHUB_TOKEN to non-api.github.com custom base
  const prevToken = process.env.GITHUB_TOKEN
  try {
    process.env.GITHUB_TOKEN = 'env-secret-should-not-leak'
    let customHeaders
    await fetchRepoAdvisories('vercel/next.js', {
      githubApiBase: 'https://mirror.example.test',
      retryDelayMs: 0,
      fetchImpl: async (_url, init) => {
        customHeaders = init.headers
        return { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => Buffer.from('[]') }
      },
    })
    assert.equal(customHeaders.authorization, undefined)
  } finally {
    if (prevToken === undefined) delete process.env.GITHUB_TOKEN
    else process.env.GITHUB_TOKEN = prevToken
  }
})

test('sanitizes untrusted advisory fields, handles withdrawn_at, null severity with CVSS, and ghsa_id fallback', async () => {
  assert.equal(sanitizeDisplayText('hello\n::error::bad\r\n```text\n<!-- report:end -->'), "hello ::error::bad '''text <!-- report:end -- >")
  assert.equal(sanitizeDisplayText('<!-- report:end --!>'), '<!-- report:end -- >')
  assert.equal(normalizeGitHubSeverity(null, 8.2), 'high')
  assert.equal(normalizeGitHubSeverity(null, 9.8), 'critical')

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-sanitize-'))
  try {
    const allowlistPath = path.join(directory, 'allowlist.json')
    fs.writeFileSync(allowlistPath, JSON.stringify({
      advisories: { 'GHSA-1111-2222-3333': { package: 'next', reason: 'allowlisted via ghsa_id' } },
    }))
    const lockPath = writeLock(directory, 'next', { next: '16.4.5' })

    const fetchImpl = async (url) => {
      if (String(url) === ENDPOINT) {
        return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('{}') }
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => Buffer.from(JSON.stringify([
          {
            ghsa_id: 'GHSA-1111-2222-3333',
            state: 'published',
            severity: 'high',
            summary: 'Allowlisted despite non-GHSA url',
            html_url: 'https://example.test/custom-link',
            vulnerabilities: [{ package: { ecosystem: 'NPM', name: 'next' }, vulnerable_version_range: '>=16.0.0 <=16.5.1' }],
          },
          {
            ghsa_id: 'GHSA-4444-5555-6666',
            state: 'published',
            severity: null,
            cvss: { score: 7.5 },
            summary: 'Line1\n::add-mask::secret\n```\n<!-- report:end -->',
            html_url: 'javascript:alert(1)',
            vulnerabilities: [{ package: { ecosystem: 'npm', name: 'next' }, vulnerable_version_range: '>= 16.0.0, <= 16.5.1' }],
          },
          {
            ghsa_id: 'GHSA-7777-8888-9999',
            state: 'published',
            withdrawn_at: '2026-12-20T00:00:00Z',
            severity: 'critical',
            summary: 'Withdrawn by timestamp must be skipped',
            vulnerabilities: [{ package: { ecosystem: 'npm', name: 'next' }, vulnerable_version_range: '>= 16.0.0, <= 16.5.1' }],
          },
        ])),
      }
    }

    const result = await runMain([lockPath, '--severity=high', '--include-repo-advisories'], fetchImpl, allowlistPath)
    assert.equal(result.exitCode, 1)
    assert.match(result.output, /GHSA-1111-2222-3333: allowlisted via ghsa_id/)
    assert.match(result.output, /https:\/\/github\.com\/vercel\/next\.js\/security\/advisories\/GHSA-4444-5555-6666/)
    assert.doesNotMatch(result.output, /javascript:alert/)
    assert.doesNotMatch(result.output, /\n::add-mask::/)
    assert.doesNotMatch(result.output, /```/)
    assert.doesNotMatch(result.output, /<!-- report:end -->/)
    assert.doesNotMatch(result.output, /GHSA-7777-8888-9999/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('mergeAdvisories preserves multiple npm version-line advisories sharing a GHSA id and logs parse warnings to stdout', async () => {
  const merged = mergeAdvisories(
    [
      { name: 'ws', severity: 'high', range: '>=8.0.0 <8.23.4', title: 'ws 8', url: 'https://github.com/advisories/GHSA-8862-65x6-997w' },
      { name: 'ws', severity: 'high', range: '>=7.0.0 <7.5.16', title: 'ws 7', url: 'https://github.com/advisories/GHSA-8862-65x6-997w' },
    ],
    [],
  )
  assert.deepEqual(merged.map((item) => item.range), ['>=8.0.0 <8.23.4', '>=7.0.0 <7.5.16'])

  const stdoutLines = []
  const stderrLines = []
  const originalLog = console.log
  const originalError = console.error
  console.log = (...args) => stdoutLines.push(args.join(' '))
  console.error = (...args) => stderrLines.push(args.join(' '))
  try {
    const flagged = await collectRepoFlaggedAdvisories(
      new Map([['next', new Set(['16.4.5'])]]),
      'high',
      {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          headers: new Headers(),
          arrayBuffer: async () => Buffer.from(JSON.stringify([{
            ghsa_id: 'GHSA-cjq9-62q9-8jv4',
            state: 'published',
            severity: 'high',
            summary: 'Unparseable placeholder range',
            vulnerabilities: [{ package: { ecosystem: 'npm', name: 'next' }, vulnerable_version_range: '>= 16.0.0 < 16.3.?' }],
          }])),
        }),
      },
    )
    assert.deepEqual(flagged, [])
  } finally {
    console.log = originalLog
    console.error = originalError
  }
  assert.equal(stderrLines.length, 0)
  assert.ok(stdoutLines.some((line) => line.includes('could not parse version range')))
})

test('main caches GitHub repo advisories across head and --baseline lockfiles (#14971)', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-ci-repo-baseline-'))
  try {
    const allowlistPath = path.join(directory, 'allowlist.json')
    fs.writeFileSync(allowlistPath, JSON.stringify({ advisories: {} }))
    const baseLock = writeLock(directory, 'base', { next: '16.4.5' })
    const headLock = writeLock(directory, 'head', { next: '16.4.5', 'left-pad': '1.3.0' })
    let githubFetches = 0
    const fetchImpl = async (url) => {
      if (String(url) === ENDPOINT) {
        return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('{}') }
      }
      githubFetches += 1
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => Buffer.from(JSON.stringify([{
          ghsa_id: 'GHSA-7v27-pfr2-q832',
          state: 'published',
          severity: 'high',
          summary: 'Preexisting Next.js advisory',
          html_url: 'https://github.com/vercel/next.js/security/advisories/GHSA-7v27-pfr2-q832',
          vulnerabilities: [{ package: { ecosystem: 'npm', name: 'next' }, vulnerable_version_range: '>= 16.0.0, <= 16.5.1' }],
        }])),
      }
    }
    const result = await runMain([headLock, '--baseline', baseLock, '--include-repo-advisories'], fetchImpl, allowlistPath)
    assert.equal(result.exitCode, 0)
    assert.equal(githubFetches, 1)
    assert.match(result.output, /1 advisory\(ies\) already present in the baseline/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})
