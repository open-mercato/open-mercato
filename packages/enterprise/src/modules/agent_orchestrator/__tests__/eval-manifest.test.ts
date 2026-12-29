import type { EntityManager } from '@mikro-orm/postgresql'
import { UniqueConstraintViolationException } from '@mikro-orm/core'
import { AgentEvalAssertion, AgentEvalCase, AgentEvalSetSnapshot, AgentEvalSuiteRun } from '../data/entities'
import {
  EvalSetTooLargeError,
  deterministicAssertionId,
  deterministicCaseId,
  freezeManifest,
  hashManifest,
  loadEvalSetSnapshotRef,
  loadSnapshotManifest,
  resolveEvalSetMaxBytes,
  resolveManifest,
  upsertEvalSetSnapshot,
  uuidV5,
  type EvalSetManifest,
} from '../lib/eval/manifest'
import { parseAgentEvalRubrics, registerAgentRubrics } from '../lib/eval/rubrics'

jest.mock('../lib/sdk/defineAgent', () => ({ ensureAgentsLoaded: jest.fn(async () => undefined) }))

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const OTHER_SCOPE = { tenantId: '33333333-3333-4333-8333-333333333333', organizationId: '44444444-4444-4444-8444-444444444444' }
const AGENT = 'content_review.validator'
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/
const UUID_V5_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

type Row = Record<string, unknown>

function compareRowValues(left: unknown, right: unknown): number {
  const leftValue = left instanceof Date ? left.getTime() : left
  const rightValue = right instanceof Date ? right.getTime() : right
  if (typeof leftValue === 'number' && typeof rightValue === 'number') return leftValue - rightValue
  return String(leftValue ?? '').localeCompare(String(rightValue ?? ''))
}

function matchValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === 'object' && '$in' in (expected as object)) {
    return ((expected as { $in: unknown[] }).$in ?? []).includes(actual)
  }
  if (expected && typeof expected === 'object' && '$lt' in (expected as object)) {
    if (actual === undefined || actual === null) return false
    return compareRowValues(actual, (expected as { $lt: unknown }).$lt) < 0
  }
  if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
  if (expected === null) return actual === null || actual === undefined
  return actual === expected
}

type FindOptions = { orderBy?: Record<string, string>; limit?: number }

const SNAPSHOT_KEY = ['organizationId', 'agentDefinitionId', 'version'] as const

function createFakeEm(
  seed: Map<unknown, Row[]>,
  findCalls: Row[] = [],
  hooks: { beforeFlush?: () => void } = {},
): EntityManager {
  const storeFor = (entity: unknown) => seed.get(entity) ?? []
  const pending: Array<{ entity: unknown; row: Row }> = []
  let created = 0
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, value]) =>
      key === '$or' ? (value as Row[]).some((branch) => matches(row, branch)) : matchValue(row[key], value),
    )
  return {
    async find(entity: unknown, where: Row, options: FindOptions = {}) {
      findCalls.push(where)
      const rows = storeFor(entity).filter((row) => matches(row, where))
      const orderEntries = Object.entries(options.orderBy ?? {})
      const ordered = orderEntries.length
        ? [...rows].sort((left, right) => {
            for (const [field, direction] of orderEntries) {
              const delta = compareRowValues(left[field], right[field])
              if (delta !== 0) return direction.toLowerCase() === 'desc' ? -delta : delta
            }
            return 0
          })
        : rows
      return options.limit ? ordered.slice(0, options.limit) : ordered
    },
    async findOne(entity: unknown, where: Row) {
      findCalls.push(where)
      return storeFor(entity).find((row) => matches(row, where)) ?? null
    },
    fork() {
      return this
    },
    create(_entity: unknown, data: Row) {
      created += 1
      return { id: `generated-${created}`, ...data }
    },
    persist(row: Row) {
      pending.push({ entity: AgentEvalSetSnapshot, row })
    },
    async flush() {
      hooks.beforeFlush?.()
      for (const { entity, row } of pending.splice(0)) {
        const rows = seed.get(entity) ?? []
        if (rows.some((existing) => SNAPSHOT_KEY.every((key) => existing[key] === row[key]))) {
          throw new UniqueConstraintViolationException(new Error('duplicate key value violates unique constraint'))
        }
        rows.push(row)
        seed.set(entity, rows)
      }
    },
  } as unknown as EntityManager
}

function evalCase(id: string, overrides: Row = {}): Row {
  return {
    id,
    ...SCOPE,
    agentDefinitionId: AGENT,
    sourceType: 'golden_run',
    name: `case ${id.slice(0, 4)}`,
    input: { content: `text ${id.slice(0, 4)}`, meta: { lang: 'en', length: 3 } },
    expected: { overall: 'pass' },
    assertions: null,
    status: 'approved',
    deletedAt: null,
    ...overrides,
  }
}

function assertion(id: string, key: string, overrides: Row = {}): Row {
  return {
    id,
    ...SCOPE,
    key,
    scorerKey: 'output_present',
    title: `Assertion ${key}`,
    description: null,
    appliesTo: AGENT,
    type: 'deterministic',
    severity: 'gate',
    config: {},
    enabled: true,
    deletedAt: null,
    ...overrides,
  }
}

const CASE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CASE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ASSERT_SCHEMA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ASSERT_JUDGE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function baseSeed(): Map<unknown, Row[]> {
  return new Map<unknown, Row[]>([
    [AgentEvalCase, [evalCase(CASE_A), evalCase(CASE_B)]],
    [
      AgentEvalAssertion,
      [
        assertion(ASSERT_SCHEMA, 'schema', { scorerKey: 'json_schema', config: { schema: { type: 'object' } } }),
        assertion(ASSERT_JUDGE, 'rationale', {
          scorerKey: 'llm_judge',
          type: 'llm_judge',
          severity: 'warn',
          appliesTo: '*',
          config: { rubric: 'Explain the verdict.' },
        }),
      ],
    ],
  ])
}

function reorderedObject(value: Row): Row {
  return Object.fromEntries(
    Object.entries(value)
      .map((entry, index) => ({ entry, index }))
      .sort((left, right) => right.index - left.index)
      .map(({ entry }) => entry),
  )
}

describe('eval-set manifest', () => {
  it('freezes approved cases and enabled assertions with a sha256 version', async () => {
    const { manifest, version } = await freezeManifest(createFakeEm(baseSeed()), SCOPE, { agentId: AGENT, label: 'nightly' })

    expect(version).toMatch(HASH_PATTERN)
    expect(manifest.format).toBe('open-mercato.agent-eval-set')
    expect(manifest.formatVersion).toBe(1)
    expect(manifest.source).toBe('db')
    expect(manifest.label).toBe('nightly')
    expect(manifest.cases.map((entry) => entry.id)).toEqual([CASE_A, CASE_B])
    expect(manifest.assertions.map((entry) => entry.key)).toEqual(['rationale', 'schema'])
    const judge = manifest.assertions.find((entry) => entry.key === 'rationale')
    expect(judge?.rubric?.promptTemplate).toBe('Explain the verdict.')
    expect(manifest.assertions.find((entry) => entry.key === 'schema')?.rubric).toBeUndefined()
  })

  it('excludes unapproved or deleted cases and disabled, deleted or foreign-agent assertions', async () => {
    const seed = baseSeed()
    seed.get(AgentEvalCase)?.push(
      evalCase('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', { status: 'draft' }),
      evalCase('ffffffff-ffff-4fff-8fff-ffffffffffff', { deletedAt: new Date() }),
      evalCase('12121212-1212-4121-8121-121212121212', { agentDefinitionId: 'other.agent' }),
    )
    seed.get(AgentEvalAssertion)?.push(
      assertion('13131313-1313-4131-8131-131313131313', 'disabled_one', { enabled: false }),
      assertion('14141414-1414-4141-8141-141414141414', 'deleted_one', { deletedAt: new Date() }),
      assertion('15151515-1515-4151-8151-151515151515', 'foreign_one', { appliesTo: 'other.agent' }),
    )
    const { manifest, version } = await freezeManifest(createFakeEm(seed), SCOPE, { agentId: AGENT })
    const baseline = await freezeManifest(createFakeEm(baseSeed()), SCOPE, { agentId: AGENT })

    expect(manifest.cases).toHaveLength(2)
    expect(manifest.assertions.map((entry) => entry.key)).toEqual(['rationale', 'schema'])
    expect(version).toBe(baseline.version)
  })

  it('excludes a wildcard warn assertion suppressed by an agent enabled:false row, while preserving an active wildcard gate (G24-A)', async () => {
    const seed = baseSeed()
    seed.get(AgentEvalAssertion)?.push(
      assertion('16161616-1616-4161-8161-161616161616', 'rationale', {
        type: 'llm_judge',
        scorerKey: 'llm_judge',
        severity: 'warn',
        appliesTo: AGENT,
        enabled: false,
      }),
      assertion('17171717-1717-4171-8171-171717171717', 'output_present', {
        type: 'deterministic',
        scorerKey: 'output_present',
        severity: 'gate',
        appliesTo: '*',
        enabled: true,
      }),
      assertion('18181818-1818-4181-8181-181818181818', 'output_present', {
        type: 'deterministic',
        scorerKey: 'output_present',
        severity: 'gate',
        appliesTo: AGENT,
        enabled: false,
      }),
    )
    const { manifest } = await freezeManifest(createFakeEm(seed), SCOPE, { agentId: AGENT })
    expect(manifest.assertions.map((entry) => entry.key)).toEqual(['output_present', 'schema'])
  })

  it('hash is stable across authoring order and object key order', async () => {
    const { manifest, version } = await freezeManifest(createFakeEm(baseSeed()), SCOPE, { agentId: AGENT })
    const shuffled: EvalSetManifest = {
      ...manifest,
      cases: [...manifest.cases].reverse().map((entry) => reorderedObject(entry) as EvalSetManifest['cases'][number]),
      assertions: [...manifest.assertions]
        .reverse()
        .map((entry) => reorderedObject(entry) as EvalSetManifest['assertions'][number]),
    }
    expect(hashManifest(reorderedObject(shuffled) as EvalSetManifest)).toBe(version)

    const reversedSeed = baseSeed()
    reversedSeed.set(AgentEvalCase, [...(reversedSeed.get(AgentEvalCase) ?? [])].reverse())
    reversedSeed.set(AgentEvalAssertion, [...(reversedSeed.get(AgentEvalAssertion) ?? [])].reverse())
    expect((await freezeManifest(createFakeEm(reversedSeed), SCOPE, { agentId: AGENT })).version).toBe(version)
  })

  it('freezes a rubricRef into the agent rubric body, so a library edit changes the hash', async () => {
    const rubricSeed = () => {
      const seed = baseSeed()
      seed.set(AgentEvalAssertion, [
        ...(seed.get(AgentEvalAssertion) ?? []).slice(0, 1),
        assertion(ASSERT_JUDGE, 'rationale', {
          scorerKey: 'llm_judge',
          type: 'llm_judge',
          severity: 'warn',
          appliesTo: '*',
          config: { rubricRef: 'house_style' },
        }),
      ])
      return seed
    }
    const define = (promptTemplate: string) =>
      registerAgentRubrics(
        AGENT,
        parseAgentEvalRubrics(AGENT, {
          house_style: { promptTemplate, scoring: { kind: 'binary', passDescription: 'Yes.', failDescription: 'No.' } },
        }),
      )
    try {
      define('House style v1.')
      const first = await freezeManifest(createFakeEm(rubricSeed()), SCOPE, { agentId: AGENT })
      const judge = first.manifest.assertions.find((entry) => entry.key === 'rationale')
      expect(judge?.config).toEqual({ rubricRef: 'house_style' })
      expect(judge?.rubric?.promptTemplate).toBe('House style v1.')

      define('House style v2.')
      const second = await freezeManifest(createFakeEm(rubricSeed()), SCOPE, { agentId: AGENT })
      expect(second.version).not.toBe(first.version)

      registerAgentRubrics(AGENT, undefined)
      const unknown = await freezeManifest(createFakeEm(rubricSeed()), SCOPE, { agentId: AGENT })
      expect(unknown.manifest.assertions.find((entry) => entry.key === 'rationale')?.rubric).toBeUndefined()
    } finally {
      registerAgentRubrics(AGENT, undefined)
    }
  })

  it('editing a case, an assertion or a rubric body changes the hash', async () => {
    const { version } = await freezeManifest(createFakeEm(baseSeed()), SCOPE, { agentId: AGENT })

    const caseEdited = baseSeed()
    caseEdited.set(AgentEvalCase, [evalCase(CASE_A, { expected: { overall: 'fail' } }), evalCase(CASE_B)])
    const assertionEdited = baseSeed()
    assertionEdited.set(AgentEvalAssertion, [
      assertion(ASSERT_SCHEMA, 'schema', { scorerKey: 'json_schema', config: { schema: { type: 'array' } } }),
      ...(assertionEdited.get(AgentEvalAssertion) ?? []).slice(1),
    ])
    const rubricEdited = baseSeed()
    rubricEdited.set(AgentEvalAssertion, [
      ...(rubricEdited.get(AgentEvalAssertion) ?? []).slice(0, 1),
      assertion(ASSERT_JUDGE, 'rationale', {
        scorerKey: 'llm_judge',
        type: 'llm_judge',
        severity: 'warn',
        appliesTo: '*',
        config: { rubric: 'Explain the verdict and cite the evidence.' },
      }),
    ])

    const versions = await Promise.all(
      [caseEdited, assertionEdited, rubricEdited].map(
        async (seed) => (await freezeManifest(createFakeEm(seed), SCOPE, { agentId: AGENT })).version,
      ),
    )
    for (const edited of versions) expect(edited).not.toBe(version)
    expect(new Set(versions).size).toBe(3)
  })

  it('fails with a typed error above the size cap', async () => {
    await expect(freezeManifest(createFakeEm(baseSeed()), SCOPE, { agentId: AGENT, maxBytes: 64 })).rejects.toBeInstanceOf(
      EvalSetTooLargeError,
    )
    await expect(
      freezeManifest(createFakeEm(baseSeed()), SCOPE, { agentId: AGENT, maxBytes: 64 }),
    ).rejects.toMatchObject({ code: 'eval_set_too_large', maxBytes: 64 })
  })

  it('reads the size cap from the environment with a 5 MiB default', () => {
    expect(resolveEvalSetMaxBytes({})).toBe(5 * 1024 * 1024)
    expect(resolveEvalSetMaxBytes({ OM_AGENT_EVAL_SET_MAX_BYTES: '1024' })).toBe(1024)
    expect(resolveEvalSetMaxBytes({ OM_AGENT_EVAL_SET_MAX_BYTES: 'nope' })).toBe(5 * 1024 * 1024)
  })

  it('derives stable UUIDv5 ids per agent and key', () => {
    expect(uuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2')
    expect(deterministicCaseId(AGENT, 'banned-phrase-01')).toMatch(UUID_V5_PATTERN)
    expect(deterministicCaseId(AGENT, 'banned-phrase-01')).toBe(deterministicCaseId(AGENT, 'banned-phrase-01'))
    expect(deterministicCaseId(AGENT, 'banned-phrase-01')).not.toBe(deterministicCaseId('other.agent', 'banned-phrase-01'))
    expect(deterministicAssertionId(AGENT, 'schema')).toMatch(UUID_V5_PATTERN)
    expect(deterministicAssertionId(AGENT, 'schema')).not.toBe(deterministicCaseId(AGENT, 'schema'))
  })

  describe('eval-set snapshot store', () => {
    const SNAPSHOT_ID = '16161616-1616-4161-8161-161616161616'

    async function frozenSnapshot() {
      const frozen = await freezeManifest(createFakeEm(baseSeed()), SCOPE, { agentId: AGENT })
      const row: Row = {
        id: SNAPSHOT_ID,
        ...SCOPE,
        agentDefinitionId: AGENT,
        version: frozen.version,
        label: null,
        source: 'db',
        caseCount: frozen.manifest.cases.length,
        assertionCount: frozen.manifest.assertions.length,
        manifest: frozen.manifest,
      }
      return { ...frozen, row }
    }

    it('stores a manifest once and reuses the row for the same content hash', async () => {
      const { manifest, version } = await frozenSnapshot()
      const store = new Map<unknown, Row[]>([[AgentEvalSetSnapshot, []]])
      const em = createFakeEm(store)

      const first = await upsertEvalSetSnapshot(em, SCOPE, { manifest, version })
      const second = await upsertEvalSetSnapshot(em, SCOPE, { manifest, version })

      expect(second.id).toBe(first.id)
      expect(store.get(AgentEvalSetSnapshot)).toHaveLength(1)
      expect(first).toMatchObject({
        version,
        label: null,
        source: 'db',
        caseCount: manifest.cases.length,
        assertionCount: manifest.assertions.length,
      })
      expect(store.get(AgentEvalSetSnapshot)?.[0]).toMatchObject({
        ...SCOPE,
        agentDefinitionId: AGENT,
        manifest,
        caseIds: manifest.cases.map((manifestCase) => manifestCase.id),
      })
    })

    it('keeps one row per organization: another tenant freezing the same content gets its own', async () => {
      const { manifest, version } = await frozenSnapshot()
      const store = new Map<unknown, Row[]>([[AgentEvalSetSnapshot, []]])
      const em = createFakeEm(store)

      const own = await upsertEvalSetSnapshot(em, SCOPE, { manifest, version })
      const foreign = await upsertEvalSetSnapshot(em, OTHER_SCOPE, { manifest, version })

      expect(foreign.id).not.toBe(own.id)
      expect(store.get(AgentEvalSetSnapshot)).toHaveLength(2)
    })

    it('re-reads the winner when a concurrent first freeze wins the unique-index race', async () => {
      const { manifest, version, row } = await frozenSnapshot()
      const store = new Map<unknown, Row[]>([[AgentEvalSetSnapshot, []]])
      const em = createFakeEm(store, [], {
        beforeFlush: () => store.get(AgentEvalSetSnapshot)?.push(row),
      })

      const result = await upsertEvalSetSnapshot(em, SCOPE, { manifest, version })

      expect(result.id).toBe(SNAPSHOT_ID)
      expect(store.get(AgentEvalSetSnapshot)).toHaveLength(1)
    })

    it('resolves a pinned version with one indexed lookup and no suite-run scan', async () => {
      const { manifest, version, row } = await frozenSnapshot()
      const findCalls: Row[] = []
      const em = createFakeEm(new Map<unknown, Row[]>([[AgentEvalSetSnapshot, [row]], [AgentEvalSuiteRun, []]]), findCalls)

      expect(await resolveManifest(em, SCOPE, AGENT, version)).toEqual(manifest)
      expect(findCalls).toEqual([{ ...SCOPE, agentDefinitionId: AGENT, version }])
    })

    it('loads the manifest a suite run references by snapshot id', async () => {
      const { manifest, row } = await frozenSnapshot()
      const em = createFakeEm(new Map<unknown, Row[]>([[AgentEvalSetSnapshot, [row]]]))

      expect(await loadSnapshotManifest(em, SCOPE, AGENT, SNAPSHOT_ID)).toEqual(manifest)
      expect(await loadSnapshotManifest(em, SCOPE, 'other.agent', SNAPSHOT_ID)).toBeNull()
      expect(await loadSnapshotManifest(em, OTHER_SCOPE, AGENT, SNAPSHOT_ID)).toBeNull()
    })

    it('reads snapshot metadata without the manifest body', async () => {
      const { version, row } = await frozenSnapshot()
      const em = createFakeEm(new Map<unknown, Row[]>([[AgentEvalSetSnapshot, [row]]]))

      expect(await loadEvalSetSnapshotRef(em, SCOPE, SNAPSHOT_ID)).toEqual({
        id: SNAPSHOT_ID,
        version,
        label: null,
        source: 'db',
        caseCount: row.caseCount,
        assertionCount: row.assertionCount,
      })
      expect(await loadEvalSetSnapshotRef(em, OTHER_SCOPE, SNAPSHOT_ID)).toBeNull()
    })

    it('returns null for unknown versions, other agents and other tenants', async () => {
      const { version, row } = await frozenSnapshot()
      const em = createFakeEm(new Map<unknown, Row[]>([[AgentEvalSetSnapshot, [row]]]))
      expect(await resolveManifest(em, SCOPE, AGENT, `sha256:${'0'.repeat(64)}`)).toBeNull()
      expect(await resolveManifest(em, SCOPE, 'other.agent', version)).toBeNull()
      expect(await resolveManifest(em, OTHER_SCOPE, AGENT, version)).toBeNull()
    })

    it('rejects a stored body whose content no longer matches its version', async () => {
      const { manifest, version, row } = await frozenSnapshot()
      const tampered = { ...row, manifest: { ...manifest, label: 'tampered' } }
      const em = createFakeEm(new Map<unknown, Row[]>([[AgentEvalSetSnapshot, [tampered]]]))
      expect(await resolveManifest(em, SCOPE, AGENT, version)).toBeNull()
      expect(await loadSnapshotManifest(em, SCOPE, AGENT, SNAPSHOT_ID)).toBeNull()
    })
  })
})
