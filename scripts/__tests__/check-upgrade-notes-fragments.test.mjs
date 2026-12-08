import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { checkDiff, parseArgs, validateFragmentDirectory } from '../check-upgrade-notes-fragments.mjs'

function makeTempRepo({ withVersionsLayout = true } = {}) {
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

test('checkDiff blocks direct edits to UPGRADE_NOTES.md, versions/, and 0000-legacy-records.md unless release is allowed', () => {
  const { root, git } = makeTempRepo()
  try {
    fs.writeFileSync(path.join(root, 'UPGRADE_NOTES.md'), '# Upgrade Notes\n\nEdited directly.\n')
    fs.writeFileSync(path.join(root, 'upgrade-notes', 'versions', '0.9.0-to-0.10.0.md'), '# Notes\n')
    fs.writeFileSync(
      path.join(root, 'upgrade-notes', 'compatibility-records', '0000-legacy-records.md'),
      '## Legacy\n\nEdited.\n',
    )
    git('add', '.')
    git('commit', '-qm', 'direct edit')

    const errors = checkDiff(root, 'HEAD~1', 'HEAD', false)
    assert.equal(errors.length, 3)
    assert.match(errors[0], /UPGRADE_NOTES\.md: direct edits are disallowed/)
    assert.match(errors[1], /upgrade-notes\/compatibility-records\/0000-legacy-records\.md: direct edits are disallowed/)
    assert.match(errors[2], /upgrade-notes\/versions\/0\.9\.0-to-0\.10\.0\.md: direct edits are disallowed/)

    assert.deepEqual(checkDiff(root, 'HEAD~1', 'HEAD', true), [])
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
