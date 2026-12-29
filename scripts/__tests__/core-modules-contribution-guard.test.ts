import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ALLOWED_LOGINS,
  buildGithubDeps,
  evaluateCoreModules as evaluate,
  escapeAnnotationData,
  formatCoreModulesAnnotations,
  formatCoreModulesSummaryMarkdown,
  formatSummaryMarkdown,
  isNewCoreModuleFile,
  type CommitInfo,
  type FileChange,
  type PrAuthor,
} from '../ci/enterprise-contribution-guard.ts'

const added = (filename: string): FileChange => ({ filename, status: 'added', previousFilename: null })
const modified = (filename: string): FileChange => ({ filename, status: 'modified', previousFilename: null })

function fakeDeps({ files, commits, commitFiles, prAuthor = { login: 'octocat', type: 'User' } }: {
  files: FileChange[]
  commits: CommitInfo[]
  commitFiles: Record<string, FileChange[]>
  prAuthor?: PrAuthor
}) {
  return {
    prAuthor,
    listFileChanges: async () => files,
    listCommits: async () => commits,
    getCommitFileChanges: async (sha: string) => commitFiles[sha] || [],
    allowedLogins: ALLOWED_LOGINS,
  }
}

const NEW_FILE = 'packages/core/src/modules/loyalty/index.ts'
const external: CommitInfo = { sha: 'abcdef1234', authorLogin: 'octocat', authorType: 'User', authorEmail: null }

test('isNewCoreModuleFile flags added, copied and renamed-in files only', () => {
  assert.equal(isNewCoreModuleFile(added(NEW_FILE)), true)
  assert.equal(isNewCoreModuleFile({ filename: NEW_FILE, status: 'copied', previousFilename: 'x' }), true)
  assert.equal(isNewCoreModuleFile({ filename: NEW_FILE, status: 'renamed', previousFilename: 'packages/cart/src/a.ts' }), true)
  assert.equal(isNewCoreModuleFile({ filename: NEW_FILE, status: 'renamed', previousFilename: 'packages/core/src/modules/sales/a.ts' }), false)
  assert.equal(isNewCoreModuleFile(modified('packages/core/src/modules/customers/index.ts')), false)
  assert.equal(isNewCoreModuleFile({ filename: 'packages/core/src/modules/customers/a.ts', status: 'removed', previousFilename: null }), false)
  assert.equal(isNewCoreModuleFile(added('packages/core/src/lib/a.ts')), false)
  assert.equal(isNewCoreModuleFile(added('packages/cart/src/modules/cart/a.ts')), false)
})

test('passes an external PR that only edits existing core module files', async () => {
  const result = await evaluate(fakeDeps({
    files: [modified('packages/core/src/modules/customers/index.ts')],
    commits: [external],
    commitFiles: { abcdef1234: [modified('packages/core/src/modules/customers/index.ts')] },
  }))
  assert.deepEqual(result, { addedFiles: [], prAuthorViolation: null, violations: [] })
})

test('fails an external PR that adds a new core module', async () => {
  const result = await evaluate(fakeDeps({
    files: [added(NEW_FILE)],
    commits: [external],
    commitFiles: { abcdef1234: [added(NEW_FILE)] },
  }))
  assert.deepEqual(result.addedFiles, [NEW_FILE])
  assert.equal(result.prAuthorViolation, '@octocat')
  assert.deepEqual(result.violations, [{ sha: 'abcdef1234', identity: '@octocat', files: [NEW_FILE] }])
})

test('passes a core-team PR with core-team commits', async () => {
  const result = await evaluate(fakeDeps({
    prAuthor: { login: 'PKarw', type: 'User' },
    files: [added(NEW_FILE)],
    commits: [{ sha: 'a1', authorLogin: 'pkarw', authorType: 'User', authorEmail: null }],
    commitFiles: { a1: [added(NEW_FILE)] },
  }))
  assert.equal(result.prAuthorViolation, null)
  assert.deepEqual(result.violations, [])
})

test('passes bot PRs and bot commits like the enterprise guard', async () => {
  const result = await evaluate(fakeDeps({
    prAuthor: { login: 'dependabot[bot]', type: 'Bot' },
    files: [added(NEW_FILE)],
    commits: [{ sha: 'a1', authorLogin: 'dependabot[bot]', authorType: 'Bot', authorEmail: null }],
    commitFiles: { a1: [added(NEW_FILE)] },
  }))
  assert.equal(result.prAuthorViolation, null)
  assert.deepEqual(result.violations, [])
})

test('flags an external commit pushed to a core-team PR', async () => {
  const result = await evaluate(fakeDeps({
    prAuthor: { login: 'pkarw', type: 'User' },
    files: [added(NEW_FILE)],
    commits: [{ sha: 'a1', authorLogin: 'pkarw', authorType: 'User', authorEmail: null }, external],
    commitFiles: { a1: [modified('README.md')], abcdef1234: [added(NEW_FILE)] },
  }))
  assert.equal(result.prAuthorViolation, null)
  assert.equal(result.violations.length, 1)
})

test('ignores files added by a commit but not added in the final PR diff', async () => {
  const result = await evaluate(fakeDeps({
    prAuthor: { login: 'pkarw', type: 'User' },
    files: [added(NEW_FILE)],
    commits: [external],
    commitFiles: { abcdef1234: [added('packages/core/src/modules/loyalty/tmp.ts')] },
  }))
  assert.deepEqual(result.violations, [])
})

test('core modules summary names blocked files, why and what to do, distinct from the enterprise summary', () => {
  const body = formatCoreModulesSummaryMarkdown({
    addedFiles: [NEW_FILE],
    prAuthorViolation: '@octocat',
    violations: [{ sha: 'abcdef1234', identity: '@octocat', files: [NEW_FILE] }],
  })
  assert.ok(body.startsWith('## Core Modules Contribution Guard'))
  assert.match(body, /### What was blocked\n\n- `packages\/core\/src\/modules\/loyalty\/index.ts`/)
  assert.match(body, /opened by @octocat, who is not on the core team/)
  assert.match(body, /abcdef1 by @octocat/)
  assert.match(body, /### Why/)
  assert.match(body, /### What to do instead/)
  assert.match(body, /packages\/<your-package>\//)
  assert.match(body, /tree\/main\/packages\/cart/)
  assert.ok(formatSummaryMarkdown([], '@octocat').startsWith('## Enterprise Contribution Guard'))
})

test('does not block a bug fix to an existing module that adds a regression test, migration, snapshot and locale file', async () => {
  const files = [
    modified('packages/core/src/modules/customers/commands/people.ts'),
    added('packages/core/src/modules/customers/__tests__/people-regression.test.ts'),
    added('packages/core/src/modules/customers/commands/people.spec.tsx'),
    added('packages/core/src/modules/customers/__integration__/TC-CRM-999.spec.ts'),
    added('packages/core/src/modules/customers/migrations/Migration20261216120000_customers.ts'),
    added('packages/core/src/modules/customers/migrations/.snapshot-open-mercato.json'),
    added('packages/core/src/modules/customers/i18n/es.json'),
  ]
  const result = await evaluate(fakeDeps({ files, commits: [external], commitFiles: { abcdef1234: files } }))
  assert.deepEqual(result, { addedFiles: [], prAuthorViolation: null, violations: [] })
})

test('still blocks new non-supporting files next to supporting ones', async () => {
  const result = await evaluate(fakeDeps({
    files: [added('packages/core/src/modules/customers/__tests__/a.test.ts'), added('packages/core/src/modules/customers/lib/helper.ts'), added('packages/core/src/modules/customers/migrations/seed.ts')],
    commits: [],
    commitFiles: {},
  }))
  assert.deepEqual(result.addedFiles, ['packages/core/src/modules/customers/lib/helper.ts', 'packages/core/src/modules/customers/migrations/seed.ts'])
})

test('escapes attacker-controlled paths and emails in the summary', async () => {
  const evil = 'packages/core/src/modules/x/a` @everyone [x](https://evil)\n### Pwned`.ts'
  const result = await evaluate(fakeDeps({
    files: [added(evil)],
    commits: [{ sha: 'abcdef1234', authorLogin: null, authorType: null, authorEmail: '`@pkarw` <x@y>' }],
    commitFiles: { abcdef1234: [added(evil)] },
  }))
  assert.equal(result.violations[0].identity, '`@pkarw <x@y>`')
  const body = formatCoreModulesSummaryMarkdown(result)
  assert.ok(body.includes('- `packages/core/src/modules/x/a @everyone [x](https://evil) ### Pwned.ts`'))
  assert.doesNotMatch(body, /^### Pwned/m)
  for (const line of body.split('\n').filter((l) => l.includes('@everyone') || l.includes('@pkarw'))) {
    assert.match(line, /^- (abcdef1 by )?`[^`]*`/)
  }
})

test('treats unlinked-email commits as the core-team opener\'s, but flags them on outside PRs', async () => {
  const unlinked: CommitInfo = { sha: 'a1', authorLogin: null, authorType: null, authorEmail: 'dev@laptop.local' }
  const core = await evaluate(fakeDeps({ prAuthor: { login: 'pkarw', type: 'User' }, files: [added(NEW_FILE)], commits: [unlinked], commitFiles: { a1: [added(NEW_FILE)] } }))
  assert.deepEqual(core.violations, [])
  const outside = await evaluate(fakeDeps({ files: [added(NEW_FILE)], commits: [unlinked], commitFiles: { a1: [added(NEW_FILE)] } }))
  assert.equal(outside.violations.length, 1)
})

test('buildGithubDeps keeps file status and fails closed on truncated lists', async () => {
  const deps = buildGithubDeps({
    owner: 'o', repo: 'r', prNumber: 1, token: 't', apiUrl: 'https://api',
    expectedChangedFiles: 2,
    request: async () => [{ filename: NEW_FILE, status: 'added' }],
  })
  await assert.rejects(deps.listFileChanges(), /truncated/)

  const ok = buildGithubDeps({
    owner: 'o', repo: 'r', prNumber: 1, token: 't', apiUrl: 'https://api',
    request: async (path) => path.includes('/commits/')
      ? { files: [{ filename: NEW_FILE, status: 'renamed', previous_filename: 'packages/cart/a.ts' }] }
      : [{ filename: NEW_FILE, status: 'added' }],
  })
  assert.deepEqual(await ok.listFileChanges(), [added(NEW_FILE)])
  assert.deepEqual(await ok.listFiles(), [NEW_FILE])
  assert.deepEqual(await ok.getCommitFileChanges('a1'), [{ filename: NEW_FILE, status: 'renamed', previousFilename: 'packages/cart/a.ts' }])
})

test('core modules annotations escape data like @actions/core so paths cannot break out of one line', () => {
  assert.equal(escapeAnnotationData('a%0Ab\r\nc'), 'a%250Ab%0D%0Ac')
  const evil = 'packages/core/src/modules/x/a%0A::warning::pwned\n::error::also.ts'
  const lines = formatCoreModulesAnnotations({
    addedFiles: [evil],
    prAuthorViolation: '@octocat',
    violations: [{ sha: 'abcdef1234', identity: '@octocat', files: [evil] }],
  })
  assert.equal(lines.length, 3)
  for (const line of lines) {
    assert.ok(line.startsWith('::error title=Core modules guard::'))
    assert.doesNotMatch(line, /[\r\n]/)
    assert.doesNotMatch(line, /%0A::warning/)
  }
  assert.ok(lines[0].endsWith('packages/core/src/modules/x/a%250A::warning::pwned%0A::error::also.ts'))
})

test('core modules summary tells fixers they can ask a core-team member to take over', () => {
  const body = formatCoreModulesSummaryMarkdown({ addedFiles: [NEW_FILE], prAuthorViolation: '@octocat', violations: [] })
  assert.match(body, /If this is a fix to an existing core module that really needs a new file, ask a core-team member to take over the PR\./)
})

test('skips getCommitFileChanges for allowlisted and bot commits so large merge commits do not hit the API cap', async () => {
  const fetchedShas: string[] = []
  const result = await evaluate({
    prAuthor: { login: 'pat-lewczuk', type: 'User' },
    listFileChanges: async () => [added(NEW_FILE)],
    listCommits: async () => [
      { sha: 'merge-main', authorLogin: 'pat-lewczuk', authorType: 'User', authorEmail: null },
      { sha: 'bot-commit', authorLogin: 'dependabot[bot]', authorType: 'Bot', authorEmail: null },
    ],
    getCommitFileChanges: async (sha: string) => {
      fetchedShas.push(sha)
      throw new Error(`GitHub commit ${sha} file list reached API cap (3000 files); refusing to pass enterprise guard.`)
    },
    allowedLogins: ALLOWED_LOGINS,
  })
  assert.deepEqual(fetchedShas, [])
  assert.equal(result.prAuthorViolation, null)
  assert.deepEqual(result.violations, [])
})

test('fails closed in evaluateCoreModules when a non-allowlisted commit reaches the 3000-file API cap', async () => {
  const deps = buildGithubDeps({
    owner: 'open-mercato',
    repo: 'open-mercato',
    prNumber: 13090,
    token: 'tok',
    apiUrl: 'https://api.github.com',
    request: async (apiPath) => {
      if (apiPath.includes('/pulls/13090/files')) {
        return [{ filename: NEW_FILE, status: 'added' }]
      }
      if (apiPath.includes('/pulls/13090/commits')) {
        return [
          { sha: 'allowlisted-merge', author: { login: 'pat-lewczuk', type: 'User' }, commit: { author: { email: 'pat@example.com' } } },
          { sha: 'external-huge', author: { login: 'octocat', type: 'User' }, commit: { author: { email: 'octo@example.com' } } },
        ]
      }
      if (apiPath.includes('/commits/external-huge')) {
        return {
          files: Array.from({ length: 300 }, (_, index) => ({ filename: `packages/core/file-${index}.ts`, status: 'modified' })),
        }
      }
      throw new Error(`Unexpected commit fetch: ${apiPath}`)
    },
  })

  await assert.rejects(
    () => evaluate({ prAuthor: { login: 'pat-lewczuk', type: 'User' }, ...deps, allowedLogins: ALLOWED_LOGINS }),
    /GitHub commit external-huge file list reached API cap \(3000 files\)/,
  )
})
