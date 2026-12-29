import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'

const sideEffects = jest.fn()

jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  loadCustomFieldSnapshot: jest.fn(async () => ({})),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: { find: jest.Mock }, entity: unknown, where: unknown) => em.find(entity, where),
  findOneWithDecryption: (
    em: { findOne: (entity: unknown, where: unknown, options?: unknown) => Promise<unknown> },
    entity: unknown,
    where: unknown,
    options?: unknown,
  ) => em.findOne(entity, where, options),
}))
jest.mock('@open-mercato/shared/lib/commands/helpers', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/commands/helpers')
  return {
    ...actual,
    emitCrudSideEffects: (...args: unknown[]) => sideEffects(...args),
  }
})
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

import '../evidence-submissions'
import { EudrDueDiligenceStatement, EudrEvidenceSubmission } from '../../data/entities'

const RECORD_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333'
const SUPPLIER_ID = '44444444-4444-4444-8444-444444444444'
const USER_ID = '55555555-5555-4555-8555-555555555555'
const STATEMENT_ID = '66666666-6666-4666-8666-666666666666'

type Statement = { id: string; status: string; commodity: string } | null

function harness(statementId: string | null, statement: Statement) {
  const record = {
    id: RECORD_ID,
    tenantId: TENANT_ID,
    organizationId: ORGANIZATION_ID,
    supplierEntityId: SUPPLIER_ID,
    supplierSnapshot: null,
    commodity: 'coffee',
    productMappingId: null,
    statementId,
    originCountry: 'CI',
    geolocation: null,
    quantityKg: null,
    batchNumber: null,
    harvestFrom: null,
    harvestTo: null,
    producerName: null,
    attachmentIds: [],
    plotIds: [],
    status: 'draft',
    completenessScore: 0,
    missingFields: [],
    notes: null,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-01T00:00:00Z'),
    deletedAt: null as Date | null,
  }
  const em = {
    fork: jest.fn(),
    findOne: jest.fn(async (entity: unknown, where: { id?: string }) => {
      if (entity === EudrDueDiligenceStatement) return statement
      if (entity === EudrEvidenceSubmission && where.id === RECORD_ID) return record
      return null
    }),
    find: jest.fn(),
    flush: jest.fn(async () => undefined),
  }
  em.fork.mockReturnValue(em)
  const ctx = {
    container: { resolve: (name: string) => {
      if (name === 'em') return em
      if (name === 'dataEngine') return {}
      throw new Error(`[internal] Unexpected dependency ${name}`)
    } },
    auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: ORGANIZATION_ID },
    selectedOrganizationId: ORGANIZATION_ID,
    organizationIds: [ORGANIZATION_ID],
  } as unknown as CommandRuntimeContext
  const command = commandRegistry.get('eudr.evidence_submissions.delete') as CommandHandler
  return { record, ctx, command, em }
}

describe('EUDR evidence submission delete', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('refuses to delete evidence linked to a submitted statement', async () => {
    const { record, ctx, command } = harness(STATEMENT_ID, { id: STATEMENT_ID, status: 'submitted', commodity: 'coffee' })

    await expect(command.execute({ query: { id: RECORD_ID } }, ctx)).rejects.toMatchObject({
      status: 400,
      body: { error: 'eudr.gate.evidenceMismatch' },
    })
    expect(record.deletedAt).toBeNull()
    expect(sideEffects).not.toHaveBeenCalled()
  })

  it('refuses to delete evidence linked to an available statement', async () => {
    const { record, ctx, command } = harness(STATEMENT_ID, { id: STATEMENT_ID, status: 'available', commodity: 'coffee' })

    await expect(command.execute({ id: RECORD_ID }, ctx)).rejects.toMatchObject({ status: 400 })
    expect(record.deletedAt).toBeNull()
  })

  it('refuses to delete evidence whose linked statement is missing', async () => {
    const { record, ctx, command } = harness(STATEMENT_ID, null)

    await expect(command.execute({ id: RECORD_ID }, ctx)).rejects.toMatchObject({
      status: 400,
      body: { error: 'eudr.gate.evidenceMismatch' },
    })
    expect(record.deletedAt).toBeNull()
  })

  it('deletes evidence linked to a draft statement', async () => {
    const { record, ctx, command, em } = harness(STATEMENT_ID, { id: STATEMENT_ID, status: 'draft', commodity: 'coffee' })

    await command.execute({ id: RECORD_ID }, ctx)

    expect(record.deletedAt).toBeInstanceOf(Date)
    expect(em.findOne).toHaveBeenCalledWith(EudrDueDiligenceStatement, {
      id: STATEMENT_ID,
      tenantId: TENANT_ID,
      organizationId: ORGANIZATION_ID,
      deletedAt: null,
    })
    expect(sideEffects).toHaveBeenCalledTimes(1)
  })

  it('deletes evidence that is not linked to a statement', async () => {
    const { record, ctx, command, em } = harness(null, null)

    await command.execute({ id: RECORD_ID }, ctx)

    expect(record.deletedAt).toBeInstanceOf(Date)
    expect(em.findOne).not.toHaveBeenCalledWith(EudrDueDiligenceStatement, expect.anything())
    expect(sideEffects).toHaveBeenCalledTimes(1)
  })
})
