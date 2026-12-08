import { globSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

const repoRoot = resolve(__dirname, '../../../..')

const BULLMQ_IMPORT = /(?:from\s+['"]bullmq['"]|import\(\s*['"]bullmq['"]\s*\)|require\(\s*['"]bullmq['"]\s*\))/
const BULLMQ_OPTIONS_IMPORT = /import\s*\{[^}]*\bbullMQOptions\b[^}]*\}\s*from\s*['"][^'"]+['"]|from\s+['"]\.\/prefix['"]/

function importsBullMQWithoutPrefixBuilder(source: string): boolean {
  if (!BULLMQ_IMPORT.test(source)) return false
  return !BULLMQ_OPTIONS_IMPORT.test(source)
}

describe('REDIS_KEY_PREFIX bullmq import gate', () => {
  it('flags static and dynamic bullmq imports without bullMQOptions', () => {
    expect(importsBullMQWithoutPrefixBuilder(`import { Queue } from 'bullmq'`)).toBe(true)
    expect(importsBullMQWithoutPrefixBuilder(`const { Queue: BullQueueClass } = await import('bullmq')`)).toBe(true)
    expect(importsBullMQWithoutPrefixBuilder(`import { Worker } from 'node:worker_threads'\nnew Worker('x')`)).toBe(false)
    expect(importsBullMQWithoutPrefixBuilder(
      `import { bullMQOptions } from '@open-mercato/queue/bullmqOptions'\nconst { Queue } = await import('bullmq')`,
    )).toBe(false)
  })

  it('routes every production bullmq import through bullMQOptions', () => {
    const paths = globSync(['{apps,packages}/*/{src,server}/**/*.{ts,tsx,js,jsx,mjs,cjs}'], {
      cwd: repoRoot,
      exclude: ['**/node_modules/**', '**/dist/**', '**/__tests__/**', '**/__integration__/**', '**/__fixtures__/**', '**/*.test.*', '**/*.spec.*', '**/tests/**'],
    })
    const scanned = paths.map((file) => file.split(sep).join('/'))
    expect(scanned).toContain('packages/queue-provider-bullmq/src/strategy.ts')
    const violations = scanned.filter((file) =>
      importsBullMQWithoutPrefixBuilder(readFileSync(join(repoRoot, file), 'utf8')),
    )
    expect(violations).toEqual([])
  })
})
