import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { globSync } from 'glob'

function withTempWorkspace(setupFiles, assertions) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'glob-ignore-behavior-'))
  try {
    for (const [relativePath, content] of Object.entries(setupFiles)) {
      const fullPath = path.join(root, relativePath)
      fs.mkdirSync(path.dirname(fullPath), { recursive: true })
      fs.writeFileSync(fullPath, content, 'utf8')
    }
    assertions(root)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('globSync matches POSIX relative paths and excludes ignore patterns', () => {
  withTempWorkspace(
    {
      'src/index.ts': 'export const ok = true\n',
      'src/nested/service.ts': 'export const svc = true\n',
      'src/index.test.ts': 'export const unit = true\n',
      'src/nested/service.spec.ts': 'export const spec = true\n',
      'src/__tests__/helper.ts': 'export const helper = true\n',
      'src/secret/private.ts': 'export const secret = true\n',
      'src/secret/deep/nested.ts': 'export const deep = true\n',
      'src/secret-public/visible.ts': 'export const visible = true\n',
    },
    (root) => {
      const matched = globSync('src/**/*.ts', {
        cwd: root,
        posix: true,
        ignore: ['**/*.test.ts', '**/*.spec.ts', '**/__tests__/**', 'src/secret/**'],
      }).sort()

      assert.deepEqual(matched, [
        'src/index.ts',
        'src/nested/service.ts',
        'src/secret-public/visible.ts',
      ])
    },
  )
})

test('globSync respects literal directory ignore prefixes and includeChildMatches:false without suppressing siblings', () => {
  withTempWorkspace(
    {
      'src/a/keep.ts': 'export const keep = 1\n',
      'src/a/sub/drop.ts': 'export const drop = 1\n',
      'src/a-sibling/keep.ts': 'export const sibling = 1\n',
      'src/dir[1]/child.ts': 'export const bracketChild = 1\n',
      'src/dir1/sibling.ts': 'export const bracketSibling = 1\n',
    },
    (root) => {
      const prefixIgnored = globSync('src/**/*.ts', {
        cwd: root,
        posix: true,
        ignore: ['src/a/sub/**'],
      }).sort()

      assert.deepEqual(prefixIgnored, [
        'src/a-sibling/keep.ts',
        'src/a/keep.ts',
        'src/dir1/sibling.ts',
        'src/dir[1]/child.ts',
      ])

      // With includeChildMatches: false, matching directory `src/dir[1]` must not leak its child
      // and must not suppress sibling `src/dir1/sibling.ts` (GHSA-ph72-6qx5-m2gq).
      const withoutChildMatches = globSync(['src/dir*', 'src/**/*.ts'], {
        cwd: root,
        posix: true,
        includeChildMatches: false,
      }).sort()

      assert.ok(withoutChildMatches.includes('src/dir[1]'))
      assert.ok(!withoutChildMatches.includes('src/dir[1]/child.ts'))
      assert.ok(withoutChildMatches.includes('src/dir1'))
      assert.ok(!withoutChildMatches.includes('src/dir1/sibling.ts'))
      assert.ok(withoutChildMatches.includes('src/a/keep.ts'))
    },
  )
})
