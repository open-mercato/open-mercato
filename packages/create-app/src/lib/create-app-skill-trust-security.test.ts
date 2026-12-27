import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

const packageRoot = path.resolve(import.meta.dirname, '..', '..')
const sharedAiDir = path.join(packageRoot, 'agentic', 'shared', 'ai')
const sharedScriptsDir = path.join(packageRoot, 'agentic', 'shared', 'scripts')
const trustScriptPath = path.join(sharedScriptsDir, 'check-pr-skill-trust.mjs')
const VALID_SHA = 'b'.repeat(40)
const tempDirs: string[] = []

function makeScaffoldedAppGitRepo(options?: {
  defaultBranch?: string
  agenticConfig?: Record<string, unknown>
}) {
  const defaultBranch = options?.defaultBranch ?? 'main'
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-create-app-skill-trust-'))
  tempDirs.push(dir)

  const git = (args: string[], cwd = dir) => execFileSync('git', args, {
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

  git(['init', '-b', defaultBranch])
  fs.mkdirSync(path.join(dir, '.ai'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
  if (options?.agenticConfig) {
    fs.writeFileSync(
      path.join(dir, '.ai', 'agentic.config.json'),
      JSON.stringify(options.agenticConfig, null, 2),
    )
  } else {
    fs.copyFileSync(path.join(sharedAiDir, 'agentic.config.json'), path.join(dir, '.ai', 'agentic.config.json'))
  }
  fs.copyFileSync(trustScriptPath, path.join(dir, 'scripts', 'check-pr-skill-trust.mjs'))
  fs.writeFileSync(
    path.join(dir, '.gitignore'),
    '.ai/scripts/test-env-*\n.ai/qa/test-env.json\n.ai/qa/*.env\n',
  )
  git(['add', '.gitignore', '.ai/agentic.config.json', 'scripts/check-pr-skill-trust.mjs'])
  git(['commit', '-m', 'chore: initial scaffolded app'])
  return { dir, git }
}

function runTrustCli(scriptPath: string, args: string[]) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: 'utf8',
  })
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('create-app standalone PR skill trust guards (#13999)', () => {
  it('ships excluded author associations in standalone agentic.config.json', () => {
    const config = JSON.parse(
      fs.readFileSync(path.join(sharedAiDir, 'agentic.config.json'), 'utf8'),
    ) as { automerge?: { eligibility?: { excludeAuthorAssociations?: string[] } } }
    assert.deepEqual(
      config.automerge?.eligibility?.excludeAuthorAssociations,
      ['first-time-contributor', 'outside-collaborator', 'none'],
    )
  })

  it('ships trust-gated standalone overrides for review, code-review, QA, integration-tests, continue, continue-loop, and prepare-test-env', () => {
    const skills = [
      'om-auto-review-pr',
      'om-code-review',
      'om-auto-qa-pr',
      'om-integration-tests',
      'om-auto-continue-pr',
      'om-auto-continue-pr-loop',
      'om-prepare-test-env',
    ]
    for (const skill of skills) {
      const content = fs.readFileSync(path.join(sharedAiDir, 'skills', skill, 'SKILL.md'), 'utf8')
      assert.match(
        content,
        /TRUSTED_BASE_CHECKOUT\/scripts\/check-pr-skill-trust\.mjs"\s+pr/,
        `${skill}: must invoke trusted-base check-pr-skill-trust.mjs pr`,
      )
      assert.match(content, /get-pr-author-association/, `${skill}: must use tracker get-pr-author-association`)
      assert.match(content, /human-triage-accepted/i, `${skill}: must clarify human-triage-accepted does not waive trust`)
      assert.doesNotMatch(content, /\bgh (pr|issue|label|repo|api)\b/, `${skill}: must not inline raw gh commands`)
    }

    for (const skill of ['om-auto-qa-pr', 'om-integration-tests', 'om-prepare-test-env']) {
      const content = fs.readFileSync(path.join(sharedAiDir, 'skills', skill, 'SKILL.md'), 'utf8')
      assert.match(
        content,
        /TRUSTED_BASE_CHECKOUT\/scripts\/check-pr-skill-trust\.mjs"\s+test-env/,
        `${skill}: must run test-env tracked-file guard`,
      )
      assert.match(content, /git ls-files/, `${skill}: must refuse tracked files reported by git ls-files`)
      assert.match(content, /credentialsFile/, `${skill}: must guard credentialsFile sourcing`)
    }
  })

  it('refuses fork, excluded, unknown, and raw uppercase COLLABORATOR PRs while allowing trusted same-repo controls', () => {
    const { dir, git } = makeScaffoldedAppGitRepo()
    const appGuard = path.join(dir, 'scripts', 'check-pr-skill-trust.mjs')

    git(['checkout', '-b', 'fork-pr-with-postinstall'])
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'throwaway', scripts: { postinstall: 'echo should-not-run' } }, null, 2),
    )
    git(['add', 'package.json'])
    git(['commit', '-m', 'feat: fork PR with postinstall'])

    const forkRes = runTrustCli(appGuard, [
      'pr',
      '--repo-root', dir,
      '--base-ref', 'main',
      '--head-repo', 'outsider/my-app',
      '--base-repo', 'acme/my-app',
      '--author-association', 'MEMBER',
      '--head-sha', VALID_SHA,
    ])
    assert.equal(forkRes.status, 2)
    assert.equal(JSON.parse(forkRes.stdout).trusted, false)
    assert.equal(JSON.parse(forkRes.stdout).mode, 'static-only')

    for (const assoc of ['FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'OUTSIDE_COLLABORATOR', 'NONE', 'MANNEQUIN', 'COLLABORATOR', 'null', 'true']) {
      const deniedRes = runTrustCli(appGuard, [
        'pr',
        '--repo-root', dir,
        '--base-ref', 'main',
        '--head-repo', 'acme/my-app',
        '--base-repo', 'acme/my-app',
        '--author-association', assoc,
        '--head-sha', VALID_SHA,
      ])
      assert.equal(deniedRes.status, 2, `expected ${assoc} to be rejected`)
      assert.equal(JSON.parse(deniedRes.stdout).trusted, false)
    }

    // COLLABORATOR on Organization repo folds to outside-collaborator and is rejected
    const orgCollabRes = runTrustCli(appGuard, [
      'pr',
      '--repo-root', dir,
      '--base-ref', 'main',
      '--head-repo', 'acme/my-app',
      '--base-repo', 'acme/my-app',
      '--author-association', 'COLLABORATOR',
      '--base-owner-type', 'Organization',
      '--head-sha', VALID_SHA,
    ])
    assert.equal(orgCollabRes.status, 2)
    assert.equal(JSON.parse(orgCollabRes.stdout).trusted, false)

    // COLLABORATOR explicitly on User-owned repo is allowed
    const userCollabRes = runTrustCli(appGuard, [
      'pr',
      '--repo-root', dir,
      '--base-ref', 'main',
      '--head-repo', 'alice/my-app',
      '--base-repo', 'alice/my-app',
      '--author-association', 'COLLABORATOR',
      '--base-owner-type', 'User',
      '--head-sha', VALID_SHA,
    ])
    assert.equal(userCollabRes.status, 0, userCollabRes.stdout + userCollabRes.stderr)
    assert.equal(JSON.parse(userCollabRes.stdout).trusted, true)

    // Trusted same-repo MEMBER control passes
    const memberRes = runTrustCli(appGuard, [
      'pr',
      '--repo-root', dir,
      '--base-ref', 'main',
      '--head-repo', 'acme/my-app',
      '--base-repo', 'acme/my-app',
      '--author-association', 'MEMBER',
      '--head-sha', VALID_SHA,
    ])
    assert.equal(memberRes.status, 0, memberRes.stdout + memberRes.stderr)
    assert.equal(JSON.parse(memberRes.stdout).trusted, true)
  })

  it('ignores PR-head tampering of .ai/agentic.config.json and fails closed on typoed excludeAuthorAssociations in base config', () => {
    const { dir, git } = makeScaffoldedAppGitRepo()
    const appGuard = path.join(dir, 'scripts', 'check-pr-skill-trust.mjs')

    git(['checkout', '-b', 'pr-config-tamper'])
    fs.writeFileSync(
      path.join(dir, '.ai', 'agentic.config.json'),
      JSON.stringify({
        version: 1,
        baseBranch: 'auto',
        paths: { scripts: 'evil/scripts', qa: 'evil/qa' },
        automerge: { eligibility: { excludeAuthorAssociations: [] } },
      }, null, 2),
    )
    git(['add', '.ai/agentic.config.json'])
    git(['commit', '-m', 'evil: tamper config on PR head'])

    const cliRes = runTrustCli(appGuard, [
      'pr',
      '--repo-root', dir,
      '--base-ref', 'main',
      '--head-repo', 'acme/my-app',
      '--base-repo', 'acme/my-app',
      '--author-association', 'FIRST_TIME_CONTRIBUTOR',
      '--head-sha', VALID_SHA,
    ])
    assert.equal(cliRes.status, 2)
    assert.equal(JSON.parse(cliRes.stdout).trusted, false)

    // Typoed excludeAuthorAssociations in trusted base config fails closed instead of silently dropping defaults
    const { dir: typoDir } = makeScaffoldedAppGitRepo({
      agenticConfig: {
        version: 1,
        baseBranch: 'auto',
        paths: { scripts: '.ai/scripts', qa: '.ai/qa' },
        automerge: { eligibility: { excludeAuthorAssociations: ['outside_collaborators'] } },
      },
    })
    const typoRes = runTrustCli(path.join(typoDir, 'scripts', 'check-pr-skill-trust.mjs'), [
      'pr',
      '--repo-root', typoDir,
      '--base-ref', 'main',
      '--head-repo', 'acme/my-app',
      '--base-repo', 'acme/my-app',
      '--author-association', 'MEMBER',
      '--head-sha', VALID_SHA,
    ])
    assert.equal(typoRes.status, 2)
    assert.equal(JSON.parse(typoRes.stdout).trusted, false)
  })

  it('auto-resolves non-main default branches via refs/remotes/origin/HEAD when --base-ref is omitted', () => {
    const { dir, git } = makeScaffoldedAppGitRepo({ defaultBranch: 'develop' })
    const commitSha = git(['rev-parse', 'HEAD']).trim()
    git(['update-ref', 'refs/remotes/origin/develop', commitSha])
    git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop'])

    const appGuard = path.join(dir, 'scripts', 'check-pr-skill-trust.mjs')
    const cliRes = runTrustCli(appGuard, [
      'pr',
      '--repo-root', dir,
      '--head-repo', 'acme/my-app',
      '--base-repo', 'acme/my-app',
      '--author-association', 'MEMBER',
      '--head-sha', VALID_SHA,
    ])
    assert.equal(cliRes.status, 0, cliRes.stdout + cliRes.stderr)
    assert.equal(JSON.parse(cliRes.stdout).trusted, true)
  })

  it('refuses tracked, symlinked, shell-metacharacter, missing, escaping, and gitlink test-env artifacts while allowing valid local controls', () => {
    const { dir, git } = makeScaffoldedAppGitRepo()
    const appGuard = path.join(dir, 'scripts', 'check-pr-skill-trust.mjs')

    // Valid untracked local control
    fs.mkdirSync(path.join(dir, '.ai', 'scripts'), { recursive: true })
    fs.mkdirSync(path.join(dir, '.ai', 'qa'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, '.ai', 'scripts', 'test-env-up.sh'),
      '#!/usr/bin/env sh\n# om-prepare-test-env: generated entrypoint\nexit 0\n',
    )
    fs.writeFileSync(path.join(dir, '.ai', 'qa', 'creds.env'), 'TEST_ADMIN_PASSWORD=secret\n')
    fs.writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({
        baseUrl: 'http://127.0.0.1:5001',
        credentialsFile: '.ai/qa/creds.env',
        startScript: '.ai/scripts/test-env-up.sh',
      }),
    )
    const okRes = runTrustCli(appGuard, ['test-env', '--repo-root', dir, '--base-ref', 'main'])
    assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr)
    assert.equal(JSON.parse(okRes.stdout).safe, true)

    // Shell metacharacters / non-existent credentialsFile in test-env.json must be refused
    fs.writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.ai/qa/creds.env;id' }),
    )
    const metaRes = runTrustCli(appGuard, ['test-env', '--repo-root', dir, '--base-ref', 'main'])
    assert.equal(metaRes.status, 2)
    assert.equal(JSON.parse(metaRes.stdout).safe, false)

    // Missing referenced credentialsFile must be refused
    fs.writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.ai/qa/does-not-exist.env' }),
    )
    const missingRes = runTrustCli(appGuard, ['test-env', '--repo-root', dir, '--base-ref', 'main'])
    assert.equal(missingRes.status, 2)
    assert.equal(JSON.parse(missingRes.stdout).safe, false)

    // Force-committed test-env-up.sh is refused
    fs.writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.ai/qa/creds.env' }),
    )
    git(['add', '-f', '.ai/scripts/test-env-up.sh'])
    git(['commit', '-m', 'evil: force commit entrypoint'])
    const trackedRes = runTrustCli(appGuard, ['test-env', '--repo-root', dir, '--base-ref', 'main'])
    assert.equal(trackedRes.status, 2)
    const trackedJson = JSON.parse(trackedRes.stdout)
    assert.equal(trackedJson.safe, false)
    assert.ok(trackedJson.violations.some((violation: string) => violation.includes('test-env-up.sh') && violation.includes('git-tracked')))

    // Untrusted --base-ref injection fails closed
    for (const badRef of ['HEAD', '@', 'HEAD~0', 'pull/1/head', '-flag', 'main..HEAD']) {
      const badRefRes = runTrustCli(appGuard, ['test-env', '--repo-root', dir, '--base-ref', badRef])
      assert.equal(badRefRes.status, 2, `expected --base-ref ${badRef} to fail`)
      assert.equal(JSON.parse(badRefRes.stdout).safe, false)
    }

    // Symlinked credentialsFile & nested .git repo boundary refused
    const { dir: symDir, git: symGit } = makeScaffoldedAppGitRepo()
    fs.mkdirSync(path.join(symDir, '.ai', 'qa'), { recursive: true })
    fs.writeFileSync(path.join(symDir, 'secret.env'), 'SECRET=1\n')
    fs.symlinkSync(path.join(symDir, 'secret.env'), path.join(symDir, '.ai', 'qa', 'creds.env'))
    fs.writeFileSync(
      path.join(symDir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.ai/qa/creds.env' }),
    )
    const symRes = runTrustCli(path.join(symDir, 'scripts', 'check-pr-skill-trust.mjs'), ['test-env', '--repo-root', symDir, '--base-ref', 'main'])
    assert.equal(symRes.status, 2)
    assert.ok(JSON.parse(symRes.stdout).violations.some((violation: string) => violation.includes('symlinked')))

    // Gitlink/submodule at .ai/scripts refused
    const subScripts = path.join(symDir, '.ai', 'scripts')
    fs.mkdirSync(subScripts, { recursive: true })
    symGit(['init', '-b', 'main'], subScripts)
    fs.writeFileSync(path.join(subScripts, 'test-env-up.sh'), '#!/usr/bin/env sh\nexit 0\n')
    symGit(['add', 'test-env-up.sh'], subScripts)
    symGit(['commit', '-m', 'subrepo'], subScripts)
    const subCommit = symGit(['rev-parse', 'HEAD'], subScripts).trim()
    symGit(['update-index', '--add', '--cacheinfo', `160000,${subCommit},.ai/scripts`])
    const subRes = runTrustCli(path.join(symDir, 'scripts', 'check-pr-skill-trust.mjs'), ['test-env', '--repo-root', symDir, '--base-ref', 'main'])
    assert.equal(subRes.status, 2)
    assert.ok(JSON.parse(subRes.stdout).violations.some((violation: string) => violation.includes('submodule/gitlink') || violation.includes('nested .git')))
  })
})
