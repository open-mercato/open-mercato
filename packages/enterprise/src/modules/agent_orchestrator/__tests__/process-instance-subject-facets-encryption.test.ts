/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import { buildEncryptionMapBackfillSql } from '@open-mercato/shared/lib/encryption/migration-backfill'
import { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { KmsService, TenantDek } from '@open-mercato/shared/lib/encryption/kms'
import { defaultEncryptionMaps } from '../encryption'
import { Migration20261216180000_process_instance_subject_facets_encryption as FacetsMapMigration } from '../migrations/Migration20261216180000_process_instance_subject_facets_encryption'

const encryptionServiceRef: { current: TenantDataEncryptionService | null } = { current: null }

jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/encryption/customFieldValues'),
  resolveTenantEncryptionService: () => encryptionServiceRef.current,
}))

import { loadCaseFactsByDefinition } from '../lib/processes/kpis/snapshotService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const scope = { tenantId: TENANT_ID, organizationId: ORG_ID }
const now = new Date('2026-12-10T12:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000
const bounds = { previousFrom: new Date(now.getTime() - 60 * DAY), from: new Date(now.getTime() - 30 * DAY), to: now }
const DEK: TenantDek = { tenantId: TENANT_ID, key: Buffer.alloc(32, 7).toString('base64'), fetchedAt: Date.now() }

async function encryptionMapRows(sql: string, params: unknown[]) {
  const entityId = /entity_id = \?/.test(sql) ? params[0] : null
  return defaultEncryptionMaps
    .filter((map) => entityId === null || map.entityId === entityId)
    .map((map) => ({ entity_id: map.entityId, tenant_id: null, organization_id: null, fields_json: map.fields }))
}

function buildEncryptionService(): TenantDataEncryptionService {
  const kms: KmsService = {
    isHealthy: () => true,
    getTenantDek: async () => DEK,
    createTenantDek: async () => DEK,
  }
  return new TenantDataEncryptionService({ execute: encryptionMapRows } as never, { kms, isolatedKeyCache: true })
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

function fakeEm(rows: Array<Record<string, unknown>>): EntityManager {
  return {
    getConnection: () => ({ execute: jest.fn(async () => rows) }),
    execute: encryptionMapRows,
  } as unknown as EntityManager
}

const previousEncryptionFlag = process.env.TENANT_DATA_ENCRYPTION

describe('process_instances.subject_facets encryption', () => {
  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'true'
    encryptionServiceRef.current = buildEncryptionService()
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

  it('stores facets as ciphertext and the KPI case-facts read decrypts them; legacy plaintext rows still read', async () => {
    const service = encryptionServiceRef.current as TenantDataEncryptionService
    const facets = { subjectParty: 'Acme Ltd', ownerLabel: 'Adjudication Agent', slaDueAt: '2026-12-11T00:00:00.000Z' }
    const sealed = await service.encryptEntityPayload(
      'agent_orchestrator:process_instance',
      { subject_facets: facets, subject_title: 'High-value case — Acme Ltd' },
      TENANT_ID,
      ORG_ID,
    )
    expect(typeof sealed.subject_facets).toBe('string')
    expect(String(sealed.subject_facets)).not.toContain('Acme')
    expect(String(sealed.subject_title)).not.toContain('Acme')

    const facts = await loadCaseFactsByDefinition(
      fakeEm([
        caseRow(1, { subject_facets: sealed.subject_facets, subject_title: sealed.subject_title }),
        caseRow(2, { subject_facets: { subjectParty: 'Legacy Co' }, subject_title: 'Plain title' }),
      ]),
      scope,
      ['def-1'],
      bounds,
    )

    const current = facts.get('def-1')?.current.facts ?? []
    expect(current.map((fact) => fact.facets)).toEqual([{ subjectParty: 'Legacy Co' }, facets])
    expect(current.map((fact) => fact.subjectTitle)).toEqual(['Plain title', 'High-value case — Acme Ltd'])
  })

  it('leaves rows untouched when tenant data encryption is off', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'false'
    const facts = await loadCaseFactsByDefinition(fakeEm([caseRow(1, { subject_facets: { subjectParty: 'Plain' } })]), scope, ['def-1'], bounds)

    expect(facts.get('def-1')?.current.facts[0]?.facets).toEqual({ subjectParty: 'Plain' })
  })
})
