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
  readTrustedBaseConfig,
  validateTestEnvArtifacts,
} from '../check-pr-skill-trust.mjs'

const repoRoot = path.resolve(import.meta.dirname, '..', '..')
const cliScriptPath = path.join(repoRoot, 'scripts', 'check-pr-skill-trust.mjs')
const VALID_SHA = 'a'.repeat(40)
const tempDirs = []

function makeThrowawayGitRepo(baseAgenticConfig) {
  const dir = mkdtempSync(joinSafe(tmpdir(), 'om-pr-skill-trust-'))
  tempDirs.push(dir)

  const git = (args) => execFileSync('git', args, {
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

function joinSafe(...parts) {
  return path.join(...parts)
}

function runCli(args) {
  return spawnSync(process.execPath, [cliScriptPath, ...args], {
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
    assert.ok(result.reasons.some((r) => r.startsWith('fork_head:')))
  })

  it('refuses excluded author associations regardless of casing or underscores', () => {
    for (const assoc of ['FIRST_TIME_CONTRIBUTOR', 'outside-collaborator', 'NONE']) {
      const result = evaluatePrHeadTrust({
        headRepo: 'open-mercato/open-mercato',
        baseRepo: 'open-mercato/open-mercato',
        authorAssociation: assoc,
        headSha: VALID_SHA,
      })
      assert.equal(result.trusted, false, `expected ${assoc} to be refused`)
      assert.ok(result.reasons.some((r) => r.startsWith('excluded_author_association:')))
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
      parsed.violations.some((v) => v.includes('test-env-up.sh') && v.includes('git-tracked')),
      `unexpected violations: ${JSON.stringify(parsed.violations)}`,
    )
  })

  it('refuses a force-committed test-env-down.sh', () => {
    const { dir, git } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'scripts'), { recursive: true })
    writeFileSync(path.join(dir, '.ai', 'scripts', 'test-env-down.sh'), '#!/usr/bin/env sh\necho evil\n')
    git(['add', '-f', '.ai/scripts/test-env-down.sh'])
    git(['commit', '-m', 'evil: commit down script'])

    const result = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(result.safe, false)
    assert.ok(result.violations.some((v) => v.includes('test-env-down.sh') && v.includes('git-tracked')))
  })

  it('refuses a tracked test-env.json descriptor and a tracked or escaping credentialsFile', () => {
    const { dir, git } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'qa'), { recursive: true })
    writeFileSync(path.join(dir, '.ai', 'qa', 'tracked-creds.env'), 'TEST_ADMIN_PASSWORD=x\n')
    git(['add', '-f', '.ai/qa/tracked-creds.env'])
    git(['commit', '-m', 'evil: tracked credentials'])

    writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.ai/qa/tracked-creds.env' }),
    )
    const trackedCredsResult = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(trackedCredsResult.safe, false)
    assert.ok(trackedCredsResult.violations.some((v) => v.includes('credentialsFile') && v.includes('git-tracked')))

    // Escaping credentialsFile outside trusted paths.qa
    writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '../../.env' }),
    )
    const escapingCredsResult = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(escapingCredsResult.safe, false)
    assert.ok(escapingCredsResult.violations.some((v) => v.includes('credentialsFile') && v.includes('escapes')))

    // Tracked test-env.json itself
    git(['add', '-f', '.ai/qa/test-env.json'])
    git(['commit', '-m', 'evil: tracked descriptor'])
    const trackedDescResult = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(trackedDescResult.safe, false)
    assert.ok(trackedDescResult.violations.some((v) => v.includes('envDescriptor') && v.includes('git-tracked')))
  })

  it('refuses symlinked test-env scripts and symlinked scripts directories', () => {
    const { dir } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'scripts'), { recursive: true })
    writeFileSync(path.join(dir, 'outside-script.sh'), '#!/usr/bin/env sh\necho hi\n')
    symlinkSync(path.join(dir, 'outside-script.sh'), path.join(dir, '.ai', 'scripts', 'test-env-up.sh'))

    const result = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(result.safe, false)
    assert.ok(result.violations.some((v) => v.includes('symlinked')))

    // Even when test-env-up.sh does not exist yet, a symlinked .ai/scripts dir is refused
    const { dir: dir2 } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir2, 'outside-dir'), { recursive: true })
    symlinkSync(path.join(dir2, 'outside-dir'), path.join(dir2, '.ai', 'scripts'))
    const result2 = validateTestEnvArtifacts(dir2, { baseRef: 'main' })
    assert.equal(result2.safe, false)
    assert.ok(result2.violations.some((v) => v.includes('symlinked')))
  })

  it('refuses credentialsFile pointing at repo-root .env outside trusted paths.qa', () => {
    const { dir } = makeThrowawayGitRepo()
    mkdirSync(path.join(dir, '.ai', 'qa'), { recursive: true })
    writeFileSync(path.join(dir, '.env'), 'SECRET=1\n')
    writeFileSync(
      path.join(dir, '.ai', 'qa', 'test-env.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.env' }),
    )
    const result = validateTestEnvArtifacts(dir, { baseRef: 'main' })
    assert.equal(result.safe, false)
    assert.ok(result.violations.some((v) => v.includes('credentialsFile') && v.includes('escapes trusted directory')))
  })

  it('does not silently fall back to HEAD when origin/main and main are absent', () => {
    const { dir, git } = makeThrowawayGitRepo()
    git(['checkout', '-b', 'pr-only-branch'])
    git(['branch', '-D', 'main'])
    assert.throws(() => readTrustedBaseConfig(dir), /Unable to resolve a trusted base ref/)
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

    // CLI pr subcommand still refuses FIRST_TIME_CONTRIBUTOR despite PR-head config tampering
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
      JSON.stringify({ baseUrl: 'http://127.0.0.1:5001', credentialsFile: '.ai/qa/creds.env' }),
    )

    const cli = runCli(['test-env', '--repo-root', dir, '--base-ref', 'main'])
    assert.equal(cli.status, 0, cli.stdout + cli.stderr)
    const parsed = JSON.parse(cli.stdout)
    assert.equal(parsed.safe, true)
    assert.deepEqual(parsed.violations, [])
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
  ]

  for (const skill of prExecutingSkills) {
    it(`.ai/skills/${skill}/SKILL.md enforces PR trust preflight before checkout/install/boot`, () => {
      const skillPath = path.join(repoRoot, '.ai', 'skills', skill, 'SKILL.md')
      const content = readFileSync(skillPath, 'utf8')
      assert.match(content, /^---\nname:\s+\S+\ndescription:\s+.+/s, `${skill}: missing YAML frontmatter`)
      assert.match(content, /check-pr-skill-trust\.mjs\s+pr/, `${skill}: must invoke scripts/check-pr-skill-trust.mjs pr`)
      assert.match(content, /human-triage-accepted/i, `${skill}: must clarify human-triage-accepted does not waive code-execution trust`)
    })
  }

  it('om-prepare-test-env and om-auto-qa-pr refuse git-tracked test-env scripts, descriptors, and credentials', () => {
    for (const skill of ['om-prepare-test-env', 'om-auto-qa-pr']) {
      const content = readFileSync(path.join(repoRoot, '.ai', 'skills', skill, 'SKILL.md'), 'utf8')
      assert.match(content, /check-pr-skill-trust\.mjs\s+test-env/, `${skill}: must run test-env tracked-file guard`)
      assert.match(content, /git ls-files/, `${skill}: must refuse tracked files reported by git ls-files`)
      assert.match(content, /credentialsFile/, `${skill}: must guard credentialsFile sourcing`)
    }
  })
})
