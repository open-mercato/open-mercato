import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ALLOWED_LOGINS,
  buildGithubDeps,
  evaluate,
  extractGitHubFilePaths,
  formatSummaryMarkdown,
  isAllowedLogin,
  isEnterprisePath,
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
