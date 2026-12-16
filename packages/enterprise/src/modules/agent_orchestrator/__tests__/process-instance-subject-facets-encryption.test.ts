/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'
import { defaultEncryptionMaps } from '../encryption'
import { Migration20261216180000_process_instance_subject_facets_encryption as FacetsMapMigration } from '../migrations/Migration20261216180000_process_instance_subject_facets_encryption'

const decryptEntityPayload = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  resolveTenantEncryptionService: () => ({ getReadDeks: async () => [], decryptEntityPayload }),
}))

import { loadCaseFactsByDefinition } from '../lib/processes/kpis/snapshotService'

const ENVELOPE = 'enc:v1:'
const scope = { tenantId: 't-1', organizationId: 'o-1' }
const now = new Date('2026-12-10T12:00:00.000Z')

function seal(value: unknown): string {
  return `${ENVELOPE}${Buffer.from(JSON.stringify(value)).toString('base64')}`
}

function open(value: unknown): unknown {
  if (typeof value !== 'string' || !value.startsWith(ENVELOPE)) return value
  return JSON.parse(Buffer.from(value.slice(ENVELOPE.length), 'base64').toString('utf8'))
}

function caseRow(rank: number, partial: Record<string, unknown>): Record<string, unknown> {
  const createdAt = new Date(now.getTime() - 60 * 60 * 1000 - rank * 60_000)
  return {
    process_definition_id: 'def-1',
    bucket: 'current',
    rn: String(rank),
    id: `case-${rank}`,
    workflow_instance_id: `wf-${rank}`,
    status: 'running',
    subject_label: `Case ${rank}`,
    subject_title: null,
    outcome_type: null,
    current_stage: null,
    created_at: createdAt,
    opened_at: createdAt,
    completed_at: null,
    cost_micros: null,
    cost_minor: null,
    run_count: 0,
    tokens: 0,
    subject_value_minor: null,
    currency: null,
    subject_facets: null,
    agent_ids: [],
    proposals: 0,
    approved_human: 0,
    auto_approved: 0,
    edited: 0,
    rejected: 0,
    pending: 0,
    corrections: 0,
    milestones: null,
    ...partial,
  }
}

const previousEncryptionFlag = process.env.TENANT_DATA_ENCRYPTION

describe('process_instances.subject_facets encryption', () => {
  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    decryptEntityPayload.mockReset()
    decryptEntityPayload.mockImplementation(async (_entityId: string, payload: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(payload).map(([key, value]) => [key, open(value)])),
    )
  })

  afterAll(() => {
    if (previousEncryptionFlag === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = previousEncryptionFlag
  })

  it('declares subject_facets as an encrypted process_instance field', () => {
    const map = defaultEncryptionMaps.find((entry) => entry.entityId === 'agent_orchestrator:process_instance')
    expect(map?.fields).toEqual(expect.arrayContaining([{ field: 'subject_facets' }, { field: 'subject_title' }]))
  })

  it('backfills the subject_facets rule for existing tenants and keeps rollback a no-op', () => {
    const migration = Object.create(FacetsMapMigration.prototype) as FacetsMapMigration
    const addSql = jest.fn()
    Object.defineProperty(migration, 'addSql', { value: addSql })

    migration.up()
    expect(addSql).toHaveBeenCalledTimes(1)
    expect(addSql).toHaveBeenCalledWith(
      buildEncryptionMapBackfillSql({ entityId: 'agent_orchestrator:process_instance', fields: [{ field: 'subject_facets' }] }),
    )

    addSql.mockClear()
    migration.down()
    expect(addSql).not.toHaveBeenCalled()
  })

  it('decrypts sealed facets and titles read by the KPI case-facts query, and keeps legacy plaintext rows', async () => {
    const rows = [
      caseRow(1, {
        subject_facets: seal({ subjectParty: 'Acme Ltd', slaDueAt: '2026-12-11T00:00:00.000Z' }),
        subject_title: seal('High-value case'),
      }),
      caseRow(2, { subject_facets: { subjectParty: 'Legacy Co' }, subject_title: 'Plain title' }),
    ]
    const execute = jest.fn(async () => rows)
    const em = { getConnection: () => ({ execute }) } as unknown as EntityManager

    const facts = await loadCaseFactsByDefinition(em, scope, ['def-1'], {
      previousFrom: new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000),
      from: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
      to: now,
    })

    const current = facts.get('def-1')?.current.facts ?? []
    expect(current.map((fact) => fact.facets)).toEqual([
      { subjectParty: 'Legacy Co' },
      { subjectParty: 'Acme Ltd', slaDueAt: '2026-12-11T00:00:00.000Z' },
    ])
    expect(current.map((fact) => fact.subjectTitle)).toEqual(['Plain title', 'High-value case'])
    expect(decryptEntityPayload).toHaveBeenCalledTimes(2)
    expect(decryptEntityPayload).toHaveBeenCalledWith(
      'agent_orchestrator:process_instance',
      expect.objectContaining({ subject_facets: expect.any(String) }),
      't-1',
      'o-1',
    )
  })

  it('leaves rows untouched when tenant data encryption is off', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    const rows = [caseRow(1, { subject_facets: { subjectParty: 'Plain' } })]
    const em = { getConnection: () => ({ execute: jest.fn(async () => rows) }) } as unknown as EntityManager

    const facts = await loadCaseFactsByDefinition(em, scope, ['def-1'], {
      previousFrom: new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000),
      from: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
      to: now,
    })

    expect(facts.get('def-1')?.current.facts[0]?.facets).toEqual({ subjectParty: 'Plain' })
    expect(decryptEntityPayload).not.toHaveBeenCalled()
  })
})
