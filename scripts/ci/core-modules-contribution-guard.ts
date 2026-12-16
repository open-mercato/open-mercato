#!/usr/bin/env node
// Blocks pull requests that ADD files under packages/core/src/modules/ when
// they were opened by, or contain an adding commit authored by, someone
// outside the core team — see
// .github/workflows/core-modules-contribution-guard.yml for how this is wired
// into CI. Core-team membership is the enterprise guard's ALLOWED_LOGINS (the
// single source of truth); bots pass exactly as they do there. Edits,
// deletions and moves within core modules are not blocked: only new files.
// Pure decision logic lives in `evaluate()` / `formatCommentMarkdown()`;
// `main()` is the only part that talks to the GitHub API. Run directly with
// `node` (no build step) — Node strips the type annotations.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

import {
  ALLOWED_LOGINS,
  githubRequest,
  isAllowedLogin,
  paginate,
  type CommitInfo,
  type PrAuthor,
} from './enterprise-contribution-guard.ts'

export const CORE_MODULES_PREFIX = 'packages/core/src/modules/'
export const COMMENT_MARKER = '<!-- core-modules-guard -->'
export const COMMENT_AUTHOR_LOGIN = 'github-actions[bot]'

const REPO_URL = 'https://github.com/open-mercato/open-mercato'
const EXAMPLE_PACKAGE_URL = `${REPO_URL}/tree/main/packages/cart`
const MODULE_DOCS_URL = 'https://docs.openmercato.com/framework/modules/overview'
const MODULE_DEV_GUIDE_URL = `${REPO_URL}/blob/main/.ai/docs/module-development.md`

export interface FileChange {
  filename: string
  status: string
  previousFilename: string | null
}

export interface CoreViolation {
  sha: string
  identity: string
  files: string[]
}

export interface CoreEvaluateDeps {
  prAuthor: PrAuthor
  listFileChanges: () => Promise<FileChange[]>
  listCommits: () => Promise<CommitInfo[]>
  getCommitFileChanges: (sha: string) => Promise<FileChange[]>
  allowedLogins: Set<string>
}

export interface CoreEvaluateResult {
  addedFiles: string[]
  prAuthorViolation: string | null
  violations: CoreViolation[]
}

export function isCoreModulesPath(filePath: string | null | undefined): boolean {
  return typeof filePath === 'string' && filePath.startsWith(CORE_MODULES_PREFIX)
}

export function isNewCoreModuleFile(change: FileChange): boolean {
  if (!isCoreModulesPath(change.filename)) return false
  if (change.status === 'added' || change.status === 'copied') return true
  if (change.status === 'renamed') return !isCoreModulesPath(change.previousFilename)
  return false
}

export function hasViolation(result: CoreEvaluateResult): boolean {
  return result.prAuthorViolation !== null || result.violations.length > 0
}

export async function evaluate({
  prAuthor,
  listFileChanges,
  listCommits,
  getCommitFileChanges,
  allowedLogins,
}: CoreEvaluateDeps): Promise<CoreEvaluateResult> {
  const changes = await listFileChanges()
  const addedFiles = [...new Set(changes.filter(isNewCoreModuleFile).map((c) => c.filename))].sort()
  if (addedFiles.length === 0) {
    return { addedFiles, prAuthorViolation: null, violations: [] }
  }

  const prAuthorAllowed = prAuthor.type === 'Bot' || isAllowedLogin(prAuthor.login, allowedLogins)
  const prAuthorViolation = prAuthorAllowed ? null : prAuthor.login ? `@${prAuthor.login}` : 'unknown author'

  const added = new Set(addedFiles)
  const violations: CoreViolation[] = []
  for (const commit of await listCommits()) {
    if (commit.authorType === 'Bot') continue
    if (isAllowedLogin(commit.authorLogin, allowedLogins)) continue
    const commitChanges = await getCommitFileChanges(commit.sha)
    const files = [...new Set(commitChanges.filter((c) => isNewCoreModuleFile(c) && added.has(c.filename)).map((c) => c.filename))]
    if (files.length === 0) continue
    violations.push({
      sha: commit.sha,
      identity: commit.authorLogin ? `@${commit.authorLogin}` : commit.authorEmail || 'unknown author',
      files,
    })
  }

  return { addedFiles, prAuthorViolation, violations }
}

export function formatCommentMarkdown({ addedFiles, prAuthorViolation, violations }: CoreEvaluateResult): string {
  return [
    COMMENT_MARKER,
    '## Core Modules Contribution Guard',
    '',
    'Thanks for contributing! 👋 This PR adds new files under `packages/core/src/modules/`, which only core-team members can do, so this check is failing.',
    '',
    '### What was blocked',
    '',
    ...addedFiles.map((f) => `- \`${f}\``),
    '',
    ...(prAuthorViolation ? [`This PR was opened by ${prAuthorViolation}, who is not on the core team.`, ''] : []),
    ...(violations.length > 0
      ? [
          'Commits adding these files by authors outside the core team:',
          '',
          ...violations.map((v) => `- ${v.sha.slice(0, 7)} by ${v.identity}: ${v.files.map((f) => `\`${f}\``).join(', ')}`),
          '',
        ]
      : []),
    '### Why',
    '',
    'Core modules ship with every Open Mercato install and are maintained by the core team, so only core-team members can add to them. Fixes to existing core files are still welcome — this check only blocks *new* files.',
    '',
    '### What to do instead',
    '',
    'Put your code in its own npm workspace package under `packages/`, for example:',
    '',
    '```text',
    'packages/<your-package>/',
    '  package.json                      # "name": "@open-mercato/<your-package>"',
    '  src/modules/<your_module>/index.ts',
    '```',
    '',
    `Copy the layout of an existing package such as [\`packages/cart\`](${EXAMPLE_PACKAGE_URL}), and see [Module authoring](${MODULE_DOCS_URL}) and the [module development quick reference](${MODULE_DEV_GUIDE_URL}). Then remove the files above from this PR and push — the check re-runs and this comment updates automatically.`,
  ].join('\n')
}

export function formatResolvedCommentMarkdown(): string {
  return [
    COMMENT_MARKER,
    '## Core Modules Contribution Guard',
    '',
    '✅ Resolved — this PR no longer adds files under `packages/core/src/modules/` from outside the core team. Thanks!',
  ].join('\n')
}

export interface IssueComment {
  id: number
  body: string
  authorLogin: string | null
}

export function findGuardComment(comments: IssueComment[]): IssueComment | null {
  return comments.find((c) => c.authorLogin === COMMENT_AUTHOR_LOGIN && c.body.includes(COMMENT_MARKER)) ?? null
}

export interface CommentDeps {
  listComments: () => Promise<IssueComment[]>
  createComment: (body: string) => Promise<void>
  updateComment: (id: number, body: string) => Promise<void>
}

export type CommentAction = 'created' | 'updated' | 'resolved' | 'unchanged' | 'none'

export async function syncComment(result: CoreEvaluateResult, deps: CommentDeps): Promise<CommentAction> {
  const existing = findGuardComment(await deps.listComments())
  if (hasViolation(result)) {
    const body = formatCommentMarkdown(result)
    if (!existing) {
      await deps.createComment(body)
      return 'created'
    }
    if (existing.body === body) return 'unchanged'
    await deps.updateComment(existing.id, body)
    return 'updated'
  }
  if (!existing) return 'none'
  const resolved = formatResolvedCommentMarkdown()
  if (existing.body === resolved) return 'unchanged'
  await deps.updateComment(existing.id, resolved)
  return 'resolved'
}

type RawFile = { filename?: string | null; status?: string | null; previous_filename?: string | null }

export function toFileChanges(files: ReadonlyArray<RawFile>): FileChange[] {
  return files
    .filter((f) => typeof f.filename === 'string' && f.filename.length > 0)
    .map((f) => ({
      filename: f.filename as string,
      status: typeof f.status === 'string' ? f.status : 'modified',
      previousFilename: typeof f.previous_filename === 'string' ? f.previous_filename : null,
    }))
}

const GITHUB_COMMIT_FILES_PAGE_SIZE = 300
const GITHUB_API_LIST_CAP = 3000

type RequestFn = (path: string, opts: { token: string; apiUrl: string }) => Promise<any>

export function buildGithubDeps({
  owner,
  repo,
  prNumber,
  token,
  apiUrl,
  expectedChangedFiles,
  expectedCommits,
  request = githubRequest,
}: {
  owner: string
  repo: string
  prNumber: number
  token: string
  apiUrl: string
  expectedChangedFiles?: number
  expectedCommits?: number
  request?: RequestFn
}): Omit<CoreEvaluateDeps, 'allowedLogins' | 'prAuthor'> {
  return {
    async listFileChanges() {
      const files = await paginate((page) =>
        request(`/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`, { token, apiUrl }),
      )
      if (typeof expectedChangedFiles === 'number' && files.length < expectedChangedFiles) {
        throw new Error(
          `GitHub PR #${prNumber} file list truncated (${files.length} returned < ${expectedChangedFiles} changed_files); refusing to pass core modules guard.`,
        )
      }
      return toFileChanges(files)
    },
    async listCommits() {
      const commits = await paginate((page) =>
        request(`/repos/${owner}/${repo}/pulls/${prNumber}/commits?per_page=100&page=${page}`, { token, apiUrl }),
      )
      if (typeof expectedCommits === 'number' && commits.length < expectedCommits) {
        throw new Error(
          `GitHub PR #${prNumber} commit list truncated (${commits.length} returned < ${expectedCommits} commits); refusing to pass core modules guard.`,
        )
      }
      return commits.map((c: any) => ({
        sha: c.sha,
        authorLogin: c.author?.login ?? null,
        authorType: c.author?.type ?? null,
        authorEmail: c.commit?.author?.email ?? null,
      }))
    },
    async getCommitFileChanges(sha: string) {
      const collected: RawFile[] = []
      for (let page = 1; ; page += 1) {
        const commit = await request(
          `/repos/${owner}/${repo}/commits/${sha}?per_page=${GITHUB_COMMIT_FILES_PAGE_SIZE}&page=${page}`,
          { token, apiUrl },
        )
        const batch = Array.isArray(commit?.files) ? commit.files : []
        collected.push(...batch)
        if (batch.length < GITHUB_COMMIT_FILES_PAGE_SIZE) break
        if (collected.length >= GITHUB_API_LIST_CAP) {
          throw new Error(
            `GitHub commit ${sha} file list reached API cap (${collected.length} files); refusing to pass core modules guard.`,
          )
        }
      }
      return toFileChanges(collected)
    },
  }
}

async function githubWrite(
  method: 'POST' | 'PATCH',
  path: string,
  body: unknown,
  { token, apiUrl }: { token: string; apiUrl: string },
): Promise<void> {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify(body),
  })
  if (!response.ok) {
    throw new Error(`GitHub API ${method} ${path} failed: ${response.status} ${await response.text()}`)
  }
}

export function buildGithubCommentDeps({ owner, repo, prNumber, token, apiUrl }: {
  owner: string
  repo: string
  prNumber: number
  token: string
  apiUrl: string
}): CommentDeps {
  const opts = { token, apiUrl }
  return {
    async listComments() {
      const comments = await paginate((page) =>
        githubRequest(`/repos/${owner}/${repo}/issues/${prNumber}/comments?per_page=100&page=${page}`, opts),
      )
      return comments.map((c: any) => ({ id: c.id, body: typeof c.body === 'string' ? c.body : '', authorLogin: c.user?.login ?? null }))
    },
    async createComment(body) {
      await githubWrite('POST', `/repos/${owner}/${repo}/issues/${prNumber}/comments`, { body }, opts)
    },
    async updateComment(id, body) {
      await githubWrite('PATCH', `/repos/${owner}/${repo}/issues/comments/${id}`, { body }, opts)
    },
  }
}

export async function main({ env = process.env }: { env?: NodeJS.ProcessEnv } = {}): Promise<number> {
  const token = env.GITHUB_TOKEN
  const apiUrl = env.GITHUB_API_URL || 'https://api.github.com'
  const [owner, repo] = (env.GITHUB_REPOSITORY || '').split('/')
  const eventPath = env.GITHUB_EVENT_PATH
  if (!token || !owner || !repo || !eventPath) {
    throw new Error('GITHUB_TOKEN, GITHUB_REPOSITORY and GITHUB_EVENT_PATH must be set.')
  }
  const event = JSON.parse(fs.readFileSync(eventPath, 'utf8'))
  const prNumber = event.pull_request?.number
  if (!prNumber) {
    throw new Error('This script must run on a pull_request or pull_request_target event.')
  }

  const expectedChangedFiles = typeof event.pull_request?.changed_files === 'number' ? event.pull_request.changed_files : undefined
  const expectedCommits = typeof event.pull_request?.commits === 'number' ? event.pull_request.commits : undefined

  const result = await evaluate({
    prAuthor: { login: event.pull_request.user?.login ?? null, type: event.pull_request.user?.type ?? null },
    ...buildGithubDeps({ owner, repo, prNumber, token, apiUrl, expectedChangedFiles, expectedCommits }),
    allowedLogins: ALLOWED_LOGINS,
  })
  const failed = hasViolation(result)

  try {
    const action = await syncComment(result, buildGithubCommentDeps({ owner, repo, prNumber, token, apiUrl }))
    if (action !== 'none') console.log(`Guard comment: ${action}.`)
  } catch (error) {
    console.log(`::warning::Could not sync the core modules guard PR comment: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (result.addedFiles.length === 0) {
    console.log('No new files under packages/core/src/modules/; nothing to do.')
    return 0
  }
  if (!failed) {
    console.log('The PR author and all commits adding files under packages/core/src/modules/ are core-team members.')
    return 0
  }

  const comment = formatCommentMarkdown(result)
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${comment.replace(`${COMMENT_MARKER}\n`, '')}\n`)
  }
  if (result.prAuthorViolation) {
    console.log(`::error::PR opened by ${result.prAuthorViolation}, who is not on the core team, adds files under packages/core/src/modules/: ${result.addedFiles.join(', ')}`)
  }
  for (const v of result.violations) {
    console.log(`::error::Commit ${v.sha.slice(0, 7)} by ${v.identity} adds files under packages/core/src/modules/: ${v.files.join(', ')}`)
  }
  console.log('::error::Only core-team members can add files to packages/core/src/modules/. Create a new npm package under packages/ instead — see the job summary or the PR comment.')
  return 1
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main()
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      console.error(error)
      process.exitCode = 1
    })
}
