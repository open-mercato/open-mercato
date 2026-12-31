import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { EntityManager } from '@mikro-orm/postgresql'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'
import { AgentEvalCase } from '../data/entities'
import { applyEvalCaseUpdate, buildManualEvalCase } from '../api/eval-cases/route'
import { evalCaseCreateSchema, evalCaseUpdateSchema } from '../data/validators'
import { defaultEncryptionMaps } from '../encryption'
import { Migration20261231120000_eval_case_mocks } from '../migrations/Migration20261231120000_eval_case_mocks'
import {
  EVAL_CASE_MOCKS_MAX_BYTES,
  caseMocksSchema,
  storedCaseMocksBytes,
  toStoredCaseMocks,
} from '../lib/eval/caseMocks'
import { canonicalJson } from '../lib/eval/canonicalInputKey'
import { freezeManifest } from '../lib/eval/manifest'

jest.mock('../lib/sdk/defineAgent', () => ({ ensureAgentsLoaded: jest.fn(async () => undefined) }))

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }
const CASE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function caseRow(overrides: Record<string, unknown> = {}) {
  return {
    id: CASE_ID,
    name: 'case',
    input: { question: 'q' },
    expected: null,
    assertions: null,
    ...overrides,
  }
}

function manifestEm(row: Record<string, unknown>): EntityManager {
  return {
    find: async (entity: unknown) => (entity === AgentEvalCase ? [row] : []),
  } as unknown as EntityManager
}

describe('case mocks storage shape', () => {
  it('resolves the case-level match, fills ids and counts the mocks', () => {
    const stored = toStoredCaseMocks({ match: 'any', tools: [{ tool: 'a', output: null }, { tool: 'a', error: 'boom' }] })
    expect(stored).toEqual({
      mockCount: 2,
      mocks: {
        tools: [
          { id: 'a#0', tool: 'a', match: 'any', output: null, required: false },
          { id: 'a#1', tool: 'a', match: 'any', error: 'boom', required: false },
        ],
      },
    })
    expect(toStoredCaseMocks(null)).toEqual({ mocks: null, mockCount: 0 })
  })

  it('saves a generated id for a 200-character tool name again', () => {
    const tool = `mod:/${'x'.repeat(195)}`
    const first = toStoredCaseMocks(caseMocksSchema.parse({ tools: [{ tool, match: 'any', output: 1 }] }))
    expect(toStoredCaseMocks(caseMocksSchema.parse(first.mocks))).toEqual(first)
  })

  it('rejects a normalized value above the per-case byte limit, measured in UTF-8', () => {
    const value = (length: number) => ({ tools: [{ tool: 'a', match: 'any' as const, output: 'ą'.repeat(length) }] })
    const overhead = storedCaseMocksBytes(value(0))
    const fits = Math.floor((EVAL_CASE_MOCKS_MAX_BYTES - overhead) / 2)
    expect(caseMocksSchema.safeParse(value(fits)).success).toBe(true)
    expect(caseMocksSchema.safeParse(value(fits + 1)).success).toBe(false)
  })

  it('keeps canonicalJson output byte-identical', () => {
    expect(canonicalJson({ b: [2, { d: undefined, c: Number.NaN }], a: null })).toBe('{"a":null,"b":[2,{"c":null}]}')
    expect(canonicalJson(undefined)).toBe('null')
  })

  it('keeps the shared schema importable by the browser', () => {
    for (const file of ['caseMocks.ts', 'canonicalJson.ts']) {
      const source = readFileSync(join(__dirname, '..', 'lib', 'eval', file), 'utf8')
      const imports = [...source.matchAll(/^import .*from '([^']+)'/gm)].map((match) => match[1])
      expect(imports.filter((path) => !['zod', './canonicalJson', './types'].includes(path))).toEqual([])
    }
  })
})

describe('case mocks in the case API', () => {
  const create = evalCaseCreateSchema.parse({
    agentDefinitionId: 'deals.health_check',
    input: {},
    mocks: { match: 'any', tools: [{ tool: 'a', output: 1 }] },
  })

  it('stores the normalized mocks and ignores a client mock_count', () => {
    const row = buildManualEvalCase({ ...create, ...{ mock_count: 9 } }, SCOPE)
    expect(row.mockCount).toBe(1)
    expect(row.mocks?.tools[0]?.id).toBe('a#0')
  })

  it('returns an approved case to draft only when the mocks really change', () => {
    const stored = toStoredCaseMocks(create.mocks)
    const row = { ...caseRow(), ...stored, status: 'approved', approvedByUserId: 'u' } as unknown as AgentEvalCase
    const update = (mocks: unknown) => applyEvalCaseUpdate(row, evalCaseUpdateSchema.parse({ id: CASE_ID, mocks }))

    update({ tools: [{ required: false, output: 1, match: 'any', tool: 'a' }] })
    expect(row.status).toBe('approved')

    update(null)
    expect(row).toMatchObject({ mocks: null, mockCount: 0, status: 'draft', approvedByUserId: null })
  })
})

describe('case mocks in the manifest', () => {
  it('leaves the key and the hash untouched for a case without mocks', async () => {
    const without = await freezeManifest(manifestEm(caseRow()), SCOPE, { agentId: 'agent' })
    const nulled = await freezeManifest(manifestEm(caseRow({ mocks: null, mockCount: 0 })), SCOPE, { agentId: 'agent' })
    expect(without.manifest.cases[0]).not.toHaveProperty('mocks')
    expect(nulled.version).toBe(without.version)
    expect(without.version).toBe('sha256:ee99b67476b6d90724498b8d07328eea80658eeb01e8bdd03f94ca321d71e1fb')
  })

  it('copies stored mocks, which changes the set hash', async () => {
    const stored = toStoredCaseMocks({ tools: [{ tool: 'a', args: {}, output: 1 }] })
    const mocked = await freezeManifest(manifestEm(caseRow({ ...stored })), SCOPE, { agentId: 'agent' })
    expect(mocked.manifest.cases[0]?.mocks).toEqual(stored.mocks)
    expect(mocked.version).not.toBe('sha256:ee99b67476b6d90724498b8d07328eea80658eeb01e8bdd03f94ca321d71e1fb')
  })
})

describe('case mocks encryption', () => {
  it('encrypts the column and backfills the map of existing tenants', () => {
    const entry = defaultEncryptionMaps.find((map) => map.entityId === 'agent_orchestrator:agent_eval_case')
    expect(entry?.fields).toEqual(expect.arrayContaining([{ field: 'mocks' }]))

    const statements: string[] = []
    const migration = Object.create(Migration20261231120000_eval_case_mocks.prototype) as Migration20261231120000_eval_case_mocks
    Object.assign(migration, { addSql: (sql: string) => statements.push(sql) })
    migration.up()
    expect(statements).toContain(
      buildEncryptionMapBackfillSql({ entityId: 'agent_orchestrator:agent_eval_case', fields: [{ field: 'mocks' }] }),
    )
  })
})
