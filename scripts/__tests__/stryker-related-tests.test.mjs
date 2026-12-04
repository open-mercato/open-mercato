import assert from 'node:assert/strict'
import test from 'node:test'
import {
  parsePartitionArgs,
  partitionByRelatedTests,
  splitMutateList,
  stripMutationRange,
} from '../stryker/relatedTests.mjs'

test('partitions files into covered and uncovered by whether Jest found a related test', () => {
  const runJest = (file) => (file === 'src/lib/tested.ts' ? '/repo/src/lib/__tests__/tested.test.ts\n' : '')

  const { covered, uncovered } = partitionByRelatedTests(
    ['src/lib/tested.ts', 'src/lib/untested.ts'],
    { packageDir: '/repo/packages/shared', runJest },
  )

  assert.deepEqual(covered, ['src/lib/tested.ts'])
  assert.deepEqual(uncovered, ['src/lib/untested.ts'])
})

test('treats whitespace-only Jest output as uncovered', () => {
  const { covered, uncovered } = partitionByRelatedTests(['src/lib/untested.ts'], {
    packageDir: '/repo/packages/shared',
    runJest: () => '   \n',
  })

  assert.deepEqual(covered, [])
  assert.deepEqual(uncovered, ['src/lib/untested.ts'])
})

test('returns an empty partition for an empty file list', () => {
  const calls = []
  const { covered, uncovered } = partitionByRelatedTests([], {
    packageDir: '/repo/packages/shared',
    runJest: (file) => {
      calls.push(file)
      return ''
    },
  })

  assert.deepEqual(covered, [])
  assert.deepEqual(uncovered, [])
  assert.deepEqual(calls, [])
})

test('a Jest check that throws is treated as uncovered instead of failing the step', () => {
  const written = []
  const { covered, uncovered } = partitionByRelatedTests(
    ['src/lib/tested.ts', 'src/lib/exploding.ts'],
    {
      packageDir: '/repo/packages/shared',
      runJest: (file) => {
        if (file === 'src/lib/exploding.ts') throw new Error('jest exited with 134')
        return '/repo/src/lib/__tests__/tested.test.ts\n'
      },
      write: (message) => written.push(message),
    },
  )

  assert.deepEqual(covered, ['src/lib/tested.ts'])
  assert.deepEqual(uncovered, ['src/lib/exploding.ts'])
  assert.equal(written.length, 1)
  assert.match(written[0], /jest check failed for src\/lib\/exploding\.ts/)
  assert.match(written[0], /jest exited with 134/)
})

test('parses the --mutate flag', () => {
  assert.deepEqual(parsePartitionArgs(['--mutate', 'src/lib/a.ts,src/lib/b.ts']), {
    mutate: 'src/lib/a.ts,src/lib/b.ts',
  })
  assert.deepEqual(parsePartitionArgs([]), { mutate: null })
})

test('splits a comma-separated mutate list, dropping blanks and surrounding whitespace', () => {
  assert.deepEqual(splitMutateList('src/lib/a.ts, src/lib/b.ts,'), ['src/lib/a.ts', 'src/lib/b.ts'])
  assert.deepEqual(splitMutateList(''), [])
  assert.deepEqual(splitMutateList(null), [])
})

test('checks Jest once per file for range entries and keeps the ranges in the covered list', () => {
  const calls = []
  const runJest = (file) => {
    calls.push(file)
    return file === 'src/lib/tested.ts' ? '/repo/src/lib/__tests__/tested.test.ts\n' : ''
  }

  const { covered, uncovered } = partitionByRelatedTests(
    ['src/lib/tested.ts:3-9', 'src/lib/tested.ts:40-41', 'src/lib/untested.ts:1-2', 'src/lib/untested.ts:8-8'],
    { packageDir: '/repo/packages/shared', runJest },
  )

  assert.deepEqual(calls, ['src/lib/tested.ts', 'src/lib/untested.ts'])
  assert.deepEqual(covered, ['src/lib/tested.ts:3-9', 'src/lib/tested.ts:40-41'])
  assert.deepEqual(uncovered, ['src/lib/untested.ts'])
})

test('stripMutationRange removes a line or line:column range and leaves plain paths alone', () => {
  assert.equal(stripMutationRange('src/lib/a.ts:3-9'), 'src/lib/a.ts')
  assert.equal(stripMutationRange('src/lib/a.ts:3:2-9:14'), 'src/lib/a.ts')
  assert.equal(stripMutationRange('src/lib/a.ts'), 'src/lib/a.ts')
})
