/** @jest-environment node */
import { AgentEvalCase } from '../data/entities'
import { evalCaseListQuerySchema } from '../data/validators'
import { applyEvalCaseUpdate, buildManualEvalCase } from '../api/eval-cases/route'
import { canonicalInputKey } from '../lib/eval/canonicalInputKey'
import { readMigrationsSql } from './helpers/migrations'

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111', organizationId: '22222222-2222-4222-8222-222222222222' }

function existingCase(overrides: Partial<AgentEvalCase> = {}): AgentEvalCase {
  return Object.assign(new AgentEvalCase(), {
    id: '33333333-3333-4333-8333-333333333333',
    ...SCOPE,
    sourceType: 'manual',
    sourceId: null,
    agentDefinitionId: 'deals.health_check',
    input: { dealId: 'd-1' },
    inputKey: canonicalInputKey({ dealId: 'd-1' }),
    expected: { stage: 'won' },
    status: 'approved',
    approvedByUserId: '44444444-4444-4444-8444-444444444444',
    ...overrides,
  })
}

describe('hand-authored eval cases', () => {
  it('are created as manual with no fabricated source id and a computed input key', () => {
    const row = buildManualEvalCase(
      { agentDefinitionId: 'deals.health_check', input: { b: 2, a: 1 }, expected: { stage: 'won' } },
      SCOPE,
    )
    expect(row).toMatchObject({ sourceType: 'manual', sourceId: null, status: 'draft' })
    expect(row.inputKey).toBe(canonicalInputKey({ a: 1, b: 2 }))
  })

  it('recompute the input key when an edit changes the input', () => {
    const row = existingCase()
    applyEvalCaseUpdate(row, { id: row.id, input: { dealId: 'd-2' } })
    expect(row.inputKey).toBe(canonicalInputKey({ dealId: 'd-2' }))
    expect(row.status).toBe('draft')
  })

  it('keep the input key on a metadata-only edit', () => {
    const row = existingCase()
    const before = row.inputKey
    applyEvalCaseUpdate(row, { id: row.id, processType: 'renewal' })
    expect(row.inputKey).toBe(before)
    expect(row.status).toBe('approved')
  })

  it('persists and normalizes name on create and update without demoting approved status (G24)', () => {
    const created = buildManualEvalCase(
      { agentDefinitionId: 'deals.health_check', name: '  High-value refund  ', input: { a: 1 } },
      SCOPE,
    )
    expect(created.name).toBe('High-value refund')

    const blankCreated = buildManualEvalCase(
      { agentDefinitionId: 'deals.health_check', name: '   ', input: { a: 1 } },
      SCOPE,
    )
    expect(blankCreated.name).toBeNull()

    const row = existingCase({ name: 'Original name' })
    applyEvalCaseUpdate(row, { id: row.id, processType: 'renewal' })
    expect(row.name).toBe('Original name')
    expect(row.status).toBe('approved')

    applyEvalCaseUpdate(row, { id: row.id, name: '  Renamed case  ' })
    expect(row.name).toBe('Renamed case')
    expect(row.status).toBe('approved')

    applyEvalCaseUpdate(row, { id: row.id, name: '   ' })
    expect(row.name).toBeNull()
    expect(row.status).toBe('approved')
  })

  it('can be filtered by the manual source type', () => {
    expect(evalCaseListQuerySchema.safeParse({ sourceType: 'manual' }).success).toBe(true)
  })

  it('migration makes source_id nullable, adds external_key, and reclassifies fabricated golden runs', () => {
    const sql = readMigrationsSql('up')
    expect(sql).toContain(`alter table "agent_eval_cases" alter column "source_id" drop not null, add column "external_key" varchar(200) null;`)
    expect(sql).toContain(`set "source_type" = 'manual', "source_id" = null`)
    expect(sql).toContain(
      `create index "agent_eval_cases_external_key_idx" on "agent_eval_cases" ("organization_id", "agent_definition_id", "external_key") where "external_key" is not null`,
    )
  })
})
