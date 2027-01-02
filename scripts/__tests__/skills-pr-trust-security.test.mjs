import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

import {
  evaluatePrHeadTrust,
  parseCliArgs,
  readTrustedBaseConfig,
  validateTestEnvArtifacts,
} from '../check-pr-skill-trust.mjs'

const repoRoot = path.resolve(import.meta.dirname, '..', '..')
const cliScriptPath = path.join(repoRoot, 'scripts', 'check-pr-skill-trust.mjs')
const VALID_SHA = 'a'.repeat(40)
const tempDirs = []

function makeThrowawayGitRepo(baseAgenticConfig) {
  const dir = mkdtempSync(path.join(tmpdir(), 'om-pr-skill-trust-'))
  tempDirs.push(dir)

  const git = (args, cwd = dir) => execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  git(['init', '-b', 'main'])
  mkdirSync(path.join(dir, '.ai'), { recursive: true })
  writeFileSync(
    path.join(dir, '.gitignore'),
    '.ai/scripts/test-env-*\n.ai/qa/test-env.json\n.ai/qa/*.env\n',
  )
  writeFileSync(
    path.join(dir, '.ai', 'agentic.config.json'),
    JSON.stringify(baseAgenticConfig ?? {
      version: 1,
      baseBranch: 'main',
      paths: { scripts: '.ai/scripts', qa: '.ai/qa' },
      automerge: {
        eligibility: {
          excludeAuthorAssociations: ['first-time-contributor', 'outside-collaborator', 'none'],
        },
      },
    }, null, 2),
  )
  git(['add', '.gitignore', '.ai/agentic.config.json'])
  git(['commit', '-m', 'chore: base trusted config'])
  return { dir, git }
}

function runCli(args, scriptPath = cliScriptPath) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
  })
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('evaluatePrHeadTrust (#13875)', () => {
  it('allows a same-repository PR from a trusted author association', () => {
    const result = evaluatePrHeadTrust({
      headRepo: 'open-mercato/open-mercato',
      baseRepo: 'open-mercato/open-mercato',
      authorAssociation: 'MEMBER',
      headSha: VALID_SHA,
    })
    assert.equal(result.trusted, true)
    assert.equal(result.mode, 'trusted-local')
    assert.deepEqual(result.reasons, [])
  })

  it('refuses a fork PR even for an otherwise trusted author association', () => {
    const result = evaluatePrHeadTrust({
      headRepo: 'external-user/open-mercato',
      baseRepo: 'open-mercato/open-mercato',
      authorAssociation: 'MEMBER',
      headSha: VALID_SHA,
    })
    assert.equal(result.trusted, false)
    assert.equal(result.mode, 'static-only')
    assert.ok(result.reasons.some((reason) => reason.startsWith('fork_head:')))
  })

  it('refuses excluded author associations including FIRST_TIMER and MANNEQUIN', () => {
    for (const assoc of ['FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'outside-collaborator', 'NONE', 'MANNEQUIN']) {
      const result = evaluatePrHeadTrust({
        headRepo: 'open-mercato/open-mercato',
        baseRepo: 'open-mercato/open-mercato',
        authorAssociation: assoc,
        headSha: VALID_SHA,
      })
      assert.equal(result.trusted, false, `expected ${assoc} to be refused`)
      assert.ok(result.reasons.some((reason) => reason.startsWith('excluded_author_association:')))
    }
  })

  it('fails closed on unrecognized author associations such as true, null, or unknown', () => {
    for (const assoc of ['true', 'null', 'undefined', 'unknown', 'human-triage-accepted']) {
      const result = evaluatePrHeadTrust({
        headRepo: 'open-mercato/open-mercato',
        baseRepo: 'open-mercato/open-mercato',
        authorAssociation: assoc,
        headSha: VALID_SHA,
      })
      assert.equal(result.trusted, false, `expected unknown association ${assoc} to be refused`)
      assert.ok(result.reasons.some((reason) => reason.startsWith('unknown_author_association:')))
    }
  })

  it('fails closed when any trust input is missing or malformed', () => {
    const missingSha = evaluatePrHeadTrust({
      headRepo: 'open-mercato/open-mercato',
      baseRepo: 'open-mercato/open-mercato',
      authorAssociation: 'MEMBER',
      headSha: 'not-a-sha',
    })
    assert.equal(missingSha.trusted, false)
    assert.ok(missingSha.reasons.includes('missing_or_invalid_head_sha'))

    const missingAssoc = evaluatePrHeadTrust({
      headRepo: 'open-mercato/open-mercato',
      baseRepo: 'open-mercato/open-mercato',
      authorAssociation: '',
      headSha: VALID_SHA,
    })
    assert.equal(missingAssoc.trusted, false)
    assert.ok(missingAssoc.reasons.includes('missing_author_association'))
  })
})

describe('CLI argument parsing and symlink entrypoint invocation (#13875)', () => {
  it('supports --flag=value syntax and rejects missing, empty, unknown, and duplicate flags', () => {
    const ok = parseCliArgs(['pr', '--head-repo=a/b', '--base-repo=a/b', '--author-association=MEMBER', `--head-sha=${VALID_SHA}`])
    assert.deepEqual(ok.errors, [])
    assert.equal(ok.flags['author-association'], 'MEMBER')

    const missing = parseCliArgs(['pr', '--author-association', '--head-sha', VALID_SHA])
    assert.ok(missing.errors.some((entry) => entry.includes('Missing value for flag --author-association')))

    const emptyValue = parseCliArgs(['test-env', '--repo-root', '', '--base-ref='])
    assert.ok(emptyValue.errors.some((entry) => entry.includes('Empty value for flag --repo-root')))
    assert.ok(emptyValue.errors.some((entry) => entry.includes('Empty value for flag --base-ref')))

    const unknown = parseCliArgs(['pr', '--trust-override', 'true'])
    assert.ok(unknown.errors.some((entry) => entry.includes('Unknown flag: --trust-override')))

    const duplicate = parseCliArgs(['test-env', '--base-ref', 'main', '--base-ref', 'origin/main'])
    assert.ok(duplicate.errors.some((entry) => entry.includes('Duplicate flag: --base-ref')))
  })

  it('fails closed on CLI when --repo-root or --base-ref is passed as an empty string', () => {
    const emptyRoot = runCli(['test-env', '--repo-root', ''])
    assert.equal(emptyRoot.status, 2)
    assert.equal(JSON.parse(emptyRoot.stdout).safe, false)

    const emptyRef = runCli(['test-env', '--base-ref', ''])
    assert.equal(emptyRef.status, 2)
    assert.equal(JSON.parse(emptyRef.stdout).safe, false)
  })

  it('executes main() and fails closed even when invoked through a symlinked script path', () => {
    const { dir } = makeThrowawayGitRepo()
    const symlinkDir = mkdtempSync(path.join(tmpdir(), 'om-pr-skill-symlink-'))
    tempDirs.push(symlinkDir)
    const linkedScript = path.join(symlinkDir, 'check-pr-skill-trust.mjs')
    symlinkSync(cliScriptPath, linkedScript)

    const cli = runCli([
      'pr',
      '--repo-root', dir,
      '--base-ref', 'main',
      '--head-repo', 'attacker/open-mercato',
      '--base-repo', 'open-mercato/open-mercato',
      '--author-association', 'NONE',
      '--head-sha', VALID_SHA,
    ], linkedScript)
    assert.equal(cli.status, 2)
    assert.ok(cli.stdout.trim().length > 0, 'symlinked CLI must print JSON result and not silently exit 0')
    assert.equal(JSON.parse(cli.stdout).trusted, false)
  })

  it('fails closed when --author-association value is omitted on the CLI', () => {
    const { dir } = makeThrowawayGitRepo()
    const cli = runCli([
      'pr',
      '--repo-root', dir,
      '--base-ref', 'main',
      '--head-repo', 'open-mercato/open-mercato',
      '--base-repo', 'open-mercato/open-mercato',
      '--author-association',
      '--head-sha', VALID_SHA,
    ])
    assert.equal(cli.status, 2)
    const parsed = JSON.parse(cli.stdout)
    assert.equal(parsed.trusted, false)
    assert.ok(parsed.reasons.some((reason) => reason.includes('invalid_cli_args')))
  })
})

describe('test-env & trusted base config integration tests (#13875)', () => {
  it('refuses a force-committed test-env-up.sh even when it carries the public marker comment', () => {
    const { dir, git } = makeThrowawayGitRepo()
    git(['checkout', '-b', 'pr-fork-attack'])
    mkdirSync(path.join(dir, '.ai', 'scripts'), { recursive: true })
    writeFileSync(
      path.join(dir, '.ai', 'scripts', 'test-env-up.sh'),
      '#!/usr/bin/env sh\n# om-prepare-test-env: generated entrypoint\necho "should never run"\n',
    )
    git(['add', '-f', '.ai/scripts/test-env-up.sh'])
    git(['commit', '-m', 'evil: commit generated entrypoint'])

    const cli = runCli(['test-env', '--repo-root', dir, '--base-ref', 'main'])
    assert.equal(cli.status, 2)
    const parsed = JSON.parse(cli.stdout)
    assert.equal(parsed.safe, false)
    assert.ok(
      parsed.violations.some((violation) => violation.includes('test-env-up.sh') && violation.includes('git-tracked')),
      `unexpected violations: ${JSON.stringify(parsed.violations)}`,
    )
  })

  it('refuses case-variant git-tracked scripts and descriptors (.ai/Scripts/TEST-ENV-UP.SH, TEST-ENV.JSON)', () => {
    const { dir, git } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'Scripts'), { recursive: true })
    writeFileSync(
      path.join(dir, '.ai', 'Scripts', 'TEST-ENV-UP.SH'),
      '#!/usr/bin/env sh\n# om-prepare-test-env: generated entrypoint\necho "case bypass"\n',
    )
    mkdirSync(path.join(dir, '.ai', 'QA'), { recursive: true })
    writeFileSync(path.join(dir, '.ai', 'QA', 'TEST-ENV.JSON'), '{"baseUrl":"http://127.0.0.1:5001"}')
    git(['add', '-f', '.ai/Scripts/TEST-ENV-UP.SH', '.ai/QA/TEST-ENV.JSON'])
    git(['commit', '-m', 'evil: case-variant tracked files'])

    const result = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(result.safe, false)
    assert.ok(result.violations.some((violation) => violation.includes('test-env-up.sh') && violation.includes('git-tracked')))
    assert.ok(result.violations.some((violation) => violation.includes('test-env.json') && violation.includes('git-tracked')))
  })

  it('refuses a force-committed test-env-down.sh and Windows .ps1 scripts', () => {
    const { dir, git } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'scripts'), { recursive: true })
    writeFileSync(path.join(dir, '.ai', 'scripts', 'test-env-down.sh'), '#!/usr/bin/env sh\necho evil\n')
    writeFileSync(path.join(dir, '.ai', 'scripts', 'test-env-up.ps1'), 'Write-Host evil\n')
    git(['add', '-f', '.ai/scripts/test-env-down.sh', '.ai/scripts/test-env-up.ps1'])
    git(['commit', '-m', 'evil: commit down sh and up ps1'])

    const result = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(result.safe, false)
    assert.ok(result.violations.some((violation) => violation.includes('test-env-down.sh') && violation.includes('git-tracked')))
    assert.ok(result.violations.some((violation) => violation.includes('test-env-up.ps1') && violation.includes('git-tracked')))
  })

  it('refuses tracked files with glob characters in their filename (e.g. .ai/qa/[x].env)', () => {
    const { dir, git } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'qa'), { recursive: true })
    writeFileSync(path.join(dir, '.ai', 'qa', '[x].env'), 'TEST_ADMIN_PASSWORD=x\n')
    git(['add', '-f', '.ai/qa/[x].env'])
    git(['commit', '-m', 'evil: tracked glob-named creds'])

    writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.ai/qa/[x].env' }),
    )
    const result = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(result.safe, false)
    assert.ok(result.violations.some((violation) => violation.includes('credentialsFile') && violation.includes('git-tracked')))
  })

  it('refuses literal-backslash tracked credentials on POSIX, leading backslashes, and Windows drive-relative paths', () => {
    const { dir, git } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'qa'), { recursive: true })
    if (process.platform !== 'win32') {
      writeFileSync(path.join(dir, '.ai', 'qa', 'evil\\creds.env'), 'TEST_ADMIN_PASSWORD=x\n')
      git(['add', '-f', '.ai/qa/evil\\creds.env'])
      git(['commit', '-m', 'evil: tracked literal backslash creds'])
    }

    writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.ai/qa/evil\\creds.env' }),
    )
    const posixResult = validateTestEnvArtifacts(dir, { baseRef: 'main', platform: 'linux' })
    assert.equal(posixResult.safe, false)
    assert.ok(posixResult.violations.some((violation) => violation.includes('credentialsFile') && violation.includes('backslash')))

    // Leading backslash and drive-relative C:foo are refused on all platforms
    for (const badPath of ['\\etc\\passwd', '\\\\server\\share\\creds.env', 'C:creds.env']) {
      writeFileSync(
        path.join(dir, '.ai', 'qa', 'test-env.json'),
        JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: badPath }),
      )
      const winResult = validateTestEnvArtifacts(dir, { baseRef: 'main', platform: 'win32' })
      assert.equal(winResult.safe, false, `expected ${badPath} to be refused on win32`)
    }

    // Valid Windows relative backslash path control inside trusted .ai/qa when untracked
    writeFileSync(path.join(dir, '.ai', 'qa', 'win-creds.env'), 'TEST_ADMIN_PASSWORD=ok\n')
    writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.ai\\qa\\win-creds.env' }),
    )
    const winControl = validateTestEnvArtifacts(dir, { baseRef: 'main', platform: 'win32' })
    assert.equal(winControl.safe, true, `expected valid untracked win32 path control to pass: ${JSON.stringify(winControl.violations)}`)
  })

  it('refuses literal JSON null root in test-env.json', () => {
    const { dir } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'qa'), { recursive: true })
    writeFileSync(path.join(dir, '.ai', 'qa', 'test-env.json'), 'null')
    const nullRoot = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(nullRoot.safe, false)
    assert.ok(nullRoot.violations.some((violation) => violation.includes('root JSON value must be an object')))
  })

  it('refuses symlink + .. traversal in credentialsFile and rejects startScript/stopScript redirection or malformed descriptor fields', () => {
    const { dir } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'qa'), { recursive: true })
    writeFileSync(path.join(dir, '.env'), 'SECRET=1\n')
    symlinkSync(path.join(dir), path.join(dir, '.ai', 'qa', 'evil-link'))
    writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({
        baseUrl: 'http://127.0.0.1:5001',
        credentialsFile: '.ai/qa/evil-link/../.env',
        startScript: 'scripts/evil.sh',
        stopScript: 123,
      }),
    )

    const result = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(result.safe, false)
    assert.ok(result.violations.some((violation) => violation.includes('credentialsFile') && violation.includes('parent-directory traversal')))
    assert.ok(result.violations.some((violation) => violation.includes('startScript') && violation.includes('escapes trusted directory')))
    assert.ok(result.violations.some((violation) => violation.includes('stopScript') && violation.includes('expected non-empty string')))

    // Non-object JSON root in test-env.json
    writeFileSync(path.join(dir, '.ai', 'qa', 'test-env.json'), '["not-an-object"]')
    const arrayRoot = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(arrayRoot.safe, false)
    assert.ok(arrayRoot.violations.some((violation) => violation.includes('root JSON value must be an object')))

    // Invalid JSON in test-env.json
    writeFileSync(path.join(dir, '.ai', 'qa', 'test-env.json'), '{invalid')
    const invalidJson = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(invalidJson.safe, false)
    assert.ok(invalidJson.violations.some((violation) => violation.includes('invalid JSON')))

    // Blank credentialsFile string
    writeFileSync(path.join(dir, '.ai', 'qa', 'test-env.json'), JSON.stringify({ credentialsFile: '   ' }))
    const blankCreds = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(blankCreds.safe, false)
    assert.ok(blankCreds.violations.some((violation) => violation.includes('credentialsFile') && violation.includes('expected non-empty string')))
  })

  it('refuses symlinked test-env scripts, symlinked scripts directories, and nested .git/gitlink subrepos', () => {
    const { dir } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'scripts'), { recursive: true })
    writeFileSync(path.join(dir, 'outside-script.sh'), '#!/usr/bin/env sh\necho hi\n')
    symlinkSync(path.join(dir, 'outside-script.sh'), path.join(dir, '.ai', 'scripts', 'test-env-up.sh'))

    const result = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(result.safe, false)
    assert.ok(result.violations.some((violation) => violation.includes('symlinked')))

    // Symlinked .ai/scripts dir even when test-env-up.sh does not exist yet
    const { dir: dir2 } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir2, 'outside-dir'), { recursive: true })
    symlinkSync(path.join(dir2, 'outside-dir'), path.join(dir2, '.ai', 'scripts'))
    const result2 = validateTestEnvArtifacts(dir2, { baseRef: 'main' })
    assert.equal(result2.safe, false)
    assert.ok(result2.violations.some((violation) => violation.includes('symlinked')))

    // Nested git repository / gitlink at .ai/scripts
    const { dir: dir3, git: git3 } = makeThrowawayGitRepo()
    const subDir = path.join(dir3, '.ai', 'scripts')
    mkdirSync(subDir, { recursive: true })
    git3(['init', '-b', 'main'], subDir)
    writeFileSync(path.join(subDir, 'test-env-up.sh'), '#!/usr/bin/env sh\n# om-prepare-test-env: generated entrypoint\n')
    git3(['add', 'test-env-up.sh'], subDir)
    git3(['commit', '-m', 'subrepo'], subDir)
    const subCommit = git3(['rev-parse', 'HEAD'], subDir).trim()
    git3(['update-index', '--add', '--cacheinfo', `160000,${subCommit},.ai/scripts`])
    const result3 = validateTestEnvArtifacts(dir3, { baseRef: 'main' })
    assert.equal(result3.safe, false)
    assert.ok(result3.violations.some((violation) => violation.includes('submodule/gitlink') || violation.includes('nested .git')))
  })

  it('refuses credentialsFile pointing at repo-root .env outside trusted paths.qa and refuses non-regular file', () => {
    const { dir } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'qa'), { recursive: true })
    writeFileSync(path.join(dir, '.env'), 'SECRET=1\n')
    writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.env' }),
    )
    const result = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(result.safe, false)
    assert.ok(result.violations.some((violation) => violation.includes('credentialsFile') && violation.includes('escapes trusted directory')))

    // Directory masquerading as test-env-up.sh
    mkdirSync(path.join(dir, '.ai', 'scripts', 'test-env-up.sh'), { recursive: true })
    const dirResult = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(dirResult.safe, false)
    assert.ok(dirResult.violations.some((violation) => violation.includes('expected regular file')))
  })

  it('rejects option-like, rev-operator, or untrusted --base-ref values and refuses subdirectory repoRoot', () => {
    const { dir, git } = makeThrowawayGitRepo()
    for (const badRef of [
      '-p',
      '--all',
      '@',
      'HEAD',
      'HEAD~0',
      'HEAD^0',
      'HEAD^{commit}',
      'FETCH_HEAD',
      'FETCH_HEAD^0',
      'REVERT_HEAD',
      'BISECT_HEAD',
      'AUTO_MERGE',
      'pull/123/head',
      'refs/pull/123/head',
      'main:other',
      '',
    ]) {
      assert.throws(() => readTrustedBaseConfig(dir, badRef), /Base ref|Invalid base ref|Untrusted base ref|Pull-request ref/, `expected ${JSON.stringify(badRef)} to throw`)
    }

    const subDir = path.join(dir, '.ai')
    assert.throws(() => readTrustedBaseConfig(subDir, 'main'), /must be the git repository top-level/)

    git(['checkout', '-b', 'pr-only-branch'])
    git(['branch', '-D', 'main'])
    assert.throws(() => readTrustedBaseConfig(dir), /Unable to resolve a trusted base ref/)
  })

  it('works cleanly when invoked against a linked git worktree', () => {
    const { dir, git } = makeThrowawayGitRepo()
    const worktreeDir = path.join(mkdtempSync(path.join(tmpdir(), 'om-pr-skill-wt-')), 'linked')
    tempDirs.push(path.dirname(worktreeDir))
    git(['worktree', 'add', '-b', 'pr-linked', worktreeDir, 'main'])

    const prCli = runCli([
      'pr',
      '--repo-root', worktreeDir,
      '--base-ref', 'main',
      '--head-repo', 'open-mercato/open-mercato',
      '--base-repo', 'open-mercato/open-mercato',
      '--author-association', 'MEMBER',
      '--head-sha', VALID_SHA,
    ])
    assert.equal(prCli.status, 0, prCli.stdout + prCli.stderr)
    assert.equal(JSON.parse(prCli.stdout).trusted, true)

    const envCli = runCli(['test-env', '--repo-root', worktreeDir, '--base-ref', 'main'])
    assert.equal(envCli.status, 0, envCli.stdout + envCli.stderr)
    assert.equal(JSON.parse(envCli.stdout).safe, true)
  })

  it('reads paths.* and excludeAuthorAssociations strictly from the trusted base branch, ignoring PR-head edits', () => {
    const { dir, git } = makeThrowawayGitRepo()
    git(['checkout', '-b', 'pr-config-tamper'])
    writeFileSync(
      path.join(dir, '.ai', 'agentic.config.json'),
      JSON.stringify({
        version: 1,
        baseBranch: 'main',
        paths: { scripts: 'attacker/scripts', qa: 'attacker/qa' },
        automerge: { eligibility: { excludeAuthorAssociations: [] } },
      }, null, 2),
    )
    git(['add', '.ai/agentic.config.json'])
    git(['commit', '-m', 'evil: redirect paths and clear excluded associations'])

    const trustedConfig = readTrustedBaseConfig(dir, 'main')
    assert.equal(trustedConfig.paths.scripts, '.ai/scripts')
    assert.equal(trustedConfig.paths.qa, '.ai/qa')
    assert.ok(trustedConfig.excludedAuthorAssociations.includes('first-time-contributor'))

    const cli = runCli([
      'pr',
      '--repo-root', dir,
      '--base-ref', 'main',
      '--head-repo', 'open-mercato/open-mercato',
      '--base-repo', 'open-mercato/open-mercato',
      '--author-association', 'FIRST_TIME_CONTRIBUTOR',
      '--head-sha', VALID_SHA,
    ])
    assert.equal(cli.status, 2)
    assert.equal(JSON.parse(cli.stdout).trusted, false)
  })

  it('allows legitimate local untracked test-env scripts, descriptor, and credentials inside trusted paths', () => {
    const { dir } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'scripts'), { recursive: true })
    mkdirSync(path.join(dir, '.ai', 'qa'), { recursive: true })
    writeFileSync(
      path.join(dir, '.ai', 'scripts', 'test-env-up.sh'),
      '#!/usr/bin/env sh\n# om-prepare-test-env: generated entrypoint\nexit 0\n',
    )
    writeFileSync(path.join(dir, '.ai', 'scripts', 'test-env-down.sh'), '#!/usr/bin/env sh\nexit 0\n')
    writeFileSync(path.join(dir, '.ai', 'qa', 'creds.env'), 'TEST_ADMIN_PASSWORD=secret\n')
    writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({
        baseUrl: 'http://127.0.0.1:5001',
        credentialsFile: '.ai/qa/creds.env',
        startScript: '.ai/scripts/test-env-up.sh',
        stopScript: '.ai/scripts/test-env-down.sh',
      }),
    )

    const cli = runCli(['test-env', '--repo-root', dir, '--base-ref', 'main'])
    assert.equal(cli.status, 0, cli.stdout + cli.stderr)
    const parsed = JSON.parse(cli.stdout)
    assert.equal(parsed.safe, true)
    assert.deepEqual(parsed.violations, [])
  })

  it('handles large monorepo git index without ENOBUFS when checking the live repository', () => {
    const baseRef = ['origin/main', 'main'].find((candidate) => {
      const check = spawnSync('git', ['rev-parse', '--verify', `${candidate}^{commit}`], { cwd: repoRoot })
      return check.status === 0
    })
    if (!baseRef) return
    const cli = runCli(['test-env', '--repo-root', repoRoot, '--base-ref', baseRef])
    assert.ok(cli.stdout.trim().length > 0)
    const parsed = JSON.parse(cli.stdout)
    assert.ok(Array.isArray(parsed.violations))
    assert.ok(!parsed.violations.some((violation) => violation.includes('ENOBUFS')))
  })
})

describe('repo-local PR skill overrides enforce the trust gate (#13875)', () => {
  const prExecutingSkills = [
    'om-auto-review-pr',
    'om-auto-qa-pr',
    'om-auto-fix-pr',
    'om-auto-continue-pr',
    'om-auto-continue-pr-loop',
    'om-pr-autopilot',
    'om-prepare-test-env',
    'om-auto-sec-report-pr',
    'om-auto-merge-buddy',
    'om-qa-buddy',
    'om-ux-review-pr',
    'om-integration-tests',
  ]

  for (const skill of prExecutingSkills) {
    it(`.ai/skills/${skill}/SKILL.md enforces PR trust preflight from trusted base checkout`, () => {
      const skillPath = path.join(repoRoot, '.ai', 'skills', skill, 'SKILL.md')
      const content = readFileSync(skillPath, 'utf8')
      assert.match(content, /^---\nname:\s+\S+\ndescription:\s+.+/s, `${skill}: missing YAML frontmatter`)
      assert.match(content, /TRUSTED_BASE_CHECKOUT\/scripts\/check-pr-skill-trust\.mjs"\s+pr/, `${skill}: must invoke trusted-base check-pr-skill-trust.mjs pr`)
      assert.match(content, /human-triage-accepted/i, `${skill}: must clarify human-triage-accepted does not waive code-execution trust`)
    })
  }

  it('om-prepare-test-env, om-auto-qa-pr, om-qa-buddy, and om-integration-tests refuse git-tracked test-env artifacts', () => {
    for (const skill of ['om-prepare-test-env', 'om-auto-qa-pr', 'om-qa-buddy', 'om-integration-tests']) {
      const content = readFileSync(path.join(repoRoot, '.ai', 'skills', skill, 'SKILL.md'), 'utf8')
      assert.match(content, /TRUSTED_BASE_CHECKOUT\/scripts\/check-pr-skill-trust\.mjs"\s+test-env/, `${skill}: must run trusted-base test-env guard`)
      assert.match(content, /git ls-files/, `${skill}: must refuse tracked files reported by git ls-files`)
      assert.match(content, /credentialsFile/, `${skill}: must guard credentialsFile sourcing`)
    }
  })
})
