import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  BACKWARD_COMPATIBILITY_MAX_BYTES,
  checkDiff,
  parseArgs,
  validateBackwardCompatibilityContract,
  validateFragmentDirectory,
} from '../check-upgrade-notes-fragments.mjs'

function makeTempRepo({ withVersionsLayout = true, withSecurityExceptionsLayout = withVersionsLayout } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'om-upgrade-fragments-'))
  fs.mkdirSync(path.join(root, 'upgrade-notes', 'unreleased'), { recursive: true })
  fs.mkdirSync(path.join(root, 'upgrade-notes', 'versions'), { recursive: true })
  fs.mkdirSync(path.join(root, 'upgrade-notes', 'compatibility-records'), { recursive: true })
  fs.writeFileSync(path.join(root, 'UPGRADE_NOTES.md'), '# Upgrade Notes\n')
  if (withVersionsLayout) {
    fs.writeFileSync(path.join(root, 'upgrade-notes', 'versions', '0.4.10-to-0.5.0.md'), '# Notes\n')
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'compatibility-records', '0000-legacy-records.md'),
      '## Legacy\n\nRecord.\n',
    )
  }
  if (withSecurityExceptionsLayout) {
    fs.mkdirSync(path.join(root, 'upgrade-notes', 'security-exceptions'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'security-exceptions', '0000-legacy-security-exceptions.md'),
      '## Legacy Exception (2026-08-14)\n\nRecord.\n',
    )
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  git('add', '.')
  git('commit', '-qm', 'init')
  return { root, git }
}

test('validateFragmentDirectory accepts valid unreleased and compatibility fragments', () => {
  const { root } = makeTempRepo()
  try {
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'unreleased', '2026-12-08-sample-change.md'),
      '---\npr: 123\n---\n\n## Sample change (#123)\n\nNo database migration.\n',
    )
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'compatibility-records', '2026-12-08-sample-record.md'),
      '## Sample Record (2026-12-08)\n\nAdditive only.\n',
    )
    assert.deepEqual(validateFragmentDirectory(root), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('validateFragmentDirectory rejects invalid filenames and missing headings', () => {
  const { root } = makeTempRepo()
  try {
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'unreleased', 'bad-name.md'),
      '## Heading\n\nBody\n',
    )
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'unreleased', '2026-12-08-no-heading.md'),
      'Just plain text without a heading.\n',
    )
    const errors = validateFragmentDirectory(root)
    assert.equal(errors.length, 2)
    assert.match(errors.join('\n'), /filename must match/)
    assert.match(errors.join('\n'), /must include at least one "## <Title>"/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('validateFragmentDirectory handles CRLF frontmatter, unclosed frontmatter, empty bodies, and nested dirs', () => {
  const { root } = makeTempRepo()
  try {
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'unreleased', '2026-12-08-crlf-valid.md'),
      '---\r\npr: 456\r\n---\r\n\r\n## CRLF heading\r\n\r\nBody.\r\n',
    )
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'unreleased', '2026-12-08-unclosed.md'),
      '---\npr: 789\n\n## Never closed\n',
    )
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'unreleased', '2026-12-08-empty-body.md'),
      '---\npr: 790\n---',
    )
    fs.mkdirSync(path.join(root, 'upgrade-notes', 'unreleased', 'nested-dir'))
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'compatibility-records', 'bad-compat.md'),
      '## Record\n\nBody.\n',
    )
    const errors = validateFragmentDirectory(root)
    assert.equal(errors.length, 4)
    assert.match(errors.join('\n'), /2026-12-08-unclosed\.md: unclosed YAML frontmatter/)
    assert.match(errors.join('\n'), /2026-12-08-empty-body\.md: body cannot be empty/)
    assert.match(errors.join('\n'), /nested-dir: expected a Markdown file/)
    assert.match(errors.join('\n'), /compatibility-records\/bad-compat\.md: filename must match/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('checkDiff blocks direct edits to UPGRADE_NOTES.md, versions/, 0000-legacy-records.md, and 0000-legacy-security-exceptions.md unless release is allowed', () => {
  const { root, git } = makeTempRepo()
  try {
    fs.writeFileSync(path.join(root, 'UPGRADE_NOTES.md'), '# Upgrade Notes\n\nEdited directly.\n')
    fs.writeFileSync(path.join(root, 'upgrade-notes', 'versions', '0.9.0-to-0.10.0.md'), '# Notes\n')
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'compatibility-records', '0000-legacy-records.md'),
      '## Legacy\n\nEdited.\n',
    )
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'security-exceptions', '0000-legacy-security-exceptions.md'),
      '## Legacy Exception\n\nEdited.\n',
    )
    git('add', '.')
    git('commit', '-qm', 'direct edit')

    const errors = checkDiff(root, 'HEAD~1', 'HEAD', false)
    assert.equal(errors.length, 4)
    assert.match(errors[0], /UPGRADE_NOTES\.md: direct edits are disallowed/)
    assert.match(errors[1], /upgrade-notes\/compatibility-records\/0000-legacy-records\.md: direct edits are disallowed/)
    assert.match(errors[2], /upgrade-notes\/security-exceptions\/0000-legacy-security-exceptions\.md: direct edits are disallowed/)
    assert.match(errors[3], /upgrade-notes\/versions\/0\.9\.0-to-0\.10\.0\.md: direct edits are disallowed/)

    assert.deepEqual(checkDiff(root, 'HEAD~1', 'HEAD', true), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('checkDiff exempts only the security-exceptions migration files during bootstrap', () => {
  const { root, git } = makeTempRepo({ withVersionsLayout: true, withSecurityExceptionsLayout: false })
  try {
    fs.writeFileSync(path.join(root, 'UPGRADE_NOTES.md'), '# Upgrade Notes\n\nSecurity exceptions archive link.\n')
    git('add', '.')
    git('commit', '-qm', 'unrelated edit before security-exceptions bootstrap')
    const blockedErrors = checkDiff(root, 'HEAD~1', 'HEAD', false)
    assert.equal(blockedErrors.length, 1)
    assert.match(blockedErrors[0], /UPGRADE_NOTES\.md: direct edits are disallowed/)

    fs.mkdirSync(path.join(root, 'upgrade-notes', 'security-exceptions'), { recursive: true })
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'security-exceptions', '0000-legacy-security-exceptions.md'),
      '## Legacy Exception (2026-08-14)\n\nMigrated.\n',
    )
    git('add', '.')
    git('commit', '-qm', 'bootstrap security-exceptions archive')
    assert.deepEqual(checkDiff(root, 'HEAD~2', 'HEAD', false), [])

    fs.writeFileSync(path.join(root, 'upgrade-notes', 'versions', '0.8.0-to-0.9.0.md'), '# Unrelated release\n')
    git('add', '.')
    git('commit', '-qm', 'edit unrelated release archive')
    const bootstrapErrors = checkDiff(root, 'HEAD~3', 'HEAD', false)
    assert.equal(bootstrapErrors.length, 1)
    assert.match(bootstrapErrors[0], /0\.8\.0-to-0\.9\.0\.md: direct edits are disallowed/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('validateFragmentDirectory validates security-exceptions filenames, frontmatter, and headings', () => {
  const { root } = makeTempRepo()
  try {
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'security-exceptions', '2026-12-11-valid-exception.md'),
      '---\npr: 12345\nsurface: "POST /api/example (STABLE §7)"\nclassification: STABLE\nwaiver_by: "@kmrosiek"\n---\n\n## Example exception (#12345)\n\nQualifying argument and migration.\n',
    )
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'security-exceptions', '2026-12-11-missing-fields.md'),
      '---\npr: 12346\nsurface: # TODO\nclassification: null\nmeta:\n  surface: nested\n---\n\n## Missing required frontmatter\n\nBody.\n',
    )
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'security-exceptions', 'bad-exception-name.md'),
      '## Bad name\n\nBody.\n',
    )
    const errors = validateFragmentDirectory(root)
    assert.equal(errors.length, 3)
    assert.match(errors.join('\n'), /2026-12-11-missing-fields\.md: YAML frontmatter must include non-empty "surface"/)
    assert.match(errors.join('\n'), /2026-12-11-missing-fields\.md: YAML frontmatter must include non-empty "classification"/)
    assert.match(errors.join('\n'), /security-exceptions\/bad-exception-name\.md: filename must match/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('validateBackwardCompatibilityContract enforces byte ceiling, bans dated headings and manual Change Records index items', () => {
  const { root } = makeTempRepo()
  try {
    const validBc = [
      '# Backward Compatibility Contract',
      '',
      '## Deprecation Protocol',
      '',
      'Rules.',
      '',
      '## Change Records',
      '',
      '- **`upgrade-notes/compatibility-records/{YYYY-MM-DD}-{kebab-case-slug}.md`** — records.',
      '- **`upgrade-notes/security-exceptions/{YYYY-MM-DD}-{kebab-case-slug}.md`** — exceptions.',
      '',
      '```markdown',
      '## 2026-12-11 — Example inside fenced code block (#99999)',
      '```',
      '',
    ].join('\n')
    fs.writeFileSync(path.join(root, 'BACKWARD_COMPATIBILITY.md'), validBc)
    assert.deepEqual(validateBackwardCompatibilityContract(root), [])

    const invalidBc = [
      '# Backward Compatibility Contract',
      '',
      '## Change Records',
      '',
      '- [Some record (2026-12-11)](upgrade-notes/compatibility-records/2026-12-11-some.md)',
      '* **[Another record](upgrade-notes/compatibility-records/2026-12-11-other.md)**',
      '',
      '### 2026-12-11 — Subheading exception (#12344)',
      '',
      '## 2026-12-11 — Trailing dated section (#12345)',
      '',
      'Body.',
      '',
      '## #99999',
      '',
      'Body.',
      '',
    ].join('\n')
    fs.writeFileSync(path.join(root, 'BACKWARD_COMPATIBILITY.md'), invalidBc)
    const structureErrors = validateBackwardCompatibilityContract(root, 10_000)
    assert.equal(structureErrors.length, 5)
    assert.match(structureErrors[0], /manual Change Records index items are disallowed/)
    assert.match(structureErrors[1], /manual Change Records index items are disallowed/)
    assert.match(structureErrors[2], /dated\/issue heading "### 2026-12-11 — Subheading exception \(#12344\)" is disallowed/)
    assert.match(structureErrors[3], /dated\/issue heading "## 2026-12-11 — Trailing dated section \(#12345\)" is disallowed/)
    assert.match(structureErrors[4], /dated\/issue heading "## #99999" is disallowed/)

    const oversizedErrors = validateBackwardCompatibilityContract(root, 50)
    assert.match(oversizedErrors[0], /BACKWARD_COMPATIBILITY\.md is \d+ bytes \(limit 50\)/)
    assert.equal(BACKWARD_COMPATIBILITY_MAX_BYTES, 48_000)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('checkDiff allows the initial bootstrap PR when base lacks upgrade-notes/versions/', () => {
  const { root, git } = makeTempRepo({ withVersionsLayout: false })
  try {
    fs.writeFileSync(path.join(root, 'UPGRADE_NOTES.md'), '# Upgrade Notes Index\n')
    fs.writeFileSync(path.join(root, 'upgrade-notes', 'versions', '0.9.0-to-0.10.0.md'), '# Notes\n')
    git('add', '.')
    git('commit', '-qm', 'bootstrap archive')

    assert.deepEqual(checkDiff(root, 'HEAD~1', 'HEAD', false), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('parseArgs rejects missing option values', () => {
  assert.throws(() => parseArgs(['--base']), /Missing value for --base/)
  assert.throws(() => parseArgs(['--root', '--allow-release']), /Missing value for --root/)
})

test('CI recognizes a minor preparation PR by its author and policy on the base commit', () => {
  const { root, git } = makeTempRepo()
  try {
    fs.mkdirSync(path.join(root, '.github'))
    const policyFile = path.join(root, '.github', 'core-team.json')
    fs.writeFileSync(policyFile, JSON.stringify({ logins: ['Maintainer'] }))
    git('add', '.')
    git('commit', '-qm', 'base policy')
    fs.writeFileSync(policyFile, JSON.stringify({ logins: ['Contributor'] }))
    fs.appendFileSync(path.join(root, 'UPGRADE_NOTES.md'), '\nUpdated release index.\n')
    git('add', '.')
    git('commit', '-qm', 'prepare release')

    const eventPath = path.join(root, 'event.json')
    const event = {
      pull_request: {
        user: { login: 'maintainer', type: 'User' },
        base: { ref: 'main', repo: { full_name: 'example/project' } },
        head: { ref: 'release/prepare-v0.11.0', repo: { full_name: 'example/project' } },
      },
    }
    const script = new URL('../check-upgrade-notes-fragments.mjs', import.meta.url)
    const runCI = () => {
      fs.writeFileSync(eventPath, JSON.stringify(event))
      return spawnSync(process.execPath, [fileURLToPath(script), '--root', root, '--base', 'HEAD^1'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_ACTOR: 'maintainer',
        },
      })
    }

    assert.equal(runCI().status, 0)
    event.pull_request.head.ref = 'feature/regular-work'
    assert.match(runCI().stderr, /direct edits are disallowed/)
    event.pull_request.head.ref = 'release/prepare-v0.11.0'
    event.pull_request.user.login = 'contributor'
    assert.match(runCI().stderr, /direct edits are disallowed/)
    event.pull_request.user.login = 'maintainer'
    event.pull_request.head.repo.full_name = 'fork/project'
    assert.match(runCI().stderr, /direct edits are disallowed/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('checkDiff blocks git mv renaming a protected file into upgrade-notes/unreleased/', () => {
  const { root, git } = makeTempRepo()
  try {
    git('mv', 'upgrade-notes/versions/0.4.10-to-0.5.0.md', 'upgrade-notes/unreleased/2026-12-09-moved.md')
    git('commit', '-qm', 'rename protected file')
    const errors = checkDiff(root, 'HEAD~1', 'HEAD', false)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /upgrade-notes\/versions\/0\.4\.10-to-0\.5\.0\.md: direct edits are disallowed/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('checkDiff fails closed when base ref is invalid or unreadable', () => {
  const { root } = makeTempRepo()
  try {
    const errors = checkDiff(root, 'nonexistent-ref-for-test', 'HEAD', false)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /Cannot inspect base ref "nonexistent-ref-for-test"/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('CI fails closed when pull_request checkout lacks HEAD^1', () => {
  const { root } = makeTempRepo()
  try {
    const script = new URL('../check-upgrade-notes-fragments.mjs', import.meta.url)
    const result = spawnSync(process.execPath, [fileURLToPath(script), '--root', root], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GITHUB_EVENT_NAME: 'pull_request',
      },
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Cannot resolve PR base commit HEAD\^1/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('CI scopes bot exemptions to same-repo release branches and rejects bot feature PRs', () => {
  const { root, git } = makeTempRepo()
  try {
    fs.appendFileSync(path.join(root, 'UPGRADE_NOTES.md'), '\nDirect edit.\n')
    git('add', '.')
    git('commit', '-qm', 'edit index')

    const eventPath = path.join(root, 'event.json')
    const script = new URL('../check-upgrade-notes-fragments.mjs', import.meta.url)
    const runWithEvent = (event) => {
      fs.writeFileSync(eventPath, JSON.stringify(event))
      return spawnSync(process.execPath, [fileURLToPath(script), '--root', root, '--base', 'HEAD^1'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: eventPath,
        },
      })
    }

    assert.equal(
      runWithEvent({
        pull_request: {
          user: { login: 'open-mercato-assistant[bot]', type: 'Bot' },
          base: { ref: 'main', repo: { full_name: 'example/project' } },
          head: { ref: 'chore/changelog-v0.11.0', repo: { full_name: 'example/project' } },
        },
      }).status,
      0,
    )

    assert.match(
      runWithEvent({
        pull_request: {
          user: { login: 'open-mercato-assistant[bot]', type: 'Bot' },
          base: { ref: 'main', repo: { full_name: 'example/project' } },
          head: { ref: 'fix/regular-bot-pr', repo: { full_name: 'example/project' } },
        },
      }).stderr,
      /direct edits are disallowed/,
    )

    assert.match(
      runWithEvent({
        pull_request: {
          user: { login: 'open-mercato-assistant[bot]', type: 'Bot' },
          base: { ref: 'main', repo: { full_name: 'example/project' } },
          head: { ref: 'chore/changelog-v0.11.0', repo: { full_name: 'fork/project' } },
        },
      }).stderr,
      /direct edits are disallowed/,
    )
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

test('repository upgrade-notes markdown links and anchors resolve', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
  const slugify = (text) =>
    text
      .toLowerCase()
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .trim()
      .replace(/\s/g, '-')

  const anchorCache = new Map()
  const collectAnchors = (filePath) => {
    if (anchorCache.has(filePath)) return anchorCache.get(filePath)
    const anchors = new Set()
    const counts = new Map()
    const text = fs.readFileSync(filePath, 'utf8')
    for (const match of text.matchAll(/<a\s+id="([^"]+)"/g)) anchors.add(match[1])
    let inFence = false
    for (const line of text.split('\n')) {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      const heading = /^#{1,6}\s+(.+)$/.exec(line)
      if (!heading) continue
      const base = slugify(heading[1])
      const count = counts.get(base) || 0
      counts.set(base, count + 1)
      anchors.add(count === 0 ? base : `${base}-${count}`)
    }
    anchorCache.set(filePath, anchors)
    return anchors
  }

  const dirs = ['versions', 'compatibility-records', 'security-exceptions', 'unreleased'].map((sub) =>
    path.join(repoRoot, 'upgrade-notes', sub),
  )
  const filesToCheck = [
    path.join(repoRoot, 'BACKWARD_COMPATIBILITY.md'),
    path.join(repoRoot, 'UPGRADE_NOTES.md'),
  ]
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir).sort((a, b) => a.localeCompare(b))) {
      if (entry.endsWith('.md')) filesToCheck.push(path.join(dir, entry))
    }
  }
  const broken = []
  for (const fullPath of filesToCheck) {
    if (!fs.existsSync(fullPath)) continue
    const baseDir = path.dirname(fullPath)
    const lines = fs.readFileSync(fullPath, 'utf8').split('\n')
    let inFence = false
    lines.forEach((line, index) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence
        return
      }
      if (inFence) return
      for (const match of line.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const href = match[1].trim()
        if (/^(https?:|mailto:)/.test(href)) continue
        const [rawPath, anchor] = href.split('#')
        const targetPath = rawPath ? path.resolve(baseDir, rawPath) : fullPath
        if (!fs.existsSync(targetPath)) {
          broken.push(`${path.relative(repoRoot, fullPath)}:${index + 1} -> missing ${href}`)
          continue
        }
        if (anchor && fs.statSync(targetPath).isFile() && /\.(md|mdx)$/i.test(targetPath)) {
          if (!collectAnchors(targetPath).has(anchor)) {
            broken.push(`${path.relative(repoRoot, fullPath)}:${index + 1} -> missing anchor ${href}`)
          }
        }
      }
    })
  }
  assert.deepEqual(broken, [])
})
