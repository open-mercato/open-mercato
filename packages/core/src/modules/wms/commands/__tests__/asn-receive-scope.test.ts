/** @jest-environment node */

import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import type { CommandHandler, CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { Asn, ReceivingLine, WarehouseLocation } from '../../data/entities'
import { emitWmsEvent } from '../../events'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    locale: 'en',
    dict: {},
    t: (key: string) => key,
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  emitCrudSideEffects: jest.fn(async () => undefined),
}))

jest.mock('../../events', () => ({
  emitWmsEvent: jest.fn(async () => undefined),
}))

const findOneWithDecryption = jest.fn()
const findWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => findOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => findWithDecryption(...args),
}))

const applyInventoryReceiveInTransaction = jest.fn()
const emitInventoryReceiveSideEffects = jest.fn(async () => undefined)

jest.mock('../inventory-actions', () => ({
  applyInventoryReceiveInTransaction: (...args: unknown[]) => applyInventoryReceiveInTransaction(...args),
  emitInventoryReceiveSideEffects: (...args: unknown[]) => emitInventoryReceiveSideEffects(...args),
}))

const TENANT = '11111111-1111-4111-8111-111111111111'
const ORG_A = '22222222-2222-4222-8222-222222222222'
const ORG_B = '33333333-3333-4333-8333-333333333333'
const ASN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const LINE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const WH_ID = '55555555-5555-4555-8555-555555555555'
const STAGING_ID = '66666666-6666-4666-8666-666666666666'
const VARIANT_ID = '77777777-7777-4777-8777-777777777777'
const USER_ID = '99999999-9999-4999-8999-999999999999'

function createEm() {
  const em = {
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, payload: Record<string, unknown>) => payload),
    persist: jest.fn(() => ({ flush: jest.fn(async () => undefined) })),
    flush: jest.fn(async () => undefined),
    getReference: jest.fn((_entity: unknown, id: string) => ({ id })),
    fork: jest.fn(),
    transactional: jest.fn(),
    getConnection: jest.fn(() => ({
      execute: jest.fn(async () => []),
    })),
  }
  em.fork.mockReturnValue(em)
  em.transactional.mockImplementation(
    async (cb: (trx: typeof em) => Promise<unknown>) => cb(em),
  )
  return em
}

function createMultiOrgAdminCtx(
  em: ReturnType<typeof createEm>,
  selectedOrganizationId = ORG_A,
): CommandRuntimeContext {
  return {
    container: {
      resolve: (name: string) => {
        if (name === 'em') return em
        if (name === 'dataEngine') return {}
        if (name === 'rbacService') return { userHasAllFeatures: async () => true }
        throw new Error(`Unexpected resolve: ${name}`)
      },
    } as CommandRuntimeContext['container'],
    auth: {
      sub: USER_ID,
      tenantId: TENANT,
      orgId: selectedOrganizationId,
      isSuperAdmin: false,
    },
    organizationScope: {
      tenantId: TENANT,
      selectedId: selectedOrganizationId,
      filterIds: [selectedOrganizationId],
      allowedIds: [ORG_A, ORG_B],
    },
    selectedOrganizationId,
    organizationIds: [ORG_A, ORG_B],
  }
}

describe('wms.asns.receive-line organization scoping (#14946)', () => {
  beforeAll(async () => {
    await import('../asn')
  })

  beforeEach(() => {
    findOneWithDecryption.mockReset()
    findWithDecryption.mockReset()
    applyInventoryReceiveInTransaction.mockReset()
    emitInventoryReceiveSideEffects.mockReset()
    ;(emitWmsEvent as jest.Mock).mockClear()
  })

  function getReceiveHandler() {
    const handler = commandRegistry.get<Record<string, unknown>, unknown>('wms.asns.receive-line')
    expect(handler).toBeDefined()
    return handler as CommandHandler<Record<string, unknown>, unknown>
  }

  function mockScopeAwareRecords(records: {
    asn?: Record<string, unknown>
    line?: Record<string, unknown>
    location?: Record<string, unknown>
  }) {
    findOneWithDecryption.mockImplementation(
      async (_emArg: unknown, entity: unknown, where: Record<string, unknown>) => {
        const candidate =
          entity === Asn
            ? records.asn
            : entity === ReceivingLine
              ? records.line
              : entity === WarehouseLocation
                ? records.location
                : null
        if (!candidate) return null
        if (where.id !== undefined && candidate.id !== where.id) return null
        if (where.tenantId !== undefined && candidate.tenantId !== where.tenantId) return null
        if (where.organizationId !== undefined && candidate.organizationId !== where.organizationId) return null
        if (where.deletedAt === null && candidate.deletedAt !== null) return null
        return candidate
      },
    )
  }

  it.each(['failed', 'passed'] as const)(
    'returns 404 ASN not found for an org-B ASN when org A is selected (qcStatus=%s)',
    async (qcStatus) => {
      const em = createEm()
      const ctx = createMultiOrgAdminCtx(em, ORG_A)
      const handler = getReceiveHandler()

      const orgBAsn = {
        id: ASN_ID,
        tenantId: TENANT,
        organizationId: ORG_B,
        warehouse: { id: WH_ID },
        status: 'in_transit',
        updatedAt: new Date('2026-12-30T00:00:00.000Z'),
        deletedAt: null,
      }
      const orgBLine = {
        id: LINE_ID,
        tenantId: TENANT,
        organizationId: ORG_B,
        asn: ASN_ID,
        catalogVariantId: VARIANT_ID,
        expectedQty: '4',
        receivedQty: '0',
        qcStatus: 'pending',
        rejectionReason: null,
        appliedReceiveIdempotencyKeys: null,
        updatedAt: new Date('2026-12-30T00:00:00.000Z'),
        deletedAt: null,
      }
      const orgBStaging = {
        id: STAGING_ID,
        tenantId: TENANT,
        organizationId: ORG_B,
        warehouse: { id: WH_ID },
        type: 'staging',
        isActive: true,
        deletedAt: null,
      }
      mockScopeAwareRecords({ asn: orgBAsn, line: orgBLine, location: orgBStaging })

      let caught: unknown = null
      try {
        await handler.execute(
          {
            tenantId: TENANT,
            organizationId: ORG_A,
            asnId: ASN_ID,
            lineId: LINE_ID,
            receivedQty: 2,
            targetReceivedQty: 2,
            qcStatus,
            rejectionReason: qcStatus === 'failed' ? 'Damaged' : undefined,
            targetStagingLocationId: STAGING_ID,
            performedBy: USER_ID,
          },
          ctx,
        )
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(CrudHttpError)
      expect((caught as CrudHttpError).status).toBe(404)
      expect((caught as CrudHttpError).body).toEqual({ error: 'ASN not found.' })
      expect(findOneWithDecryption).toHaveBeenCalledWith(
        expect.anything(),
        Asn,
        expect.objectContaining({
          id: ASN_ID,
          tenantId: TENANT,
          organizationId: ORG_A,
          deletedAt: null,
        }),
        expect.anything(),
        { tenantId: TENANT, organizationId: ORG_A },
      )
      expect(orgBLine.qcStatus).toBe('pending')
      expect(orgBLine.receivedQty).toBe('0')
      expect(em.flush).not.toHaveBeenCalled()
      expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
      expect(emitWmsEvent).not.toHaveBeenCalled()
    },
  )

  it.each(['failed', 'passed'] as const)(
    'returns 404 Receiving line not found when ASN is in org A but receiving line belongs to org B (qcStatus=%s)',
    async (qcStatus) => {
      const em = createEm()
      const ctx = createMultiOrgAdminCtx(em, ORG_A)
      const handler = getReceiveHandler()

      mockScopeAwareRecords({
        asn: {
          id: ASN_ID,
          tenantId: TENANT,
          organizationId: ORG_A,
          warehouse: { id: WH_ID },
          status: 'in_transit',
          updatedAt: new Date('2026-12-30T00:00:00.000Z'),
          deletedAt: null,
        },
        line: {
          id: LINE_ID,
          tenantId: TENANT,
          organizationId: ORG_B,
          asn: ASN_ID,
          catalogVariantId: VARIANT_ID,
          expectedQty: '4',
          receivedQty: '0',
          qcStatus: 'pending',
          deletedAt: null,
        },
      })

      await expect(
        handler.execute(
          {
            tenantId: TENANT,
            organizationId: ORG_A,
            asnId: ASN_ID,
            lineId: LINE_ID,
            receivedQty: 2,
            targetReceivedQty: 2,
            qcStatus,
            rejectionReason: qcStatus === 'failed' ? 'Damaged' : undefined,
            targetStagingLocationId: STAGING_ID,
            performedBy: USER_ID,
          },
          ctx,
        ),
      ).rejects.toMatchObject({ status: 404, body: { error: 'Receiving line not found.' } })

      expect(findOneWithDecryption).toHaveBeenCalledWith(
        expect.anything(),
        ReceivingLine,
        expect.objectContaining({
          id: LINE_ID,
          tenantId: TENANT,
          organizationId: ORG_A,
          deletedAt: null,
        }),
        expect.anything(),
        { tenantId: TENANT, organizationId: ORG_A },
      )
      expect(em.flush).not.toHaveBeenCalled()
    },
  )

  it('returns 404 Warehouse location not found when QC-pass targets a staging location in another org', async () => {
    const em = createEm()
    const ctx = createMultiOrgAdminCtx(em, ORG_A)
    const handler = getReceiveHandler()

    mockScopeAwareRecords({
      asn: {
        id: ASN_ID,
        tenantId: TENANT,
        organizationId: ORG_A,
        warehouse: { id: WH_ID },
        status: 'in_transit',
        updatedAt: new Date('2026-12-30T00:00:00.000Z'),
        deletedAt: null,
      },
      line: {
        id: LINE_ID,
        tenantId: TENANT,
        organizationId: ORG_A,
        asn: ASN_ID,
        catalogVariantId: VARIANT_ID,
        expectedQty: '4',
        receivedQty: '0',
        qcStatus: 'pending',
        appliedReceiveIdempotencyKeys: null,
        updatedAt: new Date('2026-12-30T00:00:00.000Z'),
        deletedAt: null,
      },
      location: {
        id: STAGING_ID,
        tenantId: TENANT,
        organizationId: ORG_B,
        warehouse: { id: WH_ID },
        type: 'staging',
        isActive: true,
        deletedAt: null,
      },
    })

    await expect(
      handler.execute(
        {
          tenantId: TENANT,
          organizationId: ORG_A,
          asnId: ASN_ID,
          lineId: LINE_ID,
          receivedQty: 2,
          targetReceivedQty: 2,
          qcStatus: 'passed',
          targetStagingLocationId: STAGING_ID,
          performedBy: USER_ID,
        },
        ctx,
      ),
    ).rejects.toMatchObject({ status: 404, body: { error: 'Warehouse location not found.' } })

    expect(findOneWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      WarehouseLocation,
      expect.objectContaining({
        id: STAGING_ID,
        tenantId: TENANT,
        organizationId: ORG_A,
        deletedAt: null,
      }),
      undefined,
      { tenantId: TENANT, organizationId: ORG_A },
    )
    expect(applyInventoryReceiveInTransaction).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })
})
