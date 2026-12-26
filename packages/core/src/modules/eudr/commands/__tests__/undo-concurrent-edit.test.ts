import '@open-mercato/core/modules/eudr/commands/plots'
import '@open-mercato/core/modules/eudr/commands/risk-assessments'
import '@open-mercato/core/modules/eudr/commands/product-mappings'
import '@open-mercato/core/modules/eudr/commands/mitigation-actions'
import '@open-mercato/core/modules/eudr/commands/evidence-submissions'
import '@open-mercato/core/modules/eudr/commands/statements'
import { randomUUID } from 'node:crypto'
import { LockMode } from '@mikro-orm/core'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { loadCustomFieldSnapshot } from '@open-mercato/shared/lib/commands/customFieldSnapshots'
import { computeSubmissionCompleteness } from '../../lib/completeness'
import { EudrMitigationAction, EudrProductMapping } from '../../data/entities'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback?: string) => `translated:${key}:${fallback ?? ''}`,
  }),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots'),
  loadCustomFieldSnapshot: jest.fn(),
}))

const findOneWithDecryptionMock = findOneWithDecryption as jest.Mock
const loadCustomFieldSnapshotMock = loadCustomFieldSnapshot as jest.Mock

const TENANT_ID = randomUUID()
const ORGANIZATION_ID = randomUUID()
const RECORD_ID = randomUUID()
const CONFLICT_CODE = 'eudr.errors.undoConflict'
const CONFLICT_FALLBACK = 'This record changed after the action you are undoing. The later version was kept and Undo was refused. Reopen the record to load the latest version, then re-apply your change manually if it is still needed.'

type Snapshot = Record<string, unknown> & {
  id: string
  tenantId: string
  organizationId: string
  createdAt: string
  updatedAt: string
  deletedAt: string | null
  custom?: Record<string, unknown> | null
}

type EntityFixture = {
  name: string
  updateCommand: string
  dateKeys: string[]
  field: string
  beforeValue: unknown
  afterValue: unknown
  concurrentValue: unknown
  base: Omit<Snapshot, 'id' | 'tenantId' | 'organizationId' | 'createdAt' | 'updatedAt' | 'deletedAt'>
}

const fixtures: EntityFixture[] = [
  {
    name: 'plot',
    updateCommand: 'eudr.plots.update',
    dateKeys: [],
    field: 'name',
    beforeValue: 'North field',
    afterValue: 'North field (surveyed)',
    concurrentValue: 'North field (re-surveyed by another user)',
    base: {
      supplierEntityId: 'supplier-1',
      supplierSnapshot: { displayName: 'Supplier' },
      externalId: null,
      description: null,
      originCountry: 'BR',
      plotType: 'polygon',
      geometry: { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] },
      areaHa: '12.5',
      validationWarnings: ['selfIntersection'],
      producerName: null,
      isActive: true,
    },
  },
  {
    name: 'risk assessment',
    updateCommand: 'eudr.risk_assessments.update',
    dateKeys: ['assessedAt', 'reviewDueAt'],
    field: 'conclusion',
    beforeValue: 'non_negligible',
    afterValue: 'negligible',
    concurrentValue: 'non_negligible_mitigated',
    base: {
      statementId: 'statement-1',
      countryRisks: [{ country: 'BR', tier: 'standard' }],
      overallTier: 'standard',
      criteria: { deforestation: { answer: 'no', note: 'checked' } },
      isSimplified: false,
      assessedAt: '2026-09-01T00:00:00.000Z',
      assessedByName: 'Analyst',
      reviewDueAt: '2099-09-01T00:00:00.000Z',
      notes: null,
    },
  },
  {
    name: 'product mapping',
    updateCommand: 'eudr.product_mappings.update',
    dateKeys: [],
    field: 'hsCode',
    beforeValue: '0901',
    afterValue: '090111',
    concurrentValue: '090121',
    base: {
      productId: 'product-1',
      productSnapshot: { name: 'Coffee', sku: 'COF-1' },
      commodity: 'coffee',
      isInScope: true,
      notes: null,
      speciesScientificName: null,
      speciesCommonName: null,
    },
  },
  {
    name: 'mitigation action',
    updateCommand: 'eudr.mitigation_actions.update',
    dateKeys: ['dueDate', 'completedAt'],
    field: 'status',
    beforeValue: 'open',
    afterValue: 'in_progress',
    concurrentValue: 'cancelled',
    base: {
      riskAssessmentId: 'assessment-1',
      actionType: 'audit',
      title: 'Audit supplier',
      description: null,
      dueDate: '2099-12-01T00:00:00.000Z',
      completedAt: null,
      notes: null,
    },
  },
  {
    name: 'evidence submission',
    updateCommand: 'eudr.evidence_submissions.update',
    dateKeys: ['harvestFrom', 'harvestTo'],
    field: 'batchNumber',
    beforeValue: 'B-1',
    afterValue: 'B-2',
    concurrentValue: 'B-3',
    base: {
      supplierEntityId: 'supplier-1',
      supplierSnapshot: null,
      commodity: 'coffee',
      productMappingId: null,
      statementId: null,
      originCountry: 'BR',
      geolocation: null,
      quantityKg: '100.000',
      harvestFrom: '2026-01-01T00:00:00.000Z',
      harvestTo: null,
      producerName: null,
      attachmentIds: ['attachment-1'],
      plotIds: ['plot-1'],
      status: 'pending',
      completenessScore: 60,
      missingFields: ['geolocation'],
      notes: null,
    },
  },
  {
    name: 'due diligence statement',
    updateCommand: 'eudr.statements.update',
    dateKeys: ['submittedAt', 'referenceIssuedAt'],
    field: 'notes',
    beforeValue: 'Initial notes',
    afterValue: 'Edited notes',
    concurrentValue: 'Notes edited by another user',
    base: {
      title: 'Coffee import',
      commodity: 'coffee',
      referenceNumber: null,
      verificationNumber: null,
      status: 'draft',
      activityType: null,
      actorRole: null,
      referencedStatements: [],
      quantityKg: null,
      supplementaryUnit: null,
      supplementaryQuantity: null,
      orderId: null,
      submittedAt: null,
      referenceIssuedAt: null,
      orderSnapshot: null,
    },
  },
]

type EntityManagerMock = {
  fork: jest.Mock
  transactional: jest.Mock
  findOne: jest.Mock
  count: jest.Mock
  create: jest.Mock
  persist: jest.Mock
  flush: jest.Mock
}

type Harness = {
  ctx: CommandRuntimeContext
  em: EntityManagerMock
  dataEngine: { setCustomFields: jest.Mock; markOrmEntityChange: jest.Mock }
}

function getCommand(id: string): CommandHandler<unknown, unknown> {
  const handler = commandRegistry.get(id) as CommandHandler<unknown, unknown> | null
  if (!handler) throw new Error(`Command ${id} not registered`)
  return handler
}

function buildSnapshot(fixture: EntityFixture, overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    id: RECORD_ID,
    organizationId: ORGANIZATION_ID,
    tenantId: TENANT_ID,
    ...fixture.base,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-02T00:00:00.000Z',
    deletedAt: null,
    custom: null,
    ...overrides,
  }
}

function toRecord(fixture: EntityFixture, snapshot: Snapshot): Record<string, unknown> {
  const { custom: _custom, ...fields } = snapshot
  const record: Record<string, unknown> = { ...fields }
  for (const key of [...fixture.dateKeys, 'createdAt', 'updatedAt', 'deletedAt']) {
    const value = record[key]
    record[key] = typeof value === 'string' ? new Date(value) : null
  }
  return record
}

function buildHarness(record: Record<string, unknown> | null, custom: Record<string, unknown> = {}): Harness {
  const em: EntityManagerMock = {
    fork: jest.fn(),
    transactional: jest.fn(),
    findOne: jest.fn(async () => record),
    count: jest.fn(async () => 1),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ ...data })),
    persist: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(async (work: (tx: EntityManagerMock) => Promise<unknown>) => work(em))
  findOneWithDecryptionMock.mockImplementation(async () => record)
  loadCustomFieldSnapshotMock.mockImplementation(async () => custom)
  const dataEngine = {
    setCustomFields: jest.fn(async () => undefined),
    markOrmEntityChange: jest.fn(),
  }
  const container = {
    resolve: (token: string) => {
      if (token === 'em') return em
      if (token === 'dataEngine') return dataEngine
      throw new Error(`Unexpected dependency: ${token}`)
    },
  }
  const ctx = {
    container,
    auth: { sub: 'user-1', tenantId: TENANT_ID, orgId: ORGANIZATION_ID },
    organizationScope: null,
    selectedOrganizationId: ORGANIZATION_ID,
    organizationIds: [ORGANIZATION_ID],
  } as unknown as CommandRuntimeContext
  return { ctx, em, dataEngine }
}

async function runUndo(commandId: string, harness: Harness, payload: Record<string, unknown>): Promise<unknown> {
  const command = getCommand(commandId)
  try {
    await command.undo!({ logEntry: { commandPayload: { undo: JSON.parse(JSON.stringify(payload)) } }, ctx: harness.ctx } as never)
    return null
  } catch (error) {
    return error
  }
}

function expectConflict(error: unknown) {
  expect(isCrudHttpError(error)).toBe(true)
  if (!isCrudHttpError(error)) return
  expect(error.status).toBe(409)
  expect(error.body).toEqual({ error: `translated:${CONFLICT_CODE}:${CONFLICT_FALLBACK}`, code: CONFLICT_CODE })
}

function expectNothingWritten(harness: Harness) {
  expect(harness.em.flush).not.toHaveBeenCalled()
  expect(harness.dataEngine.setCustomFields).not.toHaveBeenCalled()
  expect(harness.dataEngine.markOrmEntityChange).not.toHaveBeenCalled()
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe.each(fixtures)('eudr $name update undo', (fixture) => {
  const before = () => buildSnapshot(fixture, { [fixture.field]: fixture.beforeValue })
  const after = () => buildSnapshot(fixture, { [fixture.field]: fixture.afterValue, updatedAt: '2026-09-03T00:00:00.000Z' })

  it('refuses when another user changed the record after the logged update', async () => {
    const record = toRecord(fixture, buildSnapshot(fixture, {
      [fixture.field]: fixture.concurrentValue,
      updatedAt: '2026-09-04T00:00:00.000Z',
    }))
    const harness = buildHarness(record)

    const error = await runUndo(fixture.updateCommand, harness, { before: before(), after: after() })

    expectConflict(error)
    expect(record[fixture.field]).toBe(fixture.concurrentValue)
    expectNothingWritten(harness)
  })

  it('restores the logged update under a scoped write lock when only the timestamp moved, as after undoing a newer update', async () => {
    const record = toRecord(fixture, { ...after(), updatedAt: '2026-09-05T00:00:00.000Z' })
    const harness = buildHarness(record)

    const error = await runUndo(fixture.updateCommand, harness, { before: before(), after: after() })

    expect(error).toBeNull()
    expect(record[fixture.field]).toBe(fixture.beforeValue)
    expect(harness.em.transactional).toHaveBeenCalledTimes(1)
    expect(findOneWithDecryptionMock).toHaveBeenCalledWith(
      harness.em,
      expect.anything(),
      { id: RECORD_ID, tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId: TENANT_ID, organizationId: ORGANIZATION_ID },
    )
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
    expect(harness.dataEngine.markOrmEntityChange).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'updated', entity: record }),
    )
  })
})

function fixtureNamed(name: string): EntityFixture {
  const fixture = fixtures.find((entry) => entry.name === name)
  if (!fixture) throw new Error(`Unknown fixture ${name}`)
  return fixture
}

describe('eudr update undo compare', () => {
  const fixture = fixtureNamed('plot')
  const before = (custom: Record<string, unknown> | null = null) => buildSnapshot(fixture, { name: 'North field', custom })
  const after = (custom: Record<string, unknown> | null = null) =>
    buildSnapshot(fixture, { name: 'North field (surveyed)', updatedAt: '2026-09-03T00:00:00.000Z', custom })

  it('refuses when only a custom field changed after the logged update', async () => {
    const record = toRecord(fixture, after())
    const harness = buildHarness(record, { grade: 'B' })

    const error = await runUndo(fixture.updateCommand, harness, { before: before({ grade: 'A' }), after: after({ grade: 'A' }) })

    expectConflict(error)
    expect(record.name).toBe('North field (surveyed)')
    expectNothingWritten(harness)
  })

  it('refuses when the record was deleted after the logged update', async () => {
    const record = toRecord(fixture, { ...after(), deletedAt: '2026-09-04T00:00:00.000Z' })
    const harness = buildHarness(record)

    const error = await runUndo(fixture.updateCommand, harness, { before: before(), after: after() })

    expectConflict(error)
    expect(record.deletedAt).toBeInstanceOf(Date)
    expectNothingWritten(harness)
  })

  it('refuses when the log entry has no after snapshot', async () => {
    const record = toRecord(fixture, after())
    const harness = buildHarness(record)

    const error = await runUndo(fixture.updateCommand, harness, { before: before(), after: null })

    expectConflict(error)
    expect(record.name).toBe('North field (surveyed)')
    expectNothingWritten(harness)
  })

  it('treats custom fields reset to empty and reordered multi-values as unchanged', async () => {
    const record = toRecord(fixture, after())
    const harness = buildHarness(record, { grade: null, tags: ['b', 'a'], codes: [] })

    const error = await runUndo(fixture.updateCommand, harness, { before: before({ tags: ['a'] }), after: after({ tags: ['a', 'b'] }) })

    expect(error).toBeNull()
    expect(record.name).toBe('North field')
  })

  it('still re-creates a record that no longer exists', async () => {
    const harness = buildHarness(null)

    const error = await runUndo(fixture.updateCommand, harness, { before: before(), after: after() })

    expect(error).toBeNull()
    expect(harness.em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: RECORD_ID, name: 'North field' }))
    expect(harness.em.flush).toHaveBeenCalledTimes(1)
  })
})

describe('eudr evidence submission update undo and the completeness projection', () => {
  const fixture = fixtureNamed('evidence submission')

  it('restores when only the attachment-driven completeness projection changed, and recomputes it', async () => {
    const before = buildSnapshot(fixture, { batchNumber: 'B-1', originCountry: null })
    const after = buildSnapshot(fixture, { batchNumber: 'B-2', originCountry: 'BR', updatedAt: '2026-09-03T00:00:00.000Z' })
    const record = toRecord(fixture, { ...after, completenessScore: 90, missingFields: [], updatedAt: '2026-09-04T00:00:00.000Z' })
    const harness = buildHarness(record)

    const error = await runUndo(fixture.updateCommand, harness, { before, after })

    const expected = computeSubmissionCompleteness({
      originCountry: null,
      geolocation: null,
      quantityKg: '100.000',
      harvestFrom: new Date('2026-01-01T00:00:00.000Z'),
      harvestTo: null,
      producerName: null,
      attachmentIds: ['attachment-1'],
    }, { activePlotCount: 1, linkedAttachmentCount: undefined })
    expect(error).toBeNull()
    expect(record.batchNumber).toBe('B-1')
    expect(record.originCountry).toBeNull()
    expect(record.completenessScore).toBe(expected.score)
    expect(record.missingFields).toEqual(expected.missingFields)
    expect(harness.em.count).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      id: { $in: ['plot-1'] },
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
    }))
  })
})

describe('eudr due diligence statement update undo with a later status change', () => {
  const fixture = fixtureNamed('due diligence statement')

  it('answers with the status blocker rather than the generic conflict', async () => {
    const before = buildSnapshot(fixture, { notes: 'Initial notes' })
    const after = buildSnapshot(fixture, { notes: 'Edited notes', updatedAt: '2026-09-03T00:00:00.000Z' })
    const record = toRecord(fixture, { ...after, status: 'archived', updatedAt: '2026-09-04T00:00:00.000Z' })
    const harness = buildHarness(record)

    const error = await runUndo(fixture.updateCommand, harness, { before, after })

    expect(isCrudHttpError(error)).toBe(true)
    if (!isCrudHttpError(error)) return
    expect(error.status).toBe(409)
    expect(error.body).toEqual({
      error: 'translated:eudr.errors.archivedReadOnly:Archived statements are read-only.',
      code: 'eudr.errors.archivedReadOnly',
    })
    expect(record.status).toBe('archived')
    expectNothingWritten(harness)
  })
})

describe('eudr update undo validation', () => {
  it.each([
    { hoursSinceIssue: 73, previousQuantity: '100.000', allowed: false },
    { hoursSinceIssue: 1, previousQuantity: '100.000', allowed: false },
    { hoursSinceIssue: 73, previousQuantity: '200', allowed: false },
  ])('validates statement amendments ($hoursSinceIssue hours, prior quantity $previousQuantity)', async ({
    hoursSinceIssue, previousQuantity, allowed,
  }) => {
    const fixture = fixtureNamed('due diligence statement')
    const after = buildSnapshot(fixture, {
      status: 'available',
      referenceIssuedAt: new Date(Date.now() - hoursSinceIssue * 60 * 60 * 1000).toISOString(),
      quantityKg: '200.000',
      notes: 'After edit',
    })
    const before = { ...after, quantityKg: previousQuantity, notes: 'Before edit' }
    const record = toRecord(fixture, after)
    const harness = buildHarness(record)

    const error = await runUndo(fixture.updateCommand, harness, { before, after })

    if (allowed) {
      expect(error).toBeNull()
      expect(record).toMatchObject({ status: 'available', quantityKg: previousQuantity, notes: 'Before edit' })
      expect(harness.em.flush).toHaveBeenCalledTimes(1)
    } else {
      expect(error).toMatchObject({ status: 409, body: { code: hoursSinceIssue > 72 && Number(previousQuantity) !== 200 ? 'eudr.errors.amendWindowElapsed' : 'eudr.errors.undoConflict' } })
      expect(record).toEqual(toRecord(fixture, after))
      expectNothingWritten(harness)
    }
  })

  it.each([0, 1])('checks for completed mitigation before restoring a negligible conclusion (%i completed)', async (count) => {
    const fixture = fixtureNamed('risk assessment')
    const after = buildSnapshot(fixture, {
      criteria: { deforestation: { answer: 'concern' } },
      conclusion: 'non_negligible',
    })
    const before = { ...after, conclusion: 'negligible' }
    const record = toRecord(fixture, after)
    const harness = buildHarness(record)
    harness.em.count.mockResolvedValue(count)

    const error = await runUndo(fixture.updateCommand, harness, { before, after })

    expect(harness.em.count).toHaveBeenCalledWith(EudrMitigationAction, {
      riskAssessmentId: RECORD_ID,
      organizationId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      status: 'completed',
      deletedAt: null,
    })
    if (count > 0) {
      expect(error).toBeNull()
      expect(record.conclusion).toBe('negligible')
      expect(harness.em.flush).toHaveBeenCalledTimes(1)
    } else {
      expect(error).toMatchObject({ status: 400, body: { error: 'eudr.errors.mitigationRequired' } })
      expect(record).toEqual(toRecord(fixture, after))
      expectNothingWritten(harness)
    }
  })

  it.each([true, false])('checks whether the prior mapping key is already in use (duplicate: %s)', async (duplicate) => {
    const fixture = fixtureNamed('product mapping')
    const after = buildSnapshot(fixture, { commodity: 'cocoa', hsCode: null })
    const before = { ...after, commodity: 'coffee' }
    const record = toRecord(fixture, after)
    const harness = buildHarness(record)
    harness.em.findOne.mockResolvedValue(duplicate ? { id: randomUUID() } : null)

    const error = await runUndo(fixture.updateCommand, harness, { before, after })

    expect(harness.em.findOne).toHaveBeenCalledWith(EudrProductMapping, {
      organizationId: ORGANIZATION_ID,
      tenantId: TENANT_ID,
      productId: before.productId,
      commodity: 'coffee',
      deletedAt: null,
      id: { $ne: RECORD_ID },
    })
    if (duplicate) {
      expect(error).toMatchObject({ status: 400, body: { error: 'eudr.errors.duplicateMapping' } })
      expect(record).toEqual(toRecord(fixture, after))
      expectNothingWritten(harness)
    } else {
      expect(error).toBeNull()
      expect(record.commodity).toBe('coffee')
      expect(harness.em.flush).toHaveBeenCalledTimes(1)
    }
  })
})
