#!/usr/bin/env node
// Blocks pull requests touching packages/enterprise/ or packages/enterprise-*/
// that were opened by, or contain a commit authored by, someone outside
// ALLOWED_LOGINS. Also blocks pull requests ADDING files under
// packages/core/src/modules/ (core modules rule) by the same people — only the
// core team (ALLOWED_LOGINS) may grow core modules; edits and new supporting
// files (tests, migrations, snapshots, locale files) are allowed. See .github/workflows/enterprise-contribution-guard.yml for
// how this is wired into CI, and CONTRIBUTING.md § Enterprise Module Contributions
// for the policy this enforces. Pure decision logic lives in `evaluate()`; `main()`
// is the only part that talks to the GitHub API, so the former is what
// scripts/__tests__ exercises directly, with fakes standing in for the GitHub
// calls. Run directly with `node` (no build step) — Node strips the type
// annotations.
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

export const ENTERPRISE_PREFIX = 'packages/enterprise/'
export const ENTERPRISE_PACKAGE_PREFIX = 'packages/enterprise-'

export function isEnterprisePath(filePath: string): boolean {
  if (filePath.startsWith(ENTERPRISE_PREFIX)) return true
  if (filePath.startsWith(ENTERPRISE_PACKAGE_PREFIX)) {
    const slashAfterSlug = filePath.indexOf('/', ENTERPRISE_PACKAGE_PREFIX.length)
    return slashAfterSlug > ENTERPRISE_PACKAGE_PREFIX.length
  }
  return false
}

// Keep in sync by hand; do not widen this to an org/team or association
// check — membership changes shouldn't silently grant enterprise write
// access. Derived from `git log` authorship on packages/enterprise/ across
// origin/main and the retired develop branch (everyone with merged history there).
export const ALLOWED_LOGINS: Set<string> = new Set([
  'pkarw',
  'patzick',
  'haxiorz',
  'mstaniaszek1998',
  'pat-lewczuk',
  'matgren',
  'zielivia',
  'andrzejewsky',
  'dominikpalatynski',
  'kmrosiek',
])

export interface CommitInfo {
  sha: string
  authorLogin: string | null
  authorType: string | null
  authorEmail: string | null
}

export interface Violation {
  sha: string
  identity: string
  files: string[]
}

export interface PrAuthor {
  login: string | null
  type: string | null
}

export interface EvaluateDeps {
  prAuthor: PrAuthor
  listFiles: () => Promise<string[]>
  listCommits: () => Promise<CommitInfo[]>
  getCommitFiles: (sha: string) => Promise<string[]>
  allowedLogins: Set<string>
}

export interface EvaluateResult {
  touchesEnterprise: boolean
  prAuthorViolation: string | null
  violations: Violation[]
}

export function isAllowedLogin(login: string | null | undefined, allowedLogins: Set<string>): boolean {
  return typeof login === 'string' && allowedLogins.has(login.toLowerCase())
}

export async function evaluate({ prAuthor, listFiles, listCommits, getCommitFiles, allowedLogins }: EvaluateDeps): Promise<EvaluateResult> {
  const files = await listFiles()
  if (!files.some((f) => isEnterprisePath(f))) {
    return { touchesEnterprise: false, prAuthorViolation: null, violations: [] }
  }

  // Commit author identity is resolved from the commit email, which anyone can
  // set to an allowlisted maintainer's (or a bot's) address, so the PR opener —
  // the authenticated account behind the PR — must be allowlisted as well.
  const prAuthorAllowed = prAuthor.type === 'Bot' || isAllowedLogin(prAuthor.login, allowedLogins)
  const prAuthorViolation = prAuthorAllowed ? null : prAuthor.login ? `@${prAuthor.login}` : 'unknown author'

  const commits = await listCommits()
  const violations: Violation[] = []

  for (const commit of commits) {
    if (commit.authorType === 'Bot') continue
    if (isAllowedLogin(commit.authorLogin, allowedLogins)) continue
    const commitFiles = await getCommitFiles(commit.sha)
    const enterpriseFiles = commitFiles.filter((filePath) => isEnterprisePath(filePath))
    if (enterpriseFiles.length === 0) continue

    violations.push({
      sha: commit.sha,
      identity: commit.authorLogin ? `@${commit.authorLogin}` : commit.authorEmail || 'unknown author',
      files: enterpriseFiles,
    })
  }

  return { touchesEnterprise: true, prAuthorViolation, violations }
}

export function formatSummaryMarkdown(violations: Violation[], prAuthorViolation: string | null = null): string {
  const lines = [
    '## Enterprise Contribution Guard',
    '',
    '`packages/enterprise/` and `packages/enterprise-*/` are commercial, proprietary software — only specific allowlisted accounts may author commits that touch them (see [CONTRIBUTING.md § Enterprise Module Contributions](https://github.com/open-mercato/open-mercato/blob/main/CONTRIBUTING.md#enterprise-module-contributions)).',
    '',
    ...(prAuthorViolation
      ? [`This PR was opened by ${prAuthorViolation}, who is not allowlisted for \`packages/enterprise/\` or \`packages/enterprise-*/\` — revert those changes or open a separate issue describing the change instead.`, '']
      : []),
    ...(violations.length > 0
      ? [
          'These commits need to be dropped from this PR; open a separate issue describing the change instead:',
          '',
          ...violations.map((v) => `- ${v.sha.slice(0, 7)} by ${v.identity}: ${v.files.map((f) => `\`${f}\``).join(', ')}`),
          '',
        ]
      : []),
  ]
  return lines.join('\n')
}

export const CORE_MODULES_PREFIX = 'packages/core/src/modules/'

const REPO_URL = 'https://github.com/open-mercato/open-mercato'
const EXAMPLE_PACKAGE_URL = `${REPO_URL}/tree/main/packages/cart`
const MODULE_DOCS_URL = 'https://docs.openmercato.com/framework/modules/overview'
const MODULE_DEV_GUIDE_URL = `${REPO_URL}/blob/main/.ai/docs/module-development.md`

export interface FileChange {
  filename: string
  status: string
  previousFilename: string | null
}

export interface CoreModulesEvaluateDeps {
  prAuthor: PrAuthor
  listFileChanges: () => Promise<FileChange[]>
  listCommits: () => Promise<CommitInfo[]>
  getCommitFileChanges: (sha: string) => Promise<FileChange[]>
  allowedLogins: Set<string>
}

export interface CoreModulesEvaluateResult {
  addedFiles: string[]
  prAuthorViolation: string | null
  violations: Violation[]
}

export function isCoreModulesPath(filePath: string | null | undefined): boolean {
  return typeof filePath === 'string' && filePath.startsWith(CORE_MODULES_PREFIX)
}

const TEST_DIR_SEGMENTS = new Set(['__tests__', '__integration__'])
const TEST_FILE_PATTERN = /\.(test|spec)\.[cm]?[jt]sx?$/
const MIGRATION_FILE_PATTERN = /^Migration[\w-]*\.ts$/
const MIGRATION_SNAPSHOT_PATTERN = /^\.snapshot-[\w.-]*\.json$/

export function isCoreModuleSupportingFile(filePath: string): boolean {
  const segments = filePath.slice(CORE_MODULES_PREFIX.length).split('/')
  const basename = segments[segments.length - 1]
  const dirs = segments.slice(0, -1)
  if (dirs.some((d) => TEST_DIR_SEGMENTS.has(d))) return true
  if (TEST_FILE_PATTERN.test(basename)) return true
  if (dirs.includes('migrations') && (MIGRATION_FILE_PATTERN.test(basename) || MIGRATION_SNAPSHOT_PATTERN.test(basename))) return true
  if (dirs.includes('i18n') && basename.endsWith('.json')) return true
  return false
}

export function isNewCoreModuleFile(change: FileChange): boolean {
  if (!isCoreModulesPath(change.filename)) return false
  if (isCoreModuleSupportingFile(change.filename)) return false
  if (change.status === 'added' || change.status === 'copied') return true
  if (change.status === 'renamed') return !isCoreModulesPath(change.previousFilename)
  return false
}

export function hasCoreModulesViolation(result: CoreModulesEvaluateResult): boolean {
  return result.prAuthorViolation !== null || result.violations.length > 0
}

export function singleLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]+/g, ' ')
}

export function escapeAnnotationData(text: string): string {
  return text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

export function formatCoreModulesAnnotations(result: CoreModulesEvaluateResult): string[] {
  const error = (message: string) => `::error title=Core modules guard::${escapeAnnotationData(message)}`
  const blocked = result.addedFiles.join(', ')
  return [
    ...(result.prAuthorViolation
      ? [error(`PR opened by ${result.prAuthorViolation}, who is not on the core team, adds new files under packages/core/src/modules/: ${blocked}`)]
      : []),
    ...result.violations.map((v) =>
      error(`Commit ${v.sha.slice(0, 7)} by ${v.identity} adds new files under packages/core/src/modules/: ${v.files.join(', ')}`),
    ),
    error('Only core-team members can add files to packages/core/src/modules/. Put new code in its own npm package under packages/ (e.g. packages/<your-package>/src/modules/<your_module>/, modeled on packages/cart) — see the job summary.'),
  ]
}

export function inlineCode(text: string): string {
  return `\`${singleLine(text).replace(/`/g, '')}\``
}

export async function evaluateCoreModules({
  prAuthor,
  listFileChanges,
  listCommits,
  getCommitFileChanges,
  allowedLogins,
}: CoreModulesEvaluateDeps): Promise<CoreModulesEvaluateResult> {
  const changes = await listFileChanges()
  const addedFiles = [...new Set(changes.filter(isNewCoreModuleFile).map((change) => change.filename))]
    .sort((leftPath, rightPath) => (leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0))
  if (addedFiles.length === 0) {
    return { addedFiles, prAuthorViolation: null, violations: [] }
  }

  const prAuthorAllowed = prAuthor.type === 'Bot' || isAllowedLogin(prAuthor.login, allowedLogins)
  const prAuthorViolation = prAuthorAllowed ? null : prAuthor.login ? `@${prAuthor.login}` : 'unknown author'

  const added = new Set(addedFiles)
  const violations: Violation[] = []
  for (const commit of await listCommits()) {
    if (commit.authorType === 'Bot') continue
    if (isAllowedLogin(commit.authorLogin, allowedLogins)) continue
    // A core-team PR's commits whose email GitHub cannot link to an account
    // (no login) are treated as the opener's; only known outside logins fail.
    if (prAuthorAllowed && !commit.authorLogin) continue
    const commitChanges = await getCommitFileChanges(commit.sha)
    const files = [...new Set(commitChanges.filter((c) => isNewCoreModuleFile(c) && added.has(c.filename)).map((c) => c.filename))]
    if (files.length === 0) continue
    violations.push({
      sha: commit.sha,
      identity: commit.authorLogin ? `@${commit.authorLogin}` : commit.authorEmail ? inlineCode(commit.authorEmail) : 'unknown author',
      files,
    })
  }

  return { addedFiles, prAuthorViolation, violations }
}

export function formatCoreModulesSummaryMarkdown({ addedFiles, prAuthorViolation, violations }: CoreModulesEvaluateResult): string {
  return [
    '## Core Modules Contribution Guard',
    '',
    'Only core-team members can add new files under `packages/core/src/modules/`, so this check is failing.',
    '',
    '### What was blocked',
    '',
    ...addedFiles.map((f) => `- ${inlineCode(f)}`),
    '',
    ...(prAuthorViolation ? [`This PR was opened by ${prAuthorViolation}, who is not on the core team.`, ''] : []),
    ...(violations.length > 0
      ? [
          'Commits adding these files by authors outside the core team:',
          '',
          ...violations.map((v) => `- ${v.sha.slice(0, 7)} by ${v.identity}: ${v.files.map(inlineCode).join(', ')}`),
          '',
        ]
      : []),
    '### Why',
    '',
    'Core modules ship with every Open Mercato install and are maintained by the core team, so only core-team members can add to them. Fixes to existing core files are still welcome — this check only blocks *new* files (new tests, migrations, migration snapshots and locale files are fine).',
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
    `Copy the layout of an existing package such as [\`packages/cart\`](${EXAMPLE_PACKAGE_URL}), and see [Module authoring](${MODULE_DOCS_URL}) and the [module development quick reference](${MODULE_DEV_GUIDE_URL}). Then remove the files above from this PR and push — the check re-runs automatically.`,
    '',
    'If this is a fix to an existing core module that really needs a new file, ask a core-team member to take over the PR.',
    '',
  ].join('\n')
}

export function toFileChanges(
  files: ReadonlyArray<{ filename?: string | null; status?: string | null; previous_filename?: string | null }>,
): FileChange[] {
  return files
    .filter((f) => typeof f.filename === 'string' && f.filename.length > 0)
    .map((f) => ({
      filename: f.filename as string,
      status: typeof f.status === 'string' ? f.status : 'modified',
      previousFilename: typeof f.previous_filename === 'string' ? f.previous_filename : null,
    }))
}

async function paginate<T>(fetchPage: (page: number) => Promise<T[]>): Promise<T[]> {
  const results: T[] = []
  let page = 1
  for (;;) {
    const items = await fetchPage(page)
    results.push(...items)
    if (items.length < 100) break
    page += 1
  }
  return results
}

interface GithubRequestOptions {
  token: string
  apiUrl: string
}

async function githubRequest(path: string, { token, apiUrl }: GithubRequestOptions): Promise<any> {
  const response = await fetch(`${apiUrl}${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
  })
  if (!response.ok) {
    throw new Error(`GitHub API ${path} failed: ${response.status} ${await response.text()}`)
  }
  return response.json()
}

export function extractGitHubFilePaths(
  files: ReadonlyArray<{ filename?: string | null; previous_filename?: string | null }>,
): string[] {
  const seen = new Set<string>()
  for (const file of files) {
    if (typeof file.filename === 'string' && file.filename.length > 0) {
      seen.add(file.filename)
    }
    if (typeof file.previous_filename === 'string' && file.previous_filename.length > 0) {
      seen.add(file.previous_filename)
    }
  }
  return [...seen]
}

const GITHUB_COMMIT_FILES_PAGE_SIZE = 300
const GITHUB_API_LIST_CAP = 3000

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
  request?: (path: string, opts: { token: string; apiUrl: string }) => Promise<any>
}): Omit<EvaluateDeps, 'allowedLogins' | 'prAuthor'> & Pick<CoreModulesEvaluateDeps, 'listFileChanges' | 'getCommitFileChanges'> {
  type RawFile = { filename?: string | null; status?: string | null; previous_filename?: string | null }
  let prFiles: Promise<RawFile[]> | null = null
  let prCommits: Promise<CommitInfo[]> | null = null
  const commitFiles = new Map<string, Promise<RawFile[]>>()

  const loadPrFiles = async (): Promise<RawFile[]> => {
    const files = await paginate((page) =>
      request(`/repos/${owner}/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`, { token, apiUrl }),
    )
    if (typeof expectedChangedFiles === 'number' && files.length < expectedChangedFiles) {
      throw new Error(
        `GitHub PR #${prNumber} file list truncated (${files.length} returned < ${expectedChangedFiles} changed_files); refusing to pass enterprise guard.`,
      )
    }
    return files
  }

  const loadPrCommits = async (): Promise<CommitInfo[]> => {
    const commits = await paginate((page) =>
      request(`/repos/${owner}/${repo}/pulls/${prNumber}/commits?per_page=100&page=${page}`, { token, apiUrl }),
    )
    if (typeof expectedCommits === 'number' && commits.length < expectedCommits) {
      throw new Error(
        `GitHub PR #${prNumber} commit list truncated (${commits.length} returned < ${expectedCommits} commits); refusing to pass enterprise guard.`,
      )
    }
    return commits.map((c: any) => ({
      sha: c.sha,
      authorLogin: c.author?.login ?? null,
      authorType: c.author?.type ?? null,
      authorEmail: c.commit?.author?.email ?? null,
    }))
  }

  const loadCommitFiles = async (sha: string): Promise<RawFile[]> => {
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
          `GitHub commit ${sha} file list reached API cap (${collected.length} files); refusing to pass enterprise guard.`,
        )
      }
    }
    return collected
  }

  const prFilesOnce = () => (prFiles ??= loadPrFiles())
  const commitFilesOnce = (sha: string) => {
    let cached = commitFiles.get(sha)
    if (!cached) {
      cached = loadCommitFiles(sha)
      commitFiles.set(sha, cached)
    }
    return cached
  }

  return {
    listFiles: async () => extractGitHubFilePaths(await prFilesOnce()),
    listFileChanges: async () => toFileChanges(await prFilesOnce()),
    listCommits: () => (prCommits ??= loadPrCommits()),
    getCommitFiles: async (sha: string) => extractGitHubFilePaths(await commitFilesOnce(sha)),
    getCommitFileChanges: async (sha: string) => toFileChanges(await commitFilesOnce(sha)),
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
    throw new Error('This script must run on a pull_request event.')
  }

  const expectedChangedFiles = typeof event.pull_request?.changed_files === 'number'
    ? event.pull_request.changed_files
    : undefined
  const expectedCommits = typeof event.pull_request?.commits === 'number'
    ? event.pull_request.commits
    : undefined

  const prAuthor = { login: event.pull_request.user?.login ?? null, type: event.pull_request.user?.type ?? null }
  const deps = buildGithubDeps({ owner, repo, prNumber, token, apiUrl, expectedChangedFiles, expectedCommits })
  const enterpriseFailed = reportEnterprise(
    await evaluate({ prAuthor, ...deps, allowedLogins: ALLOWED_LOGINS }),
    env,
  )
  const coreModulesFailed = reportCoreModules(
    await evaluateCoreModules({ prAuthor, ...deps, allowedLogins: ALLOWED_LOGINS }),
    env,
  )
  return enterpriseFailed || coreModulesFailed ? 1 : 0
}

function reportEnterprise({ touchesEnterprise, prAuthorViolation, violations }: EvaluateResult, env: NodeJS.ProcessEnv): boolean {
  if (!touchesEnterprise) {
    console.log('No packages/enterprise/ or packages/enterprise-*/ files changed; nothing to do.')
    return false
  }
  if (!prAuthorViolation && violations.length === 0) {
    console.log('The PR author and all commits touching packages/enterprise/ or packages/enterprise-*/ are allowlisted.')
    return false
  }

  const summary = formatSummaryMarkdown(violations, prAuthorViolation)
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary}\n`)
  }
  if (prAuthorViolation) {
    console.log(`::error::PR opened by ${prAuthorViolation}, who is not allowlisted, touches packages/enterprise/ or packages/enterprise-*/.`)
  }
  for (const v of violations) {
    console.log(`::error::Commit ${v.sha.slice(0, 7)} by ${v.identity} touches enterprise packages: ${v.files.join(', ')}`)
  }
  if (violations.length > 0) {
    console.log(`::error::${violations.length} commit(s) by non-allowlisted authors touch packages/enterprise/ or packages/enterprise-*/. See the job summary.`)
  }
  return true
}

function reportCoreModules(result: CoreModulesEvaluateResult, env: NodeJS.ProcessEnv): boolean {
  if (result.addedFiles.length === 0) {
    console.log('No new files under packages/core/src/modules/; core modules rule has nothing to do.')
    return false
  }
  if (!hasCoreModulesViolation(result)) {
    console.log('The PR author and all commits adding files under packages/core/src/modules/ are core-team members.')
    return false
  }

  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${formatCoreModulesSummaryMarkdown(result)}\n`)
  }
  for (const line of formatCoreModulesAnnotations(result)) console.log(line)
  return true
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
