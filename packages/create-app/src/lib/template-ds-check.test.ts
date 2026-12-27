import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

// @ts-expect-error The standalone template script is plain ESM by design.
import { scanDesignSystem, UI_POLICY_PATTERN_SOURCES } from '../../template/scripts/ds-check.mjs'

function createFixture(files: Record<string, string>, ignore?: object) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mercato-ds-check-'))
  for (const [relativePath, contents] of Object.entries(files)) {
    const target = path.join(root, relativePath)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, contents)
  }
  if (ignore) fs.writeFileSync(path.join(root, '.ds-check-ignore'), JSON.stringify(ignore))
  return root
}

test('standalone ds checker accepts semantic-token source', () => {
  const root = createFixture({
    'src/modules/example/backend/page.tsx': `// style= and <table> are explanatory text, not JSX.
      const note = 'Use <table> only through DataTable'
      const selected = 'items[0]'
      const loopback = '[::1]'
      export const Page = ({ items }: { items: string[] }) => <div className={\`text-status-danger-fg border-border \${items[0]}\`} data-host={loopback} />`,
  })
  try {
    assert.deepEqual(scanDesignSystem(root).findings, [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('standalone ds checker ignores array spreads and index signatures in UI-free TypeScript', () => {
  const root = createFixture({
    // A quote inside a regex literal and nested braces inside a template expression
    // make the string scanner treat the following code as string content.
    'src/modules/example/lib/csv.ts': [
      `export const escapeCell = (value: string) => value.replace(/"/g, '""')`,
      `export const merge = (a: string[], b: string[]) => [...a, ...b]`,
      `export type Row = { [key: string]: unknown }`,
      `export const line = (rows: string[]) => \`\${JSON.stringify({ a: 1 }, [...rows])}\``,
    ].join('\n'),
  })
  try {
    assert.deepEqual(scanDesignSystem(root).findings, [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('standalone ds checker keeps the shipped template baseline clean', () => {
  const templateRoot = path.resolve(import.meta.dirname, '../../template')
  const result = scanDesignSystem(templateRoot)
  assert.equal(result.ok, true, JSON.stringify(result, null, 2))
})

test('standalone ds checker finds policy literals stored outside a className expression', () => {
  const root = createFixture({
    'src/modules/example/frontend/page.tsx': `const legacyClass = 'text-red-500'\nexport const Page = () => <div className={legacyClass} />`,
  })
  try {
    assert.deepEqual(scanDesignSystem(root).findings.map((finding) => finding.rule), ['hardcoded-palette'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('standalone ds checker catches negative utilities and arbitrary variants', () => {
  const root = createFixture({
    'src/modules/example/frontend/page.tsx': `export const Page = () => <div className="-top-[1px] supports-[display:grid]:grid data-[state=open]:block [&>svg]:size-4 [@supports(display:grid)]:grid [*:nth-child(3)]:p-2 [.dark_&]:block [mask-type:luminance]" />`,
  })
  try {
    const matches = scanDesignSystem(root).findings
      .filter((finding) => finding.rule === 'arbitrary-tailwind')
      .map((finding) => finding.match)
    assert.deepEqual(matches, [
      '-top-[1px]',
      'supports-[display:grid]',
      'data-[state=open]',
      '[&>svg]',
      '[@supports(display:grid)]',
      '[*:nth-child(3)]',
      '[.dark_&]',
      '[mask-type:luminance]',
    ])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('standalone ds checker reports every deterministic violation family', () => {
  const root = createFixture({
    'src/modules/example/backend/page.tsx': `export const Page = () => (
      <table style={{ color: 'red' }} className="text-amber-600 dark:text-amber-500 w-[13px]">
        <tbody><tr><td>Value</td></tr></tbody>
      </table>
    )`,
  })
  try {
    const ruleIds = new Set(scanDesignSystem(root).findings.map((finding) => finding.rule))
    assert.deepEqual(ruleIds, new Set([
      'hardcoded-palette',
      'arbitrary-tailwind',
      'manual-dark-override',
      'inline-style',
      'raw-backend-table',
    ]))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('standalone ds checker honors justified ignores and rejects stale entries', () => {
  const root = createFixture(
    { 'src/modules/example/backend/page.tsx': `export const Page = () => <div className="text-amber-600" />` },
    {
      version: 1,
      entries: [{
        file: 'src/modules/example/backend/page.tsx',
        rule: 'hardcoded-palette',
        match: 'text-amber-600',
        reason: 'Legacy provider badge pending upstream token support.',
      }],
    },
  )
  try {
    assert.equal(scanDesignSystem(root).ok, true)
    fs.writeFileSync(path.join(root, 'src/modules/example/backend/page.tsx'), 'export const Page = () => <div />')
    const stale = scanDesignSystem(root)
    assert.equal(stale.ok, false)
    assert.equal(stale.staleIgnores.length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('standalone ds checker does not fail on ignores for deleted scaffold files', () => {
  const page = 'src/modules/example/backend/page.tsx'
  const root = createFixture(
    { [page]: `export const Page = () => <div className="text-amber-600" />` },
    {
      version: 1,
      entries: [{ file: page, rule: 'hardcoded-palette', match: 'text-amber-600', reason: 'Scaffold baseline.' }],
    },
  )
  try {
    fs.rmSync(path.join(root, 'src/modules/example'), { recursive: true })
    const deleted = scanDesignSystem(root)
    assert.equal(deleted.ok, true)
    assert.deepEqual(deleted.staleIgnores, [])
    assert.deepEqual(deleted.missingFileIgnores.map((entry: { file: string }) => entry.file), [page])

    const moved = path.join(root, 'src/modules/renamed/backend/page.tsx')
    fs.mkdirSync(path.dirname(moved), { recursive: true })
    fs.writeFileSync(moved, `export const Page = () => <div className="text-amber-600" />`)
    const renamed = scanDesignSystem(root)
    assert.equal(renamed.ok, false)
    assert.deepEqual(renamed.findings.map((finding) => finding.match), ['text-amber-600'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('standalone ds checker consumes each ignore once and reports an added violation', () => {
  const root = createFixture(
    { 'src/modules/example/backend/page.tsx': `export const Page = () => <div className="text-amber-600 text-red-500" />` },
    {
      version: 1,
      entries: [{
        file: 'src/modules/example/backend/page.tsx',
        rule: 'hardcoded-palette',
        match: 'text-amber-600',
        reason: 'Known legacy status token.',
      }],
    },
  )
  try {
    const result = scanDesignSystem(root)
    assert.equal(result.ok, false)
    assert.deepEqual(result.findings.map((finding) => finding.match), ['text-red-500'])
    assert.deepEqual(result.staleIgnores, [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('standalone ds checker keeps the shared oracle pattern family aligned', () => {
  const oracle = fs.readFileSync(
    new URL('../../agentic/shared/ai/harness/writable-ast-oracles.mjs', import.meta.url),
    'utf8',
  )
  for (const pattern of Object.values(UI_POLICY_PATTERN_SOURCES)) {
    assert.ok(oracle.includes(`/${pattern}/`), `shared writable oracle is missing ${pattern}`)
  }
})


test('standalone ds checker distinguishes shared Alert appearances from DOM inline styles', () => {
  const root = createFixture({
    'src/modules/example/backend/page.tsx': `import { Alert as StatusAlert } from '@open-mercato/ui/primitives/alert'
      export const Page = () => <><StatusAlert style="stroke">Ready</StatusAlert><div style={{ color: 'red' }}>Invalid</div><StatusAlert style={{ margin: 1 }}>Invalid</StatusAlert></>`,
  })
  try {
    const findings = scanDesignSystem(root).findings
    assert.deepEqual(findings.map((finding) => finding.rule), ['inline-style', 'inline-style'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})


test('standalone ds checker accepts all documented shared Alert styles without exempting lowercase DOM tags', () => {
  const root = createFixture({
    'src/modules/example/backend/page.tsx': `import { Alert } from '@open-mercato/ui/primitives/alert'
      export const Page = () => <><Alert style="light" /><Alert style="lighter" /><Alert style="filled" /><Alert style="stroke" /><alert style="stroke" /></>`,
  })
  try {
    assert.deepEqual(scanDesignSystem(root).findings.map((finding) => finding.rule), ['inline-style'])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
