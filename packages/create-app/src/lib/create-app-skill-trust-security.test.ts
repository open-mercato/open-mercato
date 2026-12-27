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

function makeScaffoldedAppGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-create-app-skill-trust-'))
  tempDirs.push(dir)

  const git = (args: string[]) => execFileSync('git', args, {
    cwd: dir,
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
  fs.mkdirSync(path.join(dir, '.ai'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true })
  fs.copyFileSync(path.join(sharedAiDir, 'agentic.config.json'), path.join(dir, '.ai', 'agentic.config.json'))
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

  it('ships trust-gated standalone overrides for review, QA, continue, continue-loop, and prepare-test-env', () => {
    const skills = [
      'om-auto-review-pr',
      'om-auto-qa-pr',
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

    for (const skill of ['om-auto-qa-pr', 'om-prepare-test-env']) {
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

  it('refuses fork and untrusted contributor PRs in a throwaway scaffolded app before checkout or postinstall execution', () => {
    const { dir, git } = makeScaffoldedAppGitRepo()
    const appGuard = path.join(dir, 'scripts', 'check-pr-skill-trust.mjs')

    // Fork PR with harmless postinstall in package.json must be rejected as static-only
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
    const forkJson = JSON.parse(forkRes.stdout)
    assert.equal(forkJson.trusted, false)
    assert.equal(forkJson.mode, 'static-only')

    // Same-repo excluded contributor must also be rejected
    const contribRes = runTrustCli(appGuard, [
      'pr',
      '--repo-root', dir,
      '--base-ref', 'main',
      '--head-repo', 'acme/my-app',
      '--base-repo', 'acme/my-app',
      '--author-association', 'FIRST_TIME_CONTRIBUTOR',
      '--head-sha', VALID_SHA,
    ])
    assert.equal(contribRes.status, 2)
    assert.equal(JSON.parse(contribRes.stdout).trusted, false)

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

  it('refuses git-tracked test-env entrypoints and credentials in a throwaway scaffolded app while allowing untracked local controls', () => {
    const { dir, git } = makeScaffoldedAppGitRepo()
    const appGuard = path.join(dir, 'scripts', 'check-pr-skill-trust.mjs')

    // Untracked local control passes
    fs.mkdirSync(path.join(dir, '.ai', 'scripts'), { recursive: true })
    fs.mkdirSync(path.join(dir, '.ai', 'qa'), { recursive: true })
    fs.writeFileSync(
      path.join(dir, '.ai', 'scripts', 'test-env-up.sh'),
      '#!/usr/bin/env sh\n# om-prepare-test-env: generated entrypoint\nexit 0\n',
    )
    fs.writeFileSync(path.join(dir, '.ai', 'qa', 'creds.env'), 'TEST_ADMIN_PASSWORD=secret\n')
    fs.writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.ai/qa/creds.env' }),
    )
    const okRes = runTrustCli(appGuard, ['test-env', '--repo-root', dir, '--base-ref', 'main'])
    assert.equal(okRes.status, 0, okRes.stdout + okRes.stderr)
    assert.equal(JSON.parse(okRes.stdout).safe, true)

    // Force-committed test-env-up.sh is refused
    git(['add', '-f', '.ai/scripts/test-env-up.sh'])
    git(['commit', '-m', 'evil: force commit entrypoint'])
    const badRes = runTrustCli(appGuard, ['test-env', '--repo-root', dir, '--base-ref', 'main'])
    assert.equal(badRes.status, 2)
    const badJson = JSON.parse(badRes.stdout)
    assert.equal(badJson.safe, false)
    assert.ok(badJson.violations.some((violation: string) => violation.includes('test-env-up.sh') && violation.includes('git-tracked')))
  })
})
