import { globSync, readFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

const repoRoot = resolve(__dirname, '../../../..')

const BULLMQ_IMPORT = /(?:from\s+['"]bullmq['"]|(?:import|require)\(\s*['"]bullmq['"]\s*\))/
const BLOCK_COMMENT = /\/\*[\s\S]*?\*\//g
const BULLMQ_OPTIONS_IMPORT = /import\s*\{[^}]*\bbullMQOptions\b[^}]*\}\s*from\s*['"][^'"]+['"]/
const PROVIDER_PREFIX_IMPORT = /import\s*\{[^}]*\bbullMQOptions\b[^}]*\}\s*from\s*['"]\.\/prefix['"]/
const BULLMQ_PROVIDER_DIR = 'packages/queue-provider-bullmq/src/'

function importsBullMQWithoutPrefixBuilder(source: string, file = ''): boolean {
  if (!BULLMQ_IMPORT.test(source.replace(BLOCK_COMMENT, ''))) return false
  if (PROVIDER_PREFIX_IMPORT.test(source)) return !file.startsWith(BULLMQ_PROVIDER_DIR)
  return !BULLMQ_OPTIONS_IMPORT.test(source)
}

describe('REDIS_KEY_PREFIX bullmq import gate', () => {
  it('flags static and dynamic bullmq imports without bullMQOptions', () => {
    expect(importsBullMQWithoutPrefixBuilder(`import { Queue } from 'bullmq'`)).toBe(true)
    expect(importsBullMQWithoutPrefixBuilder(`const { Queue: BullQueueClass } = await import('bullmq')`)).toBe(true)
    expect(importsBullMQWithoutPrefixBuilder(`const mod = await import(/* webpackIgnore: true */ 'bullmq')`)).toBe(true)
    expect(importsBullMQWithoutPrefixBuilder(
      `import { bullMQOptions } from './prefix'\nconst { Queue } = await import('bullmq')`,
      'packages/other/src/queue.ts',
    )).toBe(true)
    expect(importsBullMQWithoutPrefixBuilder(
      `import { bullMQOptions } from './prefix'\nconst { Queue } = await import('bullmq')`,
      'packages/queue-provider-bullmq/src/probe.ts',
    )).toBe(false)
    expect(importsBullMQWithoutPrefixBuilder(`import { Worker } from 'node:worker_threads'\nnew Worker('x')`)).toBe(false)
    expect(importsBullMQWithoutPrefixBuilder(
      `import { bullMQOptions } from '@open-mercato/queue/bullmqOptions'\nconst { Queue } = await import('bullmq')`,
    )).toBe(false)
  })

  it('routes every production bullmq import through bullMQOptions', () => {
    const paths = globSync(['{apps,packages}/*/{src,server,bin}/**/*.{ts,tsx,js,jsx,mjs,cjs}', 'scripts/**/*.{ts,js,mjs,cjs}'], {
      cwd: repoRoot,
      exclude: ['**/node_modules/**', '**/dist/**', '**/__tests__/**', '**/__integration__/**', '**/__fixtures__/**', '**/*.test.*', '**/*.spec.*', '**/tests/**'],
    })
    const scanned = paths.map((file) => file.split(sep).join('/'))
    expect(scanned).toContain('packages/queue-provider-bullmq/src/strategy.ts')
    const violations = scanned.filter((file) =>
      importsBullMQWithoutPrefixBuilder(readFileSync(join(repoRoot, file), 'utf8'), file),
    )
    expect(violations).toEqual([])
  })
})
