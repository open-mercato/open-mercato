import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  ALLOWED_LOGINS,
  buildGithubDeps,
  evaluate,
  extractGitHubFilePaths,
  formatSummaryMarkdown,
  isAllowedLogin,
  isEnterprisePath,
  main,
  type CommitInfo,
  type PrAuthor,
} from '../ci/enterprise-contribution-guard.ts'

function fakeDeps({ files, commits, commitFiles, prAuthor = { login: 'pkarw', type: 'User' } }: {
  files: string[]
  commits: CommitInfo[]
  commitFiles: Record<string, string[]>
  prAuthor?: PrAuthor
}) {
  return {
    prAuthor,
    listFiles: async () => files,
    listCommits: async () => commits,
    getCommitFiles: async (sha: string) => commitFiles[sha] || [],
    allowedLogins: ALLOWED_LOGINS,
  }
}

test('isAllowedLogin is case-insensitive and rejects non-string logins', () => {
  assert.equal(isAllowedLogin('PKarw', ALLOWED_LOGINS), true)
  assert.equal(isAllowedLogin('pkarw', ALLOWED_LOGINS), true)
  assert.equal(isAllowedLogin('octocat', ALLOWED_LOGINS), false)
  assert.equal(isAllowedLogin(null, ALLOWED_LOGINS), false)
  assert.equal(isAllowedLogin(undefined, ALLOWED_LOGINS), false)
})

test('passes a PR that never touches packages/enterprise/', async () => {
  const result = await evaluate(fakeDeps({
    files: ['packages/core/src/modules/customers/index.ts'],
    commits: [{ sha: 'a1', authorLogin: 'octocat', authorType: 'User', authorEmail: null }],
    commitFiles: {},
  }))
  assert.equal(result.touchesEnterprise, false)
  assert.deepEqual(result.violations, [])
})

test('passes when every commit touching packages/enterprise/ is by an allowlisted author', async () => {
  const result = await evaluate(fakeDeps({
    files: ['packages/enterprise/src/modules/sso/index.ts'],
    commits: [
      { sha: 'a1', authorLogin: 'pkarw', authorType: 'User', authorEmail: null },
      { sha: 'a2', authorLogin: 'matgren', authorType: 'User', authorEmail: null },
    ],
    commitFiles: {
      a1: ['packages/enterprise/src/modules/sso/index.ts'],
      a2: ['packages/core/src/modules/customers/index.ts'],
    },
  }))
  assert.equal(result.touchesEnterprise, true)
  assert.deepEqual(result.violations, [])
})

test('fails when a non-allowlisted author pushes a commit to an allowlisted author\'s PR', async () => {
  // pkarw opens the PR; octocat pushes a follow-up commit touching enterprise/.
  const result = await evaluate(fakeDeps({
    files: ['packages/enterprise/src/modules/sso/index.ts'],
    commits: [
      { sha: 'a1', authorLogin: 'pkarw', authorType: 'User', authorEmail: null },
      { sha: 'a2', authorLogin: 'octocat', authorType: 'User', authorEmail: null },
    ],
    commitFiles: {
      a1: ['packages/core/src/modules/customers/index.ts'],
      a2: ['packages/enterprise/src/modules/sso/index.ts'],
    },
  }))
  assert.equal(result.touchesEnterprise, true)
  assert.equal(result.violations.length, 1)
  assert.equal(result.violations[0].sha, 'a2')
  assert.equal(result.violations[0].identity, '@octocat')
  assert.deepEqual(result.violations[0].files, ['packages/enterprise/src/modules/sso/index.ts'])
})

test('fails when a non-allowlisted opener spoofs an allowlisted commit author', async () => {
  const result = await evaluate(fakeDeps({
    prAuthor: { login: 'octocat', type: 'User' },
    files: ['packages/enterprise/src/modules/sso/index.ts'],
    commits: [{ sha: 'a1', authorLogin: 'pkarw', authorType: 'User', authorEmail: null }],
    commitFiles: { a1: ['packages/enterprise/src/modules/sso/index.ts'] },
  }))
  assert.equal(result.prAuthorViolation, '@octocat')
  assert.deepEqual(result.violations, [])
})

test('fails when a non-allowlisted opener spoofs a bot commit author', async () => {
  const result = await evaluate(fakeDeps({
    prAuthor: { login: 'octocat', type: 'User' },
    files: ['packages/enterprise/package.json'],
    commits: [{ sha: 'a1', authorLogin: 'dependabot[bot]', authorType: 'Bot', authorEmail: null }],
    commitFiles: { a1: ['packages/enterprise/package.json'] },
  }))
  assert.equal(result.prAuthorViolation, '@octocat')
})

test('does not check the opener when the PR never touches packages/enterprise/', async () => {
  const result = await evaluate(fakeDeps({
    prAuthor: { login: 'octocat', type: 'User' },
    files: ['packages/core/src/modules/customers/index.ts'],
    commits: [],
    commitFiles: {},
  }))
  assert.equal(result.prAuthorViolation, null)
})

test('skips bot commits even when they touch packages/enterprise/', async () => {
  const result = await evaluate(fakeDeps({
    files: ['packages/enterprise/package.json'],
    prAuthor: { login: 'dependabot[bot]', type: 'Bot' },
    commits: [{ sha: 'a1', authorLogin: 'dependabot[bot]', authorType: 'Bot', authorEmail: null }],
    commitFiles: { a1: ['packages/enterprise/package.json'] },
  }))
  assert.equal(result.prAuthorViolation, null)
  assert.deepEqual(result.violations, [])
})

test('falls back to commit email when GitHub cannot resolve a login', async () => {
  const result = await evaluate(fakeDeps({
    files: ['packages/enterprise/src/modules/sso/index.ts'],
    commits: [{ sha: 'a1', authorLogin: null, authorType: null, authorEmail: 'someone@example.com' }],
    commitFiles: { a1: ['packages/enterprise/src/modules/sso/index.ts'] },
  }))
  assert.equal(result.violations.length, 1)
  assert.equal(result.violations[0].identity, 'someone@example.com')
})

test('falls back to "unknown author" when neither login nor email is available', async () => {
  const result = await evaluate(fakeDeps({
    files: ['packages/enterprise/src/modules/sso/index.ts'],
    commits: [{ sha: 'a1', authorLogin: null, authorType: null, authorEmail: null }],
    commitFiles: { a1: ['packages/enterprise/src/modules/sso/index.ts'] },
  }))
  assert.equal(result.violations[0].identity, 'unknown author')
})

test('ignores a commit that touches unrelated files even if the overall diff touches enterprise/', async () => {
  const result = await evaluate(fakeDeps({
    files: ['packages/enterprise/src/modules/sso/index.ts', 'packages/core/src/modules/customers/index.ts'],
    commits: [{ sha: 'a1', authorLogin: 'octocat', authorType: 'User', authorEmail: null }],
    commitFiles: { a1: ['packages/core/src/modules/customers/index.ts'] },
  }))
  assert.deepEqual(result.violations, [])
})

test('formatSummaryMarkdown lists every violation with a short sha and its files', () => {
  const markdown = formatSummaryMarkdown([
    { sha: 'abcdef1234567', identity: '@octocat', files: ['packages/enterprise/a.ts', 'packages/enterprise/b.ts'] },
  ])
  assert.match(markdown, /abcdef1 by @octocat/)
  assert.match(markdown, /`packages\/enterprise\/a\.ts`, `packages\/enterprise\/b\.ts`/)
  assert.match(markdown, /CONTRIBUTING\.md/)
  assert.doesNotMatch(markdown, /opened by/)
})

test('formatSummaryMarkdown names a non-allowlisted PR opener', () => {
  const markdown = formatSummaryMarkdown([], '@octocat')
  assert.match(markdown, /opened by @octocat/)
  assert.match(markdown, /packages\/enterprise-\*\//)
  assert.doesNotMatch(markdown, /need to be dropped/)
})

test('isEnterprisePath matches packages/enterprise/ and packages/enterprise-*/ while ignoring unrelated paths', () => {
  assert.equal(isEnterprisePath('packages/enterprise/src/index.ts'), true)
  assert.equal(isEnterprisePath('packages/enterprise-storage-kit/src/index.ts'), true)
  assert.equal(isEnterprisePath('packages/enterprise-storage-cloudflare-r2/package.json'), true)
  assert.equal(isEnterprisePath('packages/enterprise-storage-gcs/src/index.ts'), true)
  assert.equal(isEnterprisePath('packages/enterprise-storage-azure-blob/src/index.ts'), true)
  assert.equal(isEnterprisePath('packages/enterprise-backup-storage-kit/src/index.ts'), true)
  assert.equal(isEnterprisePath('packages/enterprise-queue-kit/LICENSE.md'), true)
  assert.equal(isEnterprisePath('packages/enterprise-kms-aws/src/index.ts'), true)
  assert.equal(isEnterprisePath('packages/enterprise-cache-redis/src/index.ts'), true)

  assert.equal(isEnterprisePath('packages/core/src/modules/customers/index.ts'), false)
  assert.equal(isEnterprisePath('packages/storage-s3/src/index.ts'), false)
  assert.equal(isEnterprisePath('packages/enterprisey/src/index.ts'), false)
  assert.equal(isEnterprisePath('packages/enterprise-notes.md'), false)
  assert.equal(isEnterprisePath('packages/enterprise-/foo.ts'), false)
})

test('blocks non-allowlisted PR and commits touching packages/enterprise-storage-*/ and other packages/enterprise-*/ packages', async () => {
  const enterpriseFiles = [
    'packages/enterprise-storage-kit/src/index.ts',
    'packages/enterprise-storage-cloudflare-r2/package.json',
    'packages/enterprise-backup-storage-kit/src/index.ts',
    'packages/enterprise-queue-kit/src/index.ts',
    'packages/enterprise-kms-aws/src/index.ts',
    'packages/enterprise-cache-redis/src/index.ts',
  ]
  const result = await evaluate(fakeDeps({
    prAuthor: { login: 'octocat', type: 'User' },
    files: [...enterpriseFiles, 'packages/core/src/index.ts'],
    commits: [
      { sha: 'b1', authorLogin: 'octocat', authorType: 'User', authorEmail: null },
      { sha: 'b2', authorLogin: 'pkarw', authorType: 'User', authorEmail: null },
    ],
    commitFiles: {
      b1: [enterpriseFiles[0], enterpriseFiles[1], 'packages/core/src/index.ts'],
      b2: [enterpriseFiles[2], enterpriseFiles[3], enterpriseFiles[4], enterpriseFiles[5]],
    },
  }))
  assert.equal(result.touchesEnterprise, true)
  assert.equal(result.prAuthorViolation, '@octocat')
  assert.equal(result.violations.length, 1)
  assert.equal(result.violations[0].sha, 'b1')
  assert.deepEqual(result.violations[0].files, [
    'packages/enterprise-storage-kit/src/index.ts',
    'packages/enterprise-storage-cloudflare-r2/package.json',
  ])
})

test('passes when allowlisted author touches packages/enterprise-storage-kit/', async () => {
  const result = await evaluate(fakeDeps({
    prAuthor: { login: 'pkarw', type: 'User' },
    files: ['packages/enterprise-storage-kit/src/index.ts'],
    commits: [{ sha: 'c1', authorLogin: 'pkarw', authorType: 'User', authorEmail: null }],
    commitFiles: { c1: ['packages/enterprise-storage-kit/src/index.ts'] },
  }))
  assert.equal(result.touchesEnterprise, true)
  assert.equal(result.prAuthorViolation, null)
  assert.deepEqual(result.violations, [])
})

test('extractGitHubFilePaths includes previous_filename so renames out of packages/enterprise-*/ are caught', () => {
  const paths = extractGitHubFilePaths([
    {
      filename: 'packages/core/src/moved.ts',
      previous_filename: 'packages/enterprise-storage-kit/src/secret.ts',
    },
  ])
  assert.deepEqual(paths, [
    'packages/core/src/moved.ts',
    'packages/enterprise-storage-kit/src/secret.ts',
  ])
  assert.equal(paths.some(isEnterprisePath), true)
})

test('buildGithubDeps fails closed on truncated PR file/commit lists and paginates commit files including previous_filename', async () => {
  const deps = buildGithubDeps({
    owner: 'open-mercato',
    repo: 'open-mercato',
    prNumber: 12513,
    token: 'tok',
    apiUrl: 'https://api.github.com',
    expectedChangedFiles: 2,
    expectedCommits: 2,
    request: async (apiPath) => {
      if (apiPath.includes('/pulls/12513/files')) {
        return [{ filename: 'packages/core/a.ts' }]
      }
      if (apiPath.includes('/pulls/12513/commits')) {
        return [{ sha: 'aaa', author: { login: 'pkarw', type: 'User' }, commit: { author: { email: 'a@b.c' } } }]
      }
      if (apiPath.includes('/commits/abc') && apiPath.includes('page=1')) {
        return {
          files: Array.from({ length: 300 }, (_, i) => ({ filename: `packages/core/f${i}.ts` })),
        }
      }
      if (apiPath.includes('/commits/abc') && apiPath.includes('page=2')) {
        return {
          files: [{ filename: 'packages/core/renamed.ts', previous_filename: 'packages/enterprise-storage-gcs/src/index.ts' }],
        }
      }
      return []
    },
  })

  await assert.rejects(() => deps.listFiles(), /truncated/)
  await assert.rejects(() => deps.listCommits(), /truncated/)
  const commitFiles = await deps.getCommitFiles('abc')
  assert.equal(commitFiles.length, 302)
  assert.ok(commitFiles.includes('packages/enterprise-storage-gcs/src/index.ts'))
})

test('skips getCommitFiles for allowlisted authors (case-insensitive) so large merge-from-main commits pass', async () => {
  const fetchedShas: string[] = []
  const result = await evaluate({
    prAuthor: { login: 'pat-lewczuk', type: 'User' },
    listFiles: async () => ['packages/enterprise/src/modules/access_scopes/index.ts'],
    listCommits: async () => [
      { sha: 'merge-main-large', authorLogin: 'pat-lewczuk', authorType: 'User', authorEmail: 'pat@example.com' },
      { sha: 'case-allowlisted', authorLogin: 'PKarw', authorType: 'User', authorEmail: 'piotr@example.com' },
    ],
    getCommitFiles: async (sha: string) => {
      fetchedShas.push(sha)
      throw new Error(`GitHub commit ${sha} file list reached API cap (3000 files); refusing to pass enterprise guard.`)
    },
    allowedLogins: ALLOWED_LOGINS,
  })
  assert.deepEqual(fetchedShas, [])
  assert.equal(result.touchesEnterprise, true)
  assert.equal(result.prAuthorViolation, null)
  assert.deepEqual(result.violations, [])
})

test('skips getCommitFiles for Bot commits so large bot commits pass on allowlisted or bot PRs', async () => {
  const fetchedShas: string[] = []
  const result = await evaluate({
    prAuthor: { login: 'dependabot[bot]', type: 'Bot' },
    listFiles: async () => ['packages/enterprise/package.json'],
    listCommits: async () => [
      { sha: 'bot-large-commit', authorLogin: 'dependabot[bot]', authorType: 'Bot', authorEmail: null },
    ],
    getCommitFiles: async (sha: string) => {
      fetchedShas.push(sha)
      throw new Error(`GitHub commit ${sha} file list reached API cap (3000 files); refusing to pass enterprise guard.`)
    },
    allowedLogins: ALLOWED_LOGINS,
  })
  assert.deepEqual(fetchedShas, [])
  assert.equal(result.touchesEnterprise, true)
  assert.equal(result.prAuthorViolation, null)
  assert.deepEqual(result.violations, [])
})

test('still rejects non-allowlisted PR opener spoofing allowlisted or bot commits without fetching allowlisted commit files', async () => {
  const fetchedShas: string[] = []
  const result = await evaluate({
    prAuthor: { login: 'octocat', type: 'User' },
    listFiles: async () => ['packages/enterprise/src/modules/sso/index.ts'],
    listCommits: async () => [
      { sha: 'spoofed-maintainer', authorLogin: 'pkarw', authorType: 'User', authorEmail: 'pkarw@example.com' },
      { sha: 'spoofed-bot', authorLogin: 'dependabot[bot]', authorType: 'Bot', authorEmail: null },
    ],
    getCommitFiles: async (sha: string) => {
      fetchedShas.push(sha)
      throw new Error(`Should not fetch commit files for ${sha}`)
    },
    allowedLogins: ALLOWED_LOGINS,
  })
  assert.deepEqual(fetchedShas, [])
  assert.equal(result.touchesEnterprise, true)
  assert.equal(result.prAuthorViolation, '@octocat')
  assert.deepEqual(result.violations, [])
})

test('skips large allowlisted merge commit while still catching a non-allowlisted commit touching enterprise files', async () => {
  const fetchedShas: string[] = []
  const result = await evaluate({
    prAuthor: { login: 'pat-lewczuk', type: 'User' },
    listFiles: async () => [
      'packages/enterprise/src/modules/access_scopes/index.ts',
      'packages/enterprise-storage-kit/src/driver.ts',
    ],
    listCommits: async () => [
      { sha: 'merge-main-large', authorLogin: 'pat-lewczuk', authorType: 'User', authorEmail: null },
      { sha: 'external-commit', authorLogin: 'octocat', authorType: 'User', authorEmail: 'octo@example.com' },
    ],
    getCommitFiles: async (sha: string) => {
      fetchedShas.push(sha)
      if (sha === 'merge-main-large') {
        throw new Error(`GitHub commit ${sha} file list reached API cap (3000 files); refusing to pass enterprise guard.`)
      }
      return ['packages/enterprise-storage-kit/src/driver.ts']
    },
    allowedLogins: ALLOWED_LOGINS,
  })
  assert.deepEqual(fetchedShas, ['external-commit'])
  assert.equal(result.touchesEnterprise, true)
  assert.equal(result.prAuthorViolation, null)
  assert.deepEqual(result.violations, [
    {
      sha: 'external-commit',
      identity: '@octocat',
      files: ['packages/enterprise-storage-kit/src/driver.ts'],
    },
  ])
})

test('fails closed when a non-allowlisted or unlinked-email commit hits the 3000-file API cap', async () => {
  const capCommits: CommitInfo[] = [
    { sha: 'external-cap', authorLogin: 'octocat', authorType: 'User', authorEmail: 'octo@example.com' },
    { sha: 'unlinked-cap', authorLogin: null, authorType: null, authorEmail: 'dev@laptop.local' },
  ]
  for (const commit of capCommits) {
    const deps = buildGithubDeps({
      owner: 'open-mercato',
      repo: 'open-mercato',
      prNumber: 13090,
      token: 'tok',
      apiUrl: 'https://api.github.com',
      request: async (apiPath) => {
        if (apiPath.includes('/pulls/13090/files')) {
          return [{ filename: 'packages/enterprise/src/index.ts', status: 'modified' }]
        }
        if (apiPath.includes('/pulls/13090/commits')) {
          return [
            { sha: 'allowlisted-merge', author: { login: 'pat-lewczuk', type: 'User' }, commit: { author: { email: 'pat@example.com' } } },
            {
              sha: commit.sha,
              author: commit.authorLogin ? { login: commit.authorLogin, type: commit.authorType } : null,
              commit: { author: { email: commit.authorEmail } },
            },
          ]
        }
        if (apiPath.includes(`/commits/${commit.sha}`)) {
          return {
            files: Array.from({ length: 300 }, (_, index) => ({ filename: `packages/core/file-${index}.ts` })),
          }
        }
        throw new Error(`Unexpected commit fetch: ${apiPath}`)
      },
    })

    await assert.rejects(
      () => evaluate({ prAuthor: { login: 'pat-lewczuk', type: 'User' }, ...deps, allowedLogins: ALLOWED_LOGINS }),
      new RegExp(`GitHub commit ${commit.sha} file list reached API cap \\(3000 files\\)`),
    )
  }
})

test('main() integration: passes allowlisted PR with >3000-file merge-from-main commit and fails closed on non-allowlisted violations or cap', async () => {
  const requestedPaths: string[] = []
  let scenario: 'allowlisted-large-merge' | 'mixed-external-violation' | 'external-opener' | 'external-hits-cap' = 'allowlisted-large-merge'

  const server = http.createServer((request, response) => {
    const urlPath = request.url || ''
    requestedPaths.push(urlPath)
    response.writeHead(200, { 'content-type': 'application/json', connection: 'close' })

    if (urlPath.startsWith('/repos/open-mercato/open-mercato/pulls/12281/files')) {
      response.end(JSON.stringify([
        { filename: 'packages/enterprise/src/modules/access_scopes/index.ts', status: 'added' },
        { filename: 'packages/core/src/modules/customers/lib/new-helper.ts', status: 'added' },
      ]))
      return
    }

    if (urlPath.startsWith('/repos/open-mercato/open-mercato/pulls/12281/commits')) {
      if (scenario === 'allowlisted-large-merge' || scenario === 'external-opener') {
        response.end(JSON.stringify([
          { sha: '9615e702ca000000000000000000000000000001', author: { login: 'pat-lewczuk', type: 'User' }, commit: { author: { email: 'pat@example.com' } } },
          { sha: '9615e702ca000000000000000000000000000002', author: { login: 'dependabot[bot]', type: 'Bot' }, commit: { author: { email: 'bot@example.com' } } },
        ]))
        return
      }
      if (scenario === 'mixed-external-violation') {
        response.end(JSON.stringify([
          { sha: '9615e702ca000000000000000000000000000001', author: { login: 'pat-lewczuk', type: 'User' }, commit: { author: { email: 'pat@example.com' } } },
          { sha: 'deadbeef00000000000000000000000000000003', author: { login: 'octocat', type: 'User' }, commit: { author: { email: 'octo@example.com' } } },
        ]))
        return
      }
      response.end(JSON.stringify([
        { sha: '9615e702ca000000000000000000000000000001', author: { login: 'pat-lewczuk', type: 'User' }, commit: { author: { email: 'pat@example.com' } } },
        { sha: 'cafebabe00000000000000000000000000000004', author: { login: 'octocat', type: 'User' }, commit: { author: { email: 'octo@example.com' } } },
      ]))
      return
    }

    if (urlPath.startsWith('/repos/open-mercato/open-mercato/commits/deadbeef00000000000000000000000000000003')) {
      response.end(JSON.stringify({
        files: [{ filename: 'packages/enterprise/src/modules/access_scopes/index.ts', status: 'added' }],
      }))
      return
    }

    if (urlPath.startsWith('/repos/open-mercato/open-mercato/commits/')) {
      response.end(JSON.stringify({
        files: Array.from({ length: 300 }, (_, index) => ({ filename: `packages/core/generated-${index}.ts`, status: 'modified' })),
      }))
      return
    }

    response.end(JSON.stringify([]))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const apiUrl = `http://127.0.0.1:${address.port}`
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enterprise-guard-test-'))

  const runScenario = async (prUserLogin: string) => {
    const eventPath = path.join(tempDir, `${scenario}-event.json`)
    const summaryPath = path.join(tempDir, `${scenario}-summary.md`)
    fs.writeFileSync(eventPath, JSON.stringify({
      pull_request: {
        number: 12281,
        changed_files: 2,
        commits: 2,
        user: { login: prUserLogin, type: 'User' },
      },
    }))
    fs.writeFileSync(summaryPath, '')
    requestedPaths.length = 0
    const loggedLines: string[] = []
    const originalConsoleLog = console.log
    console.log = (...args: unknown[]) => {
      loggedLines.push(args.map((arg) => String(arg)).join(' '))
    }
    let exitCode: number
    try {
      exitCode = await main({
        env: {
          GITHUB_TOKEN: 'test-token',
          GITHUB_API_URL: apiUrl,
          GITHUB_REPOSITORY: 'open-mercato/open-mercato',
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_STEP_SUMMARY: summaryPath,
        },
      })
    } finally {
      console.log = originalConsoleLog
    }
    return {
      exitCode,
      loggedLines,
      summary: fs.readFileSync(summaryPath, 'utf8'),
      commitRequests: requestedPaths.filter((entry) => entry.includes('/commits/')),
    }
  }

  try {
    scenario = 'allowlisted-large-merge'
    const passRun = await runScenario('pat-lewczuk')
    assert.equal(passRun.exitCode, 0)
    assert.deepEqual(passRun.commitRequests, [])
    assert.equal(passRun.summary, '')
    assert.equal(passRun.loggedLines.some((line) => line.startsWith('::error')), false)

    scenario = 'mixed-external-violation'
    const mixedRun = await runScenario('pat-lewczuk')
    assert.equal(mixedRun.exitCode, 1)
    assert.equal(mixedRun.commitRequests.length, 1)
    assert.match(mixedRun.commitRequests[0], /\/commits\/deadbeef00000000000000000000000000000003\?/)
    assert.match(mixedRun.summary, /deadbee by @octocat/)
    assert.ok(mixedRun.loggedLines.some((line) => line.includes('::error::Commit deadbee by @octocat')))

    scenario = 'external-opener'
    const openerRun = await runScenario('octocat')
    assert.equal(openerRun.exitCode, 1)
    assert.deepEqual(openerRun.commitRequests, [])
    assert.match(openerRun.summary, /opened by @octocat/)
    assert.ok(openerRun.loggedLines.some((line) => line.includes('::error::PR opened by @octocat')))

    scenario = 'external-hits-cap'
    await assert.rejects(
      () => runScenario('pat-lewczuk'),
      /GitHub commit cafebabe00000000000000000000000000000004 file list reached API cap \(3000 files\)/,
    )
    assert.equal(
      requestedPaths.filter((entry) => entry.includes('/commits/9615e702ca000000000000000000000000000001')).length,
      0,
    )
    assert.equal(
      requestedPaths.filter((entry) => entry.includes('/commits/cafebabe00000000000000000000000000000004')).length,
      10,
    )
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
})
