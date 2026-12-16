import assert from 'node:assert/strict'
import test from 'node:test'

import {
  COMMENT_AUTHOR_LOGIN,
  COMMENT_MARKER,
  buildGithubDeps,
  evaluate,
  formatCommentMarkdown,
  formatResolvedCommentMarkdown,
  isNewCoreModuleFile,
  syncComment,
  type CommentDeps,
  type CoreEvaluateResult,
  type FileChange,
  type IssueComment,
} from '../ci/core-modules-contribution-guard.ts'
import { ALLOWED_LOGINS, type CommitInfo, type PrAuthor } from '../ci/enterprise-contribution-guard.ts'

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

test('formatCommentMarkdown has the marker, blocked files, why and what to do', () => {
  const body = formatCommentMarkdown({
    addedFiles: [NEW_FILE],
    prAuthorViolation: '@octocat',
    violations: [{ sha: 'abcdef1234', identity: '@octocat', files: [NEW_FILE] }],
  })
  assert.ok(body.startsWith(COMMENT_MARKER))
  assert.match(body, /### What was blocked\n\n- `packages\/core\/src\/modules\/loyalty\/index.ts`/)
  assert.match(body, /opened by @octocat, who is not on the core team/)
  assert.match(body, /abcdef1 by @octocat/)
  assert.match(body, /### Why/)
  assert.match(body, /### What to do instead/)
  assert.match(body, /packages\/<your-package>\//)
  assert.match(body, /tree\/main\/packages\/cart/)
})

function fakeCommentDeps(initial: IssueComment[]) {
  const calls: string[] = []
  const comments = [...initial]
  const deps: CommentDeps = {
    listComments: async () => comments,
    createComment: async (body) => {
      calls.push('create')
      comments.push({ id: 99, body, authorLogin: COMMENT_AUTHOR_LOGIN })
    },
    updateComment: async (id, body) => {
      calls.push(`update:${id}`)
      const target = comments.find((c) => c.id === id)
      if (target) target.body = body
    },
  }
  return { deps, calls, comments }
}

const violating: CoreEvaluateResult = { addedFiles: [NEW_FILE], prAuthorViolation: '@octocat', violations: [] }
const clean: CoreEvaluateResult = { addedFiles: [], prAuthorViolation: null, violations: [] }

test('syncComment creates once, then is idempotent across re-runs', async () => {
  const { deps, calls } = fakeCommentDeps([])
  assert.equal(await syncComment(violating, deps), 'created')
  assert.equal(await syncComment(violating, deps), 'unchanged')
  assert.deepEqual(calls, ['create'])
})

test('syncComment updates the existing comment when the violation changes', async () => {
  const { deps, calls } = fakeCommentDeps([{ id: 5, body: `${COMMENT_MARKER}\nold`, authorLogin: COMMENT_AUTHOR_LOGIN }])
  assert.equal(await syncComment(violating, deps), 'updated')
  assert.deepEqual(calls, ['update:5'])
})

test('syncComment marks the comment resolved once fixed, and never posts on clean PRs', async () => {
  const { deps, calls, comments } = fakeCommentDeps([{ id: 5, body: `${COMMENT_MARKER}\nold`, authorLogin: COMMENT_AUTHOR_LOGIN }])
  assert.equal(await syncComment(clean, deps), 'resolved')
  assert.equal(comments[0].body, formatResolvedCommentMarkdown())
  assert.equal(await syncComment(clean, deps), 'unchanged')
  assert.deepEqual(calls, ['update:5'])

  const empty = fakeCommentDeps([])
  assert.equal(await syncComment(clean, empty.deps), 'none')
  assert.deepEqual(empty.calls, [])
})

test('syncComment ignores marker comments not written by github-actions', async () => {
  const { deps, calls } = fakeCommentDeps([{ id: 7, body: `${COMMENT_MARKER} spoofed`, authorLogin: 'octocat' }])
  assert.equal(await syncComment(violating, deps), 'created')
  assert.deepEqual(calls, ['create'])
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
  assert.deepEqual(await ok.getCommitFileChanges('a1'), [{ filename: NEW_FILE, status: 'renamed', previousFilename: 'packages/cart/a.ts' }])
})
